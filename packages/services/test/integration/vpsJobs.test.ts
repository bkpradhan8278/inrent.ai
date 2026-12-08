import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { latestBackupSlot, VPS_DEFAULT_BACKUP_WINDOW } from "@inrent/core";
import { prisma } from "@inrent/db";
import { ForbiddenError, ValidationError } from "../../src/errors";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { cancelVpsJob, retryVpsJob, updateVpsPlan, vpsAdminOverview } from "../../src/vps/admin";
import { ConflictError, createInstance, powerAction } from "../../src/vps/instances";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";
import {
  getVpsBackupPolicy,
  invalidateBackupPolicyCache,
  setVpsBackupPolicy,
  VPS_JOB_PRIORITY,
} from "../../src/vps/lanes";
import { resizeInstance, scheduleDailyBackups } from "../../src/vps/manage";
import { SimulatorDriver, type VmLimits, type VmSpec } from "../../src/vps/virt";

/**
 * Cloud VPS job lanes against a real database, on the simulator: claim order (priority across
 * servers, request order within one), the per-node backup cap, the daily backup window, staff
 * retry and cancel, and per-plan disk and network limits.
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
const { INTERACTIVE, REQUESTED, BACKGROUND } = VPS_JOB_PRIORITY;

beforeEach(async () => {
  await resetDatabase();
  invalidateBackupPolicyCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function catalog() {
  const region = await prisma.vpsRegion.create({
    data: { slug: "in-test-1", name: "Test region", city: "Testpur" },
  });
  const nodeData = {
    regionId: region.id,
    driver: "SIMULATOR" as const,
    status: "ONLINE" as const,
    accepting: true,
    cpuCores: 32,
    cpuThreads: 64,
    ramMb: 131072,
    diskGb: 2000,
  };
  const node = await prisma.vpsNode.create({ data: { name: "sim-01", ...nodeData } });
  // A second node, not accepting new servers: tests move a server onto it.
  const other = await prisma.vpsNode.create({
    data: { name: "sim-02", ...nodeData, accepting: false },
  });
  const image = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  for (const n of [node, other])
    await prisma.vpsNodeImage.create({ data: { nodeId: n.id, imageId: image.id, templateRef: "9000" } });
  await prisma.vpsPlan.create({
    data: { slug: "small", name: "Small", vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, priceMonthlyCents: 73_000 },
  });
  await prisma.vpsPlan.create({
    data: { slug: "big", name: "Big", vcpu: 2, ramMb: 2048, diskGb: 40, bandwidthGb: 2000, priceMonthlyCents: 146_000 },
  });
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12", "203.0.113.13"].map((address) => ({
      regionId: region.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
  return { node, other };
}

async function drain(max = 20) {
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    await runVpsJob(job);
  }
}

async function setup() {
  const nodes = await catalog();
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
  // Room for more than the two servers of an organization that has not paid yet.
  await prisma.organization.update({ where: { id: org.id }, data: { vpsServerLimit: 10 } });
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  return { ...nodes, user, org, admin };
}

async function server(userId: string, organizationId: string, name: string) {
  const { instance } = await createInstance(userId, organizationId, {
    name,
    region: "in-test-1",
    image: "ubuntu-24-04",
    plan: "small",
  });
  await drain();
  // Start each test with an empty queue history for the server (its build is done).
  await prisma.vpsJob.deleteMany({ where: { instanceId: instance.id } });
  return prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } });
}

/** Puts a job straight in the queue, due `ageMs` ago. */
function queue(
  inst: { id: string; organizationId: string },
  kind: string,
  opts: { priority?: number; backup?: boolean; ageMs?: number; payload?: object; status?: "QUEUED" | "FAILED" | "DONE" } = {},
) {
  const at = new Date(Date.now() - (opts.ageMs ?? 1000));
  return prisma.vpsJob.create({
    data: {
      kind,
      instanceId: inst.id,
      organizationId: inst.organizationId,
      priority: opts.priority ?? INTERACTIVE,
      backup: opts.backup ?? false,
      payload: (opts.payload ?? {}) as object,
      status: opts.status ?? "QUEUED",
      runAt: at,
      createdAt: at,
      ...(opts.status === "FAILED" ? { attempts: 3, error: "boom", finishedAt: new Date() } : {}),
    },
  });
}

