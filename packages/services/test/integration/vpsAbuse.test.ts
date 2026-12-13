import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import { ForbiddenError } from "../../src/errors";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { getOrgVpsPolicy, setOrgVpsPolicy } from "../../src/vps/admin";
import { createInstance, deleteInstance } from "../../src/vps/instances";
import { claimVpsJob, reconcileNetworkPolicy, runVpsJob } from "../../src/vps/jobs";
import {
  invalidateVpsCapsCache,
  orgVpsLimits,
  ServerLimitError,
  setVpsCreateCaps,
} from "../../src/vps/limits";
import { getFirewall } from "../../src/vps/manage";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

/**
 * Cloud VPS abuse controls against a real database on the simulator: the outbound SMTP block and
 * its per-organization toggle, the new-account server cap and the daily creation cap.
 */

vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Queue: class {
      constructor(readonly name: string) {}
      async add() {
        return { id: "1" };
      }
      async close() {}
    },
  };
});

process.env.SIMULATOR_SPEED = "100000";

const RUPEE = 1_000_000_000n;
const HOUR = 3_600_000;

beforeEach(async () => {
  await resetDatabase();
  invalidateVpsCapsCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function catalog(ips = 6) {
  const region = await prisma.vpsRegion.create({
    data: { slug: "in-test-1", name: "Test region", city: "Testpur" },
  });
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId: region.id,
      driver: "SIMULATOR",
      status: "ONLINE",
      accepting: true,
      cpuCores: 32,
      cpuThreads: 64,
      ramMb: 131072,
      diskGb: 2000,
    },
  });
  const image = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: image.id, templateRef: "9000" },
  });
  await prisma.vpsPlan.create({
    data: {
      slug: "small",
      name: "Small",
      vcpu: 1,
      ramMb: 1024,
      diskGb: 20,
      bandwidthGb: 1000,
      priceMonthlyCents: 73_000,
    },
  });
  await prisma.vpsIpAddress.createMany({
    data: Array.from({ length: ips }, (_, i) => ({
      regionId: region.id,
      address: `203.0.113.${10 + i}`,
      gateway: "203.0.113.1",
    })),
  });
}

async function drain(max = 30): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({
      where: { status: "QUEUED" },
      data: { runAt: new Date(Date.now() - 1000) },
    });
    const job = await claimVpsJob();
    if (!job) break;
    outcomes.push(`${job.kind}:${await runVpsJob(job)}`);
  }
  return outcomes;
}

async function setup() {
  await catalog();
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
  return { user, org };
}

const order = (userId: string, organizationId: string, name: string, staffTest = false) =>
  createInstance(
    userId,
    organizationId,
    { name, region: "in-test-1", image: "ubuntu-24-04", plan: "small" },
    {},
    { staffTest },
  );

async function paid(organizationId: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") {
  await prisma.payment.create({
    data: {
      organizationId,
      provider: "RAZORPAY",
      providerPaymentId: `pay_${Math.random().toString(36).slice(2)}`,
      amountCents: 50_000,
      currency: "inr",
      creditsNano: 500n * RUPEE,
      status,
    },
  });
}

