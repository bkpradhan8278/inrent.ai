import { createHmac } from "node:crypto";
import { prisma } from "@inrent/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { repairIpHoldings } from "../../src/vps/abuse/holdings";
import {
  checkNetflowCollector,
  ingestNetflow,
  NetflowIngestError,
  purgeAbuseData,
  vpsNetflowIngestKey,
} from "../../src/vps/abuse/ingest";

/**
 * Abuse monitoring intake against a real database: the signed batch from the host collector, how
 * its samples are tied to servers (through the IP holding record and the VMID), resends, the
 * collector watch and retention.
 */

const sent: string[] = [];
vi.mock("../../src/email", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTemplateEmail: vi.fn(async (_to: string, msg: { subject: string }) => {
    sent.push(msg.subject);
  }),
}));

const MIN = 60_000;
const NOW = new Date("2026-12-13T10:30:20Z");
const minute = (ago: number) => new Date(Date.UTC(2026, 11, 13, 10, 30 - ago)).toISOString();

beforeEach(async () => {
  await resetDatabase();
  sent.length = 0;
});
afterAll(() => prisma.$disconnect());

async function world() {
  const user = await createUser();
  const other = await createUser();
  const { org } = await createOrg(user.id);
  const { org: org2 } = await createOrg(other.id);
  const region = await prisma.vpsRegion.create({ data: { slug: "in-noida-1", name: "Noida", city: "Noida" } });
  const node = await prisma.vpsNode.create({
    data: { name: "pve-01", regionId: region.id, driver: "PROXMOX", status: "ONLINE", cpuCores: 8, cpuThreads: 16, ramMb: 65536, diskGb: 1000 },
  });
  const base = { regionId: region.id, nodeId: node.id, vcpu: 2, ramMb: 4096, diskGb: 50, bandwidthGb: 1000, priceMonthlyCents: 100_000 };
  const a = await prisma.vpsInstance.create({
    data: { ...base, organizationId: org.id, name: "a", hostname: "a", driverRef: "100", createdAt: new Date("2026-12-01T00:00:00Z") },
  });
  const b = await prisma.vpsInstance.create({
    data: { ...base, organizationId: org2.id, name: "b", hostname: "b", driverRef: "101", createdAt: new Date("2026-12-01T00:00:00Z") },
  });
  await prisma.vpsIpAddress.create({
    data: { regionId: region.id, address: "203.0.113.92", status: "ASSIGNED", instanceId: a.id, isPrimary: true },
  });
  return { user, org, org2, node, a, b, region };
}

function sign(body: string, at = NOW, key = vpsNetflowIngestKey()) {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const signature = createHmac("sha256", Buffer.from(key, "utf8")).update(`${timestamp}.${body}`).digest("hex");
  return { timestamp, signature };
}

const ipSample = (ip: string, at: string, outNew = 5) => ({
  minute: at,
  ip,
  outNew,
  outTcpNew: outNew,
  outUdpNew: 0,
  outDistinctDst: 3,
  inNew: 2,
  inDistinctSrc: 2,
  ports: { "3389": { conns: 1, distinctDst: 1 } },
  topOutPorts: [[443, outNew]],
  topInPorts: [[3389, 2]],
});
const vmSample = (vmid: string, at: string, txPackets: number | null = 1000) => ({
  minute: at,
  vmid,
  txPackets,
  txBytes: txPackets === null ? null : txPackets * 500,
  rxPackets: txPackets,
  rxBytes: txPackets === null ? null : txPackets * 900,
  smtpDrops: 0,
  quarantineDrops: 0,
});
const batch = (o: Partial<{ ips: unknown[]; vms: unknown[]; logPaused: boolean; eventsLost: number; v: number; node: string; sentAt: string }> = {}) =>
  JSON.stringify({ v: 1, node: "pve", sentAt: NOW.toISOString(), logPaused: false, eventsLost: 0, ips: [], vms: [], ...o });

const post = (body: string, at = NOW, headers = sign(body, at)) => ingestNetflow(body, headers, at);
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: unknown) => (e instanceof NetflowIngestError ? e.status : Promise.reject(e)),
  );