/** Claims the next job and marks it done without running it. */
async function claimAndFinish() {
  const job = await claimVpsJob();
  if (job) await prisma.vpsJob.update({ where: { id: job.id }, data: { status: "DONE", finishedAt: new Date() } });
  return job;
}

describe("Cloud VPS job lanes", () => {
  it("runs a customer action before older background work on another server", async () => {
    const { user, org } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const b = await server(user.id, org.id, "web-2");
    const c = await server(user.id, org.id, "web-3");
    const backup = await queue(a, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 600_000 });
    const snap = await queue(b, "snapshot.create", { priority: REQUESTED, ageMs: 300_000 });
    const reboot = await queue(b, "instance.power", { ageMs: 1000 });
    const stop = await queue(c, "instance.power", { ageMs: 2000 });
    // Interactive first; b's reboot waits behind b's own earlier snapshot.
    expect((await claimAndFinish())?.id).toBe(stop.id);
    expect((await claimAndFinish())?.id).toBe(snap.id);
    expect((await claimAndFinish())?.id).toBe(reboot.id);
    expect((await claimAndFinish())?.id).toBe(backup.id);
    expect(await claimVpsJob()).toBeNull();
  });

  it("keeps the jobs of one server in the order they were asked for", async () => {
    const { user, org } = await setup();
    const a = await server(user.id, org.id, "web-1");
    // A snapshot taken before a reinstall must copy the old disk.
    const snap = await queue(a, "snapshot.create", { priority: REQUESTED, ageMs: 60_000 });
    const reinstall = await queue(a, "instance.reinstall", { ageMs: 1000 });
    const first = await claimVpsJob();
    expect(first?.id).toBe(snap.id);
    // One job of a server at a time.
    expect(await claimVpsJob()).toBeNull();
    await prisma.vpsJob.update({ where: { id: first!.id }, data: { status: "DONE" } });
    expect((await claimVpsJob())?.id).toBe(reinstall.id);
  });

  it("lets a customer action overtake the server's own automatic backup, held back by the node's cap", async () => {
    const { user, org } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const b = await server(user.id, org.id, "web-2");
    // b's backup runs on the shared node, so the cap (1 per node) keeps a's backup waiting.
    const running = await queue(b, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 120_000 });
    expect((await claimVpsJob())?.id).toBe(running.id);
    await prisma.vpsInstance.update({ where: { id: a.id }, data: { backupsEnabled: true } });
    expect(await scheduleDailyBackups()).toBe(1);
    await prisma.vpsJob.updateMany({ where: { instanceId: a.id }, data: { runAt: new Date(Date.now() - 60_000) } });
    const backup = await prisma.vpsJob.findFirstOrThrow({ where: { instanceId: a.id, kind: "snapshot.create" } });
    expect(await claimVpsJob()).toBeNull();

    // The waiting backup neither blocks the customer nor shows the server as busy.
    await expect(powerAction(user.id, org.id, a.id, "reboot")).resolves.toBeUndefined();
    const power = await prisma.vpsJob.findFirstOrThrow({ where: { instanceId: a.id, kind: "instance.power" } });
    expect((await claimAndFinish())?.id).toBe(power.id);
    await prisma.vpsJob.update({ where: { id: running.id }, data: { status: "DONE", finishedAt: new Date() } });
    expect((await claimAndFinish())?.id).toBe(backup.id);
  });

  it("never lets a customer action past a scheduled delete", async () => {
    const { user, org } = await setup();
    const b = await server(user.id, org.id, "web-2");
    const del = await queue(b, "instance.delete", {
      priority: BACKGROUND,
      ageMs: 60_000,
      payload: { reason: "suspended_expired" },
    });
    await expect(powerAction(user.id, org.id, b.id, "reboot")).rejects.toBeInstanceOf(ConflictError);
    // Even a job put straight in the queue waits behind it.
    await queue(b, "instance.power", { ageMs: 1000 });
    expect((await claimAndFinish())?.id).toBe(del.id);
  });

  it("keeps a worker slot for customer actions", async () => {
    const { user, org } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const b = await server(user.id, org.id, "web-2");
    await queue(a, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 60_000 });
    await queue(b, "snapshot.create", { priority: REQUESTED, ageMs: 60_000 });
    expect(await claimVpsJob({ minPriority: INTERACTIVE })).toBeNull();
    const reboot = await queue(b, "instance.power", { ageMs: 1000 });
    const c = await prisma.vpsJob.count({ where: { status: "QUEUED" } });
    expect(c).toBe(3);
    // b's reboot waits for b's own snapshot, even in the reserved slot.
    expect(await claimVpsJob({ minPriority: INTERACTIVE })).toBeNull();
    await prisma.vpsJob.updateMany({ where: { instanceId: b.id, kind: "snapshot.create" }, data: { status: "DONE" } });
    expect((await claimVpsJob({ minPriority: INTERACTIVE }))?.id).toBe(reboot.id);
  });

  it("runs at most the configured number of backups at once on one node", async () => {
    const { user, org, admin, other } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const b = await server(user.id, org.id, "web-2");
    const c = await server(user.id, org.id, "web-3");
    await prisma.vpsInstance.update({ where: { id: c.id }, data: { nodeId: other.id } });
    const ja = await queue(a, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 30_000 });
    const jb = await queue(b, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 20_000 });
    const jc = await queue(c, "snapshot.create", { priority: BACKGROUND, backup: true, ageMs: 10_000 });
    // A non-backup job on the busy node is not held back.
    const power = await queue(b, "instance.power", { priority: INTERACTIVE, ageMs: 40_000 });
    expect((await claimVpsJob())?.id).toBe(power.id);
    await prisma.vpsJob.update({ where: { id: power.id }, data: { status: "DONE" } });

    expect((await claimVpsJob())?.id).toBe(ja.id);
    // b's backup waits for a's (same node); c's node is free.
    expect((await claimVpsJob())?.id).toBe(jc.id);
    expect(await claimVpsJob()).toBeNull();

    await setVpsBackupPolicy(admin.id, { window: "01:00-05:00", concurrencyPerNode: 2 });
    expect((await claimVpsJob())?.id).toBe(jb.id);
    const audit = await prisma.auditLog.findFirst({ where: { action: "admin.vps_backup_policy_updated" } });
    expect(audit?.metadata).toMatchObject({ to: { window: "01:00-05:00", concurrencyPerNode: 2 } });
  });

  it("validates the backup policy staff enter", async () => {
    const { admin, user } = await setup();
    await expect(setVpsBackupPolicy(admin.id, { window: "25:00-05:00", concurrencyPerNode: 1 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setVpsBackupPolicy(admin.id, { window: "01:00-05:00", concurrencyPerNode: 0 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(setVpsBackupPolicy(user.id, { window: "01:00-05:00", concurrencyPerNode: 1 })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await setVpsBackupPolicy(admin.id, { window: "22:00 – 02:00", concurrencyPerNode: 3 });
    const policy = await getVpsBackupPolicy();
    expect(policy).toEqual({ window: { startMin: 1320, endMin: 120 }, concurrencyPerNode: 3 });
  });
});

describe("Cloud VPS daily backups", () => {
  it("queues each server's backup in the background lane once a day, after its slot", async () => {
    const { user, org } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const b = await server(user.id, org.id, "web-2");
    await server(user.id, org.id, "web-3"); // backups off
    await prisma.vpsInstance.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { backupsEnabled: true } });

    // Never backed up: due at once.
    expect(await scheduleDailyBackups()).toBe(2);
    const jobs = await prisma.vpsJob.findMany({ where: { kind: "snapshot.create", status: "QUEUED" } });
    expect(jobs).toHaveLength(2);
    for (const j of jobs) {
      expect(j.priority).toBe(BACKGROUND);
      expect(j.backup).toBe(true);
      expect(j.payload).toMatchObject({ auto: true });
    }
    // Already queued: nothing more.
    expect(await scheduleDailyBackups()).toBe(0);

    // Both backed up right after today's slot: not due again today.
    const now = new Date();
    await prisma.vpsJob.updateMany({ where: { kind: "snapshot.create" }, data: { status: "DONE" } });
    for (const inst of [a, b])
      await prisma.vpsSnapshot.updateMany({
        where: { instanceId: inst.id },
        data: {
          status: "READY",
          createdAt: new Date(latestBackupSlot(inst.id, VPS_DEFAULT_BACKUP_WINDOW, now).getTime() + 60_000),
        },
      });
    expect(await scheduleDailyBackups(now)).toBe(0);

    // a's last backup is from the day before: due.
    await prisma.vpsSnapshot.updateMany({
      where: { instanceId: a.id },
      data: { createdAt: new Date(latestBackupSlot(a.id, VPS_DEFAULT_BACKUP_WINDOW, now).getTime() - 25 * 3_600_000) },
    });
    expect(await scheduleDailyBackups(now)).toBe(1);
    const queued = await prisma.vpsJob.findFirstOrThrow({ where: { status: "QUEUED" } });
    expect(queued.instanceId).toBe(a.id);
  });

  it("does not skip a server at a page boundary after queuing the last one of a page", async () => {
    const { user, org } = await setup();
    for (const name of ["web-1", "web-2", "web-3"]) await server(user.id, org.id, name);
    await prisma.vpsInstance.updateMany({ data: { backupsEnabled: true } });
    // Pages of two: the second server (due, so queued) ends page one; the third starts page two.
    expect(await scheduleDailyBackups(new Date(), { pageSize: 2 })).toBe(3);
    expect(await prisma.vpsJob.count({ where: { kind: "snapshot.create", status: "QUEUED" } })).toBe(3);
  });
});

describe("Cloud VPS job controls for staff", () => {
  it("retries a failed job from its first attempt, and records it", async () => {
    const { user, org, admin } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const failed = await queue(a, "firewall.apply", { status: "FAILED" });
    await expect(retryVpsJob(user.id, failed.id)).rejects.toBeInstanceOf(ForbiddenError);
    const overview = await vpsAdminOverview(admin.id);
    expect(overview.jobs.find((j) => j.id === failed.id)).toMatchObject({ canRetry: true, canCancel: false, lane: "interactive" });

    await retryVpsJob(admin.id, failed.id);
    const row = await prisma.vpsJob.findUniqueOrThrow({ where: { id: failed.id } });
    expect(row).toMatchObject({ status: "QUEUED", attempts: 0, error: null, finishedAt: null });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "admin.vps_job_retried" } });
    expect(audit).toMatchObject({ actorId: admin.id, targetId: failed.id, organizationId: org.id });
    expect(audit.metadata).toMatchObject({ kind: "firewall.apply", error: "boom" });
    await expect(retryVpsJob(admin.id, failed.id)).rejects.toBeInstanceOf(ConflictError);
    await drain();
    expect((await prisma.vpsJob.findUniqueOrThrow({ where: { id: failed.id } })).status).toBe("DONE");
  });

  it("puts a server whose delete failed back to deleting when the delete is retried", async () => {
    const { user, org, admin } = await setup();
    const a = await server(user.id, org.id, "web-1");
    await prisma.vpsInstance.update({ where: { id: a.id }, data: { status: "ERROR" } });
    const failed = await queue(a, "instance.delete", { status: "FAILED", payload: { reason: "requested" } });
    await retryVpsJob(admin.id, failed.id);
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("DELETING");
  });

  it("refuses to retry what is unsafe to repeat, or what later jobs replaced", async () => {
    const { user, org, admin } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const provision = await queue(a, "instance.provision", { status: "FAILED", ageMs: 60_000 });
    await expect(retryVpsJob(admin.id, provision.id)).rejects.toThrow(/cannot be retried/);
    const firewall = await queue(a, "firewall.apply", { status: "FAILED", ageMs: 30_000 });
    await queue(a, "instance.power", { status: "DONE", ageMs: 1000 });
    await expect(retryVpsJob(admin.id, firewall.id)).rejects.toThrow(/newer jobs/);
    const overview = await vpsAdminOverview(admin.id);
    expect(overview.jobs.find((j) => j.id === firewall.id)?.canRetry).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: "admin.vps_job_retried" } })).toBe(0);
  });

  it("cancels a queued resize, giving the reservation back, and records it", async () => {
    const { user, org, admin } = await setup();
    const a = await server(user.id, org.id, "web-1");
    await powerAction(user.id, org.id, a.id, "stop");
    await drain();
    await resizeInstance(user.id, org.id, a.id, "big");
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: a.id } })).vcpu).toBe(2);
    const job = await prisma.vpsJob.findFirstOrThrow({ where: { kind: "instance.resize", status: "QUEUED" } });
    expect((await vpsAdminOverview(admin.id)).jobs.find((j) => j.id === job.id)?.canCancel).toBe(true);

    await cancelVpsJob(admin.id, job.id);
    expect(await prisma.vpsJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "FAILED",
      error: "Cancelled by INRENT staff.",
    });
    const inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: a.id }, include: { plan: true } });
    expect(inst.vcpu).toBe(1);
    expect(inst.plan?.slug).toBe("small");
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "admin.vps_job_cancelled" } });
    expect(audit).toMatchObject({ actorId: admin.id, targetId: job.id });
    expect(await claimVpsJob()).toBeNull();
  });

  it("does not cancel a delete or a job that is running", async () => {
    const { user, org, admin } = await setup();
    const a = await server(user.id, org.id, "web-1");
    const del = await queue(a, "instance.delete", { payload: { reason: "requested" } });
    await expect(cancelVpsJob(admin.id, del.id)).rejects.toThrow(/cannot be cancelled/);
    await prisma.vpsJob.update({ where: { id: del.id }, data: { status: "DONE" } });
    await queue(a, "instance.power");
    const running = await claimVpsJob();
    await expect(cancelVpsJob(admin.id, running!.id)).rejects.toThrow(/running now/);
    expect(await prisma.auditLog.count({ where: { action: "admin.vps_job_cancelled" } })).toBe(0);
  });
});

