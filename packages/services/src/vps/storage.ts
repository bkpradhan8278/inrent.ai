import {
  VPS_STORAGE_CRITICAL_PCT,
  VPS_STORAGE_LEVELS,
  VPS_STORAGE_METRIC_MAX_AGE_MS,
  VPS_STORAGE_WARNING_PCT,
  vpsStorageLevel,
  vpsStoragePct,
  type VpsStorageKind,
  type VpsStorageLevel,
  vpsStorageReportedLevel,
} from "@inrent/core";
import { prisma, type TransactionClient } from "@inrent/db";
import { adminUrl } from "../dashboardUrl";
import { isPlaceholderEmail, sendTemplateEmail } from "../email";
import { getRedis } from "../redis";

/**
 * Storage protection for Cloud VPS nodes. Every minute collectVpsMetrics (jobs.ts) records how full
 * each node's VM disk storage and backup storage are (VpsNodeMetric). From the latest reading, if it
 * is at most VPS_STORAGE_METRIC_MAX_AGE_MS old, each storage has a level (@inrent/core vpsStorage):
 *
 * - VM disk storage CRITICAL: no new servers are placed on the node (instances.ts fits), disks do
 *   not grow (manage.ts resizeInstance) and no new snapshots are taken (createSnapshot, and the
 *   snapshot.create job).
 * - Backup storage CRITICAL: manual backups are refused (backupNow), scheduled ones are recorded as
 *   failed instead of queued (scheduleDailyBackups), and queued ones fail without running.
 * - Nothing is ever deleted to make room.
 *
 * Staff see the levels on the admin dashboard and the node card, and are emailed when a level
 * changes (notifyVpsStorageAlerts, run by the worker every few minutes).
 */

export interface VpsStorageReading {
  usedGb: number;
  totalGb: number;
  /** Used share, one decimal. */
  pct: number;
  level: VpsStorageLevel;
}

export interface VpsNodeStorage {
  /** When the reading was taken; null when the node has no recent metric. */
  measuredAt: Date | null;
  vm: VpsStorageReading | null;
  backup: VpsStorageReading | null;
}

const NO_READING: VpsNodeStorage = { measuredAt: null, vm: null, backup: null };

function reading(usedGb: number | null, totalGb: number | null): VpsStorageReading | null {
  const level = vpsStorageLevel(usedGb, totalGb);
  const pct = vpsStoragePct(usedGb, totalGb);
  if (level === null || pct === null) return null;
  return { usedGb: usedGb!, totalGb: totalGb!, pct, level };
}

/**
 * The latest reading of each node's storages. A node whose newest metric is older than
 * VPS_STORAGE_METRIC_MAX_AGE_MS (offline, in maintenance, or the worker is down) has no reading:
 * nothing is refused because of it, and its level is unknown.
 */
export async function nodeStorageHealth(
  db: TransactionClient = prisma,
  nodes?: Array<{ id: string; diskGb: number }>,
  now: Date = new Date(),
): Promise<Map<string, VpsNodeStorage>> {
  const list = nodes ?? (await db.vpsNode.findMany({ select: { id: true, diskGb: true } }));
  const out = new Map<string, VpsNodeStorage>();
  if (!list.length) return out;
  const metrics = await db.vpsNodeMetric.findMany({
    where: {
      nodeId: { in: list.map((n) => n.id) },
      ts: { gte: new Date(now.getTime() - VPS_STORAGE_METRIC_MAX_AGE_MS) },
    },
    orderBy: [{ nodeId: "asc" }, { ts: "desc" }],
    distinct: ["nodeId"],
    select: {
      nodeId: true,
      ts: true,
      diskUsedGb: true,
      diskTotalGb: true,
      backupUsedGb: true,
      backupTotalGb: true,
    },
  });
  for (const n of list) {
    const m = metrics.find((x) => x.nodeId === n.id);
    out.set(
      n.id,
      m
        ? {
            measuredAt: m.ts,
            // Rows from before the total was recorded: the node's own size (read by Test).
            vm: reading(m.diskUsedGb, m.diskTotalGb ?? n.diskGb),
            backup: reading(m.backupUsedGb, m.backupTotalGb),
          }
        : NO_READING,
    );
  }
  return out;
}

/** The storage levels of one node (see nodeStorageHealth). */
export async function nodeStorageOf(
  nodeId: string,
  db: TransactionClient = prisma,
): Promise<VpsNodeStorage> {
  const node = await db.vpsNode.findUnique({
    where: { id: nodeId },
    select: { id: true, diskGb: true },
  });
  if (!node) return NO_READING;
  return (await nodeStorageHealth(db, [node])).get(nodeId) ?? NO_READING;
}

// Customer-facing messages: they say what is unavailable, never why inside INRENT.
export const STORAGE_FULL_PLACEMENT =
  "This location is temporarily out of capacity. Try another region or a later time, or contact support.";
export const STORAGE_FULL_RESIZE =
  "The disk of this server cannot grow right now. Choose a size with the same disk, or try again later.";
export const STORAGE_FULL_SNAPSHOT = "Snapshots are unavailable right now. Try again later.";
export const STORAGE_FULL_BACKUP =
  "Backups are unavailable right now. Your existing backups are kept. Try again later.";
