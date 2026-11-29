import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatMoney } from "@inrent/core";
import { prisma } from "@inrent/db";
import { deleteUserAccount } from "../../src/account";
import { setOrganizationSuspended } from "../../src/admin";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { enforceVpsBalances, resumeFundedVpsServers } from "../../src/vps/billing";
import {
  createInstance,
  deleteInstance,
  powerAction,
  reinstallInstance,
} from "../../src/vps/instances";
import {
  claimVpsJob,
  reconcileNetworkPolicy,
  recoverStaleVpsJobs,
  runVpsJob,
  VPS_JOB_STALE_MS,
} from "../../src/vps/jobs";
import { resizeInstance } from "../../src/vps/manage";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

/** Emails go to a queue: record what was queued instead of reaching Redis. */
const h = vi.hoisted(() => ({ added: [] as Array<{ name: string; data: unknown }> }));
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Queue: class {
      constructor(readonly name: string) {}
      async add(name: string, data: unknown) {
        h.added.push({ name, data });
        return { id: String(h.added.length) };
      }
      async close() {}
    },
  };
});
const emailSubjects = () =>
  h.added.map((j) => (j.data as { data?: { subject?: string } }).data?.subject).filter(Boolean);

/**
 * Cloud VPS money and lifecycle paths against a real database, on the simulator driver (made
 * instant). Hypervisor failures are injected by spying on the simulator's methods.
 */
process.env.SIMULATOR_SPEED = "100000";

/** ₹730 a month = ₹1 an hour = ₹24 a day, in nano-rupees. */
const RUPEE = 1_000_000_000n;
const DAILY = 24n * RUPEE;

beforeEach(async () => {
  await resetDatabase();
  h.added.length = 0;
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function catalog() {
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
      cpuCores: 16,
      cpuThreads: 32,
      ramMb: 65536,
      diskGb: 1000,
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
  await prisma.vpsPlan.create({
    data: {
      slug: "big",
      name: "Big",
      vcpu: 2,
      ramMb: 2048,
      diskGb: 40,
      bandwidthGb: 2000,
      priceMonthlyCents: 146_000,
    },
  });
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12"].map((address) => ({
      regionId: region.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
}

/** Runs queued jobs (ignoring their back-off delays) until none are left. */
async function drain(max = 20): Promise<string[]> {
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

async function setup(balanceNano = 1000n * RUPEE) {
  await catalog();
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano });
  return { user, org };
}

async function runningServer(
  userId: string,
  organizationId: string,
  name = "web-1",
  opts: { staffTest?: boolean } = {},
) {
  const { instance } = await createInstance(
    userId,
    organizationId,
    { name, region: "in-test-1", image: "ubuntu-24-04", plan: "small" },
    {},
    opts,
  );
  await drain();
  return prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } });
}

const setBalance = (organizationId: string, balanceNano: bigint) =>
  prisma.creditBalance.update({ where: { organizationId }, data: { balanceNano } });

const balanceOf = async (organizationId: string) =>
  (await prisma.creditBalance.findUniqueOrThrow({ where: { organizationId } })).balanceNano;

const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id } });

const staffAdmin = () => createUser({ platformRole: "SUPER_ADMIN" });

/** Runs the next job of one kind first, as if every other queued job were still backing off. */
async function runNext(kind: string) {
  await prisma.vpsJob.updateMany({
    where: { status: "QUEUED" },
    data: { runAt: new Date(Date.now() + 3_600_000) },
  });
  await prisma.vpsJob.updateMany({
    where: { status: "QUEUED", kind },
    data: { runAt: new Date(Date.now() - 1000) },
  });
  const job = await claimVpsJob();
  expect(job?.kind).toBe(kind);
  return runVpsJob(job!);
}