describe("Cloud VPS plan limits", () => {
  const limits: VmLimits = { diskReadIops: 3000, diskWriteIops: 1500, diskReadMBps: 200, diskWriteMBps: 100, netRateMbps: 1000 };

  it("leaves existing plans unlimited, and validates what staff set", async () => {
    const { admin } = await setup();
    const small = await prisma.vpsPlan.findUniqueOrThrow({ where: { slug: "small" } });
    expect(small.diskReadIops).toBeNull();
    expect(small.netRateMbps).toBeNull();
    await expect(updateVpsPlan(admin.id, small.id, { limits: { ...limits, diskReadIops: 5 } })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await updateVpsPlan(admin.id, small.id, { limits });
    const overview = await vpsAdminOverview(admin.id);
    expect(overview.plans.find((p) => p.id === small.id)?.limits).toEqual(limits);
    // Clearing a field makes it unlimited again.
    await updateVpsPlan(admin.id, small.id, { limits: { ...limits, netRateMbps: null } });
    expect((await prisma.vpsPlan.findUniqueOrThrow({ where: { id: small.id } })).netRateMbps).toBeNull();
  });

  it("builds a server with its plan's limits and resizes it to the new plan's", async () => {
    const { user, org, admin } = await setup();
    const small = await prisma.vpsPlan.findUniqueOrThrow({ where: { slug: "small" } });
    const big = await prisma.vpsPlan.findUniqueOrThrow({ where: { slug: "big" } });
    await updateVpsPlan(admin.id, small.id, { limits });
    await updateVpsPlan(admin.id, big.id, { limits: { ...limits, diskReadIops: 6000, netRateMbps: 2000 } });
    const configure = vi.spyOn(SimulatorDriver.prototype, "configureVm");
    const resize = vi.spyOn(SimulatorDriver.prototype, "resizeVm");
    const a = await server(user.id, org.id, "web-1");
    expect(((configure.mock.calls[0] as unknown[] | undefined)?.[1] as VmSpec).limits).toEqual(limits);

    await powerAction(user.id, org.id, a.id, "stop");
    await drain();
    await resizeInstance(user.id, org.id, a.id, "big");
    await drain();
    expect((resize.mock.calls.at(-1) as unknown[] | undefined)?.[2]).toMatchObject({ diskReadIops: 6000, netRateMbps: 2000 });
  });
});
