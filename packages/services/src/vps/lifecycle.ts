import { createHash } from "node:crypto";
import {
  formatLifecycleDate,
  formatLifecycleMoment,
  formatPaise,
  parseSuspendedDeleteDays,
  planSuspendedServer,
  suspensionClock,
  VPS_BACKUPS_KEPT_AFTER_OFF_DAYS,
  VPS_FINAL_NOTICE_MS,
  VPS_MAX_SUSPENDED_DELETE_DAYS,
  VPS_MIN_SUSPENDED_DELETE_DAYS,
  VPS_SUSPENDED_DELETE_DAYS_SETTING,
} from "@inrent/core";
import { prisma, type Prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { adminUrl } from "../dashboardUrl";
import { ValidationError } from "../errors";
import { billingContacts, notify } from "../notifications";
import { enqueueEmail } from "../queue";
import { resumeOrDeleteServer, vpsResumeNeeds } from "./billing";
import { VPS_JOB_PRIORITY } from "./lanes";
import { shortfallCents } from "./pricing";
import { vpsStaffRecipients } from "./storage";

/**
 * Cloud VPS lifecycle policy, run by the worker.
 *
 * - A server suspended because the wallet did not cover its renewal is deleted (through the normal
 *   delete job: disk, snapshots and backups go, its IP addresses go back to the pool) once it has
 *   been suspended for "vps.suspended_delete_days" days (default 1 = 24 hours; 0 turns this off).
 *   The workspace's billing contacts and INRENT staff are emailed as soon as it is off, with the
 *   exact time and amount; with a longer period the customer is reminded 1, 3 and 7 days in and the
 *   day before. Deleting cannot be undone, so it never happens less than a day after the last of
 *   these notices was written (even if the worker was down for a while), and the wallet is tried
 *   once more first. Servers held for a workspace suspension (reason "org") or by INRENT staff
 *   ("admin") and free staff servers are never deleted by this.
 * - When a customer turns backups off, the automatic backups still kept are deleted 7 days later
 *   unless backups are turned on again. Manual backups are kept until the customer deletes them.
 */

const TTL_MS = 60_000;
const DAY_MS = 86_400_000;

let cached: { at: number; days: number } | null = null;

async function readSuspendedDeleteDays(): Promise<number> {
  const row = await prisma.platformSetting.findUnique({
    where: { key: VPS_SUSPENDED_DELETE_DAYS_SETTING },
  });
  return parseSuspendedDeleteDays(row?.value);
}

/** Days after which a server suspended for billing is deleted; 0 when auto-delete is off. */
export async function getSuspendedDeleteDays(): Promise<number> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.days;
  const days = await readSuspendedDeleteDays();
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

// ── Servers left suspended for billing ───────────────────────────────────────

const parkedSelect = {
  id: true,
  name: true,
  organizationId: true,
  suspendedAt: true,
  billedThrough: true,
  organization: { select: { name: true } },
  jobs: { where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } },
} satisfies Prisma.VpsInstanceSelect;

type ParkedServer = Prisma.VpsInstanceGetPayload<{ select: typeof parkedSelect }>;

/**
 * Worker, every ten minutes after the billing sweep (and for one server right after its suspension):
 * sends the notices that are due and deletes servers whose suspension ran out. Servers busy with a
 * job (a resume queued by a top-up, for one) are not deleted.
 */