const rejection = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe("new-account and daily server caps", () => {
  it("holds an organization with no successful payment to two servers until it pays", async () => {
    const { user, org } = await setup();
    await order(user.id, org.id, "web-1");
    await order(user.id, org.id, "web-2");
    await paid(org.id, "FAILED"); // a failed payment does not count
    const e = await rejection(order(user.id, org.id, "web-3"));
    expect(e).toBeInstanceOf(ServerLimitError);
    expect(e).toMatchObject({ code: "server_limit_reached", status: 403 });
    expect((e as Error).message).toBe(
      "Until its first payment goes through, an organization can run up to 2 servers. Add credits to the wallet to raise the limit to 10, or contact support.",
    );
    expect(await prisma.vpsInstance.count({ where: { organizationId: org.id } })).toBe(2);
    // Nothing was reserved for the refused order.
    expect(await prisma.vpsIpAddress.count({ where: { status: "ASSIGNED" } })).toBe(2);

    await paid(org.id);
    await order(user.id, org.id, "web-3");
    expect(await orgVpsLimits(org.id)).toMatchObject({ paid: true, servers: 10, serversReason: "default" });
  });

  it("counts every server created in the last 24 hours, deleted ones too", async () => {
    const { user, org } = await setup();
    await paid(org.id);
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await setVpsCreateCaps(admin.id, { newOrgServerCap: 2, dailyCreateCap: 2 });
    const first = await order(user.id, org.id, "web-1");
    await order(user.id, org.id, "web-2");
    await drain();
    await deleteInstance(user.id, org.id, first.instance.id);
    await drain();
    // An hour ago and now: the first frees a slot in about 23 hours.
    await prisma.vpsInstance.update({
      where: { id: first.instance.id },
      data: { createdAt: new Date(Date.now() - HOUR) },
    });
    const e = await rejection(order(user.id, org.id, "web-3"));
    expect(e).toBeInstanceOf(ServerLimitError);
    expect((e as Error).message).toBe(
      "An organization can create up to 2 servers in 24 hours. You can create another in about 23 hours, or contact support to raise the limit.",
    );

    // Once the first order is more than 24 hours old, the next one goes through.
    await prisma.vpsInstance.update({
      where: { id: first.instance.id },
      data: { createdAt: new Date(Date.now() - 25 * HOUR) },
    });
    await order(user.id, org.id, "web-3");
  });

  it("lets staff raise (or lower) the limits for one organization", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await setOrgVpsPolicy(admin.id, org.id, {
      allowOutboundSmtp: false,
      serverLimit: 3,
      dailyCreateLimit: null,
    });
    for (const n of [1, 2, 3]) await order(user.id, org.id, `web-${n}`);
    const e = await rejection(order(user.id, org.id, "web-4"));
    expect((e as Error).message).toBe(
      "An organization can run up to 3 servers. Contact support to raise the limit.",
    );
    expect(await getOrgVpsPolicy(admin.id, org.id)).toMatchObject({
      serverLimit: 3,
      servers: 3,
      effective: { servers: 3, perDay: 10, serversReason: "override", paid: false },
    });

    await setOrgVpsPolicy(admin.id, org.id, {
      allowOutboundSmtp: false,
      serverLimit: 10,
      dailyCreateLimit: 3,
    });
    expect((await rejection(order(user.id, org.id, "web-4")) as Error).message).toMatch(
      /^An organization can create up to 3 servers in 24 hours\./,
    );
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "admin.vps_org_policy_updated" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit.metadata).toMatchObject({
      from: { serverLimit: 3, dailyCreateLimit: null },
      to: { serverLimit: 10, dailyCreateLimit: 3 },
    });

    for (const bad of [-1, 1.5, 501])
      await expect(
        setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: false, serverLimit: bad, dailyCreateLimit: null }),
      ).rejects.toThrow(/Server limit/);
    await expect(
      setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: false, serverLimit: null, dailyCreateLimit: 0 }),
    ).rejects.toThrow(/Servers per 24 hours/);
  });

  it("exempts staff test servers from the new-account and daily caps", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await setVpsCreateCaps(admin.id, { newOrgServerCap: 0, dailyCreateCap: 1 });
    expect((await rejection(order(user.id, org.id, "web-1")) as Error).message).toBe(
      "Add credits to the wallet before ordering a server: new organizations can order once their first payment has gone through.",
    );
    await order(user.id, org.id, "test-1", true);
    await order(user.id, org.id, "test-2", true);
    expect(await prisma.vpsInstance.count({ where: { organizationId: org.id } })).toBe(2);
  });

  it("validates the platform caps and keeps them to staff", async () => {
    const { user } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await expect(setVpsCreateCaps(user.id, { newOrgServerCap: 5, dailyCreateCap: 5 })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(setVpsCreateCaps(admin.id, { newOrgServerCap: 51, dailyCreateCap: 5 })).rejects.toThrow(
      /first payment/,
    );
    await expect(setVpsCreateCaps(admin.id, { newOrgServerCap: 2, dailyCreateCap: 0 })).rejects.toThrow(
      /24 hours/,
    );
    expect(await setVpsCreateCaps(admin.id, { newOrgServerCap: 4, dailyCreateCap: 20 })).toEqual({
      newOrgServerCap: 4,
      dailyCreateCap: 20,
    });
    expect(
      await prisma.platformSetting.findMany({ orderBy: { key: "asc" }, select: { key: true, value: true } }),
    ).toEqual([
      { key: "vps.daily_create_cap", value: "20" },
      { key: "vps.new_org_server_cap", value: "4" },
    ]);
  });
});

