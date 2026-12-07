import {
  formatLifecycleDate,
  formatTrafficBytes,
  VPS_TRAFFIC_SLOW_MBPS,
  vpsTrafficDelta,
  vpsTrafficLevel,
  vpsTrafficResetsAt,
  type VpsTrafficLevel,
} from "@inrent/core";
import { prisma, type VpsInstanceTraffic } from "@inrent/db";
import { adminUrl } from "../dashboardUrl";
import { sendTemplateEmail } from "../email";
import { notify } from "../notifications";
import { billingPeriod } from "./pricing";
import { vpsStaffRecipients } from "./storage";
import { driverFor, type VmLimits } from "./virt";

/**
 * Monthly transfer of Cloud VPS servers (rule and numbers: packages/core/src/vpsTraffic.ts). Every
 * minute the worker reads each node's network counters and adds what moved to the server's month.
 * At 80% of the allowance the customer and INRENT staff are emailed. Once it is used up the server
 * is slowed down (never stopped, nothing charged) and gets its normal speed back in the next month.
 */

/** Whether a server is slowed down now. A row of an earlier month no longer counts. */
export function trafficSlowed(
  t: Pick<VpsInstanceTraffic, "month" | "slowedAt"> | null | undefined,
  now: Date = new Date(),
): boolean {
  return !!t?.slowedAt && t.month === billingPeriod(now);
}

/** The limits a server gets now: its plan's, with the slow network speed while it is slowed down. */
export function withTrafficLimit(
  limits: VmLimits,
  traffic: Pick<VpsInstanceTraffic, "month" | "slowedAt"> | null | undefined,
): VmLimits {
  return trafficSlowed(traffic) ? { ...limits, netRateMbps: VPS_TRAFFIC_SLOW_MBPS } : limits;
}

/** This month's transfer, for the server page. */
export function serializeTraffic(
  traffic: Pick<VpsInstanceTraffic, "month" | "usedBytes" | "slowedAt"> | null | undefined,
  now: Date = new Date(),
) {
  const month = billingPeriod(now);
  return {
    usedBytes: traffic?.month === month ? Number(traffic.usedBytes) : 0,
    slowed: trafficSlowed(traffic, now),
    resetsAt: vpsTrafficResetsAt(month).toISOString(),
  };
}

interface Metered {
  id: string;
  name: string;
  organizationId: string;
  bandwidthGb: number;
  organization: { name: string };
}

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/** Tells the customer and staff. False when staff exist and none could be emailed: retried. */
async function sendTrafficNotice(
  s: Metered,
  level: Exclude<VpsTrafficLevel, "OK">,
  usedBytes: bigint,
  month: string,
  log: Log,
): Promise<boolean> {
  const used = formatTrafficBytes(usedBytes);
  const allowance = formatTrafficBytes(BigInt(s.bandwidthGb) * 1_000_000_000n);
  const resets = formatLifecycleDate(vpsTrafficResetsAt(month));
  const over = level === "OVER";
  const title = over
    ? `${s.name} has used its ${allowance} of transfer`
    : `${s.name} has used 80% of its transfer`;
  const rule = over
    ? `It now runs at ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until ${resets}, then gets its normal speed back. It stays online and nothing extra is charged.`
    : `If it reaches ${allowance}, it is slowed down to ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until ${resets}. It stays online and nothing extra is charged.`;
  await notify({
    organizationId: s.organizationId,
    type: over ? "vps.traffic_slowed" : "vps.traffic_warning",
    title,
    body: `This server has moved ${used} of the ${allowance} included this month (inbound and outbound together). ${rule}`,
    link: `/dashboard/vps/${s.id}`,
    dedupeKey: `vps-traffic:${s.id}:${month}:${level}`,
    email: { audience: "admins", actionLabel: "Open the server" },
  });
  const recipients = await vpsStaffRecipients();
  let emailed = 0;
  for (const to of recipients) {
    try {
      await sendTemplateEmail(to, {
        subject: `[INRENT ${over ? "SLOWED" : "WARNING"}] ${title}`,
        title,
        intro: `Server ${s.name} of ${s.organization.name} has moved ${used} of ${allowance} this month.`,
        body: [
          over
            ? `INRENT slowed it down to ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until ${resets}. The customer was told.`
            : "The customer was told. Nothing is slowed down yet.",
        ],
        action: { label: "Open Cloud VPS", url: adminUrl("/vps") },
        footer: "You receive this because you are an INRENT platform administrator.",
      });
      emailed++;
    } catch (err) {
      log("vps traffic alert email failed", { to, error: String(err) });
    }
  }
  return !recipients.length || emailed > 0;
}

