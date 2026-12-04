import { formatLifecycleDate, formatMoney, formatPaise } from "@inrent/core";
import { prisma, type TransactionClient, type VpsInstanceStatus } from "@inrent/db";
import { recordAudit } from "../audit";
import { applyLedgerEntry, notifyLowBalance } from "../billing";
import { notify } from "../notifications";
import { busyVpsJobWhere } from "./lanes";
import { getSuspendedDeleteDays } from "./lifecycle";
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
 *   suspended (powered off, disks kept), after a warning. Adding credits that cover a day of the
 *   servers brings them back automatically (enforceVpsBalances). Servers left suspended for
 *   "vps.suspended_delete_days" days are deleted, after reminders (lifecycle.ts).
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
 *
 * A discount that has ended by `now` is ended first (endVpsDiscount): the hours up to its end are
 * charged at the discounted price, the rest at the list price.
 */
export async function settleInstance(
  instanceId: string,
  opts: { final?: boolean; now?: Date } = {},
): Promise<SettleResult> {
  const now = opts.now ?? new Date();
  const discount = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: { discountEndsAt: true },
  });
  if (discount?.discountEndsAt && discount.discountEndsAt <= now) {
    const first = await endVpsDiscount(instanceId, now);
    if (!first.ended && first.endsAt) {
      // Could not end it yet (another charge kept moving the cursor): charge no further than its
      // end, at the discounted price; the next run ends it and charges the rest at the list price.
      return settleCore(instanceId, { final: opts.final, now: first.endsAt });
    }
  }
  return settleCore(instanceId, { final: opts.final, now });
}

