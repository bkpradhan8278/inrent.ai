import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROVISION_MS, PROVISION_STAGES, provisionProgress, type ProvisionTrack } from "@inrent/core";
import { prisma } from "@inrent/db";
import { aad, encrypt } from "../../src/secrets";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { createInstance, loadInstance, reinstallInstance, serializeInstance } from "../../src/vps/instances";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";
import { resetRootPassword } from "../../src/vps/manage";
import { checkGuestSetup, clearProvisionHistoryCache } from "../../src/vps/provision";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

/**
 * Step-by-step build progress against a real database on the simulator: the steps a build goes
 * through, the first-boot watch that ends it (and sends server.ready and the notice exactly once),
 * its timeouts, a build that fails at a step, a reinstall, and estimates from earlier builds.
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
const MIN = 60_000;

beforeEach(async () => {
  await resetDatabase();
  clearProvisionHistoryCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function setup() {
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test region", city: "Testpur" } });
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
      diskGb: 2000,
    },
  });
  for (const [slug, version] of [
    ["ubuntu-24-04", "24.04"],
    ["debian-12", "12"],
  ] as const) {
    const image = await prisma.vpsImage.create({
      data: { slug, name: slug === "debian-12" ? "Debian 12" : "Ubuntu 24.04", family: slug.split("-")[0]!, version },
    });
    await prisma.vpsNodeImage.create({ data: { nodeId: node.id, imageId: image.id, templateRef: "9000" } });
  }
  await prisma.vpsPlan.create({
    data: { slug: "small", name: "Small", vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, priceMonthlyCents: 73_000 },
  });
  await prisma.vpsIpAddress.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({ regionId: region.id, address: `203.0.113.${10 + i}`, gateway: "203.0.113.1" })),
  });
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
  // A paying organization: more than two servers at a time.
  await prisma.payment.create({
    data: {
      organizationId: org.id,
      provider: "RAZORPAY",
      providerPaymentId: `pay_${Math.random().toString(36).slice(2)}`,
      amountCents: 50_000,
      currency: "inr",
      creditsNano: 500n * RUPEE,
      status: "SUCCEEDED",
    },
  });
  await prisma.webhook.create({
    data: {
      organizationId: org.id,
      url: "https://hooks.example.test/inrent",
      events: ["server.created", "server.ready", "server.failed"],
      secretEncrypted: encrypt("whsec_test", aad.webhook(org.id)),
      secretHint: "whsec_…test",
    },
  });
  return { user, org, node };
}

async function drain(max = 20) {
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    await runVpsJob(job);
  }
}

const create = (userId: string, organizationId: string, name = "web-1") =>
  createInstance(userId, organizationId, { name, region: "in-test-1", image: "ubuntu-24-04", plan: "small" });
const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id } });
const track = async (id: string) => (await row(id)).provision as unknown as ProvisionTrack;
/** The steps a build has entered, in order (JSONB does not keep key order). */
const entered = (t: ProvisionTrack) => PROVISION_STAGES.filter((s) => t.at[s]);
const eventTypes = async () =>
  (await prisma.webhookDelivery.findMany({ orderBy: { createdAt: "asc" } })).map((d) => (d.payload as { type: string }).type);
const readyNotices = (organizationId: string) =>
  prisma.notification.findMany({ where: { organizationId, type: "vps.ready" } });