describe("Cloud VPS provisioning", () => {
  it("builds a server, recording the VM before anything else can fail", async () => {
    const { user, org } = await setup();
    const clone = vi.spyOn(SimulatorDriver.prototype, "cloneVm");
    const configure = vi
      .spyOn(SimulatorDriver.prototype, "configureVm")
      .mockRejectedValueOnce(new DriverError("hypervisor busy"));
    const { instance } = await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });

    expect(await drain(1)).toEqual(["instance.provision:retry"]);
    // The VM exists and is recorded even though configuring it failed.
    expect(
      (await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } })).driverRef,
    ).toBe(`sim-${instance.id.slice(0, 8)}`);

    expect(await drain()).toEqual(["instance.provision:done"]);
    expect(clone).toHaveBeenCalledTimes(1); // The retry finished that VM; it did not clone a second one.
    expect(configure).toHaveBeenCalledTimes(2);
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } });
    expect(row.status).toBe("RUNNING");
  });

  it("keeps the address of a failed build that left a VM behind", async () => {
    const { user, org } = await setup();
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockRejectedValue(
      new DriverError("bad template", false),
    );
    const { instance } = await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });
    await drain();
    const row = await prisma.vpsInstance.findUniqueOrThrow({
      where: { id: instance.id },
      include: { ips: true },
    });
    expect(row.status).toBe("ERROR");
    // A half-built VM is configured with the address: it must not go to another customer.
    expect(row.ips.map((i) => i.status)).toEqual(["ASSIGNED"]);
  });

  it("does not configure again a VM that an earlier attempt already started", async () => {
    const { user, org } = await setup();
    const configure = vi.spyOn(SimulatorDriver.prototype, "configureVm");
    // The worker died right after the start (a deploy): the job is retried.
    vi.spyOn(SimulatorDriver.prototype, "startVm").mockRejectedValueOnce(
      new DriverError("worker restarted"),
    );
    const { instance } = await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });
    expect(await drain(1)).toEqual(["instance.provision:retry"]);
    expect(configure).toHaveBeenCalledTimes(1);
    // The VM runs: writing its configuration again would change the running VM (its NIC).
    vi.spyOn(SimulatorDriver.prototype, "vmRunning").mockResolvedValue(true);
    expect(await drain()).toEqual(["instance.provision:done"]);
    expect(configure).toHaveBeenCalledTimes(1);
    expect((await row(instance.id)).status).toBe("RUNNING");
  });

  it("wipes the old VM exactly once when a reinstall is retried", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    const del = vi.spyOn(SimulatorDriver.prototype, "deleteVm");
    const clone = vi.spyOn(SimulatorDriver.prototype, "cloneVm");
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockRejectedValueOnce(
      new DriverError("hypervisor busy"),
    );
    await reinstallInstance(user.id, org.id, server.id, { image: "ubuntu-24-04" });
    expect(await drain()).toEqual(["instance.reinstall:retry", "instance.reinstall:done"]);
    expect(del).toHaveBeenCalledTimes(1);
    expect(clone).toHaveBeenCalledTimes(1);
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).status).toBe(
      "RUNNING",
    );
  });
});

