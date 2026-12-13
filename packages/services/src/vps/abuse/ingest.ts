import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma, type Prisma } from "@inrent/db";
import { getServerEnv } from "../../env";
import { emailAbuseStaff, type AbuseLog } from "./staffEmail";

/**
 * Intake of the abuse-monitoring collector on the Proxmox host (infrastructure/proxmox/netflow).
 * Once a minute it POSTs what it counted: per customer IP the new connections and the ports they
 * went to, per VM the packets its network device sent and received, and the firewall drops. Only
 * metadata, never contents. The host pushes over HTTPS because nothing on it accepts connections
 * from the website, and the website is only reachable through the tunnel.
 *
 * Request: `X-Inrent-Timestamp: <unix seconds>` and `X-Inrent-Signature: <hex HMAC-SHA256 of
 * "<timestamp>.<raw body>">`, keyed with vpsNetflowIngestKey() as UTF-8 bytes. The collector spools
 * batches while the site is down and resends them, so every write is an upsert on (ip, minute) and
 * (node, vmid, minute): a resent batch replaces itself.
 */

export const NETFLOW_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** How far the collector's clock (or a spooled batch's signing time) may be from ours. */
export const NETFLOW_MAX_SKEW_MS = 10 * 60_000;
/** Samples older than this are not stored (the retention would delete them at once). */
export const NETFLOW_KEEP_DAYS = 30;
/** The collector is reported silent after this long without a batch. */
export const NETFLOW_SILENT_MS = 15 * 60_000;

/** The collector's shared key: derived from INTERNAL_SERVICE_SECRET, so no new secret to manage. */
export function vpsNetflowIngestKey(): string {
  return createHmac("sha256", getServerEnv().INTERNAL_SERVICE_SECRET)
    .update("vps-netflow-ingest/v1")
    .digest("hex");
}

export class NetflowIngestError extends Error {
  constructor(
    readonly status: 400 | 401 | 413,
    message: string,
  ) {
    super(message);
  }
}

const count = z.number().int().min(0);
const minute = z.iso.datetime({ offset: true });
const portStats = z.record(z.string().regex(/^\d{1,5}$/), z.object({ conns: count, distinctDst: count }));
const topPorts = z.array(z.tuple([z.number().int().min(0).max(65535), count])).max(20);

const batchSchema = z.object({
  v: z.literal(1),
  node: z.string().max(100),
  sentAt: minute,
  logPaused: z.boolean(),
  eventsLost: count,
  ips: z
    .array(
      z.object({
        minute,
        ip: z.ipv4(),
        outNew: count,
        outTcpNew: count,
        outUdpNew: count,
        outDistinctDst: count,
        inNew: count,
        inDistinctSrc: count,
        ports: portStats,
        topOutPorts: topPorts,
        topInPorts: topPorts,
      }),
    )
    .max(20_000),
  vms: z
    .array(
      z.object({
        minute,
        vmid: z.string().regex(/^\d{1,9}$/),
        txPackets: count.nullable(),
        txBytes: count.nullable(),
        rxPackets: count.nullable(),
        rxBytes: count.nullable(),
        smtpDrops: count,
        quarantineDrops: count,
      }),
    )
    .max(20_000),
});
export type NetflowBatch = z.infer<typeof batchSchema>;

/** Checks the signature and the timestamp. Throws NetflowIngestError. */
export function verifyNetflowRequest(
  rawBody: string,
  timestamp: string | null,
  signature: string | null,
  now = Date.now(),
): void {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(signature))
    throw new NetflowIngestError(401, "Missing or malformed signature.");
  const expected = createHmac("sha256", Buffer.from(vpsNetflowIngestKey(), "utf8"))
    .update(`${timestamp}.${rawBody}`)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
    throw new NetflowIngestError(401, "Bad signature.");
  if (Math.abs(now - Number(timestamp) * 1000) > NETFLOW_MAX_SKEW_MS)
    throw new NetflowIngestError(400, "Timestamp too far from the server's clock.");
}

