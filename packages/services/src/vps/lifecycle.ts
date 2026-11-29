import {
  formatLifecycleDate,
  formatMoney,
  parseSuspendedDeleteDays,
  planSuspendedServer,
  VPS_BACKUPS_KEPT_AFTER_OFF_DAYS,
  VPS_FINAL_NOTICE_MS,
  VPS_MAX_SUSPENDED_DELETE_DAYS,
  VPS_MIN_SUSPENDED_DELETE_DAYS,
  VPS_SUSPENDED_DELETE_DAYS_SETTING,
} from "@inrent/core";
import { prisma, type Prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";
import { notify } from "../notifications";
import { vpsResumeThresholdNano } from "./billing";
import { VPS_JOB_PRIORITY } from "./lanes";
import { effectivePrice, hourlyNano } from "./pricing";

/**
 * Cloud VPS lifecycle policy, run by the hourly VPS janitor.
 *
 * - A server suspended because the wallet ran out is deleted (through the normal delete job: disk,
 *   snapshots and backups go, the IP address goes to quarantine) once it has been suspended for
 *   "vps.suspended_delete_days" days (default 14; 0 turns this off). Reminders are emailed to the
 *   workspace's billing contacts 1, 3 and 7 days in, and the day before. A server is never deleted
 *   less than a day after that last reminder went out, even if the worker was down for a while.
 *   Servers held for a workspace suspension (reason "org") or by INRENT staff ("admin") are never
 *   deleted by this.
 * - When a customer turns backups off, the automatic backups still kept are deleted 7 days later
 *   unless backups are turned on again. Manual backups are kept until the customer deletes them.
 */

const TTL_MS = 60_000;
const DAY_MS = 86_400_000;

let cached: { at: number; days: number } | null = null;

/** Days after which a server suspended for billing is deleted; 0 when auto-delete is off. */
export async function getSuspendedDeleteDays(): Promise<number> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.days;
  const row = await prisma.platformSetting.findUnique({
    where: { key: VPS_SUSPENDED_DELETE_DAYS_SETTING },
  });
  const days = parseSuspendedDeleteDays(row?.value);
  cached = { at: Date.now(), days };
  return days;
}

export function invalidateLifecycleCache(): void {
  cached = null;
}

/** Staff: change how long billing-suspended servers are kept (0 = keep them until staff act). */
export async function setSuspendedDeleteDays(adminUserId: string, days: number): Promise<number> {
  await requireAdminPermission(adminUserId, "compute:write");
  if (
    !Number.isInteger(days) ||
    (days !== 0 && (days < VPS_MIN_SUSPENDED_DELETE_DAYS || days > VPS_MAX_SUSPENDED_DELETE_DAYS))
  )
    throw new ValidationError(
      `Enter a whole number of days from ${VPS_MIN_SUSPENDED_DELETE_DAYS} to ${VPS_MAX_SUSPENDED_DELETE_DAYS}, or 0 to never delete suspended servers.`,
    );
  const before = await prisma.platformSetting.findUnique({
    where: { key: VPS_SUSPENDED_DELETE_DAYS_SETTING },
  });
  await prisma.platformSetting.upsert({
    where: { key: VPS_SUSPENDED_DELETE_DAYS_SETTING },
    create: { key: VPS_SUSPENDED_DELETE_DAYS_SETTING, value: String(days), updatedById: adminUserId },
    update: { value: String(days), updatedById: adminUserId },
  });
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminUserId,
    action: "admin.vps_suspended_delete_days_updated",
    targetType: "platform_setting",
    targetId: VPS_SUSPENDED_DELETE_DAYS_SETTING,
    metadata: { from: parseSuspendedDeleteDays(before?.value), to: days },
  });
  invalidateLifecycleCache();
  return days;
}

/** "13 Dec 2026", in India time (shared with the console, so the page and the email agree). */
export { formatLifecycleDate };

// The policy length is part of the key: after staff change "vps.suspended_delete_days", a reminder
// sent under the old setting (with an old date) never counts as the final notice for the new one,
// so the latest reached reminder is sent once more with the new date.
const reminderKey = (id: string, suspendedAt: Date, day: number, days: number) =>
  `vps-delete-reminder:${id}:${suspendedAt.getTime()}:d${day}of${days}`;

// ── Janitor ──────────────────────────────────────────────────────────────────