describe("Cloud VPS jobs left by a stopped worker", () => {
  it("re-queues a job without a heartbeat, and fails it once its attempts are used", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    const old = new Date(Date.now() - VPS_JOB_STALE_MS - 60_000);
    const retry = await prisma.vpsJob.create({
      data: {
        kind: "firewall.apply",
        instanceId: server.id,
        organizationId: org.id,
        status: "RUNNING",
        attempts: 1,
        lockedAt: old,
      },
    });
    const fresh = await prisma.vpsJob.create({
      data: {
        kind: "firewall.apply",
        instanceId: server.id,
        organizationId: org.id,
        status: "RUNNING",
        attempts: 1,
        lockedAt: new Date(),
      },
    });
    const spent = await prisma.vpsJob.create({
      data: {
        kind: "instance.power",
        instanceId: server.id,
        organizationId: org.id,
        status: "RUNNING",
        attempts: 3,
        lockedAt: old,
        payload: { action: "reboot" },
      },
    });
    expect(await recoverStaleVpsJobs()).toEqual({ requeued: 1, failed: 1 });
    expect((await prisma.vpsJob.findUniqueOrThrow({ where: { id: retry.id } })).status).toBe(
      "QUEUED",
    );
    // A long job that is still beating (a big backup) is left alone, however long it runs.
    expect((await prisma.vpsJob.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe(
      "RUNNING",
    );
    expect((await prisma.vpsJob.findUniqueOrThrow({ where: { id: spent.id } })).status).toBe(
      "FAILED",
    );
    expect(
      (await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).lastError,
    ).toMatch(/stopped responding/);
  });
});

describe("Cloud VPS resize", () => {
  it("reserves the new size at once and changes the price only after it worked", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await powerAction(user.id, org.id, server.id, "stop");
    await drain();
    await resizeInstance(user.id, org.id, server.id, "big");
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } });
    expect([row.vcpu, row.ramMb, row.diskGb]).toEqual([2, 2048, 40]); // reserved
    expect(row.priceMonthlyCents).toBe(73_000); // not yet
    await drain();
    const resized = await prisma.vpsInstance.findUniqueOrThrow({
      where: { id: server.id },
      include: { plan: true },
    });
    expect(resized.priceMonthlyCents).toBe(146_000);
    expect(resized.plan?.slug).toBe("big");
  });

  it("gives the reservation back and keeps the price when the hypervisor refuses", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await powerAction(user.id, org.id, server.id, "stop");
    await drain();
    // The resize fails; putting the old CPU and memory back on the VM works.
    const resize = vi
      .spyOn(SimulatorDriver.prototype, "resizeVm")
      .mockRejectedValueOnce(new DriverError("disk is locked", false));
    await resizeInstance(user.id, org.id, server.id, "big");
    expect(await drain()).toEqual(["instance.resize:failed"]);
    // The old size goes back with the old plan's disk and network limits (none here).
    expect(resize).toHaveBeenLastCalledWith(
      expect.any(String),
      { vcpu: 1, ramMb: 1024, diskGb: 20 },
      { diskReadIops: null, diskWriteIops: null, diskReadMBps: null, diskWriteMBps: null, netRateMbps: null },
    );
    const row = await prisma.vpsInstance.findUniqueOrThrow({
      where: { id: server.id },
      include: { plan: true },
    });
    expect([row.vcpu, row.ramMb, row.diskGb]).toEqual([1, 1024, 20]);
    expect(row.priceMonthlyCents).toBe(73_000);
    expect(row.plan?.slug).toBe("small");
    expect(row.lastError).toMatch(
      /Resize to Big failed, so the server keeps its previous size and price/,
    );
  });

  it("keeps the new size reserved when the VM cannot be put back to the old one", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await powerAction(user.id, org.id, server.id, "stop");
    await drain();
    // The VM may already have the new CPU and memory, and undoing that fails too.
    vi.spyOn(SimulatorDriver.prototype, "resizeVm").mockRejectedValue(
      new DriverError("disk is locked", false),
    );
    await resizeInstance(user.id, org.id, server.id, "big");
    expect(await drain()).toEqual(["instance.resize:failed"]);
    const row = await prisma.vpsInstance.findUniqueOrThrow({
      where: { id: server.id },
      include: { plan: true },
    });
    // The node's capacity stays counted at the new size; the price stays the old one.
    expect([row.vcpu, row.ramMb, row.diskGb]).toEqual([2, 2048, 40]);
    expect(row.priceMonthlyCents).toBe(73_000);
    expect(row.plan?.slug).toBe("small");
    expect(row.lastError).toMatch(/part-way and could not be undone/);
    expect(
      await prisma.auditLog.count({ where: { action: "vps.resize_partial", targetId: server.id } }),
    ).toBe(1);
  });

  it("does not roll back a resize that finished before its worker died", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await powerAction(user.id, org.id, server.id, "stop");
    await drain();
    await resizeInstance(user.id, org.id, server.id, "big");
    await drain();
    // The job's last attempt is declared dead after the handler switched the plan and price.
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: server.id, kind: "instance.resize" },
    });
    await prisma.vpsJob.update({
      where: { id: job.id },
      data: {
        status: "RUNNING",
        attempts: job.maxAttempts,
        lockedAt: new Date(Date.now() - VPS_JOB_STALE_MS - 60_000),
      },
    });
    const resize = vi.spyOn(SimulatorDriver.prototype, "resizeVm");
    expect(await recoverStaleVpsJobs()).toEqual({ requeued: 0, failed: 1 });
    expect(resize).not.toHaveBeenCalled();
    const row = await prisma.vpsInstance.findUniqueOrThrow({
      where: { id: server.id },
      include: { plan: true },
    });
    expect([row.vcpu, row.ramMb, row.diskGb]).toEqual([2, 2048, 40]);
    expect(row.priceMonthlyCents).toBe(146_000);
    expect(row.plan?.slug).toBe("big");
    expect(row.lastError).toBeNull();
  });
});

