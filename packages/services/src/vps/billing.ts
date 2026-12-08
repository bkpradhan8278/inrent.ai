import {
  discountEndAfterBreak,
  deletionDelayText,
  formatLifecycleDate,
  formatLifecycleMoment,
  formatMoney,
  formatPaise,
  NANO_PER_PAISA,
  newVpsPeriod,
  nextVpsPeriod,
  paiseToNano,
  renewalReminderDay,
  VPS_RENEWAL_REMINDER_DAYS,
  vpsPeriodStart,
  type VpsPeriod,
} from "@inrent/core";
import { prisma, type Prisma, type TransactionClient, type VpsInstanceStatus } from "@inrent/db";
import { recordAudit } from "../audit";
import { applyLedgerEntry, notifyLowBalance } from "../billing";
import { ServiceError } from "../errors";
import { notify } from "../notifications";
import { heldIp } from "./ipPool";
import { busyVpsJobWhere, VPS_JOB_PRIORITY } from "./lanes";
import { enforceSuspendedServerLifecycle, getSuspendedDeleteDays } from "./lifecycle";
import { effectiveMonthlyCents, periodCost, shortfallCents, type PeriodCost } from "./pricing";

/**
 * Cloud VPS billing — paid a month in advance from the organization's one wallet (CreditBalance).
 *
 * - `billedThrough` is the end of the paid period. The order pays the first one (instances.ts), the
 *   worker's sweep pays each next one when it starts, from the old end, all or nothing.
 * - Every charge holds the server's row lock, then the wallet's (always in that order), checks that
 *   the wallet covers it and writes the ledger entry together with the server's new period. Two
 *   workers, a retry or a crash can therefore never charge a period twice or overdraw the wallet.
 * - A renewal the wallet cannot pay: the server is powered off straight away, there is no grace. It
 *   starts again, with a new month from then on, once the wallet covers one. Servers left suspended
 *   for "vps.suspended_delete_days" days (1 = 24 hours) are deleted (lifecycle.ts).
 * - A server held by staff or with its organization keeps its paid period.
 * - Deleting a server refunds nothing, except the whole order when it was never built.
 * - Staff test servers cost 0: they renew for nothing and are never suspended.
 */

/** Servers in these states renew when their paid period ends. */
export const BILLABLE: VpsInstanceStatus[] = ["RUNNING", "STOPPED", "REINSTALLING"];

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ── The wallet ───────────────────────────────────────────────────────────────

/**
 * The wallet's balance, with its row locked until the transaction ends. Take it last (after the
 * organization, node and server locks), so no two transactions wait on each other.
 */
export async function lockWallet(tx: TransactionClient, organizationId: string): Promise<bigint> {
  const [row] = await tx.$queryRaw<Array<{ balanceNano: bigint }>>`
    SELECT "balanceNano" FROM "CreditBalance" WHERE "organizationId" = ${organizationId}::uuid FOR UPDATE`;
  return row?.balanceNano ?? 0n;
}

/** What is missing from the wallet, as money text. */
const missing = (need: bigint, balance: bigint) =>
  formatMoney(BigInt(shortfallCents(need, balance)) * NANO_PER_PAISA);

/** The wallet is short: 402 "insufficient_credits", saying what is missing. */
export function insufficientCredits(what: string, requiredNano: bigint, balanceNano: bigint): ServiceError {
  return new ServiceError(
    "insufficient_credits",
    `${what} Your balance is ${formatMoney(balanceNano)}: add ${missing(requiredNano, balanceNano)} or more to your wallet.`,
    402,
  );
}

/**
 * `maxCents` is what the page showed as due now. A price that went up since then (a new setting, an
 * offer that ended) is never charged without the customer seeing it. Undefined (the API): no check.
 */
export function assertAgreedPrice(cents: number, maxCents: number | undefined): void {
  if (maxCents === undefined || cents <= maxCents) return;
  throw new ServiceError(
    "price_changed",
    `The price changed: this now costs ${formatPaise(cents)}. Nothing was charged. Check the new price and confirm again.`,
    409,
  );
}

export interface VpsCharge {
  chargedNano: bigint;
  balanceAfterNano: bigint;
}

/**
 * Takes an amount from the wallet, whose row must be locked (`balanceNano` from lockWallet).
 * Refuses when the wallet does not cover it; writes nothing for 0. `metadata.instanceId` ties the
 * entry to the server: the refund of a server that was never built adds these entries up.
 */
export async function chargeVps(
  tx: TransactionClient,
  input: {
    organizationId: string;
    instanceId: string;
    cents: number;
    balanceNano: bigint;
    description: string;
    idempotencyKey: string;
    metadata?: Record<string, string | number | null>;
  },
): Promise<VpsCharge> {
  const amount = paiseToNano(input.cents);
  if (amount <= 0n) return { chargedNano: 0n, balanceAfterNano: input.balanceNano };
  if (amount > input.balanceNano)
    throw insufficientCredits(`This costs ${formatMoney(amount)}.`, amount, input.balanceNano);
  const entry = await applyLedgerEntry(
    {
      organizationId: input.organizationId,
      type: "USAGE",
      amountNano: -amount,
      description: input.description,
      idempotencyKey: input.idempotencyKey,
      metadata: { product: "vps", instanceId: input.instanceId, ...input.metadata },
    },
    tx,
  );
  return { chargedNano: amount, balanceAfterNano: entry.balanceAfterNano };
}

/**
 * After a charge committed: the low-balance alert and auto-recharge. Never inside the billing
 * transaction, and never able to break what was paid for.
 */
