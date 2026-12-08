import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  applyVpsDiscount,
  backupDue,
  customDiskAtLeast,
  customImageProblem,
  customMinFor,
  customPriceCents,
  customSpecProblem,
  formatCustomSpec,
  formatLifecycleDate,
  isWindowsImage,
  formatMoney,
  latestBackupSlot,
  nextVpsPeriod,
  paiseToNano,
  planImageProblem,
  windowsLicenseAddonCents,
  type VpsCustomLimits,
  type VpsCustomSpec,
  type VpsPriceParts,
} from "@inrent/core";
import { prisma, type Prisma, type TransactionClient } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireOrgPermission } from "../authz";
import { getBalance } from "../billing";
import { ForbiddenError, NotFoundError, ServiceError, ValidationError } from "../errors";
import { aad, encrypt } from "../secrets";
import {
  afterVpsCharge,
  assertAgreedPrice,
  chargeVps,
  insufficientCredits,
  lockWallet,
  renewInstance,
  resizePending,
  type ResizeCharge,
} from "./billing";
import { customLicenseCents, getVpsCustomPricing, profilePlanFor } from "./customPricing";
import {
  ConflictError,
  HOSTNAME,
  loadInstance,
  nodeCapacity,
  passwordFor,
  UnavailableError,
  type ActorMeta,
  type InstanceRow,
  type NodeCapacity,
} from "./instances";
import { busyVpsJobWhere, getVpsBackupPolicy, VPS_JOB_PRIORITY } from "./lanes";
import { getVpsMaxSnapshots } from "./limits";
import { activeDiscountTerms } from "./orderPrice";
import { getIpv4MonthlyCents } from "./ipPrice";
import {
  BACKUP_SURCHARGE_PCT,
  changeCost,
  effectiveMonthlyCents,
  paidAfterChange,
  periodCost,
  shortfallCents,
} from "./pricing";
import {
  nodeStorageHealth,
  nodeStorageOf,
  STORAGE_FULL_BACKUP,
  STORAGE_FULL_BACKUP_SKIPPED,
  STORAGE_FULL_RESIZE,
  STORAGE_FULL_SNAPSHOT,
} from "./storage";
import { emitCopyEvent } from "./events";

/**
 * Day-two management of a Cloud VPS: rename, root password, firewall, snapshots, backups, resize.
 * Like the rest of the control plane, these only validate and record intent; hypervisor work is
 * queued as a VpsJob and carried out by the worker (jobs.ts).
 */

// How many snapshots a server may keep is the platform setting "vps.max_snapshots" (getVpsMaxSnapshots).
export const MAX_FIREWALL_RULES = 50;
export const BACKUPS_KEPT = 7;
/**
 * Name suffix of the failed copy recorded when a scheduled backup was skipped because the backup
 * storage was full. It never counts as the day's backup (the server is tried again later that day).
 */
export const SKIPPED_BACKUP_SUFFIX = "-skipped";

async function writable(userId: string, organizationId: string, id: string) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  return loadInstance(id, { organizationId });
}

function assertIdle(row: InstanceRow) {
  if (row.jobs.length)
    throw new ConflictError(
      "Another operation is still running on this server. Wait for it to finish.",
    );
}

function assertUsable(row: InstanceRow) {
  if (!["RUNNING", "STOPPED"].includes(row.status) || !row.driverRef) {
    throw new ConflictError(
      `This is not possible while the server is ${row.status.toLowerCase()}.`,
    );
  }
}

const audit = (
  organizationId: string,
  userId: string,
  action: string,
  targetId: string,
  meta: ActorMeta,
  metadata?: Prisma.InputJsonValue,
  tx?: Prisma.TransactionClient,
) =>
  recordAudit(
    {
      organizationId,
      actorType: "USER",
      actorId: userId,
      action,
      targetType: "vps_instance",
      targetId,
      metadata,
      ...meta,
    },
    tx,
  );

// ── Rename ───────────────────────────────────────────────────────────────────

/** Changes the name shown in the console. The hostname inside the server is not changed. */
export async function renameInstance(
  userId: string,
  organizationId: string,
  id: string,
  name: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  const next = name.trim().toLowerCase();
  if (!HOSTNAME.test(next))
    throw new ValidationError(
      "Use lowercase letters, digits and hyphens (1–63 characters), starting and ending with a letter or digit.",
    );
  if (next === row.name) return;
  const dup = await prisma.vpsInstance.findFirst({
    where: { organizationId, name: next, deletedAt: null, id: { not: row.id } },
    select: { id: true },
  });
  if (dup) throw new ConflictError(`You already have a server called "${next}".`);
  await prisma.vpsInstance.update({ where: { id: row.id }, data: { name: next } });
  await audit(organizationId, userId, "vps.renamed", row.id, meta, { from: row.name, to: next });
}

// ── Root password ────────────────────────────────────────────────────────────

/**
 * Sets a new root password inside the running server, without reinstalling. The worker changes it
 * through the QEMU guest agent (the image must run it). The password is returned once, here; it
 * travels to the worker encrypted for this server and is wiped from the job when the job ends.
 */
