import { prisma, type Prisma, type TransactionClient, type VpsInstanceStatus } from "@inrent/db";
import { VPS_JOB_PRIORITY } from "./lanes";

/**
 * The pool of public IPv4 addresses, and the "network.apply" job that puts a server's extra ones in
 * place (jobs.ts).
 *
 * An address goes FREE → ASSIGNED → FREE. `releasedAt` is when its last server let go of it. On an
 * ASSIGNED address it means "being removed": the customer no longer has it or pays for it, but it
 * stays out of the pool until it has left the server's allow-list.
 */

/** An address a server has (not one that is being removed). */
export const heldIp = { releasedAt: null } satisfies Prisma.VpsIpAddressWhereInput;

/** What an address loses when it leaves its server. */
export const UNASSIGNED_IP = {
  instanceId: null,
  isPrimary: false,
  paidThrough: null,
  priceMonthlyCents: null,
  configuredAt: null,
  configNote: null,
  rdns: "",
};

/** What an address gets when a server takes it. */
export const ASSIGNED_IP = { status: "ASSIGNED", releasedAt: null, configuredAt: null, configNote: null } as const;

/**
 * Locks up to `count` free addresses of a region until the transaction ends; addresses another
 * order is taking right now are passed over. Never-used ones first, then the one released longest
 * ago, so a just-used address is not handed straight on.
 */
export async function takeFreeIps(tx: TransactionClient, regionId: string, count: number): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id::text FROM "VpsIpAddress" WHERE "regionId" = ${regionId}::uuid AND status = 'FREE' AND version = 4
    ORDER BY "releasedAt" NULLS FIRST, "createdAt", address LIMIT ${count} FOR UPDATE SKIP LOCKED`;
  return rows.map((r) => r.id);
}

export const notEnoughIps = (free: number): string =>
  free
    ? `Only ${free} extra IP address${free === 1 ? " is" : "es are"} free in this region right now. Choose fewer, or contact support.`
    : "No extra IP addresses are free in this region right now. Contact support.";

// ── Setting them up in the server ────────────────────────────────────────────

/** With its back-off (15 s, doubling) a job asks a server that is still starting for 8 minutes. */
const APPLY_ATTEMPTS = 6;
/** A server that does not let INRENT in is tried again every hour for this long, then at its next start. */
const KEEP_TRYING_MS = 24 * 3_600_000;

type Server = { id: string; organizationId: string };

/** Queues a network.apply now (or in `delayMs`), bringing forward one that already waits. */
export async function queueNetworkApply(
  tx: TransactionClient,
  server: Server,
  opts: { delayMs?: number; payload?: Prisma.InputJsonObject } = {},
): Promise<void> {
  const runAt = new Date(Date.now() + (opts.delayMs ?? 0));
  if (!opts.payload) {
    // One that waits for a retry reads everything fresh when it runs.
    const moved = await tx.vpsJob.updateMany({
      where: { instanceId: server.id, kind: "network.apply", status: "QUEUED" },
      data: { runAt, attempts: 0, maxAttempts: APPLY_ATTEMPTS, priority: VPS_JOB_PRIORITY.INTERACTIVE },
    });
    if (moved.count) return;
  }
  await tx.vpsJob.create({
    data: {
      kind: "network.apply",
      instanceId: server.id,
      organizationId: server.organizationId,
      payload: opts.payload ?? {},
      maxAttempts: APPLY_ATTEMPTS,
      runAt,
    },
  });
}

/** A change of the extra addresses that still has to reach the server. */
const unfinished = {
  OR: [
    { networkPendingAt: { not: null } },
    { ips: { some: { isPrimary: false, configuredAt: null } } },
    { ips: { some: { releasedAt: { not: null } } } },
  ],
} satisfies Prisma.VpsInstanceWhereInput;

/** After a server started, or finished its first boot: queues what could not be set up before. */
export async function applyNetworkAfterStart(
  server: Server,
  tx: TransactionClient = prisma,
  delayMs = 20_000,
): Promise<void> {
  const due = await tx.vpsInstance.count({ where: { AND: [{ id: server.id, deletedAt: null }, unfinished] } });
  if (due) await queueNetworkApply(tx, server, { delayMs });
}

/**
 * After a restore replaced a server's disk: it may hold an older list of extra addresses, or none,
 * so everything is set up again. Servers that never had an extra address are left alone.
 */
export async function networkDiskReplaced(tx: TransactionClient, server: Server): Promise<void> {
  const [extra, before] = await Promise.all([
    tx.vpsIpAddress.count({ where: { instanceId: server.id, isPrimary: false } }),
    tx.vpsJob.count({ where: { instanceId: server.id, kind: "network.apply" } }),
  ]);
  if (!extra && !before) return;
  await tx.vpsIpAddress.updateMany({
    where: { instanceId: server.id, isPrimary: false },
    data: { configuredAt: null, configNote: null },
  });
  await tx.vpsInstance.update({ where: { id: server.id }, data: { networkPendingAt: new Date() } });
}

/** Statuses whose VM can take a change of its allow-list. */
const SETTLED: VpsInstanceStatus[] = ["RUNNING", "STOPPED", "SUSPENDED", "ERROR"];

/**
 * Queues network.apply again for servers it did not finish on (the hypervisor was down, a worker
 * died, the guest agent did not answer). An address being removed is tried until it is back in the
 * pool. Run hourly by the janitor.
 */
export async function reconcileNetworks(now = new Date()): Promise<number> {
  const servers = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      driverRef: { not: null },
      jobs: { none: { kind: "network.apply", status: { in: ["QUEUED", "RUNNING"] } } },
      OR: [
        { status: { in: SETTLED }, ips: { some: { releasedAt: { not: null } } } },
        {
          status: "RUNNING",
          guestSetupStartedAt: null,
          bootMode: "DISK",
          networkPendingAt: { not: null },
          OR: [
            { networkPendingAt: { gt: new Date(now.getTime() - KEEP_TRYING_MS) } },
            // Never got an answer about these: the machine itself was down.
            { ips: { some: { isPrimary: false, configuredAt: null, configNote: null } } },
          ],
        },
      ],
    },
    select: { id: true, organizationId: true },
    take: 500,
  });
  if (servers.length)
    await prisma.vpsJob.createMany({
      data: servers.map((s) => ({
        kind: "network.apply",
        instanceId: s.id,
        organizationId: s.organizationId,
        maxAttempts: 2,
        priority: VPS_JOB_PRIORITY.BACKGROUND,
      })),
    });
  return servers.length;
}