describe("Cloud VPS wallet rules", () => {
  it("warns, suspends, and resumes only once a day of the servers is covered", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);

    await setBalance(org.id, 10n * RUPEE); // less than a day (₹24)
    expect(await enforceVpsBalances()).toEqual({ suspended: 0, resumed: 0, warned: 1 });
    expect(await enforceVpsBalances()).toMatchObject({ warned: 0 }); // once a day
    const warning = await prisma.notification.findFirstOrThrow({
      where: { organizationId: org.id, type: "vps.balance_low" },
    });
    expect(warning.body).toMatch(/about 34 hours/); // (₹10 + ₹24) at ₹1 an hour

    await setBalance(org.id, -DAILY - RUPEE);
    expect(await enforceVpsBalances()).toMatchObject({ suspended: 1 });
    await drain();
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
      status: "SUSPENDED",
      suspendedReason: "billing",
    });

    await setBalance(org.id, 5n * RUPEE); // positive, but not a day
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 0 });

    await setBalance(org.id, DAILY);
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 1 });
    await drain();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).status).toBe(
      "RUNNING",
    );
  });

  it("never suspends free staff test servers", async () => {
    const { user, org } = await setup();
    await runningServer(user.id, org.id, "staff-test", { staffTest: true });
    await setBalance(org.id, -1000n * RUPEE);
    expect(await enforceVpsBalances()).toEqual({ suspended: 0, resumed: 0, warned: 0 });
  });
});

describe("Cloud VPS and the organization", () => {
  it("powers servers off while the organization is suspended, and back on when restored", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const server = await runningServer(user.id, org.id);

    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    await drain();
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
      status: "SUSPENDED",
      suspendedReason: "org",
    });
    // A healthy wallet does not bring it back while the organization is suspended.
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 0 });

    await setOrganizationSuspended(admin.id, org.id, false);
    await drain();
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
      status: "RUNNING",
      suspendedReason: null,
    });
    // One notice (and one email) per change of the organization; the hold sends none of its own.
    const notices = await prisma.notification.findMany({
      where: { organizationId: org.id, type: { in: ["vps.suspended", "org.suspended", "org.unsuspended"] } },
      orderBy: { createdAt: "asc" },
    });
    expect(notices.map((n) => n.type)).toEqual(["org.suspended", "org.unsuspended"]);
    expect(notices[0]!.body).toMatch(/1 Cloud VPS server was powered off/);
  });

  it("says nothing about servers when a suspended organization has none", async () => {
    const { org } = await setup();
    const admin = await staffAdmin();
    await setOrganizationSuspended(admin.id, org.id, true, "chargeback");
    const notice = await prisma.notification.findFirstOrThrow({
      where: { organizationId: org.id, type: "org.suspended" },
    });
    expect(notice.body).not.toMatch(/powered off/);
  });

  it("refuses to delete an account whose closing workspace still has servers", async () => {
    const user = await createUser();
    await catalog();
    const { org } = await createOrg(user.id, { balanceNano: 1000n * RUPEE, type: "PERSONAL" });
    await runningServer(user.id, org.id);
    await expect(deleteUserAccount(user.id, { email: user.email })).rejects.toThrow(
      /Delete the 1 Cloud VPS server/,
    );
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).deletedAt).toBeNull();
  });
});