export async function resetRootPassword(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  assertIdle(row);
  if (row.status !== "RUNNING" || !row.driverRef)
    throw new ConflictError(
      row.status === "STOPPED"
        ? "Power the server on first: the password is changed inside the running system."
        : `The password cannot be reset while the server is ${row.status.toLowerCase()}.`,
    );
  // A blank server's OS was installed by the customer: INRENT does not know its users. In rescue
  // or ISO boot, the guest agent (if any) belongs to the live system, not the server's own.
  if (!row.image)
    throw new ConflictError(
      "You installed this server's operating system yourself, so INRENT does not know its users. Change the password inside the server, or use rescue mode if you are locked out.",
    );
  if (row.bootMode !== "DISK")
    throw new ConflictError(
      row.bootMode === "RESCUE"
        ? "The server is in rescue mode. Exit rescue mode first: the password is changed inside the server's own system."
        : "The server is booted from an ISO. Eject it and boot from the disk first: the password is changed inside the server's own system.",
    );
  // cloud-init (Linux) or Cloudbase-Init (Windows) sets the password during the first boot and
  // would overwrite a reset made before it finished.
  if (row.guestSetupStartedAt)
    throw new ConflictError(
      isWindowsImage(row.image)
        ? "Windows is still finishing its first-boot setup (about 5–10 minutes). Reset the password once the server shows as ready."
        : "The server is still finishing its first-boot setup. Reset the password once the server shows as ready.",
    );
  // Windows: Administrator, with a password that meets Windows' complexity rule.
  const rootPassword = passwordFor(row.image);
  const job = await prisma.$transaction(async (tx) => {
    const j = await tx.vpsJob.create({
      data: {
        kind: "instance.password",
        instanceId: row.id,
        organizationId,
        payload: { rootPasswordEnc: encrypt(rootPassword, aad.vpsRootPassword(row.id)) },
      },
      select: { id: true },
    });
    await audit(organizationId, userId, "vps.password_reset", row.id, meta, undefined, tx);
    return j;
  });
  return { rootPassword, jobId: job.id };
}

/** Status of one job on a server, for a page waiting on it. Never returns the job's payload. */
export async function getInstanceJob(organizationId: string, id: string, jobId: string) {
  const row = await loadInstance(id, { organizationId });
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new NotFoundError("Job");
  const job = await prisma.vpsJob.findFirst({
    where: { id: jobId, instanceId: row.id, organizationId },
    select: { id: true, kind: true, status: true, error: true, attempts: true, maxAttempts: true },
  });
  if (!job) throw new NotFoundError("Job");
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    /** Shown while a retry is pending or after the job failed. */
    error: job.status === "DONE" ? null : job.error,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
  };
}

// ── Firewall ─────────────────────────────────────────────────────────────────

export interface FirewallRuleInput {
  protocol: "tcp" | "udp" | "icmp" | "any";
  portRange?: string;
  sourceCidr?: string;
  note?: string;
}

/**
 * The server's inbound rules, and INRENT's outbound policy the customer cannot change: outbound
 * TCP port 25 is blocked unless staff opened it for the organization (on a support request).
 */
export async function getFirewall(organizationId: string, id: string) {
  const row = await loadInstance(id, { organizationId });
  const [rules, org] = await Promise.all([
    prisma.vpsFirewallRule.findMany({
      where: { instanceId: row.id },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    }),
    prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { vpsAllowOutboundSmtp: true },
    }),
  ]);
  return {
    enabled: row.firewallEnabled,
    outboundSmtpAllowed: org.vpsAllowOutboundSmtp,
    rules: rules.map((r) => ({
      id: r.id,
      protocol: r.protocol,
      portRange: r.portRange,
      sourceCidr: r.sourceCidr,
      note: r.note,
    })),
  };
}

function validCidr(v: string): boolean {
  const [ip, bits, extra] = v.split("/");
  if (extra !== undefined || !ip || isIP(ip) !== 4) return false;
  if (bits === undefined) return true;
  return /^\d{1,2}$/.test(bits) && Number(bits) <= 32;
}

function validPorts(v: string): boolean {
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(v);
  if (!m) return false;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  return a >= 1 && b <= 65535 && a <= b;
}

/**
 * Replaces the inbound allow-list and turns the firewall on or off. With the firewall on,
 * everything inbound that no rule allows is dropped. Outbound is allowed except TCP port 25, which
 * INRENT blocks either way unless staff opened it for the organization.
 */
export async function setFirewall(
  userId: string,
  organizationId: string,
  id: string,
  input: { enabled: boolean; rules: FirewallRuleInput[] },
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  assertIdle(row);
  if (input.rules.length > MAX_FIREWALL_RULES)
    throw new ValidationError(`A server can have up to ${MAX_FIREWALL_RULES} firewall rules.`);
  const rules = input.rules.map((r, i) => {
    const protocol = r.protocol;
    if (!["tcp", "udp", "icmp", "any"].includes(protocol))
      throw new ValidationError(`Rule ${i + 1}: unknown protocol.`);
    const portRange = (r.portRange ?? "").trim();
    if ((protocol === "tcp" || protocol === "udp") && !validPorts(portRange))
      throw new ValidationError(
        `Rule ${i + 1}: enter a port (22) or a range (8000-8100) between 1 and 65535.`,
      );
    const sourceCidr = (r.sourceCidr ?? "").trim() || "0.0.0.0/0";
    if (!validCidr(sourceCidr))
      throw new ValidationError(
        `Rule ${i + 1}: the source must be an IPv4 address or range like 203.0.113.0/24.`,
      );
    return {
      protocol,
      portRange: protocol === "tcp" || protocol === "udp" ? portRange : "",
      sourceCidr,
      note: (r.note ?? "").trim().slice(0, 60),
      position: i,
    };
  });
  await prisma.$transaction(async (tx) => {
    await tx.vpsFirewallRule.deleteMany({ where: { instanceId: row.id } });
    if (rules.length)
      await tx.vpsFirewallRule.createMany({
        data: rules.map((r) => ({ ...r, instanceId: row.id })),
      });
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: { firewallEnabled: input.enabled },
    });
    if (row.driverRef)
      await tx.vpsJob.create({
        data: { kind: "firewall.apply", instanceId: row.id, organizationId },
      });
    await audit(
      organizationId,
      userId,
      "vps.firewall_updated",
      row.id,
      meta,
      { enabled: input.enabled, rules: rules.length },
      tx,
    );
  });
}

