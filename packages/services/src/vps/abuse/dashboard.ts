import { isWindowsImage } from "@inrent/core";
import { prisma, type Prisma, type VpsAbuseEventKind, type VpsAbuseLevel } from "@inrent/db";
import { requireAdminPermission } from "../../authz";
import { NotFoundError } from "../../errors";
import { billingPeriod } from "../pricing";
import { NETFLOW_SILENT_MS } from "./ingest";
import { getAbuseAutoQuarantine, SCAN_PORTS, type AbuseReason } from "./risk";

/**
 * Read side of the abuse monitor (admin → Abuse monitor). Staff only (`compute:read`). Usage
 * (CPU, network) comes from the per-server metrics the worker samples every 30 seconds, so it is
 * there even before the host collector is installed; connections and packets come from the
 * collector's samples.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** collectVpsMetrics samples every 30 seconds: rows × 30 s ≈ the time a server was measured. */
const METRIC_EVERY_S = 30;

/** Bytes moved in a window, from the average rate and how long the server was measured. */
const kbpsToBytes = (avgKbps: number | null, samples: number) =>
  Math.round(((avgKbps ?? 0) * 1000) / 8) * samples * METRIC_EVERY_S;

const LIVE: Prisma.VpsInstanceWhereInput = {
  deletedAt: null,
  driverRef: { not: null },
  status: { notIn: ["DELETING", "DELETED"] },
};

interface UsageRow {
  instanceId: string;
  cpuAvg: number;
  inBytes: number;
  outBytes: number;
}

async function usageSince(since: Date, ids?: string[]): Promise<Map<string, UsageRow>> {
  const rows = await prisma.vpsInstanceMetric.groupBy({
    by: ["instanceId"],
    where: { ts: { gte: since }, ...(ids ? { instanceId: { in: ids } } : {}) },
    _avg: { cpuPct: true, netInKbps: true, netOutKbps: true },
    _count: { _all: true },
  });
  return new Map(
    rows.map((r) => [
      r.instanceId,
      {
        instanceId: r.instanceId,
        cpuAvg: Math.round((r._avg.cpuPct ?? 0) * 10) / 10,
        inBytes: kbpsToBytes(r._avg.netInKbps, r._count._all),
        outBytes: kbpsToBytes(r._avg.netOutKbps, r._count._all),
      },
    ]),
  );
}

/** The busiest minute's distinct destinations on the scan ports, per server. */
function scanMax(rows: Array<{ instanceId: string | null; ports: Prisma.JsonValue }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (!r.instanceId) continue;
    const ports = (r.ports ?? {}) as Record<string, { distinctDst?: number }>;
    const n = SCAN_PORTS.reduce((sum, p) => sum + (ports[p]?.distinctDst ?? 0), 0);
    out.set(r.instanceId, Math.max(out.get(r.instanceId) ?? 0, n));
  }
  return out;
}

export interface AbuseServerRow {
  id: string;
  name: string;
  status: string;
  staffTest: boolean;
  windows: boolean;
  organization: { id: string; name: string };
  ips: string[];
  level: VpsAbuseLevel;
  score: number;
  reasons: AbuseReason[];
  evaluatedAt: string | null;
  quarantinedAt: string | null;
  quarantineReason: string | null;
  cpuAvg1h: number;
  outBytes1h: number;
  inBytes1h: number;
  newConnections1h: number;
  scanMax1h: number;
  monthTransferBytes: number;
}

