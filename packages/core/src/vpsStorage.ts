/**
 * How full a Cloud VPS node's storage is, shared by the control plane (packages/services/src/vps/
 * storage.ts: placement, resizes, snapshots and backups are refused while a storage is CRITICAL,
 * and staff are emailed when a level changes) and the admin console (meters on the node card).
 *
 * Each node has two storages INRENT watches: the VM disk storage (Proxmox: a thin pool, where
 * customer disks and snapshots live) and the backup storage (where vzdump archives go). A thin pool
 * that fills up stops every VM writing to it, so new work is refused well before that.
 *
 *   OK        below 75 %
 *   WARNING   75 % or more: staff are emailed, nothing is refused yet
 *   CRITICAL  85 % or more: new servers are not placed on the node, disks do not grow, no new
 *             snapshots (VM storage); no new backups (backup storage). Nothing is deleted.
 */

export const VPS_STORAGE_WARNING_PCT = 75;
export const VPS_STORAGE_CRITICAL_PCT = 85;

/**
 * A node's latest metric older than this is not trusted: the level is unknown (null) and nothing
 * is refused because of it. Metrics are collected every 30 seconds.
 */
export const VPS_STORAGE_METRIC_MAX_AGE_MS = 10 * 60_000;

export type VpsStorageLevel = "OK" | "WARNING" | "CRITICAL";

export const VPS_STORAGE_LEVELS: readonly VpsStorageLevel[] = ["OK", "WARNING", "CRITICAL"];

/** The storages INRENT watches on a node. */
export type VpsStorageKind = "vm" | "backup";

/** Used share in percent (0-100+, one decimal), or null when the total is unknown or zero. */
export function vpsStoragePct(
  usedGb: number | null | undefined,
  totalGb: number | null | undefined,
): number | null {
  if (typeof usedGb !== "number" || typeof totalGb !== "number") return null;
  if (!Number.isFinite(usedGb) || !Number.isFinite(totalGb) || totalGb <= 0 || usedGb < 0)
    return null;
  return Math.round((usedGb / totalGb) * 1000) / 10;
}

/** The level for a used/total pair, or null when it cannot be told (no total, bad numbers). */
export function vpsStorageLevel(
  usedGb: number | null | undefined,
  totalGb: number | null | undefined,
): VpsStorageLevel | null {
  if (typeof usedGb !== "number" || typeof totalGb !== "number") return null;
  if (!Number.isFinite(usedGb) || !Number.isFinite(totalGb) || totalGb <= 0 || usedGb < 0)
    return null;
  // Compare exactly (not the rounded percentage): 84.96 % is still WARNING.
  const ratio = usedGb / totalGb;
  if (ratio * 100 >= VPS_STORAGE_CRITICAL_PCT) return "CRITICAL";
  if (ratio * 100 >= VPS_STORAGE_WARNING_PCT) return "WARNING";
  return "OK";
}

/**
 * Points below a threshold a storage must fall before staff are told it went down a level, so a
 * storage hovering around 75 % or 85 % (each night's backups add an archive, then rotation deletes
 * one) does not email every few minutes.
 */
export const VPS_STORAGE_HYSTERESIS_PCT = 3;

/**
 * The level to report given the level staff were last told about: rising is reported at once,
 * falling only once usage is VPS_STORAGE_HYSTERESIS_PCT below the threshold being left.
 */
export function vpsStorageReportedLevel(
  level: VpsStorageLevel,
  pct: number,
  previous: VpsStorageLevel | null,
): VpsStorageLevel {
  const rank = (l: VpsStorageLevel) => VPS_STORAGE_LEVELS.indexOf(l);
  if (!previous || rank(level) >= rank(previous)) return level;
  if (previous === "CRITICAL" && pct >= VPS_STORAGE_CRITICAL_PCT - VPS_STORAGE_HYSTERESIS_PCT)
    return "CRITICAL";
  if (pct >= VPS_STORAGE_WARNING_PCT - VPS_STORAGE_HYSTERESIS_PCT) return "WARNING";
  return "OK";
}

/** Whether a reading taken at `measuredAt` is recent enough to act on. */
export function vpsStorageReadingFresh(measuredAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - measuredAt.getTime() <= VPS_STORAGE_METRIC_MAX_AGE_MS;
}