// ── Snapshots and backups ────────────────────────────────────────────────────

export async function listSnapshots(organizationId: string, id: string) {
  const row = await loadInstance(id, { organizationId });
  const snaps = await prisma.vpsSnapshot.findMany({
    where: { instanceId: row.id },
    orderBy: { createdAt: "desc" },
  });
  return snaps.map((s) => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    status: s.status,
    sizeGb: s.sizeGb,
    automatic: s.automatic,
    createdAt: s.createdAt.toISOString(),
  }));
}

export async function createSnapshot(
  userId: string,
  organizationId: string,
  id: string,
  name: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  assertUsable(row);
  assertIdle(row);
  const label =
    name.trim().slice(0, 60) ||
    `snapshot-${new Date().toISOString().slice(0, 16).replace("T", "-")}`;
  const max = await getVpsMaxSnapshots();
  if (max === 0) throw new ForbiddenError("Snapshots are not available. Use backups instead.");
  const count = await prisma.vpsSnapshot.count({
    where: { instanceId: row.id, kind: "SNAPSHOT", status: { not: "ERROR" } },
  });
  // Snapshots kept from before the cap was lowered stay; only a new one is refused.
  if (count >= max)
    throw new ForbiddenError(
      `A server can keep ${max} snapshot${max === 1 ? "" : "s"}. Delete ${count - max + 1 === 1 ? "one" : count - max + 1} first.`,
    );
  // Snapshots grow in the node's thin pool: none while it is nearly full.
  if (row.nodeId && (await nodeStorageOf(row.nodeId)).vm?.level === "CRITICAL")
    throw new UnavailableError(STORAGE_FULL_SNAPSHOT);
  return prisma.$transaction(async (tx) => {
    const snap = await tx.vpsSnapshot.create({
      data: { instanceId: row.id, kind: "SNAPSHOT", name: label },
    });
    await tx.vpsJob.create({
      data: {
        kind: "snapshot.create",
        instanceId: row.id,
        organizationId,
        payload: { snapshotId: snap.id },
        priority: VPS_JOB_PRIORITY.REQUESTED,
      },
    });
    await audit(organizationId, userId, "vps.snapshot_created", row.id, meta, { name: label }, tx);
    return { id: snap.id };
  });
}

/** Rolls the disk back to a snapshot, or restores a backup over the server. Data written since is lost. */
export async function restoreSnapshot(
  userId: string,
  organizationId: string,
  id: string,
  snapshotId: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  assertUsable(row);
  assertIdle(row);
  const snap = await prisma.vpsSnapshot.findFirst({
    where: { id: snapshotId, instanceId: row.id },
  });
  if (!snap) throw new NotFoundError(snap === null ? "Snapshot" : "Backup");
  if (snap.status !== "READY" || !snap.driverRef)
    throw new ConflictError("This copy is not ready yet.");
  await prisma.$transaction(async (tx) => {
    await tx.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "RESTORING" } });
    await tx.vpsJob.create({
      data: {
        kind: snap.kind === "BACKUP" ? "backup.restore" : "snapshot.restore",
        instanceId: row.id,
        organizationId,
        payload: { snapshotId: snap.id },
        priority: VPS_JOB_PRIORITY.REQUESTED,
        backup: snap.kind === "BACKUP",
      },
    });
    await audit(
      organizationId,
      userId,
      snap.kind === "BACKUP" ? "vps.backup_restored" : "vps.snapshot_restored",
      row.id,
      meta,
      { name: snap.name },
      tx,
    );
  });
}

export async function deleteSnapshot(
  userId: string,
  organizationId: string,
  id: string,
  snapshotId: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  const snap = await prisma.vpsSnapshot.findFirst({
    where: { id: snapshotId, instanceId: row.id },
  });
  if (!snap) throw new NotFoundError("Snapshot");
  if (snap.status === "CREATING" || snap.status === "RESTORING" || snap.status === "DELETING")
    throw new ConflictError("Wait for the current operation on this copy to finish.");
  await prisma.$transaction(async (tx) => {
    await tx.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "DELETING" } });
    await tx.vpsJob.create({
      data: {
        kind: "snapshot.delete",
        instanceId: row.id,
        organizationId,
        payload: { snapshotId: snap.id },
        priority: VPS_JOB_PRIORITY.REQUESTED,
      },
    });
    await audit(
      organizationId,
      userId,
      "vps.snapshot_deleted",
      row.id,
      meta,
      { name: snap.name, kind: snap.kind },
      tx,
    );
  });
}

/**
 * What turning backups on costs: `dueNowCents` for the part of the paid month that is left (nothing
 * when this month's backups were already paid, or the month is over), then 20% of the server price
 * with each renewal.
 */
export async function previewBackups(organizationId: string, id: string) {
  const [row, balance] = await Promise.all([loadInstance(id, { organizationId }), getBalance(organizationId)]);
  const dueNowCents = row.backupsEnabled
    ? 0
    : changeCost(row, { priceMonthlyCents: row.priceMonthlyCents, backupsEnabled: true }, new Date()).backupsCents;
  return {
    enabled: row.backupsEnabled,
    dueNowCents,
    /** The server with backups, a month (extra IPs not counted). */
    effectiveMonthlyCents: effectiveMonthlyCents({ priceMonthlyCents: row.priceMonthlyCents, backupsEnabled: true }),
    paidThrough: row.billedThrough.toISOString(),
    walletNano: balance.toString(),
    shortfallCents: dueNowCents ? shortfallCents(paiseToNano(dueNowCents), balance) : 0,
  };
}

