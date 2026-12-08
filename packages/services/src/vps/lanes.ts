import {
  formatBackupWindow,
  parseBackupConcurrency,
  parseBackupWindow,
  VPS_BACKUP_CONCURRENCY_SETTING,
  VPS_BACKUP_WINDOW_SETTING,
  VPS_MAX_BACKUP_CONCURRENCY,
  VPS_MIN_BACKUP_CONCURRENCY,
  type BackupWindow,
} from "@inrent/core";
import { prisma, type Prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";

/**
 * Lanes of the Cloud VPS job queue. All VpsJobs share one table and one worker loop; among the
 * jobs that are due, the worker takes the highest priority first (then the oldest runAt), so a
 * customer's "create server" or "reboot" never waits behind a night of backups:
 *
 *   INTERACTIVE (100)  provision, power, reinstall, resize, password, firewall, suspend/resume,
 *                      delete — the database default, so a new kind of job starts here
 *   REQUESTED    (50)  snapshot and backup work a customer asked for (take, restore, delete)
 *   BACKGROUND   (10)  automatic daily backups, network-policy rollouts, lifecycle clean-up
 *
 * Jobs that write or read a backup archive (`backup: true`) are also capped per node: at most
 * "vps.backup_concurrency_per_node" (default 1) run at once on one node, so backups cannot take
 * every worker slot or saturate one node's disks.
 */
export const VPS_JOB_PRIORITY = {
  INTERACTIVE: 100,
  REQUESTED: 50,
  BACKGROUND: 10,
} as const;

/**
 * The jobs that make a server "busy": a customer or staff action is refused while one exists, and
 * the server page shows it as working. That is every RUNNING job, and every QUEUED job except
 * background work (an automatic backup waiting behind the per-node cap, a policy push), which a
 * later action overtakes in claimVpsJob. A queued network.apply does not count either: it may wait
 * minutes for a server's guest agent, and no action depends on it. A queued lifecycle delete is
 * never overtaken, so it still counts. Spread it inside an AND (or next to other fields) so its OR
 * stays whole.
 */
export const busyVpsJobWhere = {
  OR: [
    { status: "RUNNING" },
    {
      status: "QUEUED",
      OR: [
        { priority: { gt: VPS_JOB_PRIORITY.BACKGROUND }, kind: { not: "network.apply" } },
        { kind: "instance.delete" },
      ],
    },
  ],
} satisfies Prisma.VpsJobWhereInput;

/** The lane a priority belongs to, for display. */
export function vpsJobLane(priority: number): "interactive" | "requested" | "background" {
  if (priority >= VPS_JOB_PRIORITY.INTERACTIVE) return "interactive";
  if (priority >= VPS_JOB_PRIORITY.REQUESTED) return "requested";
  return "background";
}

export interface VpsBackupPolicy {
  /** Daily window for automatic backups, in minutes after midnight IST. */
  window: BackupWindow;
  /** Backup jobs that may run at the same time on one node. */
  concurrencyPerNode: number;
}

const TTL_MS = 60_000;
let cached: { at: number; policy: VpsBackupPolicy } | null = null;

/** The backup window and per-node cap ("vps.backup_window", "vps.backup_concurrency_per_node"), cached for a minute. */
export async function getVpsBackupPolicy(): Promise<VpsBackupPolicy> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.policy;
  const rows = await prisma.platformSetting.findMany({
    where: { key: { in: [VPS_BACKUP_WINDOW_SETTING, VPS_BACKUP_CONCURRENCY_SETTING] } },
  });
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  const policy = {
    window: parseBackupWindow(value(VPS_BACKUP_WINDOW_SETTING)),
    concurrencyPerNode: parseBackupConcurrency(value(VPS_BACKUP_CONCURRENCY_SETTING)),
  };
  cached = { at: Date.now(), policy };
  return policy;
}

export function invalidateBackupPolicyCache(): void {
  cached = null;
}

/** Staff: change the backup window ("HH:MM-HH:MM" IST) and the per-node cap. */
export async function setVpsBackupPolicy(
  adminUserId: string,
  input: { window: string; concurrencyPerNode: number },
): Promise<{ window: string; concurrencyPerNode: number }> {
  await requireAdminPermission(adminUserId, "compute:write");
  const text = input.window.replace(/\s+/g, "").replace(/[–—]/g, "-");
  const window = parseBackupWindow(text);
  // parseBackupWindow falls back to the default on bad input; staff get told instead.
  if (formatBackupWindow(window) !== text)
    throw new ValidationError(
      "Backup window: enter a start and end time in 24-hour IST, like 01:00-05:00 (start and end must differ).",
    );
  const n = input.concurrencyPerNode;
  if (!Number.isInteger(n) || n < VPS_MIN_BACKUP_CONCURRENCY || n > VPS_MAX_BACKUP_CONCURRENCY)
    throw new ValidationError(
      `Backups at once per node: enter a whole number from ${VPS_MIN_BACKUP_CONCURRENCY} to ${VPS_MAX_BACKUP_CONCURRENCY}.`,
    );
  invalidateBackupPolicyCache();
  const before = await getVpsBackupPolicy();
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of [
      [VPS_BACKUP_WINDOW_SETTING, text],
      [VPS_BACKUP_CONCURRENCY_SETTING, String(n)],
    ] as const)
      await tx.platformSetting.upsert({
        where: { key },
        create: { key, value, updatedById: adminUserId },
        update: { value, updatedById: adminUserId },
      });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.vps_backup_policy_updated",
        targetType: "platform_setting",
        targetId: "vps.backup_policy",
        metadata: {
          from: { window: formatBackupWindow(before.window), concurrencyPerNode: before.concurrencyPerNode },
          to: { window: text, concurrencyPerNode: n },
        },
      },
      tx,
    );
  });
  invalidateBackupPolicyCache();
  return { window: text, concurrencyPerNode: n };
}