describe("Cloud VPS deletes and late jobs", () => {
  it("cancels a job that was running when the server was deleted, and never pushes its firewall", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    // A firewall push is running when the delete is requested, so the delete cannot cancel it.
    const push = await prisma.vpsJob.create({
      data: {
        kind: "firewall.apply",
        instanceId: server.id,
        organizationId: org.id,
        status: "RUNNING",
        attempts: 1,
        lockedAt: new Date(),
      },
    });
    await deleteInstance(user.id, org.id, server.id);
    // It then fails and is queued again for a retry, behind the delete.
    await prisma.vpsJob.update({
      where: { id: push.id },
      data: { status: "QUEUED", runAt: new Date(Date.now() + 60_000) },
    });
    const firewall = vi.spyOn(SimulatorDriver.prototype, "applyFirewall");
    expect(await runNext("instance.delete")).toBe("done");
    expect(await prisma.vpsJob.findUniqueOrThrow({ where: { id: push.id } })).toMatchObject({
      status: "FAILED",
      error: "Cancelled: server deleted",
    });
    expect(await row(server.id)).toMatchObject({ status: "DELETED", driverRef: null });

    // Any job that still reaches a deleted server does nothing: its VM id may be someone else's.
    await prisma.vpsJob.create({
      data: { kind: "firewall.apply", instanceId: server.id, organizationId: org.id },
    });
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(firewall).not.toHaveBeenCalled();
  });
});

describe("Cloud VPS suspensions and jobs already queued", () => {
  it("leaves a reinstall that was retrying off once the organization is suspended", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockRejectedValueOnce(
      new DriverError("hypervisor busy"),
    );
    await reinstallInstance(user.id, org.id, server.id, { image: "ubuntu-24-04" });
    expect(await drain(1)).toEqual(["instance.reinstall:retry"]);

    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    expect(await runNext("instance.suspend")).toBe("done");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    expect(await drain()).toEqual(["instance.reinstall:done"]);
    expect(start).not.toHaveBeenCalled();
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: server.id, kind: "instance.reinstall" },
    });
    expect(job.payload).not.toHaveProperty("rootPasswordEnc");
  });

  it("does not start a server whose power-on was retrying when the organization was suspended", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    await powerAction(user.id, org.id, server.id, "stop");
    await drain();
    const start = vi
      .spyOn(SimulatorDriver.prototype, "startVm")
      .mockRejectedValueOnce(new DriverError("hypervisor busy"));
    await powerAction(user.id, org.id, server.id, "start");
    expect(await drain(1)).toEqual(["instance.power:retry"]);

    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    await drain();
    expect(start).toHaveBeenCalledTimes(1); // only the attempt before the suspension
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
  });

  it("does not start a server whose wallet resume was queued when the organization was suspended", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    await setBalance(org.id, -DAILY - RUPEE);
    await enforceVpsBalances();
    await drain();
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });

    // A top-up queues the resume, then the organization is suspended before it runs.
    await setBalance(org.id, 1000n * RUPEE);
    expect(await resumeFundedVpsServers(org.id)).toBe(1);
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    await drain();
    expect(start).not.toHaveBeenCalled();
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
  });

  it("does not start a server whose resume was already running when the organization was suspended", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    await setBalance(org.id, -DAILY - RUPEE);
    await enforceVpsBalances();
    await drain();
    await setBalance(org.id, 1000n * RUPEE);
    await resumeFundedVpsServers(org.id);
    // A worker has claimed the resume; the hold cannot cancel it.
    const resume = await claimVpsJob();
    expect(resume?.kind).toBe("instance.unsuspend");
    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    expect(await runVpsJob(resume!)).toBe("done");
    await drain();
    expect(start).not.toHaveBeenCalled();
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
  });

  it("finishes a build held by an organization suspension, and starts it configured once restored", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const configure = vi
      .spyOn(SimulatorDriver.prototype, "configureVm")
      .mockRejectedValueOnce(new DriverError("hypervisor busy"));
    const { instance } = await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });
    expect(await drain(1)).toEqual(["instance.provision:retry"]);
    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    expect(await runNext("instance.suspend")).toBe("done");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    expect(await drain()).toEqual(["instance.provision:done"]);
    expect(configure).toHaveBeenCalledTimes(2); // the build was finished
    expect(start).not.toHaveBeenCalled(); // and left off
    expect(await row(instance.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
    const provision = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: instance.id, kind: "instance.provision" },
    });
    expect(provision.payload).not.toHaveProperty("rootPasswordEnc");

    await setOrganizationSuspended(admin.id, org.id, false);
    await drain();
    expect(start).toHaveBeenCalledTimes(1);
    expect(await row(instance.id)).toMatchObject({ status: "RUNNING", suspendedReason: null });
  });

  it("never starts a VM whose build gave up while the server was suspended", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockRejectedValueOnce(
      new DriverError("hypervisor busy"),
    );
    const { instance } = await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });
    expect(await drain(1)).toEqual(["instance.provision:retry"]);
    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    expect(await runNext("instance.suspend")).toBe("done");
    // The build's last attempt is lost with its worker: the VM is a bare template clone.
    await prisma.vpsJob.updateMany({
      where: { instanceId: instance.id, kind: "instance.provision" },
      data: { status: "FAILED", finishedAt: new Date(), error: "worker died" },
    });
    await setOrganizationSuspended(admin.id, org.id, false);
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    await drain();
    expect(start).not.toHaveBeenCalled();
    expect(await row(instance.id)).toMatchObject({ status: "ERROR" });
  });

  it("hands a server back to the wallet rules when the organization is restored while it is being stopped", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    await setOrganizationSuspended(admin.id, org.id, true, "mistake");
    // Staff undo the suspension while the server's VM is being powered off.
    vi.spyOn(SimulatorDriver.prototype, "stopVm").mockImplementationOnce(async () => {
      await setOrganizationSuspended(admin.id, org.id, false);
    });
    expect(await runNext("instance.suspend")).toBe("done");
    expect(await row(server.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
    // The next balance check starts it again: the wallet covers a day of it.
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 1 });
    await drain();
    expect(await row(server.id)).toMatchObject({ status: "RUNNING", suspendedReason: null });
  });

  it("skips a suspension for an organization that was restored before it ran", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const server = await runningServer(user.id, org.id);
    await setOrganizationSuspended(admin.id, org.id, true, "mistake");
    const suspend = await claimVpsJob();
    expect(suspend?.kind).toBe("instance.suspend");
    await setOrganizationSuspended(admin.id, org.id, false);
    expect(await runVpsJob(suspend!)).toBe("done");
    expect(await row(server.id)).toMatchObject({ status: "RUNNING", suspendedReason: null });
  });
});