describe("outbound SMTP (port 25)", () => {
  it("is blocked on every build, and opened per organization by staff with a firewall re-push", async () => {
    const { user, org } = await setup();
    const push = vi.spyOn(SimulatorDriver.prototype, "applyFirewall");
    const { instance } = await order(user.id, org.id, "mail-1");
    await drain();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]![5]).toEqual({ allowOutboundSmtp: false, quarantined: false });
    expect((await getFirewall(org.id, instance.id)).outboundSmtpAllowed).toBe(false);

    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const limits = { serverLimit: null, dailyCreateLimit: null };
    await expect(
      setOrgVpsPolicy(user.id, org.id, { allowOutboundSmtp: true, ...limits }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: true, ...limits })).toEqual({
      queued: 1,
    });
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: instance.id, kind: "firewall.apply", status: "QUEUED" },
    });
    expect(job).toMatchObject({ maxAttempts: 12, payload: { reason: "smtp-policy" } });
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(push.mock.calls.at(-1)![5]).toEqual({ allowOutboundSmtp: true, quarantined: false });
    expect((await getFirewall(org.id, instance.id)).outboundSmtpAllowed).toBe(true);
    // Saving the same setting again pushes nothing.
    expect(await setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: true, ...limits })).toEqual({
      queued: 0,
    });
    expect(await reconcileNetworkPolicy()).toBe(0);
  });

  it("keeps re-pushing a block that failed to apply, without telling the customer", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await prisma.organization.update({ where: { id: org.id }, data: { vpsAllowOutboundSmtp: true } });
    const { instance } = await order(user.id, org.id, "mail-1");
    await drain();
    // Built a while ago, so the staff change below is after it.
    await prisma.vpsInstance.update({
      where: { id: instance.id },
      data: { createdAt: new Date(Date.now() - HOUR) },
    });

    vi.spyOn(SimulatorDriver.prototype, "applyFirewall").mockRejectedValue(
      new DriverError("node offline", false),
    );
    await setOrgVpsPolicy(admin.id, org.id, {
      allowOutboundSmtp: false,
      serverLimit: null,
      dailyCreateLimit: null,
    });
    expect(await drain()).toEqual(["firewall.apply:failed"]);
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } })).lastError).toBeNull();
    expect(await reconcileNetworkPolicy()).toBe(1); // the janitor queues it again
    expect(await reconcileNetworkPolicy()).toBe(0); // one is already queued

    vi.restoreAllMocks();
    const push = vi.spyOn(SimulatorDriver.prototype, "applyFirewall");
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(push.mock.calls[0]![5]).toEqual({ allowOutboundSmtp: false, quarantined: false });
    expect(await reconcileNetworkPolicy()).toBe(0);
  });

  it("queues a fresh push when the server's firewall push is already running on the old policy", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await prisma.organization.update({ where: { id: org.id }, data: { vpsAllowOutboundSmtp: true } });
    const { instance } = await order(user.id, org.id, "mail-1");
    await drain();
    await prisma.vpsInstance.update({
      where: { id: instance.id },
      data: { createdAt: new Date(Date.now() - HOUR) },
    });
    // A push that started before the change and may already have read "SMTP allowed".
    const running = await prisma.vpsJob.create({
      data: {
        kind: "firewall.apply",
        instanceId: instance.id,
        organizationId: org.id,
        status: "RUNNING",
        attempts: 1,
        lockedAt: new Date(),
        createdAt: new Date(Date.now() - 60_000),
      },
    });

    expect(
      await setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: false, serverLimit: null, dailyCreateLimit: null }),
    ).toEqual({ queued: 1 });
    // The follow-up is queued (it reads the new policy when it runs), so nothing more is added.
    expect(await reconcileNetworkPolicy()).toBe(0);
    const jobs = await prisma.vpsJob.findMany({
      where: { instanceId: instance.id, kind: "firewall.apply", id: { not: running.id } },
      select: { status: true },
    });
    expect(jobs.filter((j) => j.status === "QUEUED")).toHaveLength(1);
  });

  it("only re-pushes the organization whose setting changed", async () => {
    const { user, org } = await setup();
    const other = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const mine = await order(user.id, org.id, "web-1");
    const theirs = await order(user.id, other.org.id, "web-1");
    await drain();
    await prisma.vpsInstance.updateMany({ data: { createdAt: new Date(Date.now() - HOUR) } });
    await setOrgVpsPolicy(admin.id, org.id, { allowOutboundSmtp: true, serverLimit: null, dailyCreateLimit: null });
    const queued = await prisma.vpsJob.findMany({ where: { kind: "firewall.apply", status: "QUEUED" } });
    expect(queued.map((j) => j.instanceId)).toEqual([mine.instance.id]);
    expect(queued.map((j) => j.instanceId)).not.toContain(theirs.instance.id);
  });
});