/**
 * Turns automated daily backups on or off. Turning them on pays for the part of the paid month that
 * is left (previewBackups); turning them off refunds nothing and drops the surcharge from the next
 * renewal. It also starts a 7-day clock: the automatic backups still kept are deleted after it
 * (lifecycle.ts) unless backups are turned on again, which stops it.
 */
export async function setBackups(
  userId: string,
  organizationId: string,
  id: string,
  enabled: boolean,
  meta: ActorMeta = {},
  /** What the customer agreed to pay now. */
  maxChargeCents?: number,
) {
  const row = await writable(userId, organizationId, id);
  const result = (chargedCents: number) => ({
    effectiveMonthlyCents: effectiveMonthlyCents({ priceMonthlyCents: row.priceMonthlyCents, backupsEnabled: enabled }),
    /** What was taken from the wallet now. */
    chargedCents,
  });
  if (row.backupsEnabled === enabled) return result(0);
  const done = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${row.id}::uuid FOR UPDATE`;
    const fresh = await tx.vpsInstance.findUniqueOrThrow({ where: { id: row.id } });
    // A second click: already done, and paid once.
    if (fresh.backupsEnabled === enabled) return null;
    if (fresh.status === "DELETING" || fresh.status === "DELETED")
      throw new ConflictError("This server is being deleted.");
    // A resize changes the price backups are a share of: let it finish first.
    if (await resizePending(tx, row.id))
      throw new ConflictError("Another operation is still running on this server. Wait for it to finish.");
    const next = { priceMonthlyCents: fresh.priceMonthlyCents, backupsEnabled: enabled };
    const cents = enabled && !fresh.staffTest ? changeCost(fresh, next, new Date()).backupsCents : 0;
    assertAgreedPrice(cents, maxChargeCents);
    const paid = paidAfterChange(fresh, next);
    const charge = cents
      ? await chargeVps(tx, {
          organizationId,
          instanceId: row.id,
          cents,
          balanceNano: await lockWallet(tx, organizationId),
          description: `Cloud VPS · ${fresh.name} · backups until ${formatLifecycleDate(fresh.billedThrough)}`,
          idempotencyKey: `vps:${row.id}:backups:${randomUUID()}`,
          metadata: { kind: "backups", to: fresh.billedThrough.toISOString() },
        })
      : null;
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: {
        backupsEnabled: enabled,
        backupsDisabledAt: enabled ? null : new Date(),
        backupsPaidThrough: paid.backupsPaidThrough,
        backupsPriceCents: paid.backupsPriceCents,
      },
    });
    await audit(organizationId, userId, enabled ? "vps.backups_on" : "vps.backups_off", row.id, meta, { chargedCents: cents }, tx);
    return { cents, charge };
  });
  await afterVpsCharge(organizationId, done?.charge ?? null);
  return result(done?.cents ?? 0);
}

export async function backupNow(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
) {
  const row = await writable(userId, organizationId, id);
  assertUsable(row);
  assertIdle(row);
  if (!row.backupsEnabled)
    throw new ConflictError(
      `Turn on backups first (+${BACKUP_SURCHARGE_PCT}% of the server price).`,
    );
  const recent = await prisma.vpsSnapshot.count({
    where: {
      instanceId: row.id,
      kind: "BACKUP",
      automatic: false,
      createdAt: { gt: new Date(Date.now() - 3_600_000) },
    },
  });
  if (recent) throw new ConflictError("You can take one manual backup per hour.");
  // The node's backup storage is nearly full: existing backups are kept, no new ones are written.
  if (row.nodeId && (await nodeStorageOf(row.nodeId)).backup?.level === "CRITICAL")
    throw new UnavailableError(STORAGE_FULL_BACKUP);
  return prisma.$transaction(async (tx) => {
    const snap = await tx.vpsSnapshot.create({
      data: {
        instanceId: row.id,
        kind: "BACKUP",
        name: `manual-${new Date().toISOString().slice(0, 16).replace("T", "-")}`,
      },
    });
    await tx.vpsJob.create({
      data: {
        kind: "snapshot.create",
        instanceId: row.id,
        organizationId,
        payload: { snapshotId: snap.id },
        priority: VPS_JOB_PRIORITY.REQUESTED,
        backup: true,
      },
    });
    await audit(organizationId, userId, "vps.backup_now", row.id, meta, undefined, tx);
    return { id: snap.id };
  });
}

/** Automatic backups queued per scheduler run; the rest wait for the next run (every few minutes). */
const BACKUPS_PER_RUN = 200;
/** Servers read per page while looking for due backups. */
const BACKUP_SCAN_PAGE = 500;

/**
 * Worker (every few minutes): queue the daily backup of every server with backups on whose
 * backup minute has come round (a hash of its id spreads the servers over "vps.backup_window",
 * 01:00-05:00 IST by default) and that has no backup from that day. A server with backups just
 * turned on, or one that missed its slot (the worker was down), is backed up at the next run.
 * The jobs go in the background lane; at most "vps.backup_concurrency_per_node" run at once on a
 * node (claimVpsJob).
 */
export async function scheduleDailyBackups(
  now = new Date(),
  opts: { pageSize?: number } = {},
): Promise<number> {
  const { window } = await getVpsBackupPolicy();
  const pageSize = opts.pageSize ?? BACKUP_SCAN_PAGE;
  // Nodes whose backup storage is nearly full (storage.ts): their due backups are recorded as
  // failed with the reason instead of queued, and existing backups are never deleted to make room.
  const backupFull = new Set(
    [...(await nodeStorageHealth(prisma, undefined, now)).entries()]
      .filter(([, h]) => h.backup?.level === "CRITICAL")
      .map(([id]) => id),
  );
  let queued = 0;
  let cursor: string | undefined;
  while (queued < BACKUPS_PER_RUN) {
    const page = await prisma.vpsInstance.findMany({
      where: {
        backupsEnabled: true,
        deletedAt: null,
        status: { in: ["RUNNING", "STOPPED"] },
        driverRef: { not: null },
        jobs: { none: { status: { in: ["QUEUED", "RUNNING"] } } },
        // Keyset paging: a server queued on the previous page no longer matches the filter, so a
        // Prisma cursor (id >= cursor, skip 1) would skip the first server of this page.
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        nodeId: true,
        snapshots: {
          // A copy skipped because the backup storage was full is not the day's backup: the server
          // stays due and is tried again on every run until the storage has room.
          where: { kind: "BACKUP", NOT: { name: { endsWith: SKIPPED_BACKUP_SUFFIX } } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { createdAt: true },
        },
      },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    if (!page.length) break;
    cursor = page[page.length - 1]!.id;
    for (const inst of page) {
      if (queued >= BACKUPS_PER_RUN) break;
      if (!backupDue(inst.id, window, inst.snapshots[0]?.createdAt ?? null, now)) continue;
      if (inst.nodeId && backupFull.has(inst.nodeId)) {
        // Recorded once per daily slot like a backup that failed: the customer sees a failed copy
        // (and gets backup.failed once), staff see the job with its reason. The server stays due,
        // so the backup still runs later in the day if the storage gets room again.
        const slot = latestBackupSlot(inst.id, window, now);
        const recorded = await prisma.vpsSnapshot.count({
          where: {
            instanceId: inst.id,
            kind: "BACKUP",
            name: { endsWith: SKIPPED_BACKUP_SUFFIX },
            createdAt: { gte: slot },
          },
        });
        if (recorded) continue;
        const snap = await prisma.$transaction(async (tx) => {
          const s = await tx.vpsSnapshot.create({
            data: {
              instanceId: inst.id,
              kind: "BACKUP",
              name: `auto-${now.toISOString().slice(0, 10)}${SKIPPED_BACKUP_SUFFIX}`,
              automatic: true,
              status: "ERROR",
            },
          });
          await tx.vpsJob.create({
            data: {
              kind: "snapshot.create",
              instanceId: inst.id,
              organizationId: inst.organizationId,
              payload: { snapshotId: s.id, auto: true, skipped: "backup_storage_full" },
              priority: VPS_JOB_PRIORITY.BACKGROUND,
              backup: true,
              status: "FAILED",
              attempts: 0,
              finishedAt: now,
              error: STORAGE_FULL_BACKUP_SKIPPED,
            },
          });
          return s;
        });
        await emitCopyEvent("backup.failed", inst.organizationId, inst.id, snap);
        continue;
      }
      await prisma.$transaction(async (tx) => {
        const snap = await tx.vpsSnapshot.create({
          data: {
            instanceId: inst.id,
            kind: "BACKUP",
            name: `auto-${now.toISOString().slice(0, 10)}`,
            automatic: true,
          },
        });
        await tx.vpsJob.create({
          data: {
            kind: "snapshot.create",
            instanceId: inst.id,
            organizationId: inst.organizationId,
            payload: { snapshotId: snap.id, auto: true },
            priority: VPS_JOB_PRIORITY.BACKGROUND,
            backup: true,
          },
        });
      });
      queued++;
    }
    if (page.length < pageSize) break;
  }
  return queued;
}

// ── Resize ───────────────────────────────────────────────────────────────────

/**
 * Why a server cannot be resized at all, or null. Staff test servers are free and are never moved
 * onto a priced plan (resizeInstance refuses them), so the console shows this instead of plans.
 * A customer's server that is free only because of a 100% discount can still be resized: its list
 * price is not 0.
 */
export function resizeUnavailableReason(row: {
  staffTest: boolean;
  priceMonthlyCents: number;
  listPriceMonthlyCents?: number | null;
}): string | null {
  if (row.staffTest || (row.listPriceMonthlyCents ?? row.priceMonthlyCents) === 0)
    return "Staff test servers cannot be resized. Create a new test server with the size you need instead.";
  return null;
}

/** What a server can be resized to: a plan (its slug, or { plan }) or a custom size. */
export type ResizeTarget = string | { plan: string; custom?: undefined } | { custom: VpsCustomSpec; plan?: undefined };

/**
 * What an `instance.resize` job carries: the size and list price the customer agreed to (`to`),
 * and the size to fall back to if the hypervisor cannot apply it (`from`). A running discount is
 * re-applied to `to.parts` when the resize is applied. `applied` is written with the price switch,
 * in one transaction: a failed job that has it is done. One that fails without it is refunded what
 * it charged (`charge`), once (`refunded`).
 */
export interface ResizePayload {
  to: {
    /** Null for a custom size. */
    planId: string | null;
    planSlug?: string | null;
    planName: string;
    /** A custom size's profile plan (transfer and disk/network limits). */
    limitsPlanId?: string | null;
    vcpu: number;
    ramMb: number;
    diskGb: number;
    bandwidthGb: number;
    /** List price (Windows licence included, before any discount). */
    priceMonthlyCents: number;
    /** The parts of the list price: a discount applies to the base only, never the licence. */
    parts?: VpsPriceParts;
  };
  from: { planId: string | null; limitsPlanId?: string | null; vcpu: number; ramMb: number; diskGb: number };
  charge?: ResizeCharge;
  applied?: boolean;
  refunded?: boolean;
}

type ResizeTo = ResizePayload["to"];

/**
 * Checks a resize target for this server and prices it (list price, before any discount): same
 * CPU type, a disk that does not shrink, and the image's minimums. A separately configured Windows
 * licence charge follows the plan, also on custom sizes (customLicenseCents).
 */
async function resolveResizeTarget(row: InstanceRow, target: ResizeTarget): Promise<ResizeTo> {
  const t = typeof target === "string" ? { plan: target } : target;
  // Like an order: the price includes the server's public IPv4, at today's price.
  const includedIpCents = (await getIpv4MonthlyCents()) ?? 0;
  if (t.plan !== undefined) {
    const plan = await prisma.vpsPlan.findFirst({ where: { slug: t.plan, active: true } });
    if (!plan || plan.priceMonthlyCents === null)
      throw new ValidationError("That plan is not available.");
    if (plan.category !== row.category)
      throw new ValidationError("Resize stays within the same CPU type (shared or dedicated).");
    if (plan.diskGb < row.diskGb)
      throw new ValidationError(`Disks cannot shrink: choose a plan with at least ${row.diskGb} GB.`);
    const unfit = planImageProblem(plan, row.image);
    if (unfit) throw new ValidationError(unfit);
    // Any separately configured Windows licence charge goes with the plan at resize time.
    const licenseCents = windowsLicenseAddonCents(plan, row.image, { staffTest: row.staffTest });
    const parts: VpsPriceParts = {
      baseMonthlyCents: plan.priceMonthlyCents + includedIpCents,
      licenseMonthlyCents: licenseCents,
    };
    const list = applyVpsDiscount(parts, null);
    return {
      planId: plan.id,
      planSlug: plan.slug,
      planName: plan.name,
      limitsPlanId: null,
      vcpu: plan.vcpu,
      ramMb: plan.ramMb,
      diskGb: plan.diskGb,
      bandwidthGb: plan.bandwidthGb,
      priceMonthlyCents: list.listMonthlyCents,
      parts,
    };
  }
  const spec = t.custom;
  const pricing = await getVpsCustomPricing();
  if (!pricing.enabled) throw new UnavailableError("Custom sizes are not on sale right now. Choose a plan instead.");
  if (row.category !== "SHARED")
    throw new ValidationError("Custom sizes are shared-CPU only: dedicated servers resize between dedicated plans.");
  const problem = customSpecProblem(spec, pricing.limits);
  if (problem) throw new ValidationError(problem);
  if (spec.diskGb < row.diskGb)
    throw new ValidationError(
      `Disks cannot shrink: choose at least ${customDiskAtLeast(row.diskGb, pricing.limits) ?? row.diskGb} GB.`,
    );
  const ramMb = spec.ramGb * 1024;
  if (row.planId === null && spec.vcpu === row.vcpu && ramMb === row.ramMb && spec.diskGb === row.diskGb)
    throw new ValidationError("That is the server's current size.");
  const unfit = customImageProblem(spec, row.image);
  if (unfit) throw new ValidationError(unfit);
  const listCents = customPriceCents(pricing, spec);
  const profile = await profilePlanFor(listCents);
  if (!profile) throw new UnavailableError("Custom sizes cannot be ordered right now. Choose a plan instead.");
  const parts: VpsPriceParts = {
    baseMonthlyCents: listCents + includedIpCents,
    licenseMonthlyCents: await customLicenseCents(row.image, spec.vcpu),
  };
  return {
    planId: null,
    planSlug: null,
    planName: `Custom (${formatCustomSpec(spec)})`,
    limitsPlanId: profile.id,
    vcpu: spec.vcpu,
    ramMb,
    diskGb: spec.diskGb,
    bandwidthGb: profile.bandwidthGb,
    priceMonthlyCents: applyVpsDiscount(parts, null).listMonthlyCents,
    parts,
  };
}

/** Whether the server's machine has room for the new size (the server's own size counts as free). */
function resizeFits(cap: NodeCapacity, row: InstanceRow, to: { vcpu: number; ramMb: number; diskGb: number }) {
  const dedicated = row.category === "DEDICATED";
  const extraUnits = (to.vcpu - row.vcpu) * (dedicated ? cap.cpuOvercommit : 1);
  return (
    cap.cpu.used + extraUnits <= cap.cpu.total &&
    cap.ramMb.used + (to.ramMb - row.ramMb) <= cap.ramMb.total &&
    cap.diskGb.used + (to.diskGb - row.diskGb) <= cap.diskGb.total
  );
}

/** The price after a resize, with the discount the server keeps (none when its coupon does not fit the new size). */
async function resizedPrice(
  db: TransactionClient,
  row: Parameters<typeof activeDiscountTerms>[1],
  to: ResizeTo,
) {
  const parts = to.parts ?? { baseMonthlyCents: to.priceMonthlyCents, licenseMonthlyCents: 0 };
  const terms = await activeDiscountTerms(db, row, { planSlug: to.planSlug ?? null });
  return { terms, price: applyVpsDiscount(parts, terms) };
}

/**
 * A resize's price for this server: the list price, the discount it keeps while that runs (none
 * when its coupon is not valid for the new size: the discount then ends with the resize), what is
 * due now for the rest of the paid month, and what the next renewal costs.
 */
async function resizePrice(row: InstanceRow, to: ResizeTo, balance: bigint) {
  const { terms, price } = await resizedPrice(prisma, row, to);
  // A resize keeps backups as they are: the surcharge follows the new price.
  const next = { priceMonthlyCents: price.monthlyCents, backupsEnabled: row.backupsEnabled };
  const dueNowCents = changeCost(row, next, new Date()).totalCents;
  const renewal = nextVpsPeriod(row.billingAnchorAt, row.billedThrough);
  return {
    /** Before any discount (public IPv4 and Windows licence included), without the backup surcharge. */
    listMonthlyCents: price.listMonthlyCents,
    /** The server's price after resizing (discount applied), without the backup surcharge. */
    priceMonthlyCents: price.monthlyCents,
    /** What the server costs a month after resizing (backups included when on, extra IPs not). */
    effectiveMonthlyCents: effectiveMonthlyCents(next),
    /** Charged when resizing: the difference for the part of the paid month that is left (0 when going down). */
    dueNowCents,
    /** Paise to add to the wallet before resizing (0 = covered). */
    shortfallCents: dueNowCents ? shortfallCents(paiseToNano(dueNowCents), balance) : 0,
    /** What the next renewal costs after the resize, backups and extra IPs included, and when it is. */
    renewalCents: periodCost(
      {
        ...row,
        priceMonthlyCents: price.monthlyCents,
        listPriceMonthlyCents: price.listMonthlyCents,
        discountEndsAt: terms ? row.discountEndsAt : null,
      },
      renewal,
    ).totalCents,
    renewsAt: renewal.start.toISOString(),
    /** Monthly saving from the server's running discount (0 = none). */
    discountCents: terms ? price.discountCents : 0,
    /** When that discount ends (null = no discount, or it runs for the server's life). */
    discountEndsAt: terms ? (row.discountEndsAt?.toISOString() ?? null) : null,
    /** The server's running discount does not apply to this size: it ends with the resize. */
    discountLost: !terms && row.discountCents !== null,
  };
}

/**
 * Plans this server can move to: priced, active, same CPU type, and no smaller disk (disks only
 * grow). None for a server that cannot be resized at all (resizeUnavailableReason). Prices keep a
 * running discount (customResizeOptions describes custom sizes).
 */
export async function resizeOptions(organizationId: string, id: string) {
  const row = await loadInstance(id, { organizationId });
  if (resizeUnavailableReason(row)) return [];
  const plans = await prisma.vpsPlan.findMany({
    where: {
      active: true,
      priceMonthlyCents: { not: null },
      diskGb: { gte: row.diskGb },
      category: row.category,
    },
    orderBy: [{ sortOrder: "asc" }, { vcpu: "asc" }],
  });
  const usable = plans
    .filter((p) => p.slug !== row.plan?.slug)
    // The image's minimums (Windows Server: 40 GB, 2 GB of memory).
    .filter((p) => !planImageProblem(p, row.image));
  const balance = await getBalance(organizationId);
  return Promise.all(
    usable.map(async (p) => {
      const to = await resolveResizeTarget(row, p.slug);
      return {
        slug: p.slug,
        name: p.name,
        vcpu: p.vcpu,
        ramMb: p.ramMb,
        diskGb: p.diskGb,
        bandwidthGb: p.bandwidthGb,
        ...(await resizePrice(row, to, balance)),
      };
    }),
  );
}

export interface CustomResizeOption {
  limits: VpsCustomLimits;
  /** The smallest size allowed for this server (its disk cannot shrink). */
  min: VpsCustomSpec;
  /** Why this server cannot move to a custom size (null = it can). */
  unavailable: string | null;
}

/**
 * Custom sizes this server can move to: null while custom sizes are not on sale or the server
 * cannot be resized at all; otherwise the limits, the smallest allowed size, and a reason when this
 * server cannot use them (dedicated CPU, or no custom size big enough for its disk and image).
 */
export async function customResizeOptions(organizationId: string, id: string): Promise<CustomResizeOption | null> {
  const row = await loadInstance(id, { organizationId });
  if (resizeUnavailableReason(row)) return null;
  const pricing = await getVpsCustomPricing();
  if (!pricing.enabled) return null;
  const l = pricing.limits;
  const min = customMinFor(row.image, l, row.diskGb);
  return {
    limits: { ...l },
    min: min ?? { vcpu: l.vcpuMin, ramGb: l.ramGbMin, diskGb: l.diskGbMax },
    unavailable:
      // A custom size takes its limits from a shared plan on sale (resolveResizeTarget).
      (await profilePlanFor(null)) === null
        ? "Custom sizes cannot be ordered right now."
        : row.category !== "SHARED"
        ? "Custom sizes are shared-CPU only."
        : customDiskAtLeast(row.diskGb, l) === null
          ? `This server's disk (${row.diskGb} GB) is bigger than the largest custom size.`
          : min === null
            ? `No custom size is big enough for ${row.image?.name ?? "this server"}.`
            : null,
  };
}