describe("Cloud VPS wallet rules for free and mixed workspaces", () => {
  it("suspends only the paid servers of a workspace that also has a free one", async () => {
    const { user, org } = await setup();
    const paid = await runningServer(user.id, org.id, "web-1");
    const free = await runningServer(user.id, org.id, "staff-test", { staffTest: true });
    await setBalance(org.id, -1000n * RUPEE);
    expect(await enforceVpsBalances()).toMatchObject({ suspended: 1 });
    await drain();
    expect((await row(paid.id)).status).toBe("SUSPENDED");
    expect((await row(free.id)).status).toBe("RUNNING");
  });

  it("starts a free server again after a hold, whatever the wallet holds", async () => {
    const { user, org } = await setup();
    const admin = await staffAdmin();
    const free = await runningServer(user.id, org.id, "staff-test", { staffTest: true });
    await setBalance(org.id, 0n);
    await setOrganizationSuspended(admin.id, org.id, true, "review");
    await drain();
    expect(await row(free.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
    await setOrganizationSuspended(admin.id, org.id, false);
    await drain();
    expect(await row(free.id)).toMatchObject({ status: "RUNNING", suspendedReason: null });
  });

  it("asks for a top-up that really starts the servers again", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await setBalance(org.id, -DAILY - RUPEE);
    await enforceVpsBalances();
    // The final charge of the suspension came off the balance before the notice was written.
    const fresh = await balanceOf(org.id);
    expect(fresh).toBeLessThan(-DAILY - RUPEE);
    const notice = await prisma.notification.findFirstOrThrow({
      where: { organizationId: org.id, type: "vps.suspended" },
    });
    expect(notice.body).toContain(`Your balance is ${formatMoney(fresh)}`);
    const topUp = DAILY - fresh;
    expect(notice.body).toContain(`Add ${formatMoney(topUp)} or more`);
    await drain();

    await setBalance(org.id, fresh + topUp);
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 1 });
    await drain();
    expect((await row(server.id)).status).toBe("RUNNING");
  });

  it("sends one low-balance email when the generic one already went out today", async () => {
    const { user, org } = await setup();
    await runningServer(user.id, org.id);
    await setBalance(org.id, 10n * RUPEE);
    await prisma.notification.create({
      data: {
        organizationId: org.id,
        type: "credit.low",
        title: "Your balance is low",
        body: "Add credits.",
        dedupeKey: `credit.low:${org.id}:${new Date().toISOString().slice(0, 10)}`,
      },
    });
    h.added.length = 0;
    expect(await enforceVpsBalances()).toMatchObject({ warned: 1 });
    // The in-app notice with the suspension estimate is still there; its email is not sent.
    expect(
      await prisma.notification.count({ where: { organizationId: org.id, type: "vps.balance_low" } }),
    ).toBe(1);
    expect(emailSubjects()).not.toContain("Add credits to keep your INRENT servers running");
  });

  it("emails the low-balance warning when nothing else did today", async () => {
    const { user, org } = await setup();
    await runningServer(user.id, org.id);
    await setBalance(org.id, 10n * RUPEE);
    h.added.length = 0;
    expect(await enforceVpsBalances()).toMatchObject({ warned: 1 });
    expect(emailSubjects()).toContain("Add credits to keep your INRENT servers running");
  });
});