/**
 * Sends the reminders that are due and deletes servers whose suspension ran out. Servers busy with
 * a job (a resume queued by a top-up, for one) wait for the next run, and so do servers whose
 * wallet already covers starting them again: the billing sweep resumes those within ten minutes.
 */
export async function enforceSuspendedServerLifecycle(
  now: Date = new Date(),
): Promise<{ reminded: number; deleted: number }> {
  const days = await getSuspendedDeleteDays();
  if (!days) return { reminded: 0, deleted: 0 };
  const servers = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      status: "SUSPENDED",
      suspendedReason: "billing",
      suspendedAt: { lte: new Date(now.getTime() - DAY_MS) },
      organization: { suspendedAt: null },
    },
    select: {
      id: true,
      name: true,
      organizationId: true,
      suspendedAt: true,
      priceMonthlyCents: true,
      priceHourlyCents: true,
      backupsEnabled: true,
      jobs: { where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } },
    },
    orderBy: { suspendedAt: "asc" },
    take: 500,
  });

  const shortfall = new Map<string, bigint>();
  async function topUpNeeded(organizationId: string): Promise<bigint> {
    const known = shortfall.get(organizationId);
    if (known !== undefined) return known;
    const [threshold, wallet] = await Promise.all([
      vpsResumeThresholdNano(organizationId),
      prisma.creditBalance.findUnique({ where: { organizationId }, select: { balanceNano: true } }),
    ]);
    const balance = wallet?.balanceNano ?? 0n;
    // Mirrors resumeFundedVpsServers: a positive balance that covers a day of every server.
    const needed = balance > 0n && balance >= threshold ? 0n : threshold - balance;
    shortfall.set(organizationId, needed);
    return needed;
  }

  let reminded = 0;
  let deleted = 0;
  for (const s of servers) {
    if (!s.suspendedAt || s.jobs.length) continue;
    if (hourlyNano(effectivePrice(s)) === 0n) continue; // Free servers are never billed or deleted.
    const plan = planSuspendedServer(s.suspendedAt, now, days);
    if (!plan?.reminderDay) continue;
    const topUp = await topUpNeeded(s.organizationId);
    if (topUp <= 0n) continue; // The wallet covers it again: it is about to be resumed.

    if (plan.deleteDue && plan.finalDay !== null) {
      const notice = await prisma.notification.findUnique({
        where: { dedupeKey: reminderKey(s.id, s.suspendedAt, plan.finalDay, days) },
        select: { createdAt: true },
      });
      if (notice && notice.createdAt.getTime() <= now.getTime() - VPS_FINAL_NOTICE_MS) {
        if (await queueAutoDelete(s.id, s.suspendedAt, days)) {
          deleted++;
          // The deleted server no longer counts toward the resume threshold: the organization's
          // other servers get a fresh threshold and balance (the wallet may cover them now).
          shortfall.delete(s.organizationId);
        }
        continue;
      }
    }

    const final = plan.reminderDay === plan.finalDay;
    const deleteOn = final
      ? new Date(Math.max(plan.deleteAt.getTime(), now.getTime() + VPS_FINAL_NOTICE_MS))
      : plan.deleteAt;
    const date = formatLifecycleDate(deleteOn);
    const suspendedDays = Math.floor((now.getTime() - s.suspendedAt.getTime()) / DAY_MS);
    const sent = await notify({
      organizationId: s.organizationId,
      type: "vps.deletion_scheduled",
      title: final ? `${s.name} will be deleted tomorrow` : `${s.name} will be deleted on ${date}`,
      body: `This server has been suspended for ${suspendedDays} day${suspendedDays === 1 ? "" : "s"} because the wallet ran out. Unless the wallet covers it again, it is deleted on ${date} together with its disk, snapshots and backups, and its IP address is released. This cannot be undone. Add ${formatMoney(topUp)} or more and it starts again automatically within ten minutes.`,
      link: `/dashboard/vps/${s.id}`,
      dedupeKey: reminderKey(s.id, s.suspendedAt, plan.reminderDay, days),
      email: {
        audience: "billing",
        subject: final
          ? `Final notice: your INRENT server ${s.name} will be deleted tomorrow`
          : `Action needed: your INRENT server ${s.name} will be deleted on ${date}`,
        lines: [
          "If you no longer need the server, you can delete it yourself now, or let it be deleted on that date. Copy off anything you want to keep first: once deleted, it cannot be recovered.",
        ],
        actionLabel: "Add credits",
        actionLink: "/dashboard/billing",
      },
    });
    if (sent) reminded++;
  }
  return { reminded, deleted };
}

