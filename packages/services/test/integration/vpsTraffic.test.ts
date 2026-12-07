import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import * as email from "../../src/email";
import { closeRedis } from "../../src/redis";
import { aad, encrypt } from "../../src/secrets";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { runVpsJob } from "../../src/vps/jobs";
import { meterVpsTraffic } from "../../src/vps/traffic";
import { ProxmoxDriver } from "../../src/vps/virt";

/** Emails to customers are queued: recorded instead of reaching Redis through BullMQ. */
const queued: Array<{ to?: string; subject?: string }> = [];
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Queue: class {
      async add(_name: string, data: { to?: string; props?: { subject?: string } }) {
        queued.push({ to: data?.to, subject: JSON.stringify(data) });
        return { id: "1" };
      }
      async close() {}
    },
  };
});

const GB = 1_000_000_000n;
const DEC = new Date("2026-12-10T10:00:00Z");
const later = (minutes: number) => new Date(DEC.getTime() + minutes * 60_000);

beforeEach(async () => {
  await resetDatabase();
  queued.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeRedis();
  await prisma.$disconnect();
});

/** A running server on a Proxmox node whose network counters and speed changes are faked. */
async function setup() {
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test", city: "Testpur" } });
  const nodeId = randomUUID();
  await prisma.vpsNode.create({
    data: {
      id: nodeId,
      name: "pve-01",
      regionId: region.id,
      driver: "PROXMOX",
      apiUrl: "https://10.0.0.5:8006",
      credentialsEnc: encrypt("inrent@pve!control=0b1e5c8a-77aa-4f1c-9d2e-3a4b5c6d7e8f", aad.vpsNode(nodeId)),
      driverConfig: { pveNode: "pve", storage: "ssd-data", tlsFingerprint: "AB".repeat(32) },
      status: "ONLINE",
    },
  });
  const plan = await prisma.vpsPlan.create({
    data: { slug: "nano", name: "Nano", vcpu: 1, ramMb: 2048, diskGb: 25, bandwidthGb: 1000, netRateMbps: 200, priceMonthlyCents: 52_900 },
  });
  const staff = await createUser({ platformRole: "SUPER_ADMIN" });
  const customer = await createUser();
  const { org } = await createOrg(customer.id);
  const server = await prisma.vpsInstance.create({
    data: {
      organizationId: org.id,
      nodeId,
      regionId: region.id,
      planId: plan.id,
      name: "web-1",
      hostname: "web-1",
      status: "RUNNING",
      vcpu: 1,
      ramMb: 2048,
      diskGb: 25,
      bandwidthGb: 1000,
      driverRef: "101",
      priceMonthlyCents: 52_900,
    },
  });
  const counters = new Map<string, { inBytes: bigint; outBytes: bigint }>();
  vi.spyOn(ProxmoxDriver.prototype, "vmTraffic").mockImplementation(async () => new Map(counters));
  const rate = vi.spyOn(ProxmoxDriver.prototype, "setNetRate").mockResolvedValue(undefined);
  const staffMail = vi.spyOn(email, "sendTemplateEmail").mockResolvedValue(undefined as never);
  const move = (inGb: bigint, outGb: bigint) => counters.set("101", { inBytes: inGb * GB, outBytes: outGb * GB });
  const row = () => prisma.vpsInstanceTraffic.findUniqueOrThrow({ where: { instanceId: server.id } });
  return { staff, customer, server, counters, rate, staffMail, move, row };
}

describe("vps transfer metering", () => {
  it("adds both directions, and keeps counting through a restart of the VM", async () => {
    const t = await setup();
    t.move(10n, 20n);
    await meterVpsTraffic(undefined, DEC);
    t.move(15n, 25n);
    await meterVpsTraffic(undefined, later(1));
    expect((await t.row()).usedBytes).toBe(40n * GB);
    t.counters.clear(); // stopped
    await meterVpsTraffic(undefined, later(2));
    t.move(1n, 2n); // started again: the counters began at zero
    await meterVpsTraffic(undefined, later(3));
    expect((await t.row()).usedBytes).toBe(43n * GB);
    expect(t.rate).not.toHaveBeenCalled();
    expect(t.staffMail).not.toHaveBeenCalled();
  });

  it("tells the customer and staff once at 80%, then slows the server to 10 Mbit/s past 1 TB", async () => {
    const t = await setup();
    t.move(400n, 400n);
    expect(await meterVpsTraffic(undefined, DEC)).toMatchObject({ warned: 1, slowed: 0 });
    expect(await meterVpsTraffic(undefined, later(1))).toMatchObject({ warned: 0 });
    expect(t.staffMail).toHaveBeenCalledTimes(1);
    expect(t.staffMail.mock.calls[0]![0]).toBe(t.staff.email);
    expect(queued.filter((q) => q.subject?.includes("80%"))).toHaveLength(1);
    expect(t.rate).not.toHaveBeenCalled();

    t.move(500n, 500n);
    expect(await meterVpsTraffic(undefined, later(2))).toMatchObject({ warned: 1, slowed: 1 });
    expect(t.rate).toHaveBeenLastCalledWith("101", t.server.id, 10);
    expect(await meterVpsTraffic(undefined, later(3))).toMatchObject({ warned: 0, slowed: 0 });
    expect(t.staffMail).toHaveBeenCalledTimes(2);
    expect(await prisma.notification.count({ where: { type: { startsWith: "vps.traffic" } } })).toBe(2);
    // Never stopped, nothing charged.
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: t.server.id } })).status).toBe("RUNNING");
    expect(await prisma.vpsJob.count()).toBe(0);
  });

  it("gives the plan's speed back in the next month, retrying while the VM is locked", async () => {
    const t = await setup();
    t.move(600n, 600n);
    await meterVpsTraffic(undefined, DEC);
    const jan = new Date("2027-01-01T00:00:30Z");
    t.rate.mockRejectedValueOnce(new Error("VM is locked (backup)"));
    expect(await meterVpsTraffic(undefined, jan)).toMatchObject({ restored: 0 });
    expect(await t.row()).toMatchObject({ month: "2027-01", usedBytes: 0n, slowedAt: null, rateSynced: false });
    expect(await meterVpsTraffic(undefined, new Date(jan.getTime() + 60_000))).toMatchObject({ restored: 1 });
    expect(t.rate).toHaveBeenLastCalledWith("101", t.server.id, 200);
    t.rate.mockClear();
    await meterVpsTraffic(undefined, new Date(jan.getTime() + 120_000));
    expect(t.rate).not.toHaveBeenCalled();
  });

  it("keeps a slowed server slow through a resize", async () => {
    const t = await setup();
    t.move(600n, 600n);
    await meterVpsTraffic(undefined, new Date());
    const resize = vi
      .spyOn(ProxmoxDriver.prototype, "resizeVm")
      .mockResolvedValue({ vcpu: 1, ramMb: 2048, diskGb: 25 });
    const job = await prisma.vpsJob.create({
      data: { kind: "instance.resize", instanceId: t.server.id, organizationId: t.server.organizationId, payload: {}, status: "RUNNING", attempts: 1 },
    });
    await runVpsJob({ ...job, payload: {} });
    expect(resize.mock.calls[0]![2]).toMatchObject({ netRateMbps: 10 });
  });
});
