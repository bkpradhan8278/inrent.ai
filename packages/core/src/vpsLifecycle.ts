/**
 * Cloud VPS lifecycle timing, shared by the worker (which acts on it) and the console (which shows
 * the dates). Pure functions: the policy itself runs in packages/services/src/vps/lifecycle.ts.
 *
 * - A server whose renewal the wallet did not cover is powered off at once, and deleted once it has
 *   been suspended for the configured number of days (platform setting "vps.suspended_delete_days",
 *   default 1 = 24 hours, 0 = never). The customer is told at the suspension and, when the period is
 *   longer, 1, 3 and 7 days in and the day before. A server is never deleted less than
 *   VPS_FINAL_NOTICE_MS after the last of these notices went out.
 * - Automatic backups still kept when backups are turned off are deleted
 *   VPS_BACKUPS_KEPT_AFTER_OFF_DAYS days later, unless backups are turned on again.
 */

export const VPS_SUSPENDED_DELETE_DAYS_SETTING = "vps.suspended_delete_days";
export const VPS_DEFAULT_SUSPENDED_DELETE_DAYS = 1;
export const VPS_MIN_SUSPENDED_DELETE_DAYS = 1;
export const VPS_MAX_SUSPENDED_DELETE_DAYS = 90;
export const VPS_BACKUPS_KEPT_AFTER_OFF_DAYS = 7;

const DAY_MS = 86_400_000;
/** The last notice goes out at least this long before the server is deleted. */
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

/** Days into a suspension when the customer is told: at once (0), then 1, 3, 7 and the day before deletion. */
export function suspensionNoticeDays(deleteDays: number): number[] {
  if (deleteDays <= 0) return [0];
  return [...new Set([0, 1, 3, 7, deleteDays - 1])].filter((d) => d < deleteDays).sort((a, b) => a - b);
}

/**
 * When the time of a billing suspension starts to count: at the suspension, or at the end of the paid
 * month when that is later (a server that was paid again, but could not be started).
 */
export function suspensionClock(server: { suspendedAt: Date | string; billedThrough: Date | string }): Date {
  return new Date(Math.max(new Date(server.suspendedAt).getTime(), new Date(server.billedThrough).getTime()));
}

export interface SuspendedServerPlan {
  /** The latest notice day reached (the one to send now, if it has not been sent). */
  noticeDay: number;
  /** The last notice before deletion. Null when auto-delete is off. */
  finalDay: number | null;
  /** The suspension is old enough for the server to be deleted. */
  deleteDue: boolean;
  /** When the server is deleted, by age alone. Null when auto-delete is off. */
  deleteAt: Date | null;
}

/** Where a billing suspension whose time counts from `since` (suspensionClock) stands at `now`. */
export function planSuspendedServer(since: Date, now: Date, deleteDays: number): SuspendedServerPlan {
  const age = now.getTime() - since.getTime();
  const days = suspensionNoticeDays(deleteDays);
  const on = deleteDays > 0;
  return {
    noticeDay: days.filter((d) => age >= d * DAY_MS).at(-1) ?? 0,
    finalDay: on ? days.at(-1)! : null,
    deleteDue: on && age >= deleteDays * DAY_MS,
    deleteAt: on ? new Date(since.getTime() + deleteDays * DAY_MS) : null,
  };
}

/**
 * When a server will be deleted, for display: only for a billing suspension with auto-delete on, and
 * not while its month is paid. A time already past means the next check deletes it (or, after a
 * worker outage, that its last notice is still waiting out its day): never shown later than it may be.
 */
export function scheduledDeletionAt(
  server: {
    status: string;
    suspendedReason: string | null;
    suspendedAt: Date | string | null;
    billedThrough: Date | string;
  },
  deleteDays: number,
  now: Date = new Date(),
): Date | null {
  if (server.status !== "SUSPENDED" || server.suspendedReason !== "billing" || !server.suspendedAt) return null;
  if (new Date(server.billedThrough) > now) return null;
  const since = suspensionClock({ suspendedAt: server.suspendedAt, billedThrough: server.billedThrough });
  return planSuspendedServer(since, now, deleteDays).deleteAt;
}

/** A number of days in a sentence: "24 hours", "3 days". */
export const deletionDelayText = (days: number) => (days === 1 ? "24 hours" : `${days} days`);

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

/** A lifecycle date with its time, "9 Dec 2026, 4:30 pm IST": when a server goes off or is deleted. */
export function formatLifecycleMoment(d: Date | string): string {
  const time = new Intl.DateTimeFormat("en-IN", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  }).format(new Date(d));
  // Newer ICU data puts a narrow no-break space before "pm": plain text only, it goes into subjects.
  return `${formatLifecycleDate(d)}, ${time.replace(/\s/g, " ")} IST`;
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
