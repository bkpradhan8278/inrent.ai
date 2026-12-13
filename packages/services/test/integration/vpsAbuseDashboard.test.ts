import { prisma } from "@inrent/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../src/errors";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { abuseComplaintList, abuseEventLog, abuseOverview, abuseServerDetail, abuseTopUsers } from "../../src/vps/abuse/dashboard";
import { createVpsAbuseComplaint, evaluateAbuseRisk } from "../../src/vps/abuse/risk";
import { createInstance } from "../../src/vps/instances";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";

/**
 * The abuse monitor's read side against a real database on the simulator: overview, top users,
 * one server's page, the log and complaints, and that only staff can read them.
 */

vi.mock("bullmq", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Queue: class {
    constructor(readonly name: string) {}
    async add() {
      return { id: "1" };
    }
    async close() {}
  },
}));
const sent: string[] = [];
vi.mock("../../src/email", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTemplateEmail: vi.fn(async (_to: string, msg: { subject: string }) => {
    sent.push(msg.subject);
  }),
}));

process.env.SIMULATOR_SPEED = "100000";
const RUPEE = 1_000_000_000n;

beforeEach(async () => {
  await resetDatabase();
  sent.length = 0;
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function drain(max = 30): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    outcomes.push(`${job.kind}:${await runVpsJob(job)}`);
  }
  return outcomes;
}

async function setup() {
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test region", city: "Testpur" } });
  const node = await prisma.vpsNode.create({
    data: { name: "sim-01", regionId: region.id, driver: "SIMULATOR", status: "ONLINE", accepting: true, cpuCores: 32, cpuThreads: 64, ramMb: 131072, diskGb: 2000 },
  });
  const image = await prisma.vpsImage.create({ data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" } });
  await prisma.vpsNodeImage.create({ data: { nodeId: node.id, imageId: image.id, templateRef: "9000" } });
  await prisma.vpsPlan.create({
    data: { slug: "small", name: "Small", vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, priceMonthlyCents: 73_000 },
  });
  await prisma.vpsIpAddress.createMany({
    data: [10, 11, 12].map((n) => ({ regionId: region.id, address: `203.0.113.${n}`, gateway: "203.0.113.1" })),
  });
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
  const admin = await createUser({ platformRole: "SUPER_ADMIN", email: "staff@example.com" });
  const { instance } = await createInstance(user.id, org.id, { name: "web-1", region: "in-test-1", image: "ubuntu-24-04", plan: "small" });
  await drain();
  const s = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id }, include: { ips: true } });
  return { user, org, admin, node, s, ip: s.ips[0]!.address };
}

/** Collector samples for the last few minutes. */
async function scanning(instanceId: string, ip: string, distinct: number, now = new Date()) {
  for (let m = 1; m <= 3; m++) {
    const minute = new Date(now.getTime() - m * 60_000);
    minute.setUTCSeconds(0, 0);
    await prisma.vpsNetflowSample.create({
      data: {
        minute, ip, instanceId, outNew: distinct, outTcpNew: distinct, outUdpNew: 0, outDistinctDst: distinct,
        inNew: 0, inDistinctSrc: 0, ports: { "22": { conns: distinct, distinctDst: distinct } }, topOutPorts: [[22, distinct]], topInPorts: [],
      },
    });
  }
}


describe("abuse monitor pages", () => {
  it("shows the servers with their risk, the heaviest users, one server's page and the log", async () => {
    const { s, ip, user, admin, org } = await setup();
    const now = new Date();
    for (let m = 0; m < 20; m++)
      await prisma.vpsInstanceMetric.create({
        data: { instanceId: s.id, ts: new Date(now.getTime() - m * 30_000), cpuPct: 40, ramPct: 20, diskPct: 10, netInKbps: 800, netOutKbps: 8000 },
      });
    await scanning(s.id, ip, 250, now);
    await prisma.vpsTapSample.create({
      data: { nodeId: (await prisma.vpsNode.findFirstOrThrow()).id, vmid: s.driverRef!, instanceId: s.id, minute: new Date(now.getTime() - 120_000), txPackets: 1000n, txBytes: 64000n, rxPackets: 10n, rxBytes: 10n, smtpDrops: 3, quarantineDrops: 0 },
    });
    await evaluateAbuseRisk(undefined, now);
    await createVpsAbuseComplaint(admin.id, { ip, receivedAt: now, occurredAt: null, reporter: "x@example.net", category: "SCAN", description: "SSH scan", evidence: "" });

    await expect(abuseOverview(user.id)).rejects.toBeInstanceOf(ForbiddenError);
    const o = await abuseOverview(admin.id, now);
    expect(o.counts).toMatchObject({ red: 1, quarantined: 1, openComplaints: 1 });
    expect(o.collector).toMatchObject({ installed: false, silent: false });
    expect(o.servers[0]).toMatchObject({ id: s.id, level: "RED", ips: [ip], cpuAvg1h: 40, scanMax1h: 250, newConnections1h: 750 });
    // 20 samples of 30 s at 8 000 kbit/s = 10 minutes ≈ 600 MB.
    expect(o.servers[0]!.outBytes1h).toBe(600_000_000);

    const top = await abuseTopUsers(admin.id, now);
    expect(top.outbound24h).toEqual([{ instanceId: s.id, name: "web-1", organizationName: org.name, value: 600_000_000 }]);
    expect(top.connections24h[0]).toMatchObject({ instanceId: s.id, value: 750 });
    expect(top.activeNow.map((t) => t.instanceId)).toEqual([s.id]);

    const d = await abuseServerDetail(admin.id, s.id, now);
    expect(d.server).toMatchObject({ name: "web-1", ips: [{ address: ip, primary: true }] });
    expect(d.risk).toMatchObject({ level: "RED", quarantinedBy: "auto" });
    expect(d.customer.members.map((m) => m.userId)).toEqual([user.id]);
    expect(d.ipHistory).toMatchObject([{ address: ip, thisServer: true, to: null }]);
    expect(d.connections).toMatchObject({ hasCollectorData: true, smtpDrops24h: 3, newOutbound24h: 750 });
    expect(d.connections.watchedPorts[0]).toMatchObject({ port: 22, distinctMax: 250 });
    expect(d.usage.cpu24h.length).toBeGreaterThan(0);
    expect(d.complaints).toHaveLength(1);
    expect(d.events.map((e) => e.kind)).toEqual(["COMPLAINT", "QUARANTINE", "ALERT"]);

    const log = await abuseEventLog(admin.id, { take: 2 });
    expect(log.events.map((e) => e.kind)).toEqual(["COMPLAINT", "QUARANTINE"]);
    expect(log.events[0]!.serverName).toBe("web-1");
    const next = await abuseEventLog(admin.id, { take: 2, before: new Date(log.nextBefore!) });
    expect(next).toMatchObject({ events: [{ kind: "ALERT" }], nextBefore: null });
    expect((await abuseEventLog(admin.id, { kind: "QUARANTINE" })).events).toHaveLength(1);
    expect(await abuseComplaintList(admin.id, "OPEN")).toMatchObject([{ serverName: "web-1", organizationName: org.name }]);
  });
});
