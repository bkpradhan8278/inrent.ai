import {
  addMonthsUtc,
  formatLifecycleDate,
  formatMoney,
  nextVpsPeriod,
  paiseToNano,
  VPS_MAX_EXTRA_IPS,
  VPS_MAX_IPS_PER_SERVER,
} from "@inrent/core";
import { prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireOrgPermission } from "../authz";
import { getBalance } from "../billing";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { afterVpsCharge, assertAgreedPrice, chargeVps, insufficientCredits, lockWallet, renewInstance, resizePending } from "./billing";
import { ConflictError, loadInstance, UnavailableError, type ActorMeta } from "./instances";
import { getIpv4MonthlyCents } from "./ipPrice";
import { ASSIGNED_IP, heldIp, notEnoughIps, queueNetworkApply, takeFreeIps } from "./ipPool";
import { openIpHoldings } from "./abuse/holdings";
import { EXTRA_IPS_NOT_FOR_SALE } from "./orderPrice";
import { periodCost, shortfallCents } from "./pricing";

/**
 * Extra public IPv4 addresses of a server the customer already has. Each is paid a full month when
 * it is bought and renews with the server. The worker then sets them up inside the server
 * ("network.apply", jobs.ts); no restart is needed.
 */

const plural = (n: number) => `${n} extra IP${n === 1 ? "" : "s"}`;

function checkCount(count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > VPS_MAX_EXTRA_IPS)
    throw new ValidationError(`Choose between 1 and ${VPS_MAX_EXTRA_IPS} extra IP addresses.`);
}

const overLimit = (has: number) =>
  has >= VPS_MAX_IPS_PER_SERVER
    ? `This server already has ${VPS_MAX_IPS_PER_SERVER} IP addresses, the most one server can have.`
    : `A server can have up to ${VPS_MAX_IPS_PER_SERVER} IP addresses. This one has ${has}, so you can add ${VPS_MAX_IPS_PER_SERVER - has} more.`;

/**
 * What `count` extra addresses cost now and from the next renewal, for the console's dialog.
 * `unitCents` is null when they are not on sale; `maxCount` is how many can be added right now.
 */
export async function previewExtraIps(organizationId: string, id: string, count = 1) {
  checkCount(count);
  const [row, balance] = await Promise.all([loadInstance(id, { organizationId }), getBalance(organizationId)]);
  const [setting, freeIps] = await Promise.all([
    row.staffTest ? 0 : getIpv4MonthlyCents(),
    prisma.vpsIpAddress.count({ where: { regionId: row.regionId, status: "FREE", version: 4 } }),
  ]);
  const dueNowCents = count * (setting ?? 0);
  const paidThrough = addMonthsUtc(new Date(), 1);
  const added = Array.from({ length: count }, () => ({ isPrimary: false, priceMonthlyCents: setting ?? 0, paidThrough }));
  return {
    count,
    unitCents: setting,
    freeIps,
    maxCount: setting === null ? 0 : Math.max(0, Math.min(VPS_MAX_IPS_PER_SERVER - row.ips.length, freeIps)),
    dueNowCents,
    /** The added addresses are paid until here; after that they renew with the server. */
    paidThrough: paidThrough.toISOString(),
    /** The server's next renewal with them. Their first one costs less: part of it is already paid. */
    renewal: {
      at: row.billedThrough.toISOString(),
      amountCents: periodCost({ ...row, ips: [...row.ips, ...added] }, nextVpsPeriod(row.billingAnchorAt, row.billedThrough))
        .totalCents,
    },
    walletNano: balance.toString(),
    shortfallCents: dueNowCents ? shortfallCents(paiseToNano(dueNowCents), balance) : 0,
  };
}

export interface AddExtraIpsResult {
  addresses: string[];
  /** What was taken from the wallet. */
  chargedCents: number;
  paidThrough: string;
}

/**
 * Buys extra addresses for a server: all of them or none, paid in the same transaction.
 *
 * `requestId` names the purchase (the console makes one per dialog): the same one again (a double
 * click, a retry after a lost answer) returns the first purchase and charges nothing. A purchase
 * that was refused does not use it up.
 */
