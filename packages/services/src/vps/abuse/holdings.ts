import { prisma, type TransactionClient } from "@inrent/db";

/**
 * The record of which customer held each public IP and when (VpsIpHolding). It is what INRENT hands
 * over when CERT-In asks who had an address at a given time, so it is kept 5 years after `to`.
 *
 * Every place that gives an address to a server or takes it away records it here, in the same
 * transaction as the address update where there is one. The hourly janitor repairs drift
 * (repairIpHoldings).
 */

type Db = Pick<TransactionClient, "vpsIpAddress" | "vpsIpHolding">;

/** Opens a holding for each address (by VpsIpAddress id) the server has just taken. */
export async function openIpHoldings(
  tx: Db,
  server: { id: string; organizationId: string },
  ipIds: string[],
  at = new Date(),
): Promise<void> {
  if (!ipIds.length) return;
  const rows = await tx.vpsIpAddress.findMany({
    where: { id: { in: ipIds } },
    select: { address: true },
  });
  await tx.vpsIpHolding.createMany({
    data: rows.map((r) => ({
      address: r.address,
      instanceId: server.id,
      organizationId: server.organizationId,
      from: at,
    })),
  });
}

/**
 * Closes the server's open holdings: all of them, or those of the given addresses. Not async, so it
 * can go into a batch `$transaction([...])`.
 */
export function closeIpHoldings(
  tx: Pick<TransactionClient, "vpsIpHolding">,
  instanceId: string,
  addresses?: string[],
  at = new Date(),
) {
  return tx.vpsIpHolding.updateMany({
    where: { instanceId, to: null, ...(addresses ? { address: { in: addresses } } : {}) },
    data: { to: at },
  });
}

/** Within this long of now the current holder is trusted when no holding covers the time. */
const CURRENT_HOLDER_MS = 5 * 60_000;

/** Who held `address` at `at`, or null. */
export async function ipHolderAt(
  address: string,
  at: Date,
  now = new Date(),
): Promise<{ instanceId: string; organizationId: string } | null> {
  const held = await prisma.vpsIpHolding.findFirst({
    where: { address, from: { lte: at }, OR: [{ to: null }, { to: { gt: at } }] },
    orderBy: { from: "desc" },
    select: { instanceId: true, organizationId: true },
  });
  if (held) return held;
  // A server that has just taken the address may not have a holding yet (or it drifted and the
  // janitor has not run): only then, and only for a moment ago, the address's holder counts.
  if (Math.abs(now.getTime() - at.getTime()) > CURRENT_HOLDER_MS) return null;
  const ip = await prisma.vpsIpAddress.findUnique({
    where: { address },
    select: { status: true, instance: { select: { id: true, organizationId: true } } },
  });
  if (ip?.status !== "ASSIGNED" || !ip.instance) return null;
  return { instanceId: ip.instance.id, organizationId: ip.instance.organizationId };
}

/**
 * Repairs drift between the addresses and the holdings: an ASSIGNED address with no open holding
 * for its server gets one (from now, as nothing better is known), and an open holding whose address
 * no longer belongs to that server is closed. Run hourly by the janitor.
 */
export async function repairIpHoldings(
  now = new Date(),
): Promise<{ opened: number; closed: number }> {
  const closed = await prisma.$executeRaw`
    UPDATE "VpsIpHolding" h SET "to" = ${now}
    WHERE h."to" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "VpsIpAddress" a
      WHERE a.address = h.address AND a."instanceId" = h."instanceId" AND a.status = 'ASSIGNED')`;
  const opened = await prisma.$executeRaw`
    INSERT INTO "VpsIpHolding" (id, address, "instanceId", "organizationId", "from")
    SELECT gen_random_uuid(), a.address, i.id, i."organizationId", ${now}
    FROM "VpsIpAddress" a JOIN "VpsInstance" i ON i.id = a."instanceId"
    WHERE a.status = 'ASSIGNED' AND NOT EXISTS (
      SELECT 1 FROM "VpsIpHolding" h
      WHERE h.address = a.address AND h."instanceId" = a."instanceId" AND h."to" IS NULL)`;
  return { opened, closed };
}