/** The minute a sample is about, or null when it is too old or in the future. */
function sampleMinute(iso: string, now: number): Date | null {
  const at = new Date(iso);
  at.setUTCSeconds(0, 0);
  const t = at.getTime();
  if (t < now - NETFLOW_KEEP_DAYS * 86_400_000 || t > now + 5 * 60_000) return null;
  return at;
}

const big = (n: number | null) => (n === null ? null : BigInt(n));

/**
 * Verifies and stores one batch. Returns how many IP and VM samples were stored (samples outside
 * the kept window are skipped).
 */
export async function ingestNetflow(
  rawBody: string,
  headers: { timestamp: string | null; signature: string | null },
  now = new Date(),
): Promise<{ ips: number; vms: number }> {
  if (Buffer.byteLength(rawBody, "utf8") > NETFLOW_MAX_BODY_BYTES)
    throw new NetflowIngestError(413, "Batch too large.");
  verifyNetflowRequest(rawBody, headers.timestamp, headers.signature, now.getTime());
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new NetflowIngestError(400, "Body is not JSON.");
  }
  const parsed = batchSchema.safeParse(json);
  if (!parsed.success) throw new NetflowIngestError(400, "Batch does not match the expected shape.");
  const batch = parsed.data;
  const t = now.getTime();

  // The node the collector runs on: matched by name, else the only Proxmox node.
  const nodes = await prisma.vpsNode.findMany({ where: { driver: "PROXMOX" }, select: { id: true, name: true } });
  const node = nodes.find((n) => n.name === batch.node) ?? (nodes.length === 1 ? nodes[0] : undefined);

  const ipSamples = batch.ips.flatMap((s) => {
    const at = sampleMinute(s.minute, t);
    return at ? [{ s, at }] : [];
  });
  const holderOf = await minuteHolders(ipSamples.map((x) => ({ ip: x.s.ip, at: x.at })), now);
  const ipWrites = ipSamples.map(({ s, at }) => {
    const data = {
      instanceId: holderOf(s.ip, at),
      nodeId: node?.id ?? null,
      outNew: s.outNew,
      outTcpNew: s.outTcpNew,
      outUdpNew: s.outUdpNew,
      outDistinctDst: s.outDistinctDst,
      inNew: s.inNew,
      inDistinctSrc: s.inDistinctSrc,
      ports: s.ports as Prisma.InputJsonValue,
      topOutPorts: s.topOutPorts as Prisma.InputJsonValue,
      topInPorts: s.topInPorts as Prisma.InputJsonValue,
      receivedAt: now,
    };
    return prisma.vpsNetflowSample.upsert({
      where: { ip_minute: { ip: s.ip, minute: at } },
      create: { ip: s.ip, minute: at, ...data },
      update: data,
    });
  });
  const ips = ipWrites.length;
  if (ips) await prisma.$transaction(ipWrites);

  const vmWrites: ReturnType<typeof prisma.vpsTapSample.upsert>[] = [];
  if (node && batch.vms.length) {
    // A VMID belongs to the server built on it; a deleted server's VMID can be reused, so the live
    // one wins, and among deleted ones the most recent. VMs that are not customer servers (the
    // website's own VM) are stored without a server.
    const servers = await prisma.vpsInstance.findMany({
      where: { nodeId: node.id, driverRef: { in: [...new Set(batch.vms.map((v) => v.vmid))] } },
      select: { id: true, driverRef: true, deletedAt: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });
    for (const s of batch.vms) {
      const at = sampleMinute(s.minute, t);
      if (!at) continue;
      const owner =
        servers.find((v) => v.driverRef === s.vmid && !v.deletedAt && v.createdAt <= at) ??
        servers.find((v) => v.driverRef === s.vmid && v.deletedAt && v.deletedAt > at && v.createdAt <= at);
      const data = {
        instanceId: owner?.id ?? null,
        txPackets: big(s.txPackets),
        txBytes: big(s.txBytes),
        rxPackets: big(s.rxPackets),
        rxBytes: big(s.rxBytes),
        smtpDrops: s.smtpDrops,
        quarantineDrops: s.quarantineDrops,
        receivedAt: now,
      };
      vmWrites.push(
        prisma.vpsTapSample.upsert({
          where: { nodeId_vmid_minute: { nodeId: node.id, vmid: s.vmid, minute: at } },
          create: { nodeId: node.id, vmid: s.vmid, minute: at, ...data },
          update: data,
        }),
      );
    }
  }
  const vms = vmWrites.length;
  if (vms) await prisma.$transaction(vmWrites);

  await recordCollectorReport(batch, now);
  return { ips, vms };
}