describe("Build progress", () => {
  it("walks a new server through every step and is ready only once cloud-init finished", async () => {
    const { user, org } = await setup();
    const { instance } = await create(user.id, org.id);
    let r = await row(instance.id);
    expect(r.provisionStage).toBe("QUEUED");
    expect(r.provisionStartedAt).not.toBeNull();
    let t = await track(instance.id);
    expect(t).toMatchObject({ kind: "create", samples: 0, typicalMs: DEFAULT_PROVISION_MS.linux });
    expect(entered(t)).toEqual(["QUEUED"]);

    await drain();
    r = await row(instance.id);
    // Running (and billed from now, as before), but still in its first boot.
    expect(r.status).toBe("RUNNING");
    expect(r.provisionStage).toBe("FIRST_BOOT");
    expect(r.guestSetupStartedAt).not.toBeNull();
    t = await track(instance.id);
    expect(entered(t)).toEqual(["QUEUED", "PREPARING_DISK", "CONFIGURING", "STARTING", "FIRST_BOOT"]);
    expect(Date.parse(r.billedThrough.toISOString())).toBeGreaterThanOrEqual(Date.parse(t.at.STARTING!));
    // Nothing says "ready" yet.
    expect(await eventTypes()).toEqual(["server.created"]);
    expect(await readyNotices(org.id)).toHaveLength(0);
    // A password reset now would be overwritten by cloud-init.
    await expect(resetRootPassword(user.id, org.id, instance.id)).rejects.toThrow(/still finishing its first-boot setup/);

    const s = serializeInstance(await loadInstance(instance.id, { organizationId: org.id }));
    expect(s.provision).toMatchObject({ stage: "FIRST_BOOT", kind: "create", failed: false });
    expect(s.setup).toMatchObject({ pending: true });
    const p = provisionProgress(s.provision!);
    expect(p.index).toBe(4);
    expect(p.steps.map((x) => x.state)).toEqual(["done", "done", "done", "done", "current", "todo"]);

    // The simulated cloud-init is instant at this speed: the watch marks it ready, once.
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    r = await row(instance.id);
    expect(r).toMatchObject({ provisionStage: "READY", guestSetupStartedAt: null, guestSetupNote: null });
    t = await track(instance.id);
    expect(t.setupOutcome).toBe("complete");
    expect(t.at.READY).toBeDefined();
    expect(await eventTypes()).toEqual(["server.created", "server.ready"]);
    const notices = await readyNotices(org.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toBe("web-1 is ready");
    expect(notices[0]!.body).toMatch(/finished its first-boot setup and runs Ubuntu 24\.04 on 203\.0\.113\.10/);
    const done = serializeInstance(await loadInstance(instance.id, { organizationId: org.id }));
    expect(provisionProgress(done.provision!)).toMatchObject({ done: true, percent: 100 });
  });

  it("asks a server at most every 10 seconds at first, and shows it as ready after 15 minutes without an answer", async () => {
    const { user, org } = await setup();
    const state = vi.spyOn(SimulatorDriver.prototype, "guestSetupState").mockResolvedValue("pending");
    const { instance } = await create(user.id, org.id);
    await drain();
    const started = (await row(instance.id)).guestSetupStartedAt!;
    const at = (ms: number) => new Date(started.getTime() + ms);
    expect(await checkGuestSetup(at(1_000))).toEqual({ ready: 0, timedOut: 0 });
    expect(await checkGuestSetup(at(5_000))).toEqual({ ready: 0, timedOut: 0 });
    expect(state).toHaveBeenCalledTimes(1); // Too soon to ask again.
    await checkGuestSetup(at(12_000));
    expect(state).toHaveBeenCalledTimes(2);
    // Eight minutes in, it backs off to every 30 seconds.
    await checkGuestSetup(at(8 * MIN));
    await checkGuestSetup(at(8 * MIN + 20_000));
    expect(state).toHaveBeenCalledTimes(3);
    await checkGuestSetup(at(8 * MIN + 30_000));
    expect(state).toHaveBeenCalledTimes(4);
    expect(await eventTypes()).toEqual(["server.created"]);

    expect(await checkGuestSetup(at(16 * MIN))).toEqual({ ready: 0, timedOut: 1 });
    const r = await row(instance.id);
    expect(r.provisionStage).toBe("READY");
    expect(r.guestSetupNote).toMatch(/did not confirm that it finished within 15 minutes/);
    expect((await track(instance.id)).setupOutcome).toBe("timeout");
    expect(await eventTypes()).toEqual(["server.created", "server.ready"]);
    const notices = await readyNotices(org.id);
    expect(notices).toHaveLength(1);
    // Not confirmed: the notice does not say the setup finished.
    expect(notices[0]!.body).toMatch(/^Your server is running Ubuntu 24\.04 on 203\.0\.113\.10\./);
    expect(notices[0]!.body).not.toMatch(/finished its first-boot setup/);
    expect(notices[0]!.body).toMatch(/did not confirm that it finished within 15 minutes/);
  });

  it("keeps asking a guest agent that answered earlier in the boot when it misses an answer later", async () => {
    const { user, org } = await setup();
    const state = vi.spyOn(SimulatorDriver.prototype, "guestSetupState").mockResolvedValue("pending");
    const { instance } = await create(user.id, org.id);
    await drain();
    const started = (await row(instance.id)).guestSetupStartedAt!;
    const at = (ms: number) => new Date(started.getTime() + ms);
    expect(await checkGuestSetup(at(30_000))).toEqual({ ready: 0, timedOut: 0 });
    // Remembered in the track, so a restarted worker knows it too.
    expect((await track(instance.id)).agentSeenAt).toBeDefined();
    // Six minutes in, the agent misses an answer (a timeout, a guest reboot): still in the watch.
    state.mockResolvedValue("no_agent");
    expect(await checkGuestSetup(at(6 * MIN))).toEqual({ ready: 0, timedOut: 0 });
    expect(await checkGuestSetup(at(7 * MIN))).toEqual({ ready: 0, timedOut: 0 });
    let r = await row(instance.id);
    expect(r).toMatchObject({ provisionStage: "FIRST_BOOT" });
    expect(r.guestSetupStartedAt).not.toBeNull();
    expect(await eventTypes()).toEqual(["server.created"]);
    // The agent answers again and the setup finishes.
    state.mockResolvedValue("complete");
    expect(await checkGuestSetup(at(8 * MIN))).toEqual({ ready: 1, timedOut: 0 });
    r = await row(instance.id);
    expect(r).toMatchObject({ provisionStage: "READY", guestSetupStartedAt: null, guestSetupNote: null });
    expect((await track(instance.id)).setupOutcome).toBe("complete");
  });

  it("waits five minutes for a guest agent that does not answer, and does not wait for an image it cannot look into", async () => {
    const { user, org } = await setup();
    const state = vi.spyOn(SimulatorDriver.prototype, "guestSetupState").mockResolvedValue("no_agent");
    const a = await create(user.id, org.id, "web-1");
    await drain();
    const started = (await row(a.instance.id)).guestSetupStartedAt!;
    expect(await checkGuestSetup(new Date(started.getTime() + 2 * MIN))).toEqual({ ready: 0, timedOut: 0 });
    expect(await checkGuestSetup(new Date(started.getTime() + 6 * MIN))).toEqual({ ready: 1, timedOut: 0 });
    expect((await row(a.instance.id)).guestSetupNote).toMatch(/guest agent did not answer/);
    expect((await track(a.instance.id)).setupOutcome).toBe("no_agent");
    const [notice] = await readyNotices(org.id);
    expect(notice!.body).toMatch(/^Your server is running Ubuntu 24\.04/);
    expect(notice!.body).toMatch(/guest agent did not answer/);

    state.mockResolvedValue("unobservable");
    const b = await create(user.id, org.id, "web-2");
    await drain();
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    const r = await row(b.instance.id);
    expect(r.provisionStage).toBe("READY");
    expect(r.guestSetupNote).toMatch(/cannot check this image's first-boot setup/);

    // A hypervisor that does not answer says nothing about the guest: keep waiting.
    state.mockRejectedValue(new DriverError("Cannot reach Proxmox at pve: ECONNREFUSED"));
    const c = await create(user.id, org.id, "web-3");
    await drain();
    const cStarted = (await row(c.instance.id)).guestSetupStartedAt!;
    expect(await checkGuestSetup(new Date(cStarted.getTime() + 6 * MIN))).toEqual({ ready: 0, timedOut: 0 });
    expect((await row(c.instance.id)).provisionStage).toBe("FIRST_BOOT");
  });

  it("shows the step a build failed at", async () => {
    const { user, org } = await setup();
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockRejectedValue(
      new DriverError("Proxmox POST /config failed: 400 invalid", false),
    );
    const { instance } = await create(user.id, org.id);
    await drain();
    const r = await row(instance.id);
    expect(r.status).toBe("ERROR");
    expect(r.provisionStage).toBe("CONFIGURING");
    const s = serializeInstance(await loadInstance(instance.id, { organizationId: org.id }));
    expect(s.provision).toMatchObject({ stage: "CONFIGURING", failed: true });
    const p = provisionProgress(s.provision!);
    expect(p.steps.map((x) => x.state)).toEqual(["done", "done", "failed", "todo", "todo", "todo"]);
    expect(p.remainingMs).toBeNull();
    expect(await eventTypes()).toEqual(["server.created", "server.failed"]);
    // Nothing to watch: the VM never started.
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
  });

  it("tracks a reinstall like a new build and says so when it is ready", async () => {
    const { user, org } = await setup();
    const { instance } = await create(user.id, org.id);
    await drain();
    await checkGuestSetup();
    await reinstallInstance(user.id, org.id, instance.id, { image: "debian-12" });
    let r = await row(instance.id);
    expect(r.provisionStage).toBe("QUEUED");
    expect((await track(instance.id)).kind).toBe("reinstall");
    expect(entered(await track(instance.id))).toEqual(["QUEUED"]);
    await drain();
    r = await row(instance.id);
    expect(r).toMatchObject({ status: "RUNNING", provisionStage: "FIRST_BOOT" });
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    expect((await row(instance.id)).provisionStage).toBe("READY");
    const notices = await readyNotices(org.id);
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.body).find((b) => b.startsWith("The reinstall finished"))).toMatch(/runs Debian 12/);
    expect(await eventTypes()).toEqual(["server.created", "server.ready", "server.ready"]);
  });

  it("estimates a new build from recent builds on the node once there are three", async () => {
    const { user, org } = await setup();
    for (const name of ["a-1", "a-2", "a-3"]) {
      await create(user.id, org.id, name);
      await drain();
    }
    await checkGuestSetup();
    clearProvisionHistoryCache();
    const { instance } = await create(user.id, org.id, "a-4");
    const t = await track(instance.id);
    expect(t.samples).toBe(3);
    // The simulator builds in milliseconds at this speed: far quicker than the defaults.
    expect(t.typicalMs.FIRST_BOOT).toBeLessThan(DEFAULT_PROVISION_MS.linux.FIRST_BOOT);
  });
});
