/**
 * When Cloud VPS daily backups run, shared by the worker (which schedules them) and the admin
 * panel (which shows and edits the policy). Pure functions: the scheduler itself is
 * scheduleDailyBackups in packages/services/src/vps/manage.ts.
 *
 * - Automatic backups run inside a daily window in India Standard Time (platform setting
 *   "vps.backup_window", "HH:MM-HH:MM", default 01:00-05:00). Each server gets its own minute in
 *   the window, from a hash of its id, so the backups of many servers do not all start at once.
 * - At most "vps.backup_concurrency_per_node" backup jobs (default 1) run at the same time on one
 *   node; the rest wait in the queue, behind customer actions.
 */

export const VPS_BACKUP_WINDOW_SETTING = "vps.backup_window";
export const VPS_BACKUP_CONCURRENCY_SETTING = "vps.backup_concurrency_per_node";
export const VPS_DEFAULT_BACKUP_CONCURRENCY = 1;
export const VPS_MIN_BACKUP_CONCURRENCY = 1;
export const VPS_MAX_BACKUP_CONCURRENCY = 8;
/** A backup taken this long before a server's slot (a manual one, say) counts for that day. */
export const VPS_BACKUP_RECENT_MS = 12 * 3_600_000;

const DAY_MIN = 1440;
const DAY_MS = 86_400_000;
/** IST is UTC+05:30 all year (no daylight saving). */
const IST_OFFSET_MIN = 330;

/** A daily window in minutes after midnight IST. `endMin` before `startMin` crosses midnight. */
export interface BackupWindow {
  startMin: number;
  endMin: number;
}

export const VPS_DEFAULT_BACKUP_WINDOW: BackupWindow = { startMin: 60, endMin: 300 };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function minutesOf(text: string): number | null {
  const m = HHMM.exec(text.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** "01:00-05:00" → a window. Anything unreadable, or an empty window, means the default. */
export function parseBackupWindow(value: string | null | undefined): BackupWindow {
  const [a, b, extra] = (value ?? "").split("-");
  if (a === undefined || b === undefined || extra !== undefined) return VPS_DEFAULT_BACKUP_WINDOW;
  const startMin = minutesOf(a);
  const endMin = minutesOf(b);
  if (startMin === null || endMin === null || startMin === endMin) return VPS_DEFAULT_BACKUP_WINDOW;
  return { startMin, endMin };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Minutes after midnight → "HH:MM". */
export function formatMinutes(min: number): string {
  const m = ((min % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** The stored form of a window: "01:00-05:00". */
export function formatBackupWindow(w: BackupWindow): string {
  return `${formatMinutes(w.startMin)}-${formatMinutes(w.endMin)}`;
}

/** Length of the window in minutes (crossing midnight is fine). */
export function backupWindowLength(w: BackupWindow): number {
  return (w.endMin - w.startMin + DAY_MIN) % DAY_MIN || DAY_MIN;
}

/** A stored setting value → backups at once per node. Anything unreadable means the default. */
export function parseBackupConcurrency(value: string | null | undefined): number {
  const v = (value ?? "").trim();
  if (!/^\d{1,2}$/.test(v)) return VPS_DEFAULT_BACKUP_CONCURRENCY;
  const n = Number(v);
  return n >= VPS_MIN_BACKUP_CONCURRENCY && n <= VPS_MAX_BACKUP_CONCURRENCY
    ? n
    : VPS_DEFAULT_BACKUP_CONCURRENCY;
}

/** 32-bit FNV-1a: stable across processes and releases, so a server keeps its minute. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The server's backup minute, in minutes after midnight IST. Always inside the window. */
export function backupSlotMinute(instanceId: string, w: BackupWindow): number {
  return (w.startMin + (fnv1a(instanceId.toLowerCase()) % backupWindowLength(w))) % DAY_MIN;
}

/** The most recent time (at or before `now`) the server's daily backup was due. */
export function latestBackupSlot(instanceId: string, w: BackupWindow, now: Date): Date {
  const offset = IST_OFFSET_MIN * 60_000;
  // Midnight IST of the IST day `now` falls in, as a UTC instant.
  const dayStart = Math.floor((now.getTime() + offset) / DAY_MS) * DAY_MS - offset;
  let slot = dayStart + backupSlotMinute(instanceId, w) * 60_000;
  if (slot > now.getTime()) slot -= DAY_MS;
  return new Date(slot);
}

/**
 * Whether a server's automatic backup is due: its slot has come round and it has no backup from
 * that day (one taken up to VPS_BACKUP_RECENT_MS before the slot counts, so a manual backup in the
 * evening is not repeated at night). A server that has never been backed up is due at once.
 */
export function backupDue(
  instanceId: string,
  w: BackupWindow,
  lastBackupAt: Date | null,
  now: Date,
): boolean {
  if (!lastBackupAt) return true;
  const slot = latestBackupSlot(instanceId, w, now);
  return lastBackupAt.getTime() < slot.getTime() - VPS_BACKUP_RECENT_MS;
}
