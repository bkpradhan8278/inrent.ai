import {
  parseDailyCreateCap,
  parseMaxSnapshots,
  parseNewOrgServerCap,
  VPS_DAILY_CREATE_CAP_SETTING,
  VPS_MAX_DAILY_CREATE_CAP,
  VPS_MAX_MAX_SNAPSHOTS,
  VPS_MAX_NEW_ORG_SERVER_CAP,
  VPS_MAX_SNAPSHOTS_SETTING,
  VPS_MIN_DAILY_CREATE_CAP,
  VPS_MIN_MAX_SNAPSHOTS,
  VPS_MIN_NEW_ORG_SERVER_CAP,
  VPS_NEW_ORG_SERVER_CAP_SETTING,
  vpsLimitsFor,
  type VpsLimits,
} from "@inrent/core";
import { prisma, type TransactionClient } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ServiceError, ValidationError } from "../errors";

/**
 * Cloud VPS ordering limits (abuse controls):
 *
 * - Every organization can run at most VPS_MAX_PER_ORG servers (default 10).
 * - Until its first successful payment, at most "vps.new_org_server_cap" (default 2). A payment
 *   that was later refunded no longer counts.
 * - Every organization can create at most "vps.daily_create_cap" servers (default 10) in any
 *   rolling 24 hours; deleted servers count, so delete-and-recreate does not get around it.
 * - Staff can override the server limit and the daily limit for one organization (raise them for
 *   a trusted customer, or lower them). Staff test servers skip the new-account and daily caps.
 *
 * createInstance checks these inside its per-organization lock, so concurrent orders cannot both
 * pass.
 */

export const MAX_SERVERS_PER_ORG = () => Number(process.env.VPS_MAX_PER_ORG ?? 10);

const TTL_MS = 60_000;
const DAY_MS = 86_400_000;

export interface VpsCreateCaps {
  newOrgServerCap: number;
  dailyCreateCap: number;
}

let cached: { at: number; caps: VpsCreateCaps } | null = null;

/** The platform-wide caps ("vps.new_org_server_cap", "vps.daily_create_cap"), cached for a minute. */
export async function getVpsCreateCaps(): Promise<VpsCreateCaps> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.caps;
  const rows = await prisma.platformSetting.findMany({
    where: { key: { in: [VPS_NEW_ORG_SERVER_CAP_SETTING, VPS_DAILY_CREATE_CAP_SETTING] } },
  });
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  const caps = {
    newOrgServerCap: parseNewOrgServerCap(value(VPS_NEW_ORG_SERVER_CAP_SETTING)),
    dailyCreateCap: parseDailyCreateCap(value(VPS_DAILY_CREATE_CAP_SETTING)),
  };
  cached = { at: Date.now(), caps };
  return caps;
}

export function invalidateVpsCapsCache(): void {
  cached = null;
  cachedSnapshots = null;
}

let cachedSnapshots: { at: number; value: number } | null = null;

/**
 * Snapshots one server may keep ("vps.max_snapshots", default 1, 0 = snapshots off), cached for a
 * minute. Snapshots use thin-pool space that is not counted as sold disk.
 */
export async function getVpsMaxSnapshots(): Promise<number> {
  if (cachedSnapshots && Date.now() - cachedSnapshots.at < TTL_MS) return cachedSnapshots.value;
  const row = await prisma.platformSetting.findUnique({
    where: { key: VPS_MAX_SNAPSHOTS_SETTING },
  });
  const value = parseMaxSnapshots(row?.value);
  cachedSnapshots = { at: Date.now(), value };
  return value;
}

/**
 * Staff: change how many snapshots a server may keep. Lowering it keeps the snapshots servers
 * already have; only new ones are refused while a server is at or above the cap.
 */
export async function setVpsMaxSnapshots(
  adminUserId: string,
  maxSnapshots: number,
): Promise<number> {
  await requireAdminPermission(adminUserId, "compute:write");
  if (
    !Number.isInteger(maxSnapshots) ||
    maxSnapshots < VPS_MIN_MAX_SNAPSHOTS ||
    maxSnapshots > VPS_MAX_MAX_SNAPSHOTS
  )
    throw new ValidationError(
      `Snapshots per server: enter a whole number from ${VPS_MIN_MAX_SNAPSHOTS} to ${VPS_MAX_MAX_SNAPSHOTS} (0 turns snapshots off).`,
    );
  cachedSnapshots = null;
  const before = await getVpsMaxSnapshots();
  await prisma.$transaction(async (tx) => {
    await tx.platformSetting.upsert({
      where: { key: VPS_MAX_SNAPSHOTS_SETTING },
      create: {
        key: VPS_MAX_SNAPSHOTS_SETTING,
        value: String(maxSnapshots),
        updatedById: adminUserId,
      },
      update: { value: String(maxSnapshots), updatedById: adminUserId },
    });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.vps_max_snapshots_updated",
        targetType: "platform_setting",
        targetId: VPS_MAX_SNAPSHOTS_SETTING,
        metadata: { from: before, to: maxSnapshots },
      },
      tx,
    );
  });
  cachedSnapshots = null;
  return maxSnapshots;
}