/**
 * Queues the normal delete job for a server whose billing suspension ran out, after checking again
 * under a row lock that nothing changed since it was read (a resume, a new suspension, a job).
 */
async function queueAutoDelete(id: string, suspendedAt: Date, days: number): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${id}::uuid FOR UPDATE`;
    const fresh = await tx.vpsInstance.findUnique({
      where: { id },
      select: {
        name: true,
        organizationId: true,
        status: true,
        suspendedReason: true,
        suspendedAt: true,
        deletedAt: true,
        jobs: { where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } },
      },
    });
    if (
      !fresh ||
      fresh.deletedAt ||
      fresh.status !== "SUSPENDED" ||
      fresh.suspendedReason !== "billing" ||
      fresh.suspendedAt?.getTime() !== suspendedAt.getTime() ||
      fresh.jobs.length
    )
      return false;
    // A top-up may have landed since the janitor read the wallet: if it now covers starting the
    // organization's servers again (the rule resumeFundedVpsServers uses), keep this one.
    const threshold = await vpsResumeThresholdNano(fresh.organizationId, tx);
    const wallet = await tx.creditBalance.findUnique({
      where: { organizationId: fresh.organizationId },
      select: { balanceNano: true },
    });
    const balance = wallet?.balanceNano ?? 0n;
    if (balance > 0n && balance >= threshold) return false;
    await tx.vpsInstance.update({ where: { id }, data: { status: "DELETING" } });
    await tx.vpsJob.create({
      data: {
        kind: "instance.delete",
        instanceId: id,
        organizationId: fresh.organizationId,
        payload: { reason: "suspended_expired", suspendedDays: days },
        priority: VPS_JOB_PRIORITY.BACKGROUND,
      },
    });
    await recordAudit(
      {
        organizationId: fresh.organizationId,
        actorType: "SYSTEM",
        action: "vps.auto_deleted",
        targetType: "vps_instance",
        targetId: id,
        metadata: { name: fresh.name, suspendedAt: suspendedAt.toISOString(), days },
      },
      tx,
    );
    return true;
  });
}

/**
 * Deletes the automatic backups of servers whose backups have been off for
 * VPS_BACKUPS_KEPT_AFTER_OFF_DAYS days, through the normal snapshot.delete job. Returns how many
 * deletions were queued.
 */
export async function purgeBackupsTurnedOff(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - VPS_BACKUPS_KEPT_AFTER_OFF_DAYS * DAY_MS);
  const leftover: Prisma.VpsSnapshotWhereInput = {
    kind: "BACKUP",
    automatic: true,
    status: { in: ["READY", "ERROR"] },
  };
  const servers = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      backupsEnabled: false,
      backupsDisabledAt: { lte: cutoff },
      status: { notIn: ["DELETING", "DELETED"] },
      snapshots: { some: leftover },
    },
    select: { id: true, organizationId: true },
    take: 200,
  });
  let queued = 0;
  for (const s of servers) {
    queued += await prisma.$transaction(async (tx) => {
      // Backups may have been turned on again since the read above.
      await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${s.id}::uuid FOR UPDATE`;
      const fresh = await tx.vpsInstance.findUnique({
        where: { id: s.id },
        select: { backupsEnabled: true, backupsDisabledAt: true, status: true, deletedAt: true },
      });
      if (
        !fresh ||
        fresh.deletedAt ||
        fresh.backupsEnabled ||
        !fresh.backupsDisabledAt ||
        fresh.backupsDisabledAt > cutoff ||
        fresh.status === "DELETING"
      )
        return 0;
      const copies = await tx.vpsSnapshot.findMany({
        where: { instanceId: s.id, ...leftover },
        select: { id: true },
      });
      let n = 0;
      for (const c of copies) {
        const moved = await tx.vpsSnapshot.updateMany({
          where: { id: c.id, status: { in: ["READY", "ERROR"] } },
          data: { status: "DELETING" },
        });
        if (!moved.count) continue;
        await tx.vpsJob.create({
          data: {
            kind: "snapshot.delete",
            instanceId: s.id,
            organizationId: s.organizationId,
            payload: { snapshotId: c.id, reason: "backups_off" },
            priority: VPS_JOB_PRIORITY.BACKGROUND,
          },
        });
        n++;
      }
      return n;
    });
  }
  return queued;
}