export async function enforceSuspendedServerLifecycle(
  now: Date = new Date(),
  instanceId?: string,
): Promise<{ reminded: number; deleted: number }> {
  const servers = await prisma.vpsInstance.findMany({
    where: {
      ...(instanceId ? { id: instanceId } : {}),
      deletedAt: null,
      staffTest: false,
      status: "SUSPENDED",
      suspendedReason: "billing",
      suspendedAt: { not: null },
      // Still paid: it only waits to be started.
      billedThrough: { lte: now },
      organization: { suspendedAt: null },
    },
    select: parkedSelect,
    orderBy: [{ suspendedAt: "asc" }, { id: "asc" }],
  });
  const result = { reminded: 0, deleted: 0 };
  for (const s of servers) {
    try {
      const done = await checkSuspendedServer(s, now);
      if (done) result[done]++;
    } catch (err) {
      // One server's problem must not stop the others; the next run tries it again.
      console.error(`Could not check suspended server ${s.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

async function checkSuspendedServer(s: ParkedServer, now: Date): Promise<"reminded" | "deleted" | null> {
  const suspendedAt = s.suspendedAt!;
  const since = suspensionClock({ suspendedAt, billedThrough: s.billedThrough });
  // Read fresh, never from the cache: staff may have just switched the deletion off.
  const days = await readSuspendedDeleteDays();
  const plan = planSuspendedServer(since, now, days);

  // The notices of this suspension, numbered. Only the latest one counts: after staff changed the
  // setting, a notice that gave another date is never taken for the one the customer needs now.
  const prefix = `vps-suspended:${s.id}:${since.getTime()}:`;
  const notices = await prisma.notification.findMany({
    where: { organizationId: s.organizationId, dedupeKey: { startsWith: prefix } },
    select: { dedupeKey: true, createdAt: true },
  });
  const step = `d${plan.noticeDay}of${days}`;
  const numberOf = (n: { dedupeKey: string | null }) => Number(n.dedupeKey!.slice(prefix.length).split(":")[0]);
  const last = Math.max(0, ...notices.map(numberOf));
  const latest = notices.find((n) => n.dedupeKey === `${prefix}${last}:${step}`);
  if (latest) {
    const waited = latest.createdAt.getTime() <= now.getTime() - VPS_FINAL_NOTICE_MS;
    if (!plan.deleteDue || plan.noticeDay !== plan.finalDay || !waited || s.jobs.length) return null;
    return (await resumeOrDeleteServer(s.id, suspendedAt, days, now)) === "deleted" ? "deleted" : null;
  }

  // What must be added to start it. Servers suspended before it are resumed first, so their cost
  // counts too. Nothing to say when it is free or covered again: it is about to be resumed.
  const [needs, wallet] = await Promise.all([
    vpsResumeNeeds(s.organizationId, now),
    prisma.creditBalance.findUnique({ where: { organizationId: s.organizationId }, select: { balanceNano: true } }),
  ]);
  const need = needs.get(s.id);
  const balance = wallet?.balanceNano ?? 0n;
  if (!need || balance >= need.costNano) return null;
  const topUp = formatPaise(shortfallCents(need.upToNano, balance));

  const final = plan.noticeDay === plan.finalDay;
  const deleteAt =
    plan.deleteAt && final
      ? new Date(Math.max(plan.deleteAt.getTime(), now.getTime() + VPS_FINAL_NOTICE_MS))
      : plan.deleteAt;
  const by = deleteAt ? formatLifecycleMoment(deleteAt) : null;
  const dedupeKey = `${prefix}${last + 1}:${step}`;
  const first = plan.noticeDay === 0;

  // Staff first: many customers pay INRENT by UPI and staff add the credits by hand. If the alert
  // cannot be queued, the customer's email could not be either: both wait for the next run, and the
  // server is not deleted before a day after them.
  if (first && !(await alertStaff(s, { topUp, by, key: dedupeKey }))) return null;
  const sent = await notify({
    organizationId: s.organizationId,
    type: first ? "vps.suspended" : "vps.deletion_scheduled",
    title: first
      ? `${s.name} is off: its renewal was not paid`
      : final
        ? `${s.name} will be deleted tomorrow`
        : `${s.name} will be deleted on ${by}`,
    body:
      `The paid month of ${s.name} ended on ${formatLifecycleDate(s.billedThrough)} and your wallet did not cover the next one, so the server is powered off. ` +
      (by
        ? `Add ${topUp} or more by ${by} and it starts again automatically within ten minutes. Otherwise it is deleted then: its disk, snapshots and backups are erased and its IP addresses released. This cannot be undone.`
        : `Its disk and IP addresses are kept. Add ${topUp} or more and it starts again automatically within ten minutes.`),
    link: "/dashboard/billing",
    dedupeKey,
    email: {
      audience: "billing",
      subject: by
        ? `${final && !first ? "Final notice" : "Action needed"}: your INRENT server ${s.name} is off and will be deleted on ${by}`
        : `Action needed: your INRENT server ${s.name} is off`,
      lines: by ? ["If you no longer need the server, there is nothing to do."] : [],
      actionLabel: "Add credits",
    },
  });
  return sent ? "reminded" : null;
}

/**
 * Emails INRENT staff (the people who get the transfer and storage alerts) that a customer's server
 * went off unpaid. Queued once per notice. False when staff exist and no email could be queued.
 */
async function alertStaff(s: ParkedServer, n: { topUp: string; by: string | null; key: string }): Promise<boolean> {
  const title = `${s.name} of ${s.organization.name} is off: its renewal was not paid`;
  // A customer who signed up with a phone number only sees the notice in the console.
  const contacts = await billingContacts(s.organizationId);
  const call = contacts.emailable
    ? ""
    : `This customer has no email address, so nothing was sent to them: call them${contacts.phones.length ? ` on ${contacts.phones.join(" or ")}` : ""}. `;
  return emailVpsStaff(n.key, {
    subject: `[INRENT SUSPENDED] ${call ? "Call the customer: " : ""}${title}${n.by ? `, deleted on ${n.by}` : ""}`,
    title,
    intro: `${call}The wallet did not cover the next month. The customer has to add ${n.topUp}${n.by ? ` by ${n.by}; after that the server is deleted with its disk, snapshots and backups` : ""}.`,
    body: "If the customer paid you directly, add the credits to their wallet: the server starts within ten minutes. To keep the server without a payment, put it on hold in Cloud VPS.",
  });
}

/** Queues an email to INRENT staff, once per `key`. False when staff exist and none could be queued. */
export async function emailVpsStaff(
  key: string,
  mail: { subject: string; title: string; intro: string; body: string },
): Promise<boolean> {
  const recipients = await vpsStaffRecipients();
  const queued = await Promise.all(
    recipients.map((to) =>
      enqueueEmail(
        to,
        "notification",
        {
          name: "",
          ...mail,
          actionLabel: "Open Cloud VPS",
          actionUrl: adminUrl("/vps"),
          note: "You receive this because you are an INRENT platform administrator.",
        },
        { jobId: `email:vps-staff:${createHash("sha256").update(`${key}|${to}`).digest("hex").slice(0, 32)}` },
      ),
    ),
  );
  return !recipients.length || queued.some(Boolean);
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