/**
 * Worker, every minute. One listing per node, plus a speed check for each server that is slowed
 * down or still has to get its speed back (retried while the VM is locked by a backup, say).
 */
export async function meterVpsTraffic(
  log: Log = () => {},
  now: Date = new Date(),
): Promise<{ servers: number; warned: number; slowed: number; restored: number }> {
  const month = billingPeriod(now);
  const out = { servers: 0, warned: 0, slowed: 0, restored: 0 };
  const nodes = await prisma.vpsNode.findMany({ where: { status: { not: "MAINTENANCE" } } });
  for (const node of nodes) {
    const servers = await prisma.vpsInstance.findMany({
      where: {
        nodeId: node.id,
        driverRef: { not: null },
        deletedAt: null,
        status: { notIn: ["DELETING", "DELETED"] },
      },
      select: {
        id: true,
        name: true,
        organizationId: true,
        bandwidthGb: true,
        driverRef: true,
        organization: { select: { name: true } },
        plan: { select: { netRateMbps: true } },
        limitsPlan: { select: { netRateMbps: true } },
        traffic: true,
      },
    });
    if (!servers.length) continue;
    const driver = driverFor(node);
    let counters: Awaited<ReturnType<typeof driver.vmTraffic>>;
    try {
      counters = await driver.vmTraffic();
    } catch (err) {
      log("vps traffic could not be read", { node: node.name, error: String(err) });
      continue;
    }
    for (const s of servers) {
      try {
        const c = counters.get(s.driverRef!);
        const t = s.traffic;
        if (!c && !t) continue;
        const sameMonth = t?.month === month;
        const usedBytes =
          (sameMonth ? t.usedBytes : 0n) +
          (c
            ? vpsTrafficDelta(t?.counterIn ?? 0n, c.inBytes) +
              vpsTrafficDelta(t?.counterOut ?? 0n, c.outBytes)
            : 0n);
        const level = vpsTrafficLevel(usedBytes, s.bandwidthGb);
        const wasSlowed = !!t?.slowedAt;
        const slowedAt = level === "OVER" ? ((sameMonth && t.slowedAt) || now) : null;
        const data = {
          month,
          usedBytes,
          ...(c ? { counterIn: c.inBytes, counterOut: c.outBytes } : {}),
          warnedAt: sameMonth ? t.warnedAt : null,
          slowedAt,
          rateSynced: slowedAt || wasSlowed ? false : (t?.rateSynced ?? true),
        };
        // Saved before anything else, so a failed email or speed change never counts bytes twice.
        await prisma.vpsInstanceTraffic.upsert({
          where: { instanceId: s.id },
          create: { instanceId: s.id, ...data },
          update: data,
        });
        out.servers++;
        if (slowedAt && !(sameMonth && t.slowedAt)) out.slowed++;

        // A slowed server is checked on every pass: a resize that started before it was slowed
        // down may have written the plan's speed after it.
        if (!data.rateSynced) {
          const planRate = (s.plan ?? s.limitsPlan)?.netRateMbps ?? null;
          try {
            await driver.setNetRate(s.driverRef!, s.id, slowedAt ? VPS_TRAFFIC_SLOW_MBPS : planRate);
            await prisma.vpsInstanceTraffic.update({
              where: { instanceId: s.id },
              data: { rateSynced: true },
            });
            if (!slowedAt) out.restored++;
          } catch (err) {
            log("vps network speed not changed yet, will retry", { server: s.id, error: String(err) });
          }
        }

        // One email per level and month. warnedAt is the last notice; after the allowance runs out
        // it is newer than (or equal to) slowedAt.
        const told =
          level === "OVER"
            ? !!data.warnedAt && data.warnedAt >= slowedAt!
            : level === "OK" || !!data.warnedAt;
        if (!told && level !== "OK" && (await sendTrafficNotice(s, level, usedBytes, month, log))) {
          await prisma.vpsInstanceTraffic.update({
            where: { instanceId: s.id },
            data: { warnedAt: now },
          });
          out.warned++;
        }
      } catch (err) {
        log("vps traffic of a server could not be recorded", { server: s.id, error: String(err) });
      }
    }
  }
  return out;
}