async function settleCore(
  instanceId: string,
  opts: { final?: boolean; now: Date },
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
  const now = opts.now;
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

  const result = await prisma.$transaction(async (tx) => {
    // Optimistic lock on the cursor: if another run moved it, this one charges nothing.
    const moved = await tx.vpsInstance.updateMany({
      where: { id: inst.id, billedThrough: inst.billedThrough },
      data: { billedThrough: bill.billedThrough },
    });
    if (moved.count === 0) return { chargedNano: 0n, hours: 0, balanceAfterNano: null };
    let balanceAfterNano: bigint | null = null;
    if (bill.totalNano > 0n) {
      const entry = await applyLedgerEntry(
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
      if (!entry.duplicate) balanceAfterNano = entry.balanceAfterNano;
    }
    for (const e of bill.entries) {
      if (e.amountNano === 0n) continue;
      await tx.$executeRaw`
        INSERT INTO "SpendCounter" ("scope", "scopeId", "period", "spentNano", "updatedAt")
        VALUES ('vps', ${inst.id}, ${e.period}, ${e.amountNano}, now())
        ON CONFLICT ("scope", "scopeId", "period")
        DO UPDATE SET "spentNano" = "SpendCounter"."spentNano" + EXCLUDED."spentNano", "updatedAt" = now()`;
    }
    return { chargedNano: bill.totalNano, hours: bill.hours, balanceAfterNano };
  });
  // After the commit: the alert (notification, email, webhook) must not run inside, or roll back
  // with, the billing transaction, and must never break the billing sweep.
  if (result.balanceAfterNano !== null && result.chargedNano > 0n) {
    try {
      await notifyLowBalance(inst.organizationId, result.balanceAfterNano + result.chargedNano, result.balanceAfterNano, { autoRecharge: true });
    } catch (err) {
      console.error(`Could not check the low balance after a VPS charge: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { chargedNano: result.chargedNano, hours: result.hours };
}

// ── Discounts ending ─────────────────────────────────────────────────────────

/**
 * Ends a server's coupon or offer discount once its end date has passed: the hours up to the end
 * are charged at the discounted price (a started hour rounded up, in the customer's favour), then
 * the server's price goes back to its list price and the organization is told. Safe to run twice
 * and from several workers: the price switch happens once, under the server's row lock, and only
 * when no discounted hour before the end is left uncharged (the cursor lock and the per-cursor
 * ledger key mean no hour is charged twice). `endsAt` is the end when it could not be done yet.
 */
export async function endVpsDiscount(
  instanceId: string,
  now = new Date(),
): Promise<{ ended: boolean; endsAt: Date | null }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await prisma.vpsInstance.findUnique({
      where: { id: instanceId },
      select: { discountEndsAt: true, billedThrough: true, status: true, deletedAt: true },
    });
    if (!r?.discountEndsAt || r.discountEndsAt > now) return { ended: false, endsAt: null };
    if (r.deletedAt || !BILLABLE.includes(r.status) || r.billedThrough >= r.discountEndsAt) break;
    await settleCore(instanceId, { final: true, now: r.discountEndsAt });
  }
  const done = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${instanceId}::uuid FOR UPDATE`;
    const r = await tx.vpsInstance.findUnique({
      where: { id: instanceId },
      select: {
        id: true,
        name: true,
        organizationId: true,
        status: true,
        deletedAt: true,
        billedThrough: true,
        backupsEnabled: true,
        priceMonthlyCents: true,
        priceHourlyCents: true,
        listPriceMonthlyCents: true,
        listPriceHourlyCents: true,
        discountEndsAt: true,
        couponId: true,
        coupon: { select: { name: true } },
      },
    });
    if (!r?.discountEndsAt || r.discountEndsAt > now) return { ended: false as const, endsAt: null };
    if (!r.deletedAt && BILLABLE.includes(r.status) && r.billedThrough < r.discountEndsAt)
      return { ended: false as const, endsAt: r.discountEndsAt };
    const to =
      r.listPriceMonthlyCents !== null
        ? { priceMonthlyCents: r.listPriceMonthlyCents, priceHourlyCents: r.listPriceHourlyCents }
        : { priceMonthlyCents: r.priceMonthlyCents, priceHourlyCents: r.priceHourlyCents };
    await tx.vpsInstance.update({
      where: { id: r.id },
      data: { ...to, discountPct: null, discountCents: null, discountEndsAt: null },
    });
    await recordAudit(
      {
        organizationId: r.organizationId,
        actorType: "SYSTEM",
        action: "vps.discount_ended",
        targetType: "vps_instance",
        targetId: r.id,
        metadata: {
          from: { priceMonthlyCents: r.priceMonthlyCents, priceHourlyCents: r.priceHourlyCents },
          to,
          couponId: r.couponId,
          endedAt: r.discountEndsAt.toISOString(),
        },
      },
      tx,
    );
    return { ended: true as const, endsAt: r.discountEndsAt, row: r, to };
  });
  if (!done.ended) return { ended: false, endsAt: done.endsAt };
  const { row, to } = done;
  if (!row.deletedAt) {
    // After the commit, like every notice: it must never undo or block the price switch.
    try {
      const monthly = effectiveMonthlyCents({ priceMonthlyCents: to.priceMonthlyCents, backupsEnabled: row.backupsEnabled });
      await notify({
        organizationId: row.organizationId,
        type: "vps.discount_ended",
        title: `${row.name}: discount ended`,
        body: `The ${row.coupon?.name ?? "discount"} on ${row.name} ended on ${formatLifecycleDate(done.endsAt)}. The server is now billed at its list price, ${formatPaise(monthly)} a month.`,
        link: `/dashboard/vps/${row.id}`,
        dedupeKey: `vps-discount-ended:${row.id}:${done.endsAt.toISOString()}`,
        email: { audience: "billing", actionLabel: "Open server" },
      });
    } catch (err) {
      console.error(`Could not send the discount-ended notice for server ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ended: true, endsAt: done.endsAt };
}

/**
 * The worker's discount sweep (every 15 minutes): ends every discount whose end date has passed,
 * deleted servers included (silently). Idempotent.
 */
export async function sweepVpsDiscounts(now = new Date()): Promise<{ ended: number }> {
  const due = await prisma.vpsInstance.findMany({
    where: { discountEndsAt: { lte: now } },
    select: { id: true },
    orderBy: { discountEndsAt: "asc" },
    take: 500,
  });
  let ended = 0;
  for (const d of due) {
    try {
      if ((await endVpsDiscount(d.id, now)).ended) ended++;
    } catch (err) {
      // One server's problem must not stop the others; the next sweep tries it again.
      console.error(`Could not end the discount of server ${d.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ended };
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

type PricedServer = {
  priceMonthlyCents: number;
  priceHourlyCents: number | null;
  backupsEnabled: boolean;
};

/** One day of what these servers cost (backup surcharge included). */
function dailyNano(servers: PricedServer[]): bigint {
  return servers.reduce((s, x) => s + hourlyNano(effectivePrice(x)) * 24n, 0n);
}

function byOrganization<T extends { organizationId: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) map.set(r.organizationId, [...(map.get(r.organizationId) ?? []), r]);
  return map;
}

async function balancesOf(organizationIds: string[]): Promise<Map<string, bigint>> {
  if (!organizationIds.length) return new Map();
  const rows = await prisma.creditBalance.findMany({
    where: { organizationId: { in: organizationIds } },
    select: { organizationId: true, balanceNano: true },
  });
  return new Map(rows.map((r) => [r.organizationId, r.balanceNano]));
}

const priceSelect = { priceMonthlyCents: true, priceHourlyCents: true, backupsEnabled: true } as const;
const today = () => new Date().toISOString().slice(0, 10);

/**
 * The wallet rules for Cloud VPS, run by the worker every ten minutes:
 * - Warn (once a day) when the wallet covers less than one day of the organization's servers.
 * - Suspend (power off, disks kept) when the wallet is more than one day of their cost below zero.
 * - Resume servers suspended for billing once the wallet covers at least one day of what all the
 *   organization's servers cost — not merely "above zero", which would start them only to suspend
 *   them again a few hours later.
 * Free servers (staff test servers, price 0) are never suspended for billing.
 */
export async function enforceVpsBalances(): Promise<{
  suspended: number;
  resumed: number;
  warned: number;
}> {
  let suspended = 0;
  let warned = 0;

  const active = await prisma.vpsInstance.findMany({
    where: { deletedAt: null, status: { in: ["RUNNING", "STOPPED"] } },
    select: {
      id: true,
      organizationId: true,
      ...priceSelect,
      // A queued automatic backup does not hold the suspension back: the suspend overtakes it.
      jobs: { where: busyVpsJobWhere, select: { id: true } },
    },
  });
  const orgs = byOrganization(active);
  const balances = await balancesOf([...orgs.keys()]);

  for (const [organizationId, servers] of orgs) {
    const daily = dailyNano(servers);
    if (daily === 0n) continue; // Only free servers: nothing is billed, nothing to enforce.
    const balance = balances.get(organizationId) ?? 0n;

    if (-balance > daily) {
      let orgSuspended = 0;
      for (const s of servers) {
        // Busy servers wait for the next round; free ones (staff test servers) are never suspended.
        if (s.jobs.length || hourlyNano(effectivePrice(s)) === 0n) continue;
        await settleInstance(s.id, { final: true });
        await prisma.vpsJob.create({
          data: {
            kind: "instance.suspend",
            instanceId: s.id,
            organizationId,
            payload: { reason: "billing" },
          },
        });
        suspended++;
        orgSuspended++;
      }
      // Servers busy with a job are skipped this round: only say "suspended" when one really was.
      if (orgSuspended > 0) {
        // The balance after the final charges above, and the amount resumeFundedVpsServers needs:
        // adding what the notice says must be enough to start the servers again.
        const fresh = (await balancesOf([organizationId])).get(organizationId) ?? 0n;
        const topUp = (await vpsResumeThresholdNano(organizationId)) - fresh;
        const deleteDays = await getSuspendedDeleteDays();
        const kept = deleteDays
          ? `their disks are kept for ${deleteDays} days, after which the servers are deleted`
          : "their disks are kept";
        await notify({
          organizationId,
          type: "vps.suspended",
          title: "Servers suspended: wallet is empty",
          body: `Your balance is ${formatMoney(fresh)}. Your Cloud VPS servers were powered off; ${kept}. Add ${formatMoney(topUp)} or more (one day of their cost above zero) and they start again automatically within ten minutes.`,
          link: "/dashboard/billing",
          dedupeKey: `vps-suspended:${organizationId}:${today()}`,
          email: {
            audience: "billing",
            subject: "Action needed: your INRENT servers were suspended",
            actionLabel: "Add credits",
          },
        });
      }
      continue;
    }

    if (balance < daily) {
      // Hours until the wallet is one day of server cost below zero, when servers are powered off.
      const hourly = daily / 24n;
      const hoursLeft = hourly > 0n ? Number((balance + daily) / hourly) : 0;
      // The billing sweep that ran just before may have sent the generic low-balance email today
      // (same audience, same "add credits"): keep this notice in the app, but send one email.
      const genericSent = await prisma.notification.findFirst({
        where: { organizationId, dedupeKey: `credit.low:${organizationId}:${today()}` },
        select: { id: true },
      });
      const sent = await notify({
        organizationId,
        type: "vps.balance_low",
        title: "Your servers will be suspended soon",
        body: `Your wallet has ${formatMoney(balance)}, less than one day of your Cloud VPS servers (${formatMoney(daily)} a day). If nothing is added, they are powered off in about ${hoursLeft} hour${hoursLeft === 1 ? "" : "s"}. Their disks are kept.`,
        link: "/dashboard/billing",
        dedupeKey: `vps-balance-low:${organizationId}:${today()}`,
        email: genericSent
          ? undefined
          : {
              audience: "billing",
              subject: "Add credits to keep your INRENT servers running",
              actionLabel: "Add credits",
            },
      });
      if (sent) warned++;
    }
  }

  const resumed = await resumeFundedVpsServers();
  return { suspended, resumed, warned };
}

/**
 * Starts servers that were suspended for billing, in organizations (one, or all) whose wallet now
 * covers one day of every server they have. Organizations that are suspended or closed are skipped.
 */
export async function resumeFundedVpsServers(organizationId?: string): Promise<number> {
  const parked = await prisma.vpsInstance.findMany({
    where: {
      ...(organizationId ? { organizationId } : {}),
      deletedAt: null,
      status: "SUSPENDED",
      suspendedReason: "billing",
      organization: { suspendedAt: null, deletedAt: null },
      jobs: { none: { status: { in: ["QUEUED", "RUNNING"] } } },
    },
    select: { id: true, organizationId: true, ...priceSelect },
  });
  if (!parked.length) return 0;
  const orgs = byOrganization(parked);
  const ids = [...orgs.keys()];
  const [balances, running] = await Promise.all([
    balancesOf(ids),
    prisma.vpsInstance.findMany({
      where: { organizationId: { in: ids }, deletedAt: null, status: { in: ["RUNNING", "STOPPED"] } },
      select: { organizationId: true, ...priceSelect },
    }),
  ]);
  const runningByOrg = byOrganization(running);
  let resumed = 0;
  for (const [org, servers] of orgs) {
    const balance = balances.get(org) ?? 0n;
    // Free servers (staff test servers) cost the wallet nothing: they start whatever its balance.
    const free = servers.filter((s) => hourlyNano(effectivePrice(s)) === 0n);
    const paid = servers.filter((s) => hourlyNano(effectivePrice(s)) !== 0n);
    const needed = dailyNano([...paid, ...(runningByOrg.get(org) ?? [])]);
    const funded = paid.length > 0 && balance > 0n && balance >= needed;
    for (const s of [...free, ...(funded ? paid : [])]) {
      await prisma.vpsJob.create({
        data: { kind: "instance.unsuspend", instanceId: s.id, organizationId: org, payload: {} },
      });
      resumed++;
    }
  }
  return resumed;
}

/**
 * What the wallet must hold for resumeFundedVpsServers to start an organization's servers that
 * are suspended for billing: one day of every paid server it has running, stopped or parked.
 * Servers whose suspension is queued but has not run yet still count, as running ones.
 */
export async function vpsResumeThresholdNano(
  organizationId: string,
  db: TransactionClient = prisma,
): Promise<bigint> {
  const servers = await db.vpsInstance.findMany({
    where: {
      organizationId,
      deletedAt: null,
      OR: [
        { status: { in: ["RUNNING", "STOPPED"] } },
        { status: "SUSPENDED", suspendedReason: "billing" },
      ],
    },
    select: priceSelect,
  });
  return dailyNano(servers);
}

/** Queued jobs that would start a server again (an unsuspend from staff is staff's own decision). */
function startsServer(job: { kind: string; payload: unknown }): boolean {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  if (job.kind === "instance.unsuspend") return payload.reason !== "admin";
  if (job.kind === "instance.power") return payload.action === "start" || payload.action === "reboot";
  return job.kind === "snapshot.restore" || job.kind === "backup.restore";
}

/**
 * Powers off every server of an organization that staff suspended (abuse, chargebacks). Servers
 * already off for billing switch to the organization's reason, so a top-up cannot start them.
 * Returns how many servers are being powered off. The organization's own notice (admin.ts) says
 * so; nothing is sent from here.
 *
 * Queued jobs that would start a server again are cancelled first. The handlers refuse to start a
 * server of a suspended organization as well, which covers a job already running: it finishes
 * before the suspend queued here, and the suspend then stops whatever VM it left running.
 * Builds (provision, reinstall) are left to finish: they leave the VM off while it is held.
 */
export async function holdOrganizationServers(organizationId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const queued = await tx.vpsJob.findMany({
      where: {
        organizationId,
        status: "QUEUED",
        kind: { in: ["instance.unsuspend", "instance.power", "snapshot.restore", "backup.restore"] },
      },
      select: { id: true, kind: true, payload: true },
    });
    const cancel = queued.filter(startsServer);
    if (cancel.length) {
      await tx.vpsJob.updateMany({
        where: { id: { in: cancel.map((j) => j.id) }, status: "QUEUED" },
        data: {
          status: "FAILED",
          error: "Cancelled: organization suspended",
          finishedAt: new Date(),
        },
      });
      // A cancelled restore leaves its copy as it was, ready to restore later.
      const snapshotIds = cancel
        .filter((j) => j.kind.endsWith(".restore"))
        .map((j) => String((j.payload as Record<string, unknown> | null)?.snapshotId ?? ""))
        .filter(Boolean);
      if (snapshotIds.length)
        await tx.vpsSnapshot.updateMany({
          where: { id: { in: snapshotIds }, status: "RESTORING" },
          data: { status: "READY" },
        });
    }
    await tx.vpsInstance.updateMany({
      where: { organizationId, deletedAt: null, status: "SUSPENDED", suspendedReason: "billing" },
      data: { suspendedReason: "org" },
    });
    // ERROR and DELETING servers run nothing. A server busy with another job is suspended right
    // after it (jobs of one server run one at a time).
    const servers = await tx.vpsInstance.findMany({
      where: {
        organizationId,
        deletedAt: null,
        status: { in: ["RUNNING", "STOPPED", "PROVISIONING", "REINSTALLING"] },
      },
      select: { id: true },
    });
    if (!servers.length) return 0;
    await tx.vpsJob.createMany({
      data: servers.map((s) => ({
        kind: "instance.suspend",
        instanceId: s.id,
        organizationId,
        payload: { reason: "org" },
      })),
    });
    return servers.length;
  });
}

/**
 * Undoes holdOrganizationServers when the organization is restored: its servers go back under the
 * wallet's rules and start now if the wallet covers a day of them, otherwise once it does.
 */
export async function releaseOrganizationServers(organizationId: string): Promise<number> {
  // Suspensions that were queued but have not run yet are no longer wanted.
  await prisma.vpsJob.updateMany({
    where: {
      organizationId,
      kind: "instance.suspend",
      status: "QUEUED",
      payload: { path: ["reason"], equals: "org" },
    },
    data: { status: "FAILED", error: "Cancelled: organization restored", finishedAt: new Date() },
  });
  // Back under the wallet's rules, the suspension clock starts now: the time spent held for the
  // organization does not count towards deleting a server left suspended for billing.
  const moved = await prisma.vpsInstance.updateMany({
    where: { organizationId, deletedAt: null, status: "SUSPENDED", suspendedReason: "org" },
    data: { suspendedReason: "billing", suspendedAt: new Date() },
  });
  if (moved.count) await resumeFundedVpsServers(organizationId);
  return moved.count;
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