/** Recorded on a scheduled backup that was skipped (job error and the customer's failed copy). */
export const STORAGE_FULL_BACKUP_SKIPPED =
  "Skipped: backups are unavailable right now. Existing backups are kept; the next daily backup runs as usual.";

// ── Alerts ───────────────────────────────────────────────────────────────────

export interface VpsStorageAlert {
  kind: "vm_storage" | "backup_storage";
  severity: "warning" | "critical";
  /** "node · storage", for the dashboard list. */
  subject: string;
  message: string;
  nodeId: string;
  nodeName: string;
  storageId: string;
  level: VpsStorageLevel;
  usedGb: number;
  totalGb: number;
  pct: number;
}

const STORAGE_NAME: Record<VpsStorageKind, string> = {
  vm: "VM disk storage",
  backup: "Backup storage",
};

function storageIdOf(
  node: { driver: string; driverConfig: unknown },
  kind: VpsStorageKind,
): string {
  const cfg = (node.driverConfig ?? {}) as Record<string, unknown>;
  if (node.driver !== "PROXMOX") return kind === "vm" ? "simulated" : "simulated-backups";
  const storage = String(cfg.storage ?? "");
  return kind === "vm" ? storage || "unset" : String(cfg.backupStorage ?? "") || storage || "unset";
}

/** What INRENT does at a level, in one sentence for staff. */
function effectOf(kind: VpsStorageKind, level: VpsStorageLevel): string {
  if (level === "OK") return "Nothing is held back.";
  if (level === "WARNING")
    return kind === "vm"
      ? `Nothing is refused yet. At ${VPS_STORAGE_CRITICAL_PCT}% INRENT stops placing new servers on this node, growing disks and taking snapshots.`
      : `Nothing is refused yet. At ${VPS_STORAGE_CRITICAL_PCT}% INRENT stops manual and scheduled backups on this node.`;
  return kind === "vm"
    ? `INRENT has stopped placing new servers on this node, growing disks and taking new snapshots until it is below ${VPS_STORAGE_CRITICAL_PCT}%. Running servers are not touched and nothing is deleted.`
    : `INRENT has stopped manual and scheduled backups on this node (scheduled ones are recorded as failed) until it is below ${VPS_STORAGE_CRITICAL_PCT}%. Existing backups are kept.`;
}

/** What staff should do about a level. */
function adviceOf(kind: VpsStorageKind, level: VpsStorageLevel): string {
  if (level === "OK") return "Nothing to do.";
  return kind === "vm"
    ? "Free space in the pool (old templates, customer snapshots), move servers to another node, or add disk; turn off Accepting on the node if it keeps growing. A full thin pool stops every server on it."
    : "Free space on the backup storage or add disk, or point the node at a larger backup storage (Admin → Cloud VPS → Nodes). Check backups resume once it is below the limit.";
}

/** Current WARNING and CRITICAL storages of every node, for the admin dashboard and node cards. */
export async function computeVpsStorageAlerts(now: Date = new Date()): Promise<VpsStorageAlert[]> {
  const nodes = await prisma.vpsNode.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true, driver: true, driverConfig: true, diskGb: true },
  });
  const health = await nodeStorageHealth(prisma, nodes, now);
  const alerts: VpsStorageAlert[] = [];
  for (const n of nodes) {
    const h = health.get(n.id);
    for (const kind of ["vm", "backup"] as const) {
      const r = h?.[kind];
      if (!r || r.level === "OK") continue;
      const storageId = storageIdOf(n, kind);
      alerts.push({
        kind: kind === "vm" ? "vm_storage" : "backup_storage",
        severity: r.level === "CRITICAL" ? "critical" : "warning",
        subject: `${n.name} · ${storageId}`,
        message: `${STORAGE_NAME[kind]} is ${r.pct}% full (${r.usedGb} of ${r.totalGb} GB). ${effectOf(kind, r.level)}`,
        nodeId: n.id,
        nodeName: n.name,
        storageId,
        level: r.level,
        usedGb: r.usedGb,
        totalGb: r.totalGb,
        pct: r.pct,
      });
    }
  }
  return alerts.sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1,
  );
}

/** Redis key holding the last level staff were told about, per node and storage. */
export const storageLevelKey = (nodeId: string, kind: VpsStorageKind) =>
  `inrent:vps:storage-level:${nodeId}:${kind}`;
const LEVEL_TTL_SECONDS = 30 * 86_400;

export interface VpsStorageLevelChange {
  nodeId: string;
  nodeName: string;
  storage: VpsStorageKind;
  storageId: string;
  from: VpsStorageLevel;
  to: VpsStorageLevel;
  usedGb: number;
  totalGb: number;
  pct: number;
  /** Staff emails sent for this change. */
  emailed: number;
}

/** Active staff who receive Cloud VPS alerts: SUPER_ADMIN and ADMIN with a verified, real address. */
export async function vpsStaffRecipients(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      platformRole: { in: ["SUPER_ADMIN", "ADMIN"] },
      deletedAt: null,
      emailVerified: true,
    },
    select: { email: true },
    orderBy: { createdAt: "asc" },
  });
  return users.map((u) => u.email).filter((e) => e && !isPlaceholderEmail(e));
}