describe("signature", () => {
  it("accepts a correctly signed batch", async () => {
    await world();
    expect(await post(batch({ ips: [ipSample("203.0.113.92", minute(1))] }))).toEqual({ ips: 1, vms: 0 });
  });

  it("refuses a wrong key, a changed body, a missing header and a stale or future timestamp", async () => {
    await world();
    const body = batch();
    expect(await status(post(body, NOW, sign(body, NOW, "not-the-key")))).toBe(401);
    expect(await status(post(body.replace("pve", "pvx"), NOW, sign(body)))).toBe(401);
    expect(await status(ingestNetflow(body, { timestamp: null, signature: null }, NOW))).toBe(401);
    expect(await status(post(body, NOW, sign(body, new Date(NOW.getTime() - 11 * MIN))))).toBe(400);
    expect(await status(post(body, NOW, sign(body, new Date(NOW.getTime() + 11 * MIN))))).toBe(400);
    expect(await status(post(body, NOW, sign(body, new Date(NOW.getTime() - 9 * MIN))))).toBe(200);
    expect(await prisma.vpsNetflowSample.count()).toBe(0);
  });

  it("refuses an unknown version, a bad shape and a body over 2 MB", async () => {
    await world();
    expect(await status(post(batch({ v: 2 })))).toBe(400);
    expect(await status(post(batch({ ips: [{ ip: "not-an-ip" }] })))).toBe(400);
    expect(await status(post("{"))).toBe(400);
    expect(await status(post(" ".repeat(2 * 1024 * 1024 + 1)))).toBe(413);
  });
});

describe("samples", () => {
  it("ties IP samples to the server holding the address at that minute, also when it changed hands", async () => {
    const { a, b, org, org2 } = await world();
    // .92 went from server a to server b at 10:27.
    const changed = new Date("2026-12-13T10:27:00Z");
    await prisma.vpsIpHolding.createMany({
      data: [
        { address: "203.0.113.92", instanceId: a.id, organizationId: org.id, from: new Date("2026-12-01T00:00:00Z"), to: changed },
        { address: "203.0.113.92", instanceId: b.id, organizationId: org2.id, from: changed },
      ],
    });
    await post(batch({ ips: [ipSample("203.0.113.92", minute(4)), ipSample("203.0.113.92", minute(2)), ipSample("203.0.113.99", minute(1))] }));
    const rows = await prisma.vpsNetflowSample.findMany({ orderBy: [{ ip: "asc" }, { minute: "asc" }] });
    expect(rows.map((r) => [r.ip, r.minute.toISOString(), r.instanceId])).toEqual([
      ["203.0.113.92", minute(4), a.id],
      ["203.0.113.92", minute(2), b.id],
      ["203.0.113.99", minute(1), null],
    ]);
    expect(rows[0]).toMatchObject({ outNew: 5, ports: { "3389": { conns: 1, distinctDst: 1 } }, topOutPorts: [[443, 5]] });
  });

  it("a resent batch replaces itself instead of adding up", async () => {
    await world();
    await post(batch({ ips: [ipSample("203.0.113.92", minute(1), 5)], vms: [vmSample("100", minute(1), 1000)] }));
    await post(batch({ ips: [ipSample("203.0.113.92", minute(1), 7)], vms: [vmSample("100", minute(1), 1200)] }), new Date(NOW.getTime() + 2 * MIN));
    expect(await prisma.vpsNetflowSample.findMany()).toMatchObject([{ outNew: 7 }]);
    expect(await prisma.vpsTapSample.findMany()).toMatchObject([{ txPackets: 1200n }]);
  });

  it("ties VM samples to the live server on that VMID; other VMs are kept without a server", async () => {
    const { a, b, node } = await world();
    // A deleted server that once had VMID 100 must not take over the live one's samples.
    await prisma.vpsInstance.create({
      data: {
        organizationId: a.organizationId, regionId: a.regionId, nodeId: node.id, name: "old", hostname: "old", driverRef: "100",
        vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, priceMonthlyCents: 1, status: "DELETED",
        createdAt: new Date("2026-11-01T00:00:00Z"), deletedAt: new Date("2026-11-20T00:00:00Z"),
      },
    });
    await post(batch({ vms: [vmSample("100", minute(1)), vmSample("101", minute(1), null), vmSample("110", minute(1))] }));
    const rows = await prisma.vpsTapSample.findMany({ orderBy: { vmid: "asc" } });
    expect(rows.map((r) => [r.vmid, r.instanceId, r.nodeId])).toEqual([
      ["100", a.id, node.id],
      ["101", b.id, node.id],
      ["110", null, node.id],
    ]);
    // Counters the collector could not use arrive as null; the drops are still kept.
    expect(rows[1]).toMatchObject({ txPackets: null, txBytes: null, smtpDrops: 0 });
  });

  it("skips samples older than 30 days or from the future", async () => {
    await world();
    const old = new Date(NOW.getTime() - 31 * 86_400_000).toISOString();
    const future = new Date(NOW.getTime() + 10 * MIN).toISOString();
    expect(await post(batch({ ips: [ipSample("203.0.113.92", old), ipSample("203.0.113.92", future)] }))).toEqual({ ips: 0, vms: 0 });
  });
});

