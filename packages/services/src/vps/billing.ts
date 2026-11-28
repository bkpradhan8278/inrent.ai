import { formatMoney } from "@inrent/core";
import { prisma, type VpsInstanceStatus } from "@inrent/db";
import { applyLedgerEntry } from "../billing";
import { notify } from "../notifications";
import { accrue, effectiveMonthlyCents, effectivePrice, hourlyNano } from "./pricing";

/**
 * Cloud VPS billing — paid from the organization's one wallet (CreditBalance), like AI usage.
 *
 * - Billable states: RUNNING, STOPPED (resources stay reserved) and REINSTALLING. A server is not
 *   billed while provisioning, after a failed provision, while suspended or once deleted.
 * - Each server has a cursor, `billedThrough`. A charge covers the hours after it and advances it
 *   in the same transaction; the ledger idempotency key is the cursor itself, so a retried or
 *   concurrent run can never charge an hour twice.
 * - The monthly cap is tracked per server per calendar month in SpendCounter (scope "vps").
 * - A wallet that runs more than about one day of server use into debt gets its servers
 *   suspended (powered off, disks kept). Adding credits brings them back automatically.
 */

export const BILLABLE: VpsInstanceStatus[] = ["RUNNING", "STOPPED", "REINSTALLING"];
const intervalHours = () => Math.max(1, Number(process.env.VPS_BILLING_INTERVAL_HOURS ?? 6));

export interface SettleResult {
  chargedNano: bigint;
  hours: number;
}

/**
 * Charges a server for the hours since its cursor. `final` rounds a started hour up (delete,
 * suspend). Safe to call at any time and from several processes at once.
 */
export async function settleInstance(
  instanceId: string,
  opts: { final?: boolean; now?: Date } = {},
): Promise<SettleResult> {
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: {
      id: true,
      organizationId: true,
      name: true,
      status: true,
      priceMonthlyCents: true,
      priceHourlyCents: true,
      backupsEnabled: true,
      billedThrough: true,
      deletedAt: true,
    },
  });
  if (!inst || inst.deletedAt || !BILLABLE.includes(inst.status))
    return { chargedNano: 0n, hours: 0 };
  const now = opts.now ?? new Date();
  const preview = accrue({
    ...effectivePrice(inst),
    from: inst.billedThrough,
    to: now,
    final: opts.final,
  });
  if (preview.hours === 0) return { chargedNano: 0n, hours: 0 };

  const counters = await prisma.spendCounter.findMany({
    where: { scope: "vps", scopeId: inst.id, period: { in: preview.entries.map((e) => e.period) } },
  });
  const spentByPeriod = Object.fromEntries(counters.map((c) => [c.period, c.spentNano]));
  const bill = accrue({
    ...effectivePrice(inst),
    from: inst.billedThrough,
    to: now,
    final: opts.final,
    spentByPeriod,
  });

  return prisma.$transaction(async (tx) => {
    // Optimistic lock on the cursor: if another run moved it, this one charges nothing.
    const moved = await tx.vpsInstance.updateMany({
      where: { id: inst.id, billedThrough: inst.billedThrough },
      data: { billedThrough: bill.billedThrough },
    });
    if (moved.count === 0) return { chargedNano: 0n, hours: 0 };
    if (bill.totalNano > 0n) {
      await applyLedgerEntry(
        {
          organizationId: inst.organizationId,
          type: "USAGE",
          amountNano: -bill.totalNano,
          description: `Cloud VPS · ${inst.name} · ${bill.hours} h`,
          idempotencyKey: `vps:${inst.id}:${inst.billedThrough.toISOString()}`,
          metadata: {
            product: "vps",
            instanceId: inst.id,
            hours: bill.hours,
            from: inst.billedThrough.toISOString(),
            to: bill.billedThrough.toISOString(),
          },
        },
        tx,
      );
    }
    for (const e of bill.entries) {
      if (e.amountNano === 0n) continue;
      await tx.$executeRaw`
        INSERT INTO "SpendCounter" ("scope", "scopeId", "period", "spentNano", "updatedAt")
        VALUES ('vps', ${inst.id}, ${e.period}, ${e.amountNano}, now())
        ON CONFLICT ("scope", "scopeId", "period")
        DO UPDATE SET "spentNano" = "SpendCounter"."spentNano" + EXCLUDED."spentNano", "updatedAt" = now()`;
    }
    return { chargedNano: bill.totalNano, hours: bill.hours };
  });
}