function levelEmail(c: Omit<VpsStorageLevelChange, "emailed">) {
  const name = STORAGE_NAME[c.storage];
  const recovered = c.to === "OK";
  const worse = VPS_STORAGE_LEVELS.indexOf(c.to) > VPS_STORAGE_LEVELS.indexOf(c.from);
  const headline = recovered
    ? `${name} on ${c.nodeName} is back to OK`
    : `${name} on ${c.nodeName} is ${c.to}`;
  return {
    subject: `[INRENT ${recovered ? "OK" : c.to}] ${headline}: ${c.pct}% full`,
    title: headline,
    intro: `${name} ${c.storageId} on node ${c.nodeName} is ${c.pct}% full (${c.usedGb} of ${c.totalGb} GB). Its level went from ${c.from} to ${c.to}.`,
    details: [
      { label: "Node", value: c.nodeName, mono: true },
      { label: "Storage", value: `${c.storageId} (${name.toLowerCase()})`, mono: true },
      { label: "Used", value: `${c.usedGb} of ${c.totalGb} GB (${c.pct}%)` },
      { label: "Level", value: `${c.to} (was ${c.from})` },
    ],
    body: [
      `What INRENT is doing: ${effectOf(c.storage, c.to)}`,
      `What to do: ${adviceOf(c.storage, c.to)}`,
      ...(worse || recovered
        ? []
        : ["The level went down but is not OK yet; INRENT keeps holding back as above."]),
    ],
    action: { label: "Open Cloud VPS nodes", url: adminUrl("/vps") },
    note: `Levels: OK below ${VPS_STORAGE_WARNING_PCT}%, WARNING from ${VPS_STORAGE_WARNING_PCT}%, CRITICAL from ${VPS_STORAGE_CRITICAL_PCT}%. You get this email when a level changes, not every minute.`,
    footer: "You receive this because you are an INRENT platform administrator.",
  };
}

/**
 * Worker (every few minutes): for each node storage with a recent reading, compares its level with
 * the last one staff were told about (Redis, per node and storage) and, when it changed, emails
 * every active SUPER_ADMIN and ADMIN. The first reading of a storage counts as a change from OK, so
 * a storage that is already WARNING or CRITICAL is reported once. A storage without a recent
 * reading keeps its last level. When no email could be sent the change is not remembered, so it
 * is retried on the next run.
 */
export async function notifyVpsStorageAlerts(
  log: (msg: string, extra?: Record<string, unknown>) => void = () => {},
  now: Date = new Date(),
): Promise<VpsStorageLevelChange[]> {
  const nodes = await prisma.vpsNode.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true, driver: true, driverConfig: true, diskGb: true },
  });
  if (!nodes.length) return [];
  const health = await nodeStorageHealth(prisma, nodes, now);
  const redis = getRedis();
  const changes: VpsStorageLevelChange[] = [];
  let recipients: string[] | null = null;
  for (const n of nodes) {
    for (const kind of ["vm", "backup"] as const) {
      const r = health.get(n.id)?.[kind];
      if (!r) continue;
      const key = storageLevelKey(n.id, kind);
      const parse = (v: string | null) =>
        (VPS_STORAGE_LEVELS as readonly string[]).includes(v ?? "") ? (v as VpsStorageLevel) : null;
      // Falling levels are reported only with some margin below the threshold (hysteresis).
      const level = vpsStorageReportedLevel(r.level, r.pct, parse(await redis.get(key)));
      // Atomic swap: with several workers, only the one that saw the old level reports the change.
      const previous = parse(await redis.getset(key, level));
      await redis.expire(key, LEVEL_TTL_SECONDS);
      if ((previous ?? "OK") === level) continue;
      const change = {
        nodeId: n.id,
        nodeName: n.name,
        storage: kind,
        storageId: storageIdOf(n, kind),
        from: previous ?? ("OK" as const),
        to: level,
        usedGb: r.usedGb,
        totalGb: r.totalGb,
        pct: r.pct,
      };
      recipients ??= await vpsStaffRecipients();
      const email = levelEmail(change);
      let emailed = 0;
      for (const to of recipients) {
        try {
          await sendTemplateEmail(to, email);
          emailed++;
        } catch (err) {
          log("vps storage alert email failed", { to, error: String(err) });
        }
      }
      if (recipients.length && !emailed) {
        // Nobody was told: forget the new level so the next run tries again.
        if (previous) await redis.set(key, previous, "EX", LEVEL_TTL_SECONDS);
        else await redis.del(key);
      }
      log(
        `vps storage ${change.to === "OK" ? "recovered" : change.to}: ${n.name} ${STORAGE_NAME[kind].toLowerCase()} ${change.storageId} ${r.pct}% (${r.usedGb}/${r.totalGb} GB), was ${change.from}`,
        {
          ...change,
          emailed,
          recipients: recipients.length,
        },
      );
      changes.push({ ...change, emailed });
    }
  }
  return changes;
}