export async function addExtraIps(
  userId: string,
  organizationId: string,
  id: string,
  input: { count: number; requestId: string; /** What the customer agreed to pay now. */ maxChargeCents?: number },
  meta: ActorMeta = {},
): Promise<AddExtraIpsResult> {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const { count, requestId } = input;
  checkCount(count);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new ValidationError("The request id is not valid.");
  const row = await loadInstance(id, { organizationId });
  const price = row.staffTest ? 0 : await getIpv4MonthlyCents();
  // A renewal that is due is paid first: nothing is sold to a server that is about to be switched off.
  if (row.billedThrough <= new Date()) await renewInstance(row.id);

  const { result, charge } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${row.id}::uuid FOR UPDATE`;
    // The job written with the purchase is its record.
    const earlier = await tx.vpsJob.findFirst({
      where: { instanceId: row.id, kind: "network.apply", payload: { path: ["requestId"], equals: requestId } },
      select: { payload: true },
    });
    if (earlier) {
      const { purchase } = earlier.payload as unknown as { purchase: AddExtraIpsResult };
      if (purchase.addresses.length !== count)
        throw new ConflictError("This request was already used for another number of addresses.");
      return { result: purchase, charge: null };
    }
    const server = await tx.vpsInstance.findUniqueOrThrow({
      where: { id: row.id },
      select: {
        name: true,
        status: true,
        driverRef: true,
        regionId: true,
        billedThrough: true,
        organization: { select: { suspendedAt: true } },
        ips: { where: heldIp, select: { id: true } },
      },
    });
    if (server.organization.suspendedAt)
      throw new ForbiddenError("This organization is suspended. Contact support.");
    if (!["RUNNING", "STOPPED"].includes(server.status) || !server.driverRef)
      throw new ConflictError(
        `IP addresses cannot be added while the server is ${server.status.toLowerCase()}.`,
      );
    if (price === null) throw new UnavailableError(EXTRA_IPS_NOT_FOR_SALE);
    if (server.ips.length + count > VPS_MAX_IPS_PER_SERVER) throw new ValidationError(overLimit(server.ips.length));
    const now = new Date();
    const ids = await takeFreeIps(tx, server.regionId, count);
    if (ids.length < count) throw new UnavailableError(notEnoughIps(ids.length));

    const cents = count * price;
    assertAgreedPrice(cents, input.maxChargeCents);
    const balanceNano = await lockWallet(tx, organizationId);
    if (!row.staffTest && server.billedThrough <= now) {
      // A renewal waits for a resize.
      if (await resizePending(tx, row.id))
        throw new ConflictError("Another operation is still running on this server. Wait for it to finish.");
      const due = paiseToNano(periodCost(row, nextVpsPeriod(row.billingAnchorAt, row.billedThrough)).totalCents + cents);
      throw insufficientCredits("The server's renewal has to be paid first.", due, balanceNano);
    }
    if (paiseToNano(cents) > balanceNano && cents)
      throw insufficientCredits(
        `${count === 1 ? "An extra IP address costs" : `${count} extra IP addresses cost`} ${formatMoney(paiseToNano(cents))} for the first month, paid now.`,
        paiseToNano(cents),
        balanceNano,
      );
    const paidThrough = addMonthsUtc(now, 1);
    const charged = await chargeVps(tx, {
      organizationId,
      instanceId: row.id,
      cents,
      balanceNano,
      description: `Cloud VPS · ${server.name} · ${plural(count)} · ${formatLifecycleDate(now)} – ${formatLifecycleDate(paidThrough)}`,
      idempotencyKey: `vps:${row.id}:ips:${requestId}`,
      metadata: { kind: "extra_ips", extraIps: count, from: now.toISOString(), to: paidThrough.toISOString() },
    });
    await tx.vpsIpAddress.updateMany({
      where: { id: { in: ids } },
      data: { ...ASSIGNED_IP, instanceId: row.id, isPrimary: false, priceMonthlyCents: price, paidThrough },
    });
    await openIpHoldings(tx, { id: row.id, organizationId }, ids, now);
    await tx.vpsInstance.update({ where: { id: row.id }, data: { networkPendingAt: now } });
    const taken = await tx.vpsIpAddress.findMany({
      where: { id: { in: ids } },
      orderBy: { address: "asc" },
      select: { address: true },
    });
    const purchase: AddExtraIpsResult = {
      addresses: taken.map((t) => t.address),
      chargedCents: cents,
      paidThrough: paidThrough.toISOString(),
    };
    await queueNetworkApply(tx, { id: row.id, organizationId }, { payload: { requestId, purchase: { ...purchase } } });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.ips_added",
        targetType: "vps_instance",
        targetId: row.id,
        metadata: { addresses: purchase.addresses, chargedCents: cents },
        ...meta,
      },
      tx,
    );
    return { result: purchase, charge: charged };
  });
  await afterVpsCharge(organizationId, charge);
  return result;
}

/**
 * Gives an extra address back. It leaves the server's page and its renewal at once; nothing is
 * refunded. It returns to the pool once the worker has taken it off the VM's allow-list (and out of
 * the running server). A server switched off for billing may give addresses back too: that makes
 * its renewal cheaper. Removing the same address twice does nothing.
 */
export async function removeExtraIp(
  userId: string,
  organizationId: string,
  id: string,
  ipId: string,
  meta: ActorMeta = {},
): Promise<{ address: string }> {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(id, { organizationId });
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ipId)) throw new NotFoundError("IP address");
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${row.id}::uuid FOR UPDATE`;
    const ip = await tx.vpsIpAddress.findFirst({
      where: { id: ipId, instanceId: row.id },
      select: { address: true, isPrimary: true, releasedAt: true, instance: { select: { status: true, suspendedReason: true } } },
    });
    if (!ip?.instance) throw new NotFoundError("IP address");
    if (ip.isPrimary)
      throw new ValidationError("This is the server's main IP address. It comes with the server and cannot be removed.");
    if (ip.releasedAt) return { address: ip.address };
    const { status, suspendedReason } = ip.instance;
    if (!["RUNNING", "STOPPED"].includes(status) && !(status === "SUSPENDED" && suspendedReason === "billing"))
      throw new ConflictError(`IP addresses cannot be removed while the server is ${status.toLowerCase()}.`);
    const now = new Date();
    await tx.vpsIpAddress.update({ where: { id: ipId }, data: { releasedAt: now } });
    await tx.vpsInstance.update({ where: { id: row.id }, data: { networkPendingAt: now } });
    await queueNetworkApply(tx, { id: row.id, organizationId });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.ip_removed",
        targetType: "vps_instance",
        targetId: row.id,
        metadata: { address: ip.address },
        ...meta,
      },
      tx,
    );
    return { address: ip.address };
  });
}