/** Charges every billable server whose cursor is at least one billing interval old. */
export async function sweepVpsBilling(
  now = new Date(),
): Promise<{ charged: number; totalNano: bigint }> {
  const due = await prisma.vpsInstance.findMany({
    where: {
      deletedAt: null,
      status: { in: BILLABLE },
      billedThrough: { lte: new Date(now.getTime() - intervalHours() * 3_600_000) },
    },
    select: { id: true },
    take: 2000,
  });
  let charged = 0;
  let totalNano = 0n;
  for (const d of due) {
    const r = await settleInstance(d.id, { now });
    if (r.chargedNano > 0n) {
      charged++;
      totalNano += r.chargedNano;
    }
  }
  return { charged, totalNano };
}

/** Suspends servers of wallets deep in debt and resumes them once the wallet is positive again. */
export async function enforceVpsBalances(): Promise<{ suspended: number; resumed: number }> {
  let suspended = 0;
  let resumed = 0;

  const debtors = await prisma.$queryRaw<Array<{ organizationId: string; balanceNano: bigint }>>`
    SELECT b."organizationId"::text AS "organizationId", b."balanceNano"
    FROM "CreditBalance" b
    WHERE b."balanceNano" < 0
      AND EXISTS (SELECT 1 FROM "VpsInstance" i WHERE i."organizationId" = b."organizationId" AND i."deletedAt" IS NULL AND i.status IN ('RUNNING', 'STOPPED'))`;
  for (const d of debtors) {
    const servers = await prisma.vpsInstance.findMany({
      where: {
        organizationId: d.organizationId,
        deletedAt: null,
        status: { in: ["RUNNING", "STOPPED"] },
      },
      select: {
        id: true,
        priceMonthlyCents: true,
        priceHourlyCents: true,
        backupsEnabled: true,
        jobs: { where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } },
      },
    });
    // Grace: one day of what these servers cost.
    const grace = servers.reduce((s, x) => s + hourlyNano(effectivePrice(x)) * 24n, 0n);
    if (-d.balanceNano <= grace) continue;
    for (const s of servers) {
      if (s.jobs.length) continue;
      await settleInstance(s.id, { final: true });
      await prisma.vpsJob.create({
        data: {
          kind: "instance.suspend",
          instanceId: s.id,
          organizationId: d.organizationId,
          payload: { reason: "billing" },
        },
      });
      suspended++;
    }
    if (servers.length) {
      await notify({
        organizationId: d.organizationId,
        type: "vps.suspended",
        title: "Servers suspended: wallet is empty",
        body: `Your balance is ${formatMoney(d.balanceNano)}. Your Cloud VPS servers were powered off; their disks are kept. Add credits and they start again automatically.`,
        link: "/dashboard/billing",
        dedupeKey: `vps-suspended:${d.organizationId}:${new Date().toISOString().slice(0, 10)}`,
        email: { audience: "billing", subject: "Action needed: your INRENT servers were suspended", actionLabel: "Add credits" },
      });
    }
  }

  const back = await prisma.$queryRaw<Array<{ id: string; organizationId: string }>>`
    SELECT i.id::text, i."organizationId"::text AS "organizationId"
    FROM "VpsInstance" i JOIN "CreditBalance" b ON b."organizationId" = i."organizationId"
    WHERE i."deletedAt" IS NULL AND i.status = 'SUSPENDED' AND i."suspendedReason" = 'billing' AND b."balanceNano" > 0
      AND NOT EXISTS (SELECT 1 FROM "VpsJob" j WHERE j."instanceId" = i.id AND j.status IN ('QUEUED', 'RUNNING'))`;
  for (const b of back) {
    await prisma.vpsJob.create({
      data: {
        kind: "instance.unsuspend",
        instanceId: b.id,
        organizationId: b.organizationId,
        payload: {},
      },
    });
    resumed++;
  }
  return { suspended, resumed };
}

/** What the organization's servers cost: this month so far and the projected monthly run-rate. */
export async function vpsSpendSummary(organizationId: string) {
  const period = new Date().toISOString().slice(0, 7);
  const [servers, month] = await Promise.all([
    prisma.vpsInstance.findMany({
      where: { organizationId, deletedAt: null },
      select: { id: true, status: true, priceMonthlyCents: true, backupsEnabled: true },
    }),
    prisma.$queryRaw<Array<{ total: bigint | null }>>`
      SELECT sum(-"amountNano")::bigint AS total FROM "CreditTransaction"
      WHERE "organizationId" = ${organizationId}::uuid AND type = 'USAGE' AND metadata->>'product' = 'vps'
        AND "createdAt" >= date_trunc('month', now())`,
  ]);
  const billable = servers.filter((s) => BILLABLE.includes(s.status));
  return {
    period,
    servers: servers.length,
    monthToDateNano: month[0]?.total ?? 0n,
    monthlyRunRateCents: billable.reduce((s, x) => s + effectiveMonthlyCents(x), 0),
  };
}
