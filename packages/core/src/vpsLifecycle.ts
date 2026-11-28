/**
 * Cloud VPS lifecycle timing, shared by the worker (which acts on it) and the console (which shows
 * the dates). Pure functions: the policy itself runs in packages/services/src/vps/lifecycle.ts.
 *
 * - A server suspended because the wallet ran out is deleted once it has been suspended for the
 *   configured number of days (platform setting "vps.suspended_delete_days", default 14, 0 = off),
 *   after reminders 1, 3 and 7 days in and the day before. It is never deleted less than
 *   VPS_FINAL_NOTICE_MS after that last reminder went out.
 * - Automatic backups still kept when backups are turned off are deleted
 *   VPS_BACKUPS_KEPT_AFTER_OFF_DAYS days later, unless backups are turned on again.
 */

export const VPS_SUSPENDED_DELETE_DAYS_SETTING = "vps.suspended_delete_days";
export const VPS_DEFAULT_SUSPENDED_DELETE_DAYS = 14;
export const VPS_MIN_SUSPENDED_DELETE_DAYS = 3;
export const VPS_MAX_SUSPENDED_DELETE_DAYS = 90;
export const VPS_BACKUPS_KEPT_AFTER_OFF_DAYS = 7;

const DAY_MS = 86_400_000;
/** The last reminder goes out at least this long before the server is deleted. */
export const VPS_FINAL_NOTICE_MS = DAY_MS;

/** A stored setting value → days (0 = never delete). Anything unreadable means the default. */
export function parseSuspendedDeleteDays(value: string | null | undefined): number {
  if (value === null || value === undefined) return VPS_DEFAULT_SUSPENDED_DELETE_DAYS;
  const v = value.trim().toLowerCase();
  if (v === "0" || v === "off") return 0;
  if (!/^\d{1,3}$/.test(v)) return VPS_DEFAULT_SUSPENDED_DELETE_DAYS;
  const n = Number(v);
  return n >= VPS_MIN_SUSPENDED_DELETE_DAYS && n <= VPS_MAX_SUSPENDED_DELETE_DAYS
    ? n
    : VPS_DEFAULT_SUSPENDED_DELETE_DAYS;
}

/** Days into a suspension when a reminder is sent: 1, 3, 7 and the day before deletion. */
export function deletionReminderDays(deleteDays: number): number[] {
  if (deleteDays <= 0) return [];
  return [...new Set([1, 3, 7, deleteDays - 1])]
    .filter((d) => d >= 1 && d < deleteDays)
    .sort((a, b) => a - b);
}

export interface SuspendedServerPlan {
  /** The latest reminder day reached (the one to send now, if it has not been sent), or null. */
  reminderDay: number | null;
  /** The last reminder before deletion ("the day before"). */
  finalDay: number | null;
  /** The suspension is old enough for the server to be deleted. */
  deleteDue: boolean;
  /** When the server is deleted, by age alone. */
  deleteAt: Date;
}

/** Where a billing suspension that started at `suspendedAt` stands at `now`. Null when auto-delete is off. */
export function planSuspendedServer(
  suspendedAt: Date,
  now: Date,
  deleteDays: number,
): SuspendedServerPlan | null {
  if (deleteDays <= 0) return null;
  const age = now.getTime() - suspendedAt.getTime();
  const reminders = deletionReminderDays(deleteDays);
  const reached = reminders.filter((d) => age >= d * DAY_MS);
  return {
    reminderDay: reached.at(-1) ?? null,
    finalDay: reminders.at(-1) ?? null,
    deleteDue: age >= deleteDays * DAY_MS,
    deleteAt: new Date(suspendedAt.getTime() + deleteDays * DAY_MS),
  };
}

/**
 * When a server will be deleted, for display: only for a billing suspension with auto-delete on.
 * A date already past (the last reminder is still waiting out its day) shows as one day from now.
 */
export function scheduledDeletionAt(
  server: { status: string; suspendedReason: string | null; suspendedAt: Date | string | null },
  deleteDays: number,
  now: Date = new Date(),
): Date | null {
  if (server.status !== "SUSPENDED" || server.suspendedReason !== "billing" || !server.suspendedAt)
    return null;
  const plan = planSuspendedServer(new Date(server.suspendedAt), now, deleteDays);
  if (!plan) return null;
  return plan.deleteAt.getTime() > now.getTime()
    ? plan.deleteAt
    : new Date(now.getTime() + VPS_FINAL_NOTICE_MS);
}

/**
 * A lifecycle date ("13 Dec 2026") in India time, the same in the console, the admin and the
 * reminder emails, whatever time zone the server or the browser runs in.
 */
export function formatLifecycleDate(d: Date | string): string {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(d));
}

/** When the automatic backups of a server whose backups are off are deleted (null while backups are on). */
export function backupsPurgeAt(server: {
  backupsEnabled: boolean;
  backupsDisabledAt: Date | string | null;
}): Date | null {
  if (server.backupsEnabled || !server.backupsDisabledAt) return null;
  return new Date(
    new Date(server.backupsDisabledAt).getTime() + VPS_BACKUPS_KEPT_AFTER_OFF_DAYS * DAY_MS,
  );
}