/**
 * Who held each address in each minute, for a whole batch in two queries. A holding counts for a
 * minute it overlaps, so the minute a server got its address is that server's. Two holders never
 * overlap: a released address waits 24 hours in quarantine before another server can get it.
 * Without a holding, the address's current holder counts, but only for the last 5 minutes (a
 * server that has just taken it, before its holding is written).
 */
async function minuteHolders(
  samples: Array<{ ip: string; at: Date }>,
  now: Date,
): Promise<(ip: string, at: Date) => string | null> {
  if (!samples.length) return () => null;
  const addresses = [...new Set(samples.map((x) => x.ip))];
  const times = samples.map((x) => x.at.getTime());
  const first = Math.min(...times);
  const last = Math.max(...times) + 60_000;
  const [holdings, current] = await Promise.all([
    prisma.vpsIpHolding.findMany({
      where: { address: { in: addresses }, from: { lt: new Date(last) }, OR: [{ to: null }, { to: { gt: new Date(first) } }] },
      orderBy: { from: "desc" },
      select: { address: true, instanceId: true, from: true, to: true },
    }),
    prisma.vpsIpAddress.findMany({
      where: { address: { in: addresses }, status: "ASSIGNED", instanceId: { not: null } },
      select: { address: true, instanceId: true },
    }),
  ]);
  return (ip, at) => {
    const start = at.getTime();
    const held = holdings.find(
      (h) => h.address === ip && h.from.getTime() < start + 60_000 && (!h.to || h.to.getTime() > start),
    );
    if (held) return held.instanceId;
    if (Math.abs(now.getTime() - start) > 5 * 60_000) return null;
    return current.find((c) => c.address === ip)?.instanceId ?? null;
  };
}

/**
 * The collector's last report, and a log line when its connection log pauses or loses events. Only
 * the newest batch changes the state: spooled batches arrive late and out of order, and a resent
 * one must not count its lost events twice. Any batch shows the collector is alive.
 */
async function recordCollectorReport(batch: NetflowBatch, now: Date): Promise<void> {
  const prev = await prisma.vpsAbuseCollector.findUnique({ where: { id: "default" } });
  const sentAt = new Date(batch.sentAt);
  if (prev?.lastSentAt && sentAt <= prev.lastSentAt) {
    await prisma.vpsAbuseCollector.update({ where: { id: "default" }, data: { lastSeenAt: now } });
    return;
  }
  const lostEvent =
    batch.eventsLost > 0 && (!prev?.lastLostEventAt || now.getTime() - prev.lastLostEventAt.getTime() >= 3_600_000);
  await prisma.vpsAbuseCollector.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      lastSeenAt: now,
      node: batch.node,
      logPaused: batch.logPaused,
      eventsLostTotal: BigInt(batch.eventsLost),
      lastLostEventAt: lostEvent ? now : null,
      lastSentAt: sentAt,
    },
    update: {
      lastSeenAt: now,
      lastSentAt: sentAt,
      node: batch.node,
      logPaused: batch.logPaused,
      eventsLostTotal: { increment: BigInt(batch.eventsLost) },
      ...(lostEvent ? { lastLostEventAt: now } : {}),
    },
  });
  if ((prev?.logPaused ?? false) !== batch.logPaused)
    await prisma.vpsAbuseEvent.create({
      data: {
        kind: "COLLECTOR",
        level: batch.logPaused ? "RED" : "GREEN",
        message: batch.logPaused
          ? `The connection log on ${batch.node} is paused: its disk is over 90% full. Connections are still counted but not written down.`
          : `The connection log on ${batch.node} is being written again.`,
      },
    });
  if (lostEvent)
    await prisma.vpsAbuseEvent.create({
      data: {
        kind: "COLLECTOR",
        level: "YELLOW",
        message: `The collector on ${batch.node} could not keep up and missed some connections (${batch.eventsLost} overruns in one report).`,
        data: { eventsLost: batch.eventsLost },
      },
    });
}