/**
 * The price of resizing this server to a plan or custom size (the console's live preview): list
 * price, the price with its running discount, the total with backups, what is due now, and whether
 * its machine has room now. Throws what resizeInstance would refuse.
 */
export async function previewVpsResizePrice(organizationId: string, id: string, target: ResizeTarget) {
  const row = await loadInstance(id, { organizationId });
  const unavailable = resizeUnavailableReason(row);
  if (unavailable) throw new ForbiddenError(unavailable);
  const to = await resolveResizeTarget(row, target);
  const cap = row.nodeId ? (await nodeCapacity()).find((n) => n.id === row.nodeId) : undefined;
  return {
    name: to.planName,
    custom: to.planId === null,
    vcpu: to.vcpu,
    ramMb: to.ramMb,
    diskGb: to.diskGb,
    bandwidthGb: to.bandwidthGb,
    ...(await resizePrice(row, to, await getBalance(organizationId))),
    /** The server's machine has room for the new size now. */
    fits: Boolean(cap && resizeFits(cap, row, to) && !(cap.vmStorageCritical && to.diskGb > row.diskGb)),
  };
}

/**
 * Moves a powered-off server to another plan or a custom size. CPU and memory change; the disk
 * grows (never shrinks). The new size is reserved on the machine now, and a dearer one pays the
 * difference for the rest of the paid month now; the plan and price change only when the worker has
 * applied it (jobs.ts). A cheaper size refunds nothing: its price counts from the next renewal. A
 * running discount carries over to the new price. If the resize fails, the reservation is released,
 * what it charged is refunded and nothing about the server's price changes.
 */
