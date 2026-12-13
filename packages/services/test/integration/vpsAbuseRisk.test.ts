import { prisma } from "@inrent/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../src/errors";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import {
  abuseComplaintHolder,
  createVpsAbuseComplaint,
  evaluateAbuseRisk,
  quarantineVpsForAbuse,
  releaseVpsQuarantine,
  setAbuseAutoQuarantine,
  setVpsAbuseComplaintStatus,
  suspendVpsForAbuse,
} from "../../src/vps/abuse/risk";
import { createInstance } from "../../src/vps/instances";
import { claimVpsJob, reconcileNetworkPolicy, runVpsJob } from "../../src/vps/jobs";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

/**
 * Abuse risk against a real database on the simulator: scoring from collector samples, RED
 * emails, automatic and manual quarantine (firewall pushes until they worked), release, suspend,
 * and complaints tied to whoever held the IP.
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

const state = (id: string) => prisma.vpsAbuseState.findUniqueOrThrow({ where: { instanceId: id } });
const events = async () => (await prisma.vpsAbuseEvent.findMany({ orderBy: { createdAt: "asc" } })).map((e) => `${e.kind}:${e.level}`);

describe("scoring", () => {
  it("a quiet server is GREEN with its watch notes and emails nobody", async () => {
    const { s } = await setup();
    expect(await evaluateAbuseRisk()).toMatchObject({ servers: 1, red: 0, yellow: 0, quarantined: 0 });
    // A new account that paid only through staff credit: watched, still GREEN.
    expect(await state(s.id)).toMatchObject({ level: "GREEN", score: 20 });
    expect(sent).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("a YELLOW scan is logged once and not emailed; going back to normal is logged", async () => {
    const { s, ip } = await setup();
    await scanning(s.id, ip, 60);
    await evaluateAbuseRisk();
    await evaluateAbuseRisk();
    expect(await state(s.id)).toMatchObject({ level: "YELLOW" });
    expect(await events()).toEqual(["ALERT:YELLOW"]);
    await prisma.vpsNetflowSample.deleteMany();
    await evaluateAbuseRisk();
    expect(await events()).toEqual(["ALERT:YELLOW", "SIGNAL:GREEN"]);
    expect(sent).toEqual([]);
  });
});

describe("quarantine", () => {
  it("a RED scan emails staff once, quarantines the server and pushes the drop-all rule", async () => {
    const { s, ip } = await setup();
    const push = vi.spyOn(SimulatorDriver.prototype, "applyFirewall");
    await scanning(s.id, ip, 250);
    expect(await evaluateAbuseRisk()).toMatchObject({ red: 1, quarantined: 1 });
    expect(await evaluateAbuseRisk()).toMatchObject({ red: 1, quarantined: 0 });
    expect(await state(s.id)).toMatchObject({ level: "RED", quarantinedBy: "auto", quarantinedAt: expect.any(Date) });
    expect(sent.filter((x) => x.startsWith("[INRENT ABUSE RED]"))).toHaveLength(1);
    expect(sent.filter((x) => x.includes("quarantined automatically"))).toHaveLength(1);
    expect(await events()).toEqual(["ALERT:RED", "QUARANTINE:RED"]);
    const job = await prisma.vpsJob.findFirstOrThrow({ where: { instanceId: s.id, kind: "firewall.apply", status: "QUEUED" } });
    expect(job.payload).toEqual({ reason: "quarantine" });
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(push.mock.calls.at(-1)![5]).toEqual({ allowOutboundSmtp: false, quarantined: true });
    // The customer was told.
    expect(await prisma.notification.findFirst({ where: { type: "vps.quarantined" } })).toMatchObject({
      title: "Outbound traffic of web-1 is blocked",
    });
  });

  it("a released server is not quarantined again by the burst that caused it, only by new abuse", async () => {
    const { s, ip, admin } = await setup();
    const t0 = new Date();
    await scanning(s.id, ip, 250, t0);
    expect(await evaluateAbuseRisk(undefined, t0)).toMatchObject({ quarantined: 1 });
    const released = new Date(t0.getTime() + 60_000);
    vi.useFakeTimers({ now: released, toFake: ["Date"] });
    await releaseVpsQuarantine(admin.id, s.id, "cleaned up");
    vi.useRealTimers();
    // A minute later the old burst is still in the 10-minute window: still RED, but not quarantined.
    const later = new Date(released.getTime() + 60_000);
    expect(await evaluateAbuseRisk(undefined, later)).toMatchObject({ red: 1, quarantined: 0 });
    expect((await state(s.id)).quarantinedAt).toBeNull();
    // It scans again after the release: quarantined again.
    const minute = new Date(later.getTime());
    minute.setUTCSeconds(0, 0);
    await prisma.vpsNetflowSample.create({
      data: {
        minute, ip, instanceId: s.id, outNew: 300, outTcpNew: 300, outUdpNew: 0, outDistinctDst: 300,
        inNew: 0, inDistinctSrc: 0, ports: { "22": { conns: 300, distinctDst: 300 } }, topOutPorts: [], topInPorts: [],
      },
    });
    expect(await evaluateAbuseRisk(undefined, new Date(later.getTime() + 30_000))).toMatchObject({ quarantined: 1 });
  });

  it("a server that flaps between GREEN and RED emails once per 6 hours, and again for a new reason", async () => {
    const { s, ip, admin } = await setup();
    await setAbuseAutoQuarantine(admin.id, false);
    const t0 = new Date();
    const red = (n: number) => sent.filter((x) => x.startsWith("[INRENT ABUSE RED]")).length === n;
    await scanning(s.id, ip, 250, t0);
    await evaluateAbuseRisk(undefined, t0);
    expect(red(1)).toBe(true);
    // 15 minutes later the window is quiet: GREEN; then it scans again: RED with the same reason.
    await prisma.vpsNetflowSample.deleteMany();
    await evaluateAbuseRisk(undefined, new Date(t0.getTime() + 15 * 60_000));
    expect((await state(s.id)).level).not.toBe("RED");
    const t1 = new Date(t0.getTime() + 20 * 60_000);
    await scanning(s.id, ip, 250, t1);
    await evaluateAbuseRisk(undefined, t1);
    expect((await state(s.id)).level).toBe("RED");
    expect(red(1)).toBe(true);
    // A new reason (blocked mail) emails at once.
    await prisma.vpsTapSample.create({
      data: { nodeId: (await prisma.vpsNode.findFirstOrThrow()).id, vmid: s.driverRef!, instanceId: s.id, minute: new Date(t1.getTime() - 60_000), smtpDrops: 150, quarantineDrops: 0 },
    });
    await evaluateAbuseRisk(undefined, t1);
    expect(red(2)).toBe(true);
    // After 6 hours the same reasons email again.
    const t2 = new Date(t1.getTime() + 6 * 3_600_000 + 60_000);
    await scanning(s.id, ip, 250, t2);
    await evaluateAbuseRisk(undefined, t2);
    expect(red(3)).toBe(true);
  });

  it("auto-quarantine can be switched off; the RED alert still goes out", async () => {
    const { s, ip, admin } = await setup();
    await setAbuseAutoQuarantine(admin.id, false);
    await scanning(s.id, ip, 250);
    expect(await evaluateAbuseRisk()).toMatchObject({ red: 1, quarantined: 0 });
    expect((await state(s.id)).quarantinedAt).toBeNull();
    expect(sent).toEqual(["[INRENT ABUSE RED] web-1 (" + (await prisma.organization.findFirstOrThrow()).name + ")"]);
  });

  it("staff quarantine and release; a push that failed is queued again by the janitor", async () => {
    const { s, user, admin } = await setup();
    await expect(quarantineVpsForAbuse(user.id, s.id, "spam report")).rejects.toBeInstanceOf(ForbiddenError);
    const push = vi.spyOn(SimulatorDriver.prototype, "applyFirewall").mockRejectedValue(new DriverError("hypervisor down"));
    await quarantineVpsForAbuse(admin.id, s.id, "Spamhaus listing and two complaints");
    await expect(quarantineVpsForAbuse(admin.id, s.id, "again")).rejects.toThrow("already quarantined");
    await prisma.vpsJob.updateMany({ where: { kind: "firewall.apply" }, data: { maxAttempts: 1 } });
    expect(await drain()).toEqual(["firewall.apply:failed"]);
    // The failure is a background push: the customer's server page shows no error.
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: s.id } })).lastError).toBeNull();
    expect(await reconcileNetworkPolicy()).toBe(1);
    push.mockResolvedValue(undefined);
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(push.mock.calls.at(-1)![5]).toMatchObject({ quarantined: true });
    expect(await reconcileNetworkPolicy()).toBe(0);

    await releaseVpsQuarantine(admin.id, s.id, "customer removed the mailer");
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(push.mock.calls.at(-1)![5]).toMatchObject({ quarantined: false });
    expect(await reconcileNetworkPolicy()).toBe(0);
    await expect(releaseVpsQuarantine(admin.id, s.id, "")).rejects.toThrow("not quarantined");
    expect(await events()).toEqual(["QUARANTINE:RED", "RELEASE:GREEN"]);
    expect(await prisma.auditLog.count({ where: { action: { startsWith: "admin.vps_quarantine" } } })).toBe(2);
  });

  it("suspend for abuse uses the staff hold and logs the reason", async () => {
    const { s, admin } = await setup();
    await suspendVpsForAbuse(admin.id, s.id, "phishing site reported by CERT-In");
    await drain();
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: "SUSPENDED", suspendedReason: "admin" });
    expect(await events()).toEqual(["SUSPEND:RED"]);
  });
});

describe("complaints", () => {
  it("are tied to the server that held the IP when it happened, and count towards its risk", async () => {
    const { s, ip, admin, org } = await setup();
    const when = new Date(Date.now() - 3_600_000);
    // The server has held the address since yesterday.
    await prisma.vpsIpHolding.updateMany({ data: { from: new Date(Date.now() - 86_400_000) } });
    expect(await abuseComplaintHolder(admin.id, ip, when)).toMatchObject({ instanceId: s.id, organizationId: org.id });
    // Before the server existed nobody held it.
    expect(await abuseComplaintHolder(admin.id, ip, new Date("2020-01-01T00:00:00Z"))).toBeNull();
    const input = { ip, receivedAt: new Date(), occurredAt: when, reporter: "abuse@example.net", category: "SPAM" as const, description: "Spam from this IP", evidence: "headers" };
    const first = await createVpsAbuseComplaint(admin.id, input);
    expect(await prisma.vpsAbuseComplaint.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ instanceId: s.id, organizationId: org.id, status: "OPEN" });
    await evaluateAbuseRisk();
    expect(await state(s.id)).toMatchObject({ level: "YELLOW" });
    await createVpsAbuseComplaint(admin.id, input);
    await evaluateAbuseRisk();
    expect(await state(s.id)).toMatchObject({ level: "RED" });
    await setVpsAbuseComplaintStatus(admin.id, first.id, "DISMISSED", "duplicate");
    await evaluateAbuseRisk();
    expect(await state(s.id)).toMatchObject({ level: "YELLOW" });
    await expect(createVpsAbuseComplaint(admin.id, { ...input, ip: "not-an-ip" })).rejects.toThrow("IPv4");
  });
});