/**
 * Worker, every minute: tells staff once when the collector has been silent for 15 minutes, and
 * once when it reports again. Nothing happens before it has ever reported (not installed yet).
 */
export async function checkNetflowCollector(
  log: AbuseLog = () => {},
  now = new Date(),
): Promise<"silent" | "back" | null> {
  const row = await prisma.vpsAbuseCollector.findUnique({ where: { id: "default" } });
  if (!row?.lastSeenAt) return null;
  const silentFor = now.getTime() - row.lastSeenAt.getTime();
  if (silentFor > NETFLOW_SILENT_MS && !row.silentAlertAt) {
    const minutes = Math.round(silentFor / 60_000);
    const told = await emailAbuseStaff(
      "[INRENT ABUSE] The connection collector stopped reporting",
      "The connection collector stopped reporting",
      `The abuse-monitoring collector on ${row.node || "the host"} has sent nothing for ${minutes} minutes.`,
      [
        "Until it reports again, scans, floods and blocked mail from customer servers are not seen, and the connection log may not be written.",
        "On the host: systemctl status inrent-netflow, and journalctl -u inrent-netflow.",
      ],
      log,
    );
    if (!told) return null;
    await prisma.vpsAbuseCollector.update({ where: { id: "default" }, data: { silentAlertAt: now } });
    await prisma.vpsAbuseEvent.create({
      data: { kind: "COLLECTOR", level: "RED", message: `The collector stopped reporting (silent for ${minutes} minutes).` },
    });
    return "silent";
  }
  if (silentFor <= NETFLOW_SILENT_MS && row.silentAlertAt) {
    const told = await emailAbuseStaff(
      "[INRENT ABUSE] The connection collector is reporting again",
      "The connection collector is reporting again",
      `The abuse-monitoring collector on ${row.node || "the host"} is sending its reports again.`,
      ["Batches it kept while the website could not be reached are sent in order."],
      log,
    );
    if (!told) return null;
    await prisma.vpsAbuseCollector.update({ where: { id: "default" }, data: { silentAlertAt: null } });
    await prisma.vpsAbuseEvent.create({
      data: { kind: "COLLECTOR", level: "GREEN", message: "The collector is reporting again." },
    });
    return "back";
  }
  return null;
}

/**
 * Deletes what abuse monitoring no longer needs: samples after 30 days, the abuse log and
 * complaints after 2 years, IP holdings 5 years after they ended (the CERT-In record). Hourly.
 */
export async function purgeAbuseData(now = new Date()): Promise<void> {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  await prisma.vpsNetflowSample.deleteMany({ where: { minute: { lt: ago(NETFLOW_KEEP_DAYS) } } });
  await prisma.vpsTapSample.deleteMany({ where: { minute: { lt: ago(NETFLOW_KEEP_DAYS) } } });
  await prisma.vpsAbuseEvent.deleteMany({ where: { createdAt: { lt: ago(2 * 365) } } });
  await prisma.vpsAbuseComplaint.deleteMany({ where: { createdAt: { lt: ago(2 * 365) } } });
  await prisma.vpsIpHolding.deleteMany({ where: { to: { lt: ago(5 * 365 + 2) } } });
}