export async function afterVpsCharge(organizationId: string, charge: VpsCharge | null): Promise<void> {
  if (!charge || charge.chargedNano <= 0n) return;
  try {
    const before = charge.balanceAfterNano + charge.chargedNano;
    await notifyLowBalance(organizationId, before, charge.balanceAfterNano, { autoRecharge: true });
  } catch (err) {
    console.error(`Could not check the low balance after a VPS charge: ${errorText(err)}`);
  }
}

/** The ledger key of the charge for a server's period starting at `start`. */
export const vpsPeriodKey = (instanceId: string, start: Date) => `vps:${instanceId}:period:${start.toISOString()}`;

/** "Cloud VPS · web-1 · 8 Dec 2026 – 8 Jan 2027 · 2 extra IPs" */
export function periodDescription(
  name: string,
  period: { start: Date; end: Date },
  cost: Pick<PeriodCost, "backupsCents" | "extraIps">,
): string {
  return [
    "Cloud VPS",
    name,
    `${formatLifecycleDate(period.start)} – ${formatLifecycleDate(period.end)}`,
    ...(cost.backupsCents ? ["backups"] : []),
    ...(cost.extraIps ? [`${cost.extraIps} extra IP${cost.extraIps === 1 ? "" : "s"}`] : []),
  ].join(" · ");
}

// ── Paying for a period ──────────────────────────────────────────────────────

const billedSelect = {
  id: true,
  name: true,
  organizationId: true,
  status: true,
  deletedAt: true,
  staffTest: true,
  suspendedReason: true,
  suspendedAt: true,
  priceMonthlyCents: true,
  listPriceMonthlyCents: true,
  discountEndsAt: true,
  couponId: true,
  coupon: { select: { name: true } },
  backupsEnabled: true,
  billedThrough: true,
  billingAnchorAt: true,
  orderRefundedAt: true,
  organization: { select: { suspendedAt: true, deletedAt: true } },
  ips: { where: heldIp, select: { isPrimary: true, priceMonthlyCents: true, paidThrough: true } },
} satisfies Prisma.VpsInstanceSelect;

type BilledRow = Prisma.VpsInstanceGetPayload<{ select: typeof billedSelect }>;

/** Locks a server's row, then reads it: everything decided from it holds until the commit. */
async function lockServer(tx: TransactionClient, id: string): Promise<BilledRow | null> {
  await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.vpsInstance.findUnique({ where: { id }, select: billedSelect });
}

const activeJobs = (tx: TransactionClient, instanceId: string, kind?: string) =>
  tx.vpsJob.count({ where: { instanceId, kind, status: { in: ["QUEUED", "RUNNING"] } } });

/** Whether a resize of the server is queued or running (call with the server's row locked). */
export async function resizePending(tx: TransactionClient, instanceId: string): Promise<boolean> {
  return (await activeJobs(tx, instanceId, "instance.resize")) > 0;
}

type Paid = { paid: true; charge: VpsCharge } | { paid: false; costNano: bigint; balanceNano: bigint };

/**
 * Pays a server's period if the wallet covers all of it, and moves the server into it. The row must
 * be locked, and a discount that is over by the period's start already ended.
 */
async function payPeriod(tx: TransactionClient, row: BilledRow, period: VpsPeriod, ipPeriod = period): Promise<Paid> {
  const cost = periodCost(row, period, ipPeriod);
  const costNano = paiseToNano(cost.totalCents);
  const balanceNano = await lockWallet(tx, row.organizationId);
  // A period that costs nothing (a staff test server, a 100% coupon) renews whatever the wallet holds.
  if (costNano > 0n && balanceNano < costNano) return { paid: false, costNano, balanceNano };
  const charge = await chargeVps(tx, {
    organizationId: row.organizationId,
    instanceId: row.id,
    cents: cost.totalCents,
    balanceNano,
    description: periodDescription(row.name, period, cost),
    idempotencyKey: vpsPeriodKey(row.id, period.start),
    metadata: { kind: "period", from: period.start.toISOString(), to: period.end.toISOString(), ...cost },
  });
  await tx.vpsInstance.update({
    where: { id: row.id },
    data: {
      billedThrough: period.end,
      billingAnchorAt: period.anchor,
      periodPriceCents: cost.serverCents,
      ...(row.backupsEnabled ? { backupsPaidThrough: period.end, backupsPriceCents: cost.serverCents } : {}),
    },
  });
  await tx.vpsIpAddress.updateMany({
    where: { instanceId: row.id, isPrimary: false, OR: [{ paidThrough: null }, { paidThrough: { lt: period.end } }] },
    data: { paidThrough: period.end },
  });
  return { paid: true, charge };
}

/** Pays a new run of months starting now, for a server whose paid period is over (resume, release). */
async function payNewRun(tx: TransactionClient, row: BilledRow, now: Date): Promise<Paid & { ended: EndedDiscount | null }> {
  const ended = await endDiscountLocked(tx, row, now);
  const fresh = ended ? { ...row, ...ended.patch } : row;
  // The extra IPs cost what the suspension notice said, whenever the money arrives (periodCost).
  const paid = await payPeriod(tx, fresh, newVpsPeriod(now), nextVpsPeriod(row.billingAnchorAt, row.billedThrough));
  if (paid.paid && fresh.discountEndsAt)
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: {
        discountEndsAt: discountEndAfterBreak(fresh.discountEndsAt, row.billingAnchorAt, row.billedThrough, now),
      },
    });
  return { ...paid, ended };
}

export interface RenewResult {
  /** Periods paid by this call (several when the worker was down for long). */
  renewed: number;
  chargedNano: bigint;
  /** A renewal is still owed: the wallet did not cover it (or a resize has to finish first). */
  due: boolean;
}

/**
 * Pays for every period of a server that has started by `now`, one at a time, each from the end of
 * the one before, for as long as the wallet covers it. Safe to call at any time and from several
 * processes at once: the row lock lets one of them through, the others see the new period.
 */