describe("Cloud VPS network policy backfill (anti-spoofing, SMTP block)", () => {
  it("queues the firewall push again until one has worked, for servers built before the rollout", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await prisma.vpsInstance.update({
      where: { id: server.id },
      data: { createdAt: new Date("2026-01-01T00:00:00Z") },
    });
    expect(await reconcileNetworkPolicy()).toBe(1);
    expect(await reconcileNetworkPolicy()).toBe(0); // one is already queued
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: server.id, kind: "firewall.apply" },
    });
    expect(job).toMatchObject({ maxAttempts: 12, payload: { reason: "network-policy" } });

    // A node that stays offline: the push fails for good, and the customer is not told.
    vi.spyOn(SimulatorDriver.prototype, "applyFirewall").mockRejectedValue(
      new DriverError("node offline", false),
    );
    expect(await drain()).toEqual(["firewall.apply:failed"]);
    expect((await row(server.id)).lastError).toBeNull();
    expect(await reconcileNetworkPolicy()).toBe(1); // tried again later

    vi.restoreAllMocks();
    expect(await drain()).toEqual(["firewall.apply:done"]);
    expect(await reconcileNetworkPolicy()).toBe(0);
  });

  it("leaves servers built after the rollout alone", async () => {
    const { user, org } = await setup();
    await runningServer(user.id, org.id);
    expect(await reconcileNetworkPolicy()).toBe(0);
  });
});

describe("Cloud VPS backups retried after a worker died", () => {
  it("adopts the archive the earlier attempt made instead of taking a second backup", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    const snap = await prisma.vpsSnapshot.create({
      data: { instanceId: server.id, kind: "BACKUP", name: "manual" },
    });
    const create = vi
      .spyOn(SimulatorDriver.prototype, "createBackup")
      .mockRejectedValueOnce(new DriverError("timed out waiting for the backup"));
    const find = vi
      .spyOn(SimulatorDriver.prototype, "findBackup")
      .mockResolvedValue({ ref: "backup/earlier", sizeGb: 3 });
    await prisma.vpsJob.create({
      data: {
        kind: "snapshot.create",
        instanceId: server.id,
        organizationId: org.id,
        payload: { snapshotId: snap.id },
      },
    });
    expect(await drain()).toEqual(["snapshot.create:retry", "snapshot.create:done"]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(1);
    expect(await prisma.vpsSnapshot.findUniqueOrThrow({ where: { id: snap.id } })).toMatchObject({
      status: "READY",
      driverRef: "backup/earlier",
      sizeGb: 3,
    });
  });
});