describe("collector watch", () => {
  it("records the report, and logs a paused connection log once per change", async () => {
    await world();
    // Each batch is signed and sent at the minute it is posted.
    const at = (m: number) => new Date(NOW.getTime() + m * MIN);
    const sentAt = (m: number) => ({ sentAt: at(m).toISOString() });
    await post(batch({ logPaused: true, ...sentAt(0) }), at(0));
    await post(batch({ logPaused: true, ...sentAt(1) }), at(1));
    await post(batch({ logPaused: false, eventsLost: 3, ...sentAt(2) }), at(2));
    await post(batch({ eventsLost: 2, ...sentAt(3) }), at(3));
    expect(await prisma.vpsAbuseCollector.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({
      node: "pve",
      logPaused: false,
      eventsLostTotal: 5n,
      lastSeenAt: new Date(NOW.getTime() + 3 * MIN),
    });
    const events = await prisma.vpsAbuseEvent.findMany({ orderBy: { createdAt: "asc" } });
    expect(events.map((e) => [e.kind, e.level])).toEqual([
      ["COLLECTOR", "RED"],
      ["COLLECTOR", "GREEN"],
      ["COLLECTOR", "YELLOW"],
    ]);
  });

  it("an older or resent batch does not change the collector's state or count its lost events twice", async () => {
    await world();
    const later = batch({ logPaused: true, eventsLost: 4 });
    await post(later);
    // A spooled batch signed earlier arrives after it, and the newest one is resent.
    const older = JSON.stringify({ ...JSON.parse(batch({ logPaused: false, eventsLost: 1 })), sentAt: new Date(NOW.getTime() - 5 * MIN).toISOString() });
    await post(older);
    await post(later);
    expect(await prisma.vpsAbuseCollector.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({ logPaused: true, eventsLostTotal: 4n });
    expect((await prisma.vpsAbuseEvent.findMany()).map((e) => [e.kind, e.level])).toEqual([
      ["COLLECTOR", "RED"],
      ["COLLECTOR", "YELLOW"],
    ]);
  });

  it("the minute a server got its address is that server's, also in a batch sent long after", async () => {
    const { a, org } = await world();
    await prisma.vpsIpHolding.create({
      data: { address: "203.0.113.92", instanceId: a.id, organizationId: org.id, from: new Date("2026-12-12T08:00:20Z") },
    });
    const late = new Date("2026-12-13T10:30:20Z");
    await post(batch({ ips: [ipSample("203.0.113.92", "2026-12-12T08:00:00Z"), ipSample("203.0.113.92", "2026-12-12T07:59:00Z")] }), late);
    const rows = await prisma.vpsNetflowSample.findMany({ orderBy: { minute: "asc" } });
    expect(rows.map((r) => r.instanceId)).toEqual([null, a.id]);
  });

  it("says nothing before the collector ever reported, then emails once when silent and once when back", async () => {
    await world();
    await createUser({ email: "staff@example.com", platformRole: "ADMIN" });
    expect(await checkNetflowCollector(undefined, NOW)).toBeNull();
    await post(batch());
    expect(await checkNetflowCollector(undefined, new Date(NOW.getTime() + 14 * MIN))).toBeNull();
    expect(await checkNetflowCollector(undefined, new Date(NOW.getTime() + 16 * MIN))).toBe("silent");
    expect(await checkNetflowCollector(undefined, new Date(NOW.getTime() + 30 * MIN))).toBeNull();
    const back = new Date(NOW.getTime() + 31 * MIN);
    await post(batch(), back);
    expect(await checkNetflowCollector(undefined, back)).toBe("back");
    expect(await checkNetflowCollector(undefined, back)).toBeNull();
    expect(sent).toEqual([
      "[INRENT ABUSE] The connection collector stopped reporting",
      "[INRENT ABUSE] The connection collector is reporting again",
    ]);
  });
});

describe("IP holding record", () => {
  it("the janitor opens a missing holding and closes one that no longer matches", async () => {
    const { a, b, org2, region } = await world();
    await prisma.vpsIpHolding.create({
      data: { address: "203.0.113.93", instanceId: b.id, organizationId: org2.id, from: new Date("2026-12-01T00:00:00Z") },
    });
    await prisma.vpsIpAddress.create({ data: { regionId: region.id, address: "203.0.113.93" } });
    expect(await repairIpHoldings(NOW)).toEqual({ opened: 1, closed: 1 });
    expect(await prisma.vpsIpHolding.findMany({ orderBy: { address: "asc" } })).toMatchObject([
      { address: "203.0.113.92", instanceId: a.id, from: NOW, to: null },
      { address: "203.0.113.93", instanceId: b.id, to: NOW },
    ]);
    expect(await repairIpHoldings(NOW)).toEqual({ opened: 0, closed: 0 });
  });
});

it("retention: samples after 30 days, the log and complaints after 2 years, holdings 5 years after they ended", async () => {
  const { a, org } = await world();
  const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
  for (const days of [29, 31])
    await prisma.vpsNetflowSample.create({
      data: { ip: "203.0.113.92", minute: ago(days), outNew: 0, outTcpNew: 0, outUdpNew: 0, outDistinctDst: 0, inNew: 0, inDistinctSrc: 0, ports: {}, topOutPorts: [], topInPorts: [] },
    });
  const node = await prisma.vpsNode.findFirstOrThrow();
  for (const days of [29, 31])
    await prisma.vpsTapSample.create({ data: { nodeId: node.id, vmid: "100", minute: ago(days), smtpDrops: 0, quarantineDrops: 0 } });
  for (const days of [700, 740]) {
    await prisma.vpsAbuseEvent.create({ data: { kind: "NOTE", message: `n${days}`, createdAt: ago(days) } });
    await prisma.vpsAbuseComplaint.create({
      data: { receivedAt: ago(days), ip: "203.0.113.92", reporter: "x", category: "SPAM", description: `c${days}`, createdBy: "u", createdAt: ago(days) },
    });
  }
  for (const days of [5 * 365, 5 * 365 + 10])
    await prisma.vpsIpHolding.create({
      data: { address: "203.0.113.92", instanceId: a.id, organizationId: org.id, from: ago(days + 30), to: ago(days) },
    });
  await purgeAbuseData(NOW);
  expect(await prisma.vpsNetflowSample.count()).toBe(1);
  expect(await prisma.vpsTapSample.count()).toBe(1);
  expect((await prisma.vpsAbuseEvent.findMany()).map((e) => e.message)).toEqual(["n700"]);
  expect((await prisma.vpsAbuseComplaint.findMany()).map((c) => c.description)).toEqual(["c700"]);
  expect(await prisma.vpsIpHolding.count()).toBe(1);
});