export async function resizeInstance(
  userId: string,
  organizationId: string,
  id: string,
  target: ResizeTarget,
  meta: ActorMeta = {},
  /** What the customer agreed to pay now. */
  maxChargeCents?: number,
) {
  const row = await writable(userId, organizationId, id);
  assertIdle(row);
  if (row.status !== "STOPPED")
    throw new ConflictError(
      "Shut the server down before resizing it. It stays off afterwards; power it on when you are ready.",
    );
  const unavailable = resizeUnavailableReason(row);
  if (unavailable) throw new ForbiddenError(unavailable);
  const to = await resolveResizeTarget(row, target);
  if (!row.nodeId) throw new UnavailableError("The server is not assigned to a machine.");
  // A renewal that is due is paid first: the difference below is for a paid month.
  if (row.billedThrough <= new Date()) await renewInstance(row.id);

  const payload: ResizePayload = {
    to,
    from: {
      planId: row.planId,
      limitsPlanId: row.limitsPlanId,
      vcpu: row.vcpu,
      ramMb: row.ramMb,
      diskGb: row.diskGb,
    },
  };

  // Check and reserve in ONE transaction, with the node and the server locked: a concurrent order
  // cannot take the headroom, and a second resize cannot slip in behind this one.
  const charge = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsNode" WHERE id = ${row.nodeId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${row.id}::uuid FOR UPDATE`;
    const busy = await tx.vpsJob.count({
      where: { AND: [{ instanceId: row.id }, busyVpsJobWhere] },
    });
    if (busy)
      throw new ConflictError(
        "Another operation is still running on this server. Wait for it to finish.",
      );
    const cap = (await nodeCapacity(tx)).find((n) => n.id === row.nodeId);
    if (!cap) throw new UnavailableError("The server's machine is unavailable.");
    // The node's disk storage is nearly full: CPU and memory may still change, the disk may not grow.
    if (cap.vmStorageCritical && to.diskGb > row.diskGb)
      throw new UnavailableError(STORAGE_FULL_RESIZE);
    if (!resizeFits(cap, row, to)) {
      throw new UnavailableError(
        "The machine this server runs on has no room for that size right now. Try a smaller step, or contact support.",
      );
    }
    // Everything about money from the locked row: the period and prices may have changed since the
    // page was loaded.
    const fresh = await tx.vpsInstance.findUniqueOrThrow({ where: { id: row.id } });
    if (fresh.status !== "STOPPED") throw new ConflictError("The server changed meanwhile. Try again.");
    const now = new Date();
    if (fresh.billedThrough <= now)
      throw new ServiceError(
        "insufficient_credits",
        "This server's renewal has not been paid yet. Add credits to renew it, then resize it.",
        402,
      );
    const { price } = await resizedPrice(tx, fresh, to);
    const next = { priceMonthlyCents: price.monthlyCents, backupsEnabled: fresh.backupsEnabled };
    const cents = changeCost(fresh, next, now).totalCents;
    assertAgreedPrice(cents, maxChargeCents);
    payload.charge = {
      cents,
      periodEnd: fresh.billedThrough.toISOString(),
      before: {
        periodPriceCents: fresh.periodPriceCents,
        backupsPaidThrough: fresh.backupsPaidThrough?.toISOString() ?? null,
        backupsPriceCents: fresh.backupsPriceCents,
      },
    };
    // Reserve the resources (capacity counts the server row); the price stays as it is for now, but
    // the period counts as paid at the new one (a failed resize puts that back with its refund).
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: {
        vcpu: to.vcpu,
        ramMb: to.ramMb,
        diskGb: to.diskGb,
        lastError: null,
        ...paidAfterChange(fresh, next),
      },
    });
    const job = await tx.vpsJob.create({
      data: {
        kind: "instance.resize",
        instanceId: row.id,
        organizationId,
        payload: payload as unknown as Prisma.InputJsonValue,
      },
    });
    const balanceNano = cents ? await lockWallet(tx, organizationId) : 0n;
    const costNano = paiseToNano(cents);
    if (balanceNano < costNano)
      throw insufficientCredits(
        `Resizing to ${to.planName} costs ${formatMoney(costNano)} now, for the rest of the paid month.`,
        costNano,
        balanceNano,
      );
    const charged = await chargeVps(tx, {
      organizationId,
      instanceId: row.id,
      cents,
      balanceNano,
      description: `Cloud VPS · ${fresh.name} · resize to ${to.planName} until ${formatLifecycleDate(fresh.billedThrough)}`,
      idempotencyKey: `vps:${row.id}:resize:${job.id}`,
      metadata: { kind: "resize", jobId: job.id, to: fresh.billedThrough.toISOString() },
    });
    await audit(
      organizationId,
      userId,
      "vps.resized",
      row.id,
      meta,
      {
        from: row.plan?.slug ?? null,
        to: to.planSlug ?? "custom",
        ...(to.planId === null ? { custom: { vcpu: to.vcpu, ramMb: to.ramMb, diskGb: to.diskGb } } : {}),
        listPriceMonthlyCents: to.priceMonthlyCents,
        chargedCents: cents,
      },
      tx,
    );
    return charged;
  });
  await afterVpsCharge(organizationId, charge);
}
