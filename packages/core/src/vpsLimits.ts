/**
 * Cloud VPS ordering limits, shared by the control plane (which enforces them in
 * packages/services/src/vps/limits.ts) and the admin console (which edits them).
 *
 * - An organization with no successful payment yet can run at most "vps.new_org_server_cap"
 *   servers (default 2). After its first payment the general limit applies (VPS_MAX_PER_ORG).
 * - Every organization can create at most "vps.daily_create_cap" servers (default 10) in any
 *   rolling 24 hours, deleted ones included.
 * - INRENT staff can override both for one organization. Staff test servers are exempt.
 */

export const VPS_NEW_ORG_SERVER_CAP_SETTING = "vps.new_org_server_cap";
export const VPS_DEFAULT_NEW_ORG_SERVER_CAP = 2;
/** 0 means "no servers before the first payment". */
export const VPS_MIN_NEW_ORG_SERVER_CAP = 0;
export const VPS_MAX_NEW_ORG_SERVER_CAP = 50;

export const VPS_DAILY_CREATE_CAP_SETTING = "vps.daily_create_cap";
export const VPS_DEFAULT_DAILY_CREATE_CAP = 10;
export const VPS_MIN_DAILY_CREATE_CAP = 1;
export const VPS_MAX_DAILY_CREATE_CAP = 200;

/** Bounds of a per-organization override set by staff (servers, or servers per 24 hours). */
export const VPS_MAX_ORG_OVERRIDE = 500;

function parseBounded(
  value: string | null | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === null || value === undefined) return fallback;
  const v = value.trim();
  if (!/^\d{1,4}$/.test(v)) return fallback;
  const n = Number(v);
  return n >= min && n <= max ? n : fallback;
}

/** A stored "vps.new_org_server_cap" → servers. Anything unreadable means the default. */
export function parseNewOrgServerCap(value: string | null | undefined): number {
  return parseBounded(
    value,
    VPS_DEFAULT_NEW_ORG_SERVER_CAP,
    VPS_MIN_NEW_ORG_SERVER_CAP,
    VPS_MAX_NEW_ORG_SERVER_CAP,
  );
}

/** A stored "vps.daily_create_cap" → servers per rolling 24 hours. Anything unreadable means the default. */
export function parseDailyCreateCap(value: string | null | undefined): number {
  return parseBounded(
    value,
    VPS_DEFAULT_DAILY_CREATE_CAP,
    VPS_MIN_DAILY_CREATE_CAP,
    VPS_MAX_DAILY_CREATE_CAP,
  );
}

export interface VpsLimitInputs {
  /** The general per-organization limit (VPS_MAX_PER_ORG). */
  maxPerOrg: number;
  newOrgServerCap: number;
  dailyCreateCap: number;
  /** Whether the organization has at least one successful payment. */
  paid: boolean;
  /** Staff overrides for this organization (null = use the platform settings). */
  serverLimitOverride: number | null;
  dailyLimitOverride: number | null;
}

export interface VpsLimits {
  /** Servers the organization may have at once (not counting deleted ones). */
  servers: number;
  /** Servers it may create in any rolling 24 hours. */
  perDay: number;
  /** Why `servers` is what it is: the new-account cap, the general limit, or a staff override. */
  serversReason: "new_org" | "default" | "override";
}

/** The limits that apply to one organization. Pure: the caller reads the inputs. */
export function vpsLimitsFor(i: VpsLimitInputs): VpsLimits {
  const servers =
    i.serverLimitOverride !== null
      ? { servers: i.serverLimitOverride, serversReason: "override" as const }
      : !i.paid && i.newOrgServerCap < i.maxPerOrg
        ? { servers: i.newOrgServerCap, serversReason: "new_org" as const }
        : { servers: i.maxPerOrg, serversReason: "default" as const };
  return { ...servers, perDay: i.dailyLimitOverride ?? i.dailyCreateCap };
}

/**
 * "vps.max_snapshots": how many snapshots one server may keep (default 1; 0 turns snapshots off).
 * Snapshots live in the node's thin pool and use space that is not counted as sold disk, so the
 * default is low. Lowering it keeps existing snapshots: only taking a new one is refused.
 */
export const VPS_MAX_SNAPSHOTS_SETTING = "vps.max_snapshots";
export const VPS_DEFAULT_MAX_SNAPSHOTS = 1;
export const VPS_MIN_MAX_SNAPSHOTS = 0;
export const VPS_MAX_MAX_SNAPSHOTS = 5;

/** A stored "vps.max_snapshots" → snapshots per server. Anything unreadable means the default. */
export function parseMaxSnapshots(value: string | null | undefined): number {
  return parseBounded(
    value,
    VPS_DEFAULT_MAX_SNAPSHOTS,
    VPS_MIN_MAX_SNAPSHOTS,
    VPS_MAX_MAX_SNAPSHOTS,
  );
}