/** The abuse monitor's main page: the status strip and every live server with its risk. */
export async function abuseOverview(adminId: string, now = new Date()) {
  await requireAdminPermission(adminId, "compute:read");
  const servers = await prisma.vpsInstance.findMany({
    where: LIVE,
    select: {
      id: true,
      name: true,
      status: true,
      staffTest: true,
      image: { select: { family: true, slug: true } },
      organization: { select: { id: true, name: true } },
      ips: { select: { address: true, isPrimary: true }, orderBy: [{ isPrimary: "desc" }, { address: "asc" }] },
      abuseState: true,
      traffic: { select: { month: true, usedBytes: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const ids = servers.map((s) => s.id);
  const hourAgo = new Date(now.getTime() - HOUR);
  const [usage, flows, collector, openComplaints, listed, autoQuarantine] = await Promise.all([
    usageSince(hourAgo, ids),
    prisma.vpsNetflowSample.findMany({
      where: { instanceId: { in: ids }, minute: { gte: hourAgo } },
      select: { instanceId: true, outNew: true, ports: true },
    }),
    prisma.vpsAbuseCollector.findUnique({ where: { id: "default" } }),
    prisma.vpsAbuseComplaint.count({ where: { status: "OPEN" } }),
    prisma.ipBlocklistStatus.groupBy({ by: ["status"], _count: { _all: true } }),
    getAbuseAutoQuarantine(),
  ]);
  const scans = scanMax(flows);
  const month = billingPeriod(now);
  const rows: AbuseServerRow[] = servers.map((s) => {
    const u = usage.get(s.id);
    const st = s.abuseState;
    return {
      id: s.id,
      name: s.name,
      status: s.status,
      staffTest: s.staffTest,
      windows: !!s.image && isWindowsImage(s.image),
      organization: s.organization,
      ips: s.ips.map((i) => i.address),
      level: st?.level ?? "GREEN",
      score: st?.score ?? 0,
      reasons: ((st?.reasons as unknown as AbuseReason[] | null) ?? []).slice(0, 20),
      evaluatedAt: st?.evaluatedAt.toISOString() ?? null,
      quarantinedAt: st?.quarantinedAt?.toISOString() ?? null,
      quarantineReason: st?.quarantineReason ?? null,
      cpuAvg1h: u?.cpuAvg ?? 0,
      outBytes1h: u?.outBytes ?? 0,
      inBytes1h: u?.inBytes ?? 0,
      newConnections1h: flows.filter((f) => f.instanceId === s.id).reduce((sum, f) => sum + f.outNew, 0),
      scanMax1h: scans.get(s.id) ?? 0,
      monthTransferBytes: s.traffic?.month === month ? Number(s.traffic.usedBytes) : 0,
    };
  });
  const rank = { RED: 0, YELLOW: 1, GREEN: 2 } as const;
  rows.sort((a, b) => rank[a.level] - rank[b.level] || b.score - a.score || a.name.localeCompare(b.name));
  const lastSeen = collector?.lastSeenAt ?? null;
  return {
    now: now.toISOString(),
    counts: {
      green: rows.filter((r) => r.level === "GREEN").length,
      yellow: rows.filter((r) => r.level === "YELLOW").length,
      red: rows.filter((r) => r.level === "RED").length,
      quarantined: rows.filter((r) => r.quarantinedAt).length,
      openComplaints,
      ipsListed: listed.find((l) => l.status === "LISTED")?._count._all ?? 0,
      ipsCouldNotCheck: listed.filter((l) => l.status === "ERROR" || l.status === "REFUSED").reduce((n, l) => n + l._count._all, 0),
    },
    collector: {
      installed: !!lastSeen,
      lastSeenAt: lastSeen?.toISOString() ?? null,
      silent: !!lastSeen && now.getTime() - lastSeen.getTime() > NETFLOW_SILENT_MS,
      node: collector?.node ?? null,
      logPaused: collector?.logPaused ?? false,
      eventsLostTotal: Number(collector?.eventsLostTotal ?? 0n),
    },
    autoQuarantine,
    servers: rows,
  };
}

export interface TopEntry {
  instanceId: string;
  name: string;
  organizationName: string;
  value: number;
}

/** The ten heaviest users by each measure. */
export async function abuseTopUsers(adminId: string, now = new Date()) {
  await requireAdminPermission(adminId, "compute:read");
  const servers = await prisma.vpsInstance.findMany({
    where: LIVE,
    select: { id: true, name: true, status: true, organization: { select: { name: true } }, traffic: { select: { month: true, usedBytes: true } } },
  });
  const byId = new Map(servers.map((s) => [s.id, s]));
  const ids = servers.map((s) => s.id);
  const [day, tenMin, conns] = await Promise.all([
    usageSince(new Date(now.getTime() - DAY), ids),
    usageSince(new Date(now.getTime() - 10 * 60_000), ids),
    prisma.vpsNetflowSample.groupBy({
      by: ["instanceId"],
      where: { instanceId: { in: ids }, minute: { gte: new Date(now.getTime() - DAY) } },
      _sum: { outNew: true, inNew: true },
    }),
  ]);
  const top = (values: Array<[string, number]>): TopEntry[] =>
    values
      .filter(([id, v]) => byId.has(id) && v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id, value]) => ({ instanceId: id, name: byId.get(id)!.name, organizationName: byId.get(id)!.organization.name, value }));
  const month = billingPeriod(now);
  const d = [...day.values()];
  return {
    outbound24h: top(d.map((u) => [u.instanceId, u.outBytes])),
    inbound24h: top(d.map((u) => [u.instanceId, u.inBytes])),
    cpu24h: top(d.map((u) => [u.instanceId, u.cpuAvg])),
    connections24h: top(conns.filter((c) => c.instanceId).map((c) => [c.instanceId!, c._sum.outNew ?? 0])),
    transferMonth: top(servers.map((s) => [s.id, s.traffic?.month === month ? Number(s.traffic.usedBytes) : 0])),
    // Running and doing something in the last 10 minutes (CPU above 5% or more than 50 kbit/s).
    activeNow: top(
      [...tenMin.values()]
        .filter((u) => byId.get(u.instanceId)?.status === "RUNNING" && (u.cpuAvg > 5 || u.inBytes + u.outBytes > 50_000 * 75))
        .map((u) => [u.instanceId, u.cpuAvg]),
    ),
  };
}

interface Bucket {
  t: string;
  [k: string]: number | string;
}

/** Per-bucket averages of a server's metrics (CPU %, network in/out kbit/s). */
async function metricSeries(instanceId: string, since: Date, bucketS: number): Promise<Bucket[]> {
  const rows = await prisma.$queryRaw<Array<{ b: Date; cpu: number; nin: number; nout: number }>>`
    SELECT to_timestamp(floor(extract(epoch from ts) / ${bucketS}) * ${bucketS}) AS b,
           avg("cpuPct")::float AS cpu, avg("netInKbps")::float AS nin, avg("netOutKbps")::float AS nout
    FROM "VpsInstanceMetric" WHERE "instanceId" = ${instanceId}::uuid AND ts >= ${since}
    GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => ({ t: r.b.toISOString(), cpu: Math.round(r.cpu * 10) / 10, inKbps: Math.round(r.nin), outKbps: Math.round(r.nout) }));
}

/** Everything about one server and its customer, for the abuse monitor's server page. */
export async function abuseServerDetail(adminId: string, instanceId: string, now = new Date()) {
  await requireAdminPermission(adminId, "compute:read");
  const s = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: {
      id: true,
      name: true,
      hostname: true,
      status: true,
      staffTest: true,
      suspendedReason: true,
      createdAt: true,
      deletedAt: true,
      billedThrough: true,
      vcpu: true,
      ramMb: true,
      diskGb: true,
      bandwidthGb: true,
      driverRef: true,
      plan: { select: { name: true } },
      image: { select: { name: true, family: true, slug: true } },
      region: { select: { name: true } },
      ips: { select: { address: true, isPrimary: true }, orderBy: [{ isPrimary: "desc" }, { address: "asc" }] },
      abuseState: true,
      traffic: { select: { month: true, usedBytes: true } },
      organization: {
        select: {
          id: true,
          name: true,
          createdAt: true,
          creditBalance: { select: { balanceNano: true } },
          vpsAllowOutboundSmtp: true,
          memberships: {
            select: {
              role: true,
              createdAt: true,
              user: { select: { id: true, name: true, email: true, phoneNumber: true, createdAt: true } },
            },
            orderBy: { createdAt: "asc" },
          },
        },
      },
    },
  });
  if (!s) throw new NotFoundError("Server");
  const day = new Date(now.getTime() - DAY);
  const addresses = s.ips.map((i) => i.address);
  const [ledger, payments, otherServers, holdings, cpu24h, cpu7d, flows, taps, complaints, events, blocklists] = await Promise.all([
    prisma.creditTransaction.findMany({
      where: { organizationId: s.organization.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { createdAt: true, type: true, amountNano: true, balanceAfterNano: true, description: true, paymentId: true, createdById: true },
    }),
    prisma.payment.count({ where: { organizationId: s.organization.id, status: "SUCCEEDED" } }),
    prisma.vpsInstance.findMany({
      where: { organizationId: s.organization.id, id: { not: s.id } },
      select: { id: true, name: true, status: true, deletedAt: true, abuseState: { select: { level: true } } },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    prisma.vpsIpHolding.findMany({
      where: { OR: [{ instanceId: s.id }, { address: { in: addresses } }] },
      orderBy: { from: "desc" },
      take: 100,
    }),
    metricSeries(s.id, day, 600),
    metricSeries(s.id, new Date(now.getTime() - 7 * DAY), 3600),
    prisma.vpsNetflowSample.findMany({
      where: { instanceId: s.id, minute: { gte: day } },
      orderBy: { minute: "asc" },
    }),
    prisma.vpsTapSample.findMany({
      where: { instanceId: s.id, minute: { gte: day } },
      orderBy: { minute: "asc" },
    }),
    prisma.vpsAbuseComplaint.findMany({ where: { OR: [{ instanceId: s.id }, { ip: { in: addresses } }] }, orderBy: { receivedAt: "desc" }, take: 50 }),
    prisma.vpsAbuseEvent.findMany({ where: { instanceId: s.id }, orderBy: { createdAt: "desc" }, take: 200 }),
    prisma.ipBlocklistStatus.findMany({ where: { ip: { in: addresses } }, orderBy: [{ ip: "asc" }, { list: "asc" }] }),
  ]);

  // Connections per 10 minutes, and the day's ports.
  const tenMin = (d: Date) => new Date(Math.floor(d.getTime() / 600_000) * 600_000).toISOString();
  const connBuckets = new Map<string, { outNew: number; inNew: number; scanMax: number; distinctMax: number }>();
  const outPorts = new Map<number, number>();
  const inPorts = new Map<number, number>();
  const watched = new Map<string, { conns: number; distinctMax: number }>();
  for (const f of flows) {
    const k = tenMin(f.minute);
    const b = connBuckets.get(k) ?? { outNew: 0, inNew: 0, scanMax: 0, distinctMax: 0 };
    const ports = (f.ports ?? {}) as Record<string, { conns?: number; distinctDst?: number }>;
    b.outNew += f.outNew;
    b.inNew += f.inNew;
    b.distinctMax = Math.max(b.distinctMax, f.outDistinctDst);
    b.scanMax = Math.max(b.scanMax, SCAN_PORTS.reduce((n, p) => n + (ports[p]?.distinctDst ?? 0), 0));
    connBuckets.set(k, b);
    for (const [p, v] of Object.entries(ports)) {
      const w = watched.get(p) ?? { conns: 0, distinctMax: 0 };
      w.conns += v.conns ?? 0;
      w.distinctMax = Math.max(w.distinctMax, v.distinctDst ?? 0);
      watched.set(p, w);
    }
    for (const [p, n] of (f.topOutPorts as Array<[number, number]> | null) ?? []) outPorts.set(p, (outPorts.get(p) ?? 0) + n);
    for (const [p, n] of (f.topInPorts as Array<[number, number]> | null) ?? []) inPorts.set(p, (inPorts.get(p) ?? 0) + n);
  }
  const packetBuckets = new Map<string, { txPackets: number; txBytes: number; smtpDrops: number; quarantineDrops: number }>();
  for (const t of taps) {
    const k = tenMin(t.minute);
    const b = packetBuckets.get(k) ?? { txPackets: 0, txBytes: 0, smtpDrops: 0, quarantineDrops: 0 };
    b.txPackets += Number(t.txPackets ?? 0n);
    b.txBytes += Number(t.txBytes ?? 0n);
    b.smtpDrops += t.smtpDrops;
    b.quarantineDrops += t.quarantineDrops;
    packetBuckets.set(k, b);
  }
  const sortPorts = (m: Map<number, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([port, conns]) => ({ port, conns }));
  const month = billingPeriod(now);
  const st = s.abuseState;

  return {
    now: now.toISOString(),
    server: {
      id: s.id,
      name: s.name,
      hostname: s.hostname,
      status: s.status,
      staffTest: s.staffTest,
      suspendedReason: s.suspendedReason,
      createdAt: s.createdAt.toISOString(),
      deletedAt: s.deletedAt?.toISOString() ?? null,
      paidThrough: s.billedThrough.toISOString(),
      plan: s.plan?.name ?? null,
      size: { vcpu: s.vcpu, ramMb: s.ramMb, diskGb: s.diskGb, bandwidthGb: s.bandwidthGb },
      image: s.image?.name ?? "Custom (ISO)",
      windows: !!s.image && isWindowsImage(s.image),
      region: s.region.name,
      vmid: s.driverRef,
      ips: s.ips.map((i) => ({ address: i.address, primary: i.isPrimary })),
      monthTransferBytes: s.traffic?.month === month ? Number(s.traffic.usedBytes) : 0,
    },
    risk: {
      level: st?.level ?? "GREEN",
      score: st?.score ?? 0,
      reasons: (st?.reasons as unknown as AbuseReason[] | null) ?? [],
      evaluatedAt: st?.evaluatedAt.toISOString() ?? null,
      quarantinedAt: st?.quarantinedAt?.toISOString() ?? null,
      quarantineReason: st?.quarantineReason ?? null,
      quarantinedBy: st?.quarantinedBy ?? null,
    },
    customer: {
      id: s.organization.id,
      name: s.organization.name,
      createdAt: s.organization.createdAt.toISOString(),
      balanceNano: (s.organization.creditBalance?.balanceNano ?? 0n).toString(),
      successfulPayments: payments,
      smtpAllowed: s.organization.vpsAllowOutboundSmtp,
      members: s.organization.memberships.map((m) => ({
        userId: m.user.id,
        name: m.user.name,
        email: m.user.email,
        phone: m.user.phoneNumber,
        role: m.role,
        joinedAt: m.createdAt.toISOString(),
        signedUpAt: m.user.createdAt.toISOString(),
      })),
      ledger: ledger.map((l) => ({
        at: l.createdAt.toISOString(),
        type: l.type,
        amountNano: l.amountNano.toString(),
        balanceAfterNano: l.balanceAfterNano.toString(),
        description: l.description,
        // Credit staff added by hand (cash, bank transfer, test credit) has no payment behind it.
        staffCredit: l.amountNano > 0n && !l.paymentId && !!l.createdById,
      })),
      otherServers: otherServers.map((o) => ({ id: o.id, name: o.name, status: o.status, deleted: !!o.deletedAt, level: o.abuseState?.level ?? "GREEN" })),
    },
    ipHistory: holdings.map((h) => ({
      address: h.address,
      instanceId: h.instanceId,
      thisServer: h.instanceId === s.id,
      from: h.from.toISOString(),
      to: h.to?.toISOString() ?? null,
    })),
    usage: { cpu24h, cpu7d },
    connections: {
      per10Min: [...connBuckets.entries()].map(([t, b]) => ({ t, ...b })),
      packetsPer10Min: [...packetBuckets.entries()].map(([t, b]) => ({ t, ...b })),
      topOutPorts: sortPorts(outPorts),
      topInPorts: sortPorts(inPorts),
      watchedPorts: [...watched.entries()].map(([port, w]) => ({ port: Number(port), ...w })).sort((a, b) => b.distinctMax - a.distinctMax),
      smtpDrops24h: taps.reduce((n, t) => n + t.smtpDrops, 0),
      newOutbound24h: flows.reduce((n, f) => n + f.outNew, 0),
      newInbound24h: flows.reduce((n, f) => n + f.inNew, 0),
      hasCollectorData: flows.length > 0 || taps.length > 0,
    },
    blocklists: blocklists.map((b) => ({
      ip: b.ip,
      list: b.list,
      status: b.status,
      detail: b.detail,
      checkedAt: b.checkedAt.toISOString(),
      listedSince: b.listedSince?.toISOString() ?? null,
    })),
    complaints: complaints.map(serializeComplaint),
    events: events.map(serializeEvent),
  };
}

type ComplaintRow = Prisma.VpsAbuseComplaintGetPayload<object>;
function serializeComplaint(c: ComplaintRow) {
  return {
    id: c.id,
    receivedAt: c.receivedAt.toISOString(),
    occurredAt: c.occurredAt?.toISOString() ?? null,
    ip: c.ip,
    reporter: c.reporter,
    category: c.category,
    description: c.description,
    evidence: c.evidence,
    status: c.status,
    instanceId: c.instanceId,
    organizationId: c.organizationId,
    handledAt: c.handledAt?.toISOString() ?? null,
    resolution: c.resolution,
  };
}

type EventRow = Prisma.VpsAbuseEventGetPayload<object>;
function serializeEvent(e: EventRow) {
  return {
    id: e.id,
    at: e.createdAt.toISOString(),
    kind: e.kind,
    level: e.level,
    instanceId: e.instanceId,
    organizationId: e.organizationId,
    ip: e.ip,
    message: e.message,
    actorUserId: e.actorUserId,
  };
}

export interface AbuseLogFilter {
  kind?: VpsAbuseEventKind | null;
  level?: VpsAbuseLevel | null;
  instanceId?: string | null;
  ip?: string | null;
  from?: Date | null;
  to?: Date | null;
  /** The `at` of the last row of the previous page. */
  before?: Date | null;
  take?: number;
}

/** The abuse log, newest first, with filters and paging. Server names are added. */
export async function abuseEventLog(adminId: string, f: AbuseLogFilter = {}) {
  await requireAdminPermission(adminId, "compute:read");
  const take = Math.min(Math.max(f.take ?? 50, 1), 200);
  const createdAt: Prisma.DateTimeFilter = {};
  if (f.from) createdAt.gte = f.from;
  if (f.to) createdAt.lt = f.to;
  if (f.before) createdAt.lt = f.to && f.to < f.before ? f.to : f.before;
  const rows = await prisma.vpsAbuseEvent.findMany({
    where: {
      ...(f.kind ? { kind: f.kind } : {}),
      ...(f.level ? { level: f.level } : {}),
      ...(f.instanceId ? { instanceId: f.instanceId } : {}),
      ...(f.ip ? { ip: f.ip.trim() } : {}),
      ...(Object.keys(createdAt).length ? { createdAt } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: take + 1,
  });
  const page = rows.slice(0, take);
  const names = await serverNames(page.map((e) => e.instanceId));
  return {
    events: page.map((e) => ({ ...serializeEvent(e), serverName: e.instanceId ? (names.get(e.instanceId) ?? null) : null })),
    nextBefore: rows.length > take ? page.at(-1)!.createdAt.toISOString() : null,
  };
}

async function serverNames(ids: Array<string | null>): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await prisma.vpsInstance.findMany({ where: { id: { in: want } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Complaints, newest first, with the server and customer names. */
export async function abuseComplaintList(adminId: string, status?: "OPEN" | "ACTIONED" | "DISMISSED" | null) {
  await requireAdminPermission(adminId, "compute:read");
  const rows = await prisma.vpsAbuseComplaint.findMany({
    where: status ? { status } : {},
    orderBy: { receivedAt: "desc" },
    take: 200,
  });
  const names = await serverNames(rows.map((r) => r.instanceId));
  const orgIds = [...new Set(rows.map((r) => r.organizationId).filter((x): x is string => !!x))];
  const orgs = new Map(
    (await prisma.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } })).map((o) => [o.id, o.name]),
  );
  return rows.map((c) => ({
    ...serializeComplaint(c),
    serverName: c.instanceId ? (names.get(c.instanceId) ?? null) : null,
    organizationName: c.organizationId ? (orgs.get(c.organizationId) ?? null) : null,
  }));
}