export async function renewInstance(instanceId: string, now = new Date()): Promise<RenewResult> {
  const result: RenewResult = { renewed: 0, chargedNano: 0n, due: false };
  // The bound only stops a runaway loop: one call catches up at most ten years.
  for (let i = 0; i < 120; i++) {
    const r = await prisma.$transaction(async (tx) => {
      const row = await lockServer(tx, instanceId);
      // A suspended organization's servers are being powered off, and keep what they paid.
      if (!row || row.deletedAt || !BILLABLE.includes(row.status) || row.billedThrough > now || row.organization.suspendedAt)
        return null;
      // A resize was paid for within the old period: it finishes (or is refunded) first, and the
      // new period is then paid at the right price.
      if (await resizePending(tx, instanceId)) return { ended: null, charge: null };
      const period = nextVpsPeriod(row.billingAnchorAt, row.billedThrough);
      const ended = await endDiscountLocked(tx, row, period.start);
      const paid = await payPeriod(tx, ended ? { ...row, ...ended.patch } : row, period);
      if (paid.paid) return { ended, charge: paid.charge, organizationId: row.organizationId };
      return { ended, charge: null };
    });
    if (!r) return result;
    await discountEndedNotice(r.ended);
    if (!r.charge) return { ...result, due: true };
    result.renewed++;
    result.chargedNano += r.charge.chargedNano;
    await afterVpsCharge(r.organizationId, r.charge);
  }
  return result;
}

/** Worker: renews every server whose paid period is over, longest overdue first. */
export async function sweepVpsBilling(now = new Date()): Promise<{ charged: number; totalNano: bigint }> {
  const due = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      status: { in: BILLABLE },
      billedThrough: { lte: now },
      organization: { suspendedAt: null },
    },
    select: { id: true },
    orderBy: [{ billedThrough: "asc" }, { id: "asc" }],
  });
  let charged = 0;
  let totalNano = 0n;
  for (const d of due) {
    try {
      const r = await renewInstance(d.id, now);
      if (r.chargedNano > 0n) charged++;
      totalNano += r.chargedNano;
    } catch (err) {
      // One server's problem must not stop the others; the next sweep tries it again.
      console.error(`Could not renew server ${d.id}: ${errorText(err)}`);
    }
  }
  return { charged, totalNano };
}

// ── Refunds ──────────────────────────────────────────────────────────────────

/** Gives money back to the wallet, for a server. The callers make sure it happens once. */
async function refundVps(
  tx: TransactionClient,
  row: BilledRow,
  input: { amountNano: bigint; why: string; key: string; kind: string },
): Promise<void> {
  if (input.amountNano <= 0n) return;
  await applyLedgerEntry(
    {
      organizationId: row.organizationId,
      type: "REFUND",
      amountNano: input.amountNano,
      description: `Cloud VPS · ${row.name} · refund, ${input.why}`,
      idempotencyKey: input.key,
      metadata: { product: "vps", instanceId: row.id, kind: input.kind },
    },
    tx,
  );
}

/**
 * Whether the customer never got this server: its first build has not finished (it is queued,
 * running, failed or cancelled) and no reinstall built it later. Call with the row locked.
 */
export async function neverBuilt(tx: TransactionClient, instanceId: string, status: VpsInstanceStatus): Promise<boolean> {
  if (status === "PROVISIONING") return true;
  if (status !== "SUSPENDED" && status !== "ERROR") return false;
  const builds = await tx.vpsJob.findMany({
    where: { instanceId, kind: { in: ["instance.provision", "instance.reinstall"] } },
    select: { status: true },
  });
  return builds.length > 0 && !builds.some((b) => b.status === "DONE");
}

/**
 * Refunds everything charged for a server that was never built, once, and gives back the coupon or
 * offer it was ordered with (it no longer counts against the coupon's limits). The server is marked
 * refunded: it can only be deleted, never reinstalled for free.
 */
export async function refundUnbuiltServer(tx: TransactionClient, instanceId: string, now = new Date()): Promise<void> {
  const row = await lockServer(tx, instanceId);
  if (!row || row.orderRefundedAt || row.staffTest) return;
  const [net] = await tx.$queryRaw<Array<{ total: bigint | null }>>`
    SELECT sum(-"amountNano")::bigint AS total FROM "CreditTransaction"
    WHERE "organizationId" = ${row.organizationId}::uuid AND type IN ('USAGE', 'REFUND')
      AND metadata->>'product' = 'vps' AND metadata->>'instanceId' = ${row.id}`;
  await refundVps(tx, row, {
    amountNano: net?.total ?? 0n,
    why: "the server was not built",
    key: `vps:${row.id}:order-refund`,
    kind: "order_refund",
  });
  await tx.vpsCouponRedemption.deleteMany({ where: { instanceId: row.id } });
  await tx.$executeRaw`
    UPDATE "VpsInstance" SET "priceMonthlyCents" = "listPriceMonthlyCents",
      "discountPct" = NULL, "discountCents" = NULL, "discountEndsAt" = NULL, "couponId" = NULL
    WHERE id = ${row.id}::uuid AND "couponId" IS NOT NULL AND "listPriceMonthlyCents" IS NOT NULL`;
  await tx.vpsInstance.update({
    where: { id: row.id },
    data: { orderRefundedAt: now, billedThrough: now },
  });
}

/**
 * A suspended server that turns out to have no usable machine cannot be started: what its current
 * period cost goes back (everything when the server was never built). Safe to run twice.
 */