/** Staff: change the platform-wide ordering caps. */
export async function setVpsCreateCaps(
  adminUserId: string,
  input: VpsCreateCaps,
): Promise<VpsCreateCaps> {
  await requireAdminPermission(adminUserId, "compute:write");
  const { newOrgServerCap, dailyCreateCap } = input;
  if (
    !Number.isInteger(newOrgServerCap) ||
    newOrgServerCap < VPS_MIN_NEW_ORG_SERVER_CAP ||
    newOrgServerCap > VPS_MAX_NEW_ORG_SERVER_CAP
  )
    throw new ValidationError(
      `Servers before the first payment: enter a whole number from ${VPS_MIN_NEW_ORG_SERVER_CAP} to ${VPS_MAX_NEW_ORG_SERVER_CAP}.`,
    );
  if (
    !Number.isInteger(dailyCreateCap) ||
    dailyCreateCap < VPS_MIN_DAILY_CREATE_CAP ||
    dailyCreateCap > VPS_MAX_DAILY_CREATE_CAP
  )
    throw new ValidationError(
      `Servers per 24 hours: enter a whole number from ${VPS_MIN_DAILY_CREATE_CAP} to ${VPS_MAX_DAILY_CREATE_CAP}.`,
    );
  invalidateVpsCapsCache();
  const before = await getVpsCreateCaps();
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of [
      [VPS_NEW_ORG_SERVER_CAP_SETTING, newOrgServerCap],
      [VPS_DAILY_CREATE_CAP_SETTING, dailyCreateCap],
    ] as const)
      await tx.platformSetting.upsert({
        where: { key },
        create: { key, value: String(value), updatedById: adminUserId },
        update: { value: String(value), updatedById: adminUserId },
      });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.vps_create_caps_updated",
        targetType: "platform_setting",
        targetId: "vps.create_caps",
        metadata: { from: { ...before }, to: { newOrgServerCap, dailyCreateCap } },
      },
      tx,
    );
  });
  invalidateVpsCapsCache();
  return { newOrgServerCap, dailyCreateCap };
}

/** Whether the organization has at least one successful payment. */
export async function hasSuccessfulPayment(
  organizationId: string,
  db: TransactionClient = prisma,
): Promise<boolean> {
  const n = await db.payment.count({ where: { organizationId, status: "SUCCEEDED" }, take: 1 });
  return n > 0;
}

export type OrgVpsLimits = VpsLimits & { paid: boolean };

/** The ordering limits that apply to one organization now. */
export async function orgVpsLimits(
  organizationId: string,
  db: TransactionClient = prisma,
): Promise<OrgVpsLimits> {
  const [org, paid, caps] = await Promise.all([
    db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { vpsServerLimit: true, vpsDailyCreateLimit: true },
    }),
    hasSuccessfulPayment(organizationId, db),
    getVpsCreateCaps(),
  ]);
  return {
    ...vpsLimitsFor({
      maxPerOrg: MAX_SERVERS_PER_ORG(),
      ...caps,
      paid,
      serverLimitOverride: org.vpsServerLimit,
      dailyLimitOverride: org.vpsDailyCreateLimit,
    }),
    paid,
  };
}

/** Raised when an order would go over a server limit. API code `server_limit_reached` (403). */
export class ServerLimitError extends ServiceError {
  constructor(message: string) {
    super("server_limit_reached", message, 403);
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Throws ServerLimitError when the organization may not create another server now. Call it inside
 * the order transaction, after locking the organization row. Staff test servers skip the
 * new-account and daily caps (they still count towards them for later customer orders).
 */
export async function assertCanCreateServer(
  tx: TransactionClient,
  organizationId: string,
  opts: { staffTest?: boolean; now?: Date } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const limits = await orgVpsLimits(organizationId, tx);
  const servers =
    opts.staffTest && limits.serversReason === "new_org" ? MAX_SERVERS_PER_ORG() : limits.servers;
  const running = await tx.vpsInstance.count({ where: { organizationId, deletedAt: null } });
  if (running >= servers) {
    if (limits.serversReason !== "new_org" || opts.staffTest)
      throw new ServerLimitError(
        servers === 0
          ? "This organization cannot order servers. Contact support."
          : `An organization can run up to ${plural(servers, "server")}. Contact support to raise the limit.`,
      );
    const after = MAX_SERVERS_PER_ORG();
    throw new ServerLimitError(
      servers === 0
        ? "Add credits to the wallet before ordering a server: new organizations can order once their first payment has gone through."
        : `Until its first payment goes through, an organization can run up to ${plural(servers, "server")}. Add credits to the wallet to raise the limit to ${after}, or contact support.`,
    );
  }
  if (opts.staffTest) return;

  const since = new Date(now.getTime() - DAY_MS);
  const recent = await tx.vpsInstance.findMany({
    where: { organizationId, createdAt: { gt: since } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  if (limits.perDay < 1)
    throw new ServerLimitError("This organization cannot order servers. Contact support.");
  if (recent.length >= limits.perDay) {
    // The order that frees a slot: once it is more than 24 hours old, one fewer is in the window.
    const freeing = recent[recent.length - limits.perDay]!.createdAt.getTime() + DAY_MS;
    const hours = Math.max(1, Math.ceil((freeing - now.getTime()) / 3_600_000));
    throw new ServerLimitError(
      `An organization can create up to ${plural(limits.perDay, "server")} in 24 hours. You can create another in about ${plural(hours, "hour")}, or contact support to raise the limit.`,
    );
  }
}