export async function refundUnstartableServer(instanceId: string, now = new Date()): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const row = await lockServer(tx, instanceId);
    if (!row) return;
    if (await neverBuilt(tx, row.id, row.status)) return refundUnbuiltServer(tx, row.id, now);
    if (row.billedThrough <= now) return;
    const key = vpsPeriodKey(row.id, vpsPeriodStart(row.billingAnchorAt, row.billedThrough));
    const paid = await tx.creditTransaction.findUnique({ where: { idempotencyKey: key } });
    await refundVps(tx, row, {
      amountNano: paid ? -paid.amountNano : 0n,
      why: "the server could not be started",
      key: `${key}:refund`,
      kind: "period_refund",
    });
    // No longer a paid period, so a second run finds nothing to refund.
    await tx.vpsInstance.update({ where: { id: row.id }, data: { billedThrough: now } });
  });
}

/** What a resize charged, kept in its job until the resize is applied. */
export interface ResizeCharge {
  cents: number;
  /** The paid period it was charged for, and that period's columns before the charge. */
  periodEnd: string;
  before: { periodPriceCents: number; backupsPaidThrough: string | null; backupsPriceCents: number | null };
}

/**
 * Refunds a resize that ended without being applied (it failed, or the server was deleted first),
 * once, and puts the period back to what it was paid at. Does nothing for an applied or a queued one.
 */
export async function refundFailedResize(jobId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const job = await tx.vpsJob.findUnique({ where: { id: jobId }, select: { instanceId: true } });
    const row = job?.instanceId ? await lockServer(tx, job.instanceId) : null;
    // Read again under the server's lock: another worker may have refunded it meanwhile.
    const fresh = await tx.vpsJob.findUnique({ where: { id: jobId }, select: { status: true, payload: true } });
    const payload = (fresh?.payload ?? {}) as { charge?: ResizeCharge; applied?: boolean; refunded?: boolean };
    const charge = payload.charge;
    if (!row || !fresh || !charge || payload.applied || payload.refunded) return false;
    if (fresh.status !== "FAILED" && fresh.status !== "DONE") return false;
    await refundVps(tx, row, {
      amountNano: paiseToNano(charge.cents),
      why: "the resize was not done",
      key: `vps:${row.id}:resize:${jobId}:refund`,
      kind: "resize_refund",
    });
    await tx.vpsInstance.updateMany({
      where: { id: row.id, billedThrough: new Date(charge.periodEnd) },
      data: {
        periodPriceCents: charge.before.periodPriceCents,
        backupsPaidThrough: charge.before.backupsPaidThrough ? new Date(charge.before.backupsPaidThrough) : null,
        backupsPriceCents: charge.before.backupsPriceCents,
      },
    });
    await tx.vpsJob.update({
      where: { id: jobId },
      data: { payload: { ...payload, refunded: true } as unknown as Prisma.InputJsonValue },
    });
    return true;
  });
}

/** Worker: refunds resizes whose worker died (or whose server was deleted) before their refund. */
export async function sweepResizeRefunds(): Promise<number> {
  const jobs = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id::text FROM "VpsJob"
    WHERE kind = 'instance.resize' AND status IN ('FAILED', 'DONE') AND payload ? 'charge'
      AND NOT payload ? 'refunded' AND coalesce(payload->>'applied', '') <> 'true'
    LIMIT 200`;
  let refunded = 0;
  for (const j of jobs) {
    try {
      if (await refundFailedResize(j.id)) refunded++;
    } catch (err) {
      console.error(`Could not refund resize ${j.id}: ${errorText(err)}`);
    }
  }
  return refunded;
}

// ── Discounts ending ─────────────────────────────────────────────────────────

interface EndedDiscount {
  row: BilledRow;
  endedAt: Date;
  patch: { priceMonthlyCents: number; discountEndsAt: null };
}

/**
 * Ends a discount that is over by `start`, the start of the next period (or of a new run): the
 * server goes back to its list price. The row must be locked. A period already paid with the
 * discount keeps it to its end.
 */
async function endDiscountLocked(tx: TransactionClient, row: BilledRow, start: Date): Promise<EndedDiscount | null> {
  if (!row.discountEndsAt || row.discountEndsAt > start) return null;
  const to = row.listPriceMonthlyCents ?? row.priceMonthlyCents;
  await tx.vpsInstance.update({
    where: { id: row.id },
    data: { priceMonthlyCents: to, discountPct: null, discountCents: null, discountEndsAt: null },
  });
  await recordAudit(
    {
      organizationId: row.organizationId,
      actorType: "SYSTEM",
      action: "vps.discount_ended",
      targetType: "vps_instance",
      targetId: row.id,
      metadata: {
        from: { priceMonthlyCents: row.priceMonthlyCents },
        to: { priceMonthlyCents: to },
        couponId: row.couponId,
        endedAt: row.discountEndsAt.toISOString(),
      },
    },
    tx,
  );
  return { row, endedAt: row.discountEndsAt, patch: { priceMonthlyCents: to, discountEndsAt: null } };
}

/** After the commit, like every notice: it must never undo or block the price switch. */
async function discountEndedNotice(ended: EndedDiscount | null): Promise<void> {
  if (!ended || ended.row.deletedAt) return;
  const { row, endedAt, patch } = ended;
  try {
    const monthly = effectiveMonthlyCents({ ...patch, backupsEnabled: row.backupsEnabled });
    await notify({
      organizationId: row.organizationId,
      type: "vps.discount_ended",
      title: `${row.name}: discount ended`,
      body: `The ${row.coupon?.name ?? "discount"} on ${row.name} ended on ${formatLifecycleDate(endedAt)}. The server now renews at its list price, ${formatPaise(monthly)} a month.`,
      link: `/dashboard/vps/${row.id}`,
      dedupeKey: `vps-discount-ended:${row.id}:${endedAt.toISOString()}`,
      email: { audience: "billing", actionLabel: "Open server" },
    });
  } catch (err) {
    console.error(`Could not send the discount-ended notice for server ${row.id}: ${errorText(err)}`);
  }
}

/**
 * Worker: renewals end discounts themselves, so this only tidies up servers that do not renew
 * (suspended or failed ones past their paid period, and deleted ones, silently). Idempotent.
 */
export async function sweepVpsDiscounts(now = new Date()): Promise<{ ended: number }> {
  const due = await prisma.vpsInstance.findMany({
    where: {
      discountEndsAt: { lte: now },
      OR: [{ billedThrough: { lte: now }, status: { notIn: BILLABLE } }, { deletedAt: { not: null } }],
    },
    select: { id: true },
    orderBy: { discountEndsAt: "asc" },
    take: 500,
  });
  let ended = 0;
  for (const d of due) {
    try {
      const r = await prisma.$transaction(async (tx) => {
        const row = await lockServer(tx, d.id);
        return row && (row.deletedAt || row.billedThrough <= now) ? endDiscountLocked(tx, row, now) : null;
      });
      await discountEndedNotice(r);
      if (r) ended++;
    } catch (err) {
      // One server's problem must not stop the others; the next sweep tries it again.
      console.error(`Could not end the discount of server ${d.id}: ${errorText(err)}`);
    }
  }
  return { ended };
}

// ── Suspension, reminders ─────────────────────────────────────────────

function byOrganization<T extends { organizationId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) map.set(r.organizationId, [...(map.get(r.organizationId) ?? []), r]);
  return map;
}

/** What a server's next period costs: its renewal, or a new month from `now` when it is suspended. */
function nextCostNano(row: BilledRow, now: Date): bigint {
  const next = nextVpsPeriod(row.billingAnchorAt, row.billedThrough);
  if (BILLABLE.includes(row.status)) return paiseToNano(periodCost(row, next).totalCents);
  return row.billedThrough > now ? 0n : paiseToNano(periodCost(row, newVpsPeriod(now), next).totalCents);
}

const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);

/** "web-1, web-2 and 3 more": a notice keeps only its first 500 characters. */
const serverNames = (servers: Array<{ name: string }>) =>
  servers
    .slice(0, 3)
    .map((s) => s.name)
    .join(", ") + (servers.length > 3 ? ` and ${servers.length - 3} more` : "");

/**
 * The wallet rules for Cloud VPS, run by the worker every ten minutes after the renewals:
 * - A renewal the wallet could not pay: power the server off now. The customer and staff are told
 *   once it is off, with the time it will be deleted (lifecycle.ts).
 * - Remind every day, from 7 days before, of a renewal the wallet does not cover.
 * - Start servers suspended for billing that the wallet covers again.
 */
export async function enforceVpsBalances(
  now = new Date(),
): Promise<{ suspended: number; resumed: number; warned: number }> {
  let suspended = 0;
  let warned = 0;
  // Everything the wallet has to pay for: servers that owe a renewal or renew within the reminder
  // window, and suspended ones waiting for money, which take it as soon as it is there.
  const window = new Date(now.getTime() + VPS_RENEWAL_REMINDER_DAYS * 86_400_000);
  const rows = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      organization: { suspendedAt: null, deletedAt: null },
      OR: [
        { status: { in: BILLABLE }, billedThrough: { lte: window } },
        { status: "SUSPENDED", suspendedReason: "billing" },
      ],
    },
    select: billedSelect,
    orderBy: [{ billedThrough: "asc" }, { id: "asc" }],
  });
  for (const [organizationId, servers] of byOrganization(rows)) {
    try {
      const r = await enforceOrganization(organizationId, servers, now);
      suspended += r.suspended;
      warned += r.warned;
    } catch (err) {
      console.error(`Could not check the VPS wallet rules of organization ${organizationId}: ${errorText(err)}`);
    }
  }
  return { suspended, warned, resumed: await resumeFundedVpsServers(undefined, now) };
}

async function enforceOrganization(
  organizationId: string,
  servers: BilledRow[],
  now: Date,
): Promise<{ suspended: number; warned: number }> {
  let suspended = 0;
  let warned = 0;
  const wallet = await prisma.creditBalance.findUnique({ where: { organizationId }, select: { balanceNano: true } });
  const balance = wallet?.balanceNano ?? 0n;
  const costs = new Map(servers.map((s) => [s.id, nextCostNano(s, now)]));
  const cost = (s: BilledRow) => costs.get(s.id) ?? 0n;
  const active = servers.filter((s) => s.status !== "SUSPENDED" && cost(s) > 0n);
  const parkedNano = sum(servers.filter((s) => s.status === "SUSPENDED").map(cost));

  for (const s of active.filter((x) => x.billedThrough <= now)) {
    // One last try: credits may have arrived since the renewals ran.
    if ((await renewInstance(s.id, now)).due && (await queueBillingSuspend(s.id, now))) suspended++;
  }

  // One reminder a day per renewal date, naming every server that renews on that date.
  const steps = new Map<string, { date: string; day: number }>();
  for (const s of active) {
    const day = renewalReminderDay(s.billedThrough, now);
    const date = formatLifecycleDate(s.billedThrough);
    if (day) steps.set(`${date}:d${day}`, { date, day });
  }
  const days = steps.size ? await getSuspendedDeleteDays() : 0;
  for (const [key, { date }] of steps) {
    const group = active.filter((s) => s.billedThrough > now && formatLifecycleDate(s.billedThrough) === date);
    const last = Math.max(...group.map((s) => s.billedThrough.getTime()));
    const dueNano = parkedNano + sum(active.filter((s) => s.billedThrough.getTime() <= last).map(cost));
    if (balance >= dueNano) continue;
    const groupNano = sum(group.map(cost));
    const one = group.length === 1;
    // Each server goes off at the minute its own month ends: the first of them is the deadline.
    const offAt = formatLifecycleMoment(group[0]!.billedThrough);
    const deleted = days
      ? ` and deleted ${deletionDelayText(days)} later with ${one ? "its disk" : "their disks"}, snapshots and backups`
      : "";
    const sent = await notify({
      organizationId,
      type: "vps.renewal_reminder",
      title: `${one ? group[0]!.name : `${group.length} servers`} ${one ? "renews" : "renew"} on ${date}: add credits`,
      body: `${serverNames(group)} ${one ? "renews" : "renew"} on ${date} for ${formatMoney(groupNano)}.${dueNano > groupNano ? ` In all, ${formatMoney(dueNano)} is due by then.` : ""} Your wallet has ${formatMoney(balance)}. Add ${missing(dueNano, balance)} or more before ${offAt}. ${one ? "Otherwise the server is" : "Servers the wallet does not cover are"} powered off then${deleted}.`,
      link: "/dashboard/billing",
      dedupeKey: `vps-renewal-reminder:${organizationId}:${key}`,
      email: {
        audience: "billing",
        subject: `${one ? `Your INRENT server ${group[0]!.name} renews` : "Your INRENT servers renew"} on ${date}: add credits`,
        lines: group.length > 3 ? [`Servers: ${group.map((s) => s.name).join(", ")}`] : [],
        actionLabel: "Add credits",
      },
    });
    if (sent) warned++;
  }
  return { suspended, warned };
}

/**
 * Queues the power-off of a server whose month is over, unless it was paid meanwhile. A busy server
 * goes off right after the job it is on: waiting for an idle moment would let a customer who keeps
 * it busy run for free. The suspend checks the payment again when it runs.
 */
async function queueBillingSuspend(instanceId: string, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const row = await lockServer(tx, instanceId);
    if (
      !row ||
      row.deletedAt ||
      (row.status !== "RUNNING" && row.status !== "STOPPED") ||
      row.billedThrough > now
    )
      return false;
    // Already on its way, being deleted, or a paid resize that has to finish (or be refunded) first.
    const waits = { in: ["instance.suspend", "instance.delete", "instance.resize"] };
    if (await tx.vpsJob.count({ where: { instanceId, kind: waits, status: { in: ["QUEUED", "RUNNING"] } } }))
      return false;
    await tx.vpsJob.create({
      data: {
        kind: "instance.suspend",
        instanceId,
        organizationId: row.organizationId,
        payload: { reason: "billing" },
      },
    });
    return true;
  });
}

// ── Starting servers again ───────────────────────────────────────────────────

/** Pays a new month if the paid period is over, and queues the start, in one transaction. */
async function startAgain(tx: TransactionClient, row: BilledRow, now: Date, payload: Prisma.InputJsonObject) {
  const paid = row.billedThrough > now ? null : await payNewRun(tx, row, now);
  const ended = paid?.ended ?? null;
  if (paid && !paid.paid)
    return { started: false as const, ended, costNano: paid.costNano, balanceNano: paid.balanceNano };
  await tx.vpsJob.create({
    data: { kind: "instance.unsuspend", instanceId: row.id, organizationId: row.organizationId, payload },
  });
  return { started: true as const, ended, charge: paid?.charge ?? null };
}

/**
 * Starts servers suspended for billing (of one organization, or all), oldest suspension first, each
 * on its own: one whose period is still paid (it was held, or an earlier start failed) starts for
 * free; the others pay a new month from now if the wallet covers it. Organizations that are
 * suspended or closed are skipped.
 */
export async function resumeFundedVpsServers(organizationId?: string, now = new Date()): Promise<number> {
  const parked = await prisma.vpsInstance.findMany({
    where: {
      ...(organizationId ? { organizationId } : {}),
      deletedAt: null,
      status: "SUSPENDED",
      suspendedReason: "billing",
      organization: { suspendedAt: null, deletedAt: null },
      // An automatic backup waiting its turn does not hold the start back: the start overtakes it.
      jobs: { none: busyVpsJobWhere },
    },
    select: { id: true, organizationId: true },
    orderBy: [{ suspendedAt: "asc" }, { id: "asc" }],
  });
  let resumed = 0;
  for (const p of parked) {
    try {
      const r = await prisma.$transaction(async (tx) => {
        const row = await lockServer(tx, p.id);
        if (
          !row ||
          row.deletedAt ||
          row.status !== "SUSPENDED" ||
          row.suspendedReason !== "billing" ||
          row.organization.suspendedAt ||
          row.organization.deletedAt ||
          (await tx.vpsJob.count({ where: { AND: [{ instanceId: p.id }, busyVpsJobWhere] } }))
        )
          return null;
        return startAgain(tx, row, now, {});
      });
      await discountEndedNotice(r?.ended ?? null);
      if (!r?.started) continue;
      resumed++;
      await afterVpsCharge(p.organizationId, r.charge);
    } catch (err) {
      console.error(`Could not resume server ${p.id}: ${errorText(err)}`);
    }
  }
  return resumed;
}

/**
 * The last step before a server left suspended for billing is deleted. Under its row lock everything
 * is checked again and the wallet is tried once more: if it covers a new month, the server starts
 * instead. Otherwise the normal delete job is queued. `suspendedAt` and `days` are what the customer
 * was told about; null (nothing done) when they changed, or the server is busy or held.
 */
export async function resumeOrDeleteServer(
  instanceId: string,
  suspendedAt: Date,
  days: number,
  now: Date,
): Promise<"resumed" | "deleted" | null> {
  const r = await prisma.$transaction(async (tx) => {
    const row = await lockServer(tx, instanceId);
    if (
      !row ||
      row.deletedAt ||
      row.staffTest ||
      row.status !== "SUSPENDED" ||
      row.suspendedReason !== "billing" ||
      row.suspendedAt?.getTime() !== suspendedAt.getTime() ||
      row.organization.suspendedAt ||
      (await activeJobs(tx, instanceId))
    )
      return null;
    const start = await startAgain(tx, row, now, {});
    if (start.started) return { outcome: "resumed" as const, row, ended: start.ended, charge: start.charge };
    await tx.vpsInstance.update({ where: { id: row.id }, data: { status: "DELETING" } });
    await tx.vpsJob.create({
      data: {
        kind: "instance.delete",
        instanceId: row.id,
        organizationId: row.organizationId,
        payload: { reason: "suspended_expired", suspendedDays: days },
        priority: VPS_JOB_PRIORITY.BACKGROUND,
      },
    });
    await recordAudit(
      {
        organizationId: row.organizationId,
        actorType: "SYSTEM",
        action: "vps.auto_deleted",
        targetType: "vps_instance",
        targetId: row.id,
        metadata: {
          name: row.name,
          suspendedAt: suspendedAt.toISOString(),
          days,
          costNano: start.costNano.toString(),
          balanceNano: start.balanceNano.toString(),
        },
      },
      tx,
    );
    return { outcome: "deleted" as const, row, ended: null, charge: null };
  });
  if (!r) return null;
  await discountEndedNotice(r.ended);
  await afterVpsCharge(r.row.organizationId, r.charge);
  return r.outcome;
}

/**
 * Staff release a suspended server: it starts now if its period is still paid or the wallet covers
 * a new month. Otherwise it goes back under the wallet's rules ("waiting") and starts by itself
 * once the wallet covers it. Null when it is no longer suspended, or busy.
 */
export async function releaseHeldServer(instanceId: string, now = new Date()): Promise<"started" | "waiting" | null> {
  const r = await prisma.$transaction(async (tx) => {
    const row = await lockServer(tx, instanceId);
    if (!row || row.deletedAt || row.status !== "SUSPENDED" || (await activeJobs(tx, instanceId))) return null;
    const result = await startAgain(tx, row, now, { reason: "admin" });
    if (!result.started && row.suspendedReason !== "billing")
      await tx.vpsInstance.update({
        where: { id: row.id },
        // The time spent held does not count towards deleting a server left suspended for billing.
        data: { suspendedReason: row.organization.suspendedAt ? "org" : "billing", suspendedAt: now },
      });
    return { ...result, row };
  });
  if (!r) return null;
  const { row } = r;
  await discountEndedNotice(r.ended);
  if (r.started) {
    await afterVpsCharge(row.organizationId, r.charge);
    return "started";
  }
  // Back under the wallet's rules: the same notice as any suspension, with the amount to add and the
  // time it is deleted. The billing check sends it if this fails.
  await enforceSuspendedServerLifecycle(now, row.id).catch((err) =>
    console.error(`Could not send the suspension notice for server ${row.id}: ${errorText(err)}`),
  );
  return "waiting";
}

/**
 * A failed server (ERROR) that is being reinstalled: it was not renewed while it was down, so once
 * its paid period is over a new month is paid first. Throws when the wallet is short. Call inside
 * the reinstall's transaction, and afterVpsCharge with the result once it committed.
 */
export async function payFailedServerAgain(
  tx: TransactionClient,
  instanceId: string,
  now = new Date(),
): Promise<VpsCharge | null> {
  const row = await lockServer(tx, instanceId);
  if (!row || row.status !== "ERROR" || row.billedThrough > now) return null;
  const paid = await payNewRun(tx, row, now);
  if (!paid.paid)
    throw insufficientCredits(
      `The paid month of this server is over and a new one costs ${formatMoney(paid.costNano)}.`,
      paid.costNano,
      paid.balanceNano,
    );
  return paid.charge;
}

/**
 * What an organization's servers suspended for billing need to start again, in the order they are
 * resumed: `costNano` for the server itself (0 when its period is still paid) and `upToNano` with
 * every server that comes before it.
 */
export async function vpsResumeNeeds(
  organizationId: string,
  now = new Date(),
  db: TransactionClient = prisma,
): Promise<Map<string, { costNano: bigint; upToNano: bigint }>> {
  const rows = await db.vpsInstance.findMany({
    where: { organizationId, deletedAt: null, status: "SUSPENDED", suspendedReason: "billing" },
    select: billedSelect,
    orderBy: [{ suspendedAt: "asc" }, { id: "asc" }],
  });
  const needs = new Map<string, { costNano: bigint; upToNano: bigint }>();
  let upToNano = 0n;
  for (const r of rows) {
    const costNano = nextCostNano(r, now);
    upToNano += costNano;
    needs.set(r.id, { costNano, upToNano });
  }
  return needs;
}

/**
 * For the server page and the admin console: what to add to the wallet so each server suspended for
 * billing starts, the same amount as in its notice. `others`: servers suspended earlier start first.
 */
export async function vpsResumeTopUps(organizationId: string): Promise<Map<string, { cents: number; others: boolean }>> {
  const [needs, wallet] = await Promise.all([
    vpsResumeNeeds(organizationId),
    prisma.creditBalance.findUnique({ where: { organizationId }, select: { balanceNano: true } }),
  ]);
  const balance = wallet?.balanceNano ?? 0n;
  return new Map(
    [...needs].map(([id, n]) => [id, { cents: shortfallCents(n.upToNano, balance), others: n.upToNano > n.costNano }]),
  );
}

// ── Organization holds ───────────────────────────────────────────────────────

/** Queued jobs that would start a server again (an unsuspend from staff is staff's own decision). */
function startsServer(job: { kind: string; payload: unknown }): boolean {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  if (job.kind === "instance.unsuspend") return payload.reason !== "admin";
  if (job.kind === "instance.power") return payload.action === "start" || payload.action === "reboot";
  return job.kind === "snapshot.restore" || job.kind === "backup.restore";
}

/**
 * Powers off every server of an organization that staff suspended (abuse, chargebacks). Servers
 * already off for billing switch to the organization's reason, so a top-up cannot start them.
 * Returns how many servers are being powered off. The organization's own notice (admin.ts) says
 * so; nothing is sent from here.
 *
 * Queued jobs that would start a server again are cancelled first. The handlers refuse to start a
 * server of a suspended organization as well, which covers a job already running: it finishes
 * before the suspend queued here, and the suspend then stops whatever VM it left running.
 * Builds (provision, reinstall) are left to finish: they leave the VM off while it is held.
 */
export async function holdOrganizationServers(organizationId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const queued = await tx.vpsJob.findMany({
      where: {
        organizationId,
        status: "QUEUED",
        kind: { in: ["instance.unsuspend", "instance.power", "snapshot.restore", "backup.restore"] },
      },
      select: { id: true, kind: true, payload: true },
    });
    const cancel = queued.filter(startsServer);
    if (cancel.length) {
      await tx.vpsJob.updateMany({
        where: { id: { in: cancel.map((j) => j.id) }, status: "QUEUED" },
        data: {
          status: "FAILED",
          error: "Cancelled: organization suspended",
          finishedAt: new Date(),
        },
      });
      // A cancelled restore leaves its copy as it was, ready to restore later.
      const snapshotIds = cancel
        .filter((j) => j.kind.endsWith(".restore"))
        .map((j) => String((j.payload as Record<string, unknown> | null)?.snapshotId ?? ""))
        .filter(Boolean);
      if (snapshotIds.length)
        await tx.vpsSnapshot.updateMany({
          where: { id: { in: snapshotIds }, status: "RESTORING" },
          data: { status: "READY" },
        });
    }
    await tx.vpsInstance.updateMany({
      where: { organizationId, deletedAt: null, status: "SUSPENDED", suspendedReason: "billing" },
      data: { suspendedReason: "org" },
    });
    // ERROR and DELETING servers run nothing. A server busy with another job is suspended right
    // after it (jobs of one server run one at a time).
    const servers = await tx.vpsInstance.findMany({
      where: {
        organizationId,
        deletedAt: null,
        status: { in: ["RUNNING", "STOPPED", "PROVISIONING", "REINSTALLING"] },
      },
      select: { id: true },
    });
    if (!servers.length) return 0;
    await tx.vpsJob.createMany({
      data: servers.map((s) => ({
        kind: "instance.suspend",
        instanceId: s.id,
        organizationId,
        payload: { reason: "org" },
      })),
    });
    return servers.length;
  });
}

/**
 * Undoes holdOrganizationServers when the organization is restored: its servers go back under the
 * wallet's rules. One whose paid period still runs starts now, for free; the others start once the
 * wallet covers a new month.
 */
export async function releaseOrganizationServers(organizationId: string): Promise<number> {
  // Suspensions that were queued but have not run yet are no longer wanted.
  await prisma.vpsJob.updateMany({
    where: {
      organizationId,
      kind: "instance.suspend",
      status: "QUEUED",
      payload: { path: ["reason"], equals: "org" },
    },
    data: { status: "FAILED", error: "Cancelled: organization restored", finishedAt: new Date() },
  });
  // Back under the wallet's rules, the suspension clock starts now: the time spent held for the
  // organization does not count towards deleting a server left suspended for billing.
  const moved = await prisma.vpsInstance.updateMany({
    where: { organizationId, deletedAt: null, status: "SUSPENDED", suspendedReason: "org" },
    data: { suspendedReason: "billing", suspendedAt: new Date() },
  });
  if (moved.count) await resumeFundedVpsServers(organizationId);
  return moved.count;
}

/** What the organization's servers cost: this month so far (refunds taken off) and a month of all of them. */
export async function vpsSpendSummary(organizationId: string) {
  const period = new Date().toISOString().slice(0, 7);
  const [servers, month] = await Promise.all([
    prisma.vpsInstance.findMany({
      where: { organizationId, deletedAt: null },
      select: {
        status: true,
        priceMonthlyCents: true,
        backupsEnabled: true,
        ips: { where: { isPrimary: false, ...heldIp }, select: { priceMonthlyCents: true } },
      },
    }),
    prisma.$queryRaw<Array<{ total: bigint | null }>>`
      SELECT sum(-"amountNano")::bigint AS total FROM "CreditTransaction"
      WHERE "organizationId" = ${organizationId}::uuid AND type IN ('USAGE', 'REFUND') AND metadata->>'product' = 'vps'
        AND "createdAt" >= date_trunc('month', now())`,
  ]);
  const billable = servers.filter((s) => BILLABLE.includes(s.status));
  return {
    period,
    servers: servers.length,
    monthToDateNano: month[0]?.total ?? 0n,
    monthlyRunRateCents: billable.reduce(
      (s, x) => s + effectiveMonthlyCents(x) + x.ips.reduce((n, i) => n + (i.priceMonthlyCents ?? 0), 0),
      0,
    ),
  };
}

/** What one server was charged this calendar month (UTC), refunds taken off. Read from the ledger. */
export async function serverMonthToDateNano(organizationId: string, instanceId: string): Promise<bigint> {
  const rows = await prisma.$queryRaw<Array<{ total: bigint | null }>>`
    SELECT sum(-"amountNano")::bigint AS total FROM "CreditTransaction"
    WHERE "organizationId" = ${organizationId}::uuid AND type IN ('USAGE', 'REFUND') AND metadata->>'product' = 'vps'
      AND metadata->>'instanceId' = ${instanceId} AND "createdAt" >= date_trunc('month', now())`;
  return rows[0]?.total ?? 0n;
}
