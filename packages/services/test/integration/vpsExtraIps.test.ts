import { randomUUID } from "node:crypto";
import { addMonthsUtc, MemoryRateLimitStore } from "@inrent/core";
import { prisma } from "@inrent/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { renewInstance, serverMonthToDateNano } from "../../src/vps/billing";
import { addExtraIps, previewExtraIps, removeExtraIp } from "../../src/vps/extraIps";
import {
  createInstance,
  deleteInstance,
  loadInstance,
  powerAction,
  reinstallInstance,
  serializeInstance,
  type CreateInstanceInput,
} from "../../src/vps/instances";
import { reconcileNetworks } from "../../src/vps/ipPool";
import { setIpv4MonthlyCents } from "../../src/vps/ipPrice";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";
import { createSnapshot, restoreSnapshot } from "../../src/vps/manage";
import { setCouponGuessStore } from "../../src/vps/orderPrice";
import { checkGuestSetup } from "../../src/vps/provision";
import { DriverError, SimulatorDriver, type GuestNetworkResult } from "../../src/vps/virt";

vi.mock("bullmq", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Queue: class {
    async add() {
      return { id: "1" };
    }
    async close() {}
  },
}));

/** Extra public IPv4 addresses against a real database, on the simulator driver. One costs ₹200. */
process.env.SIMULATOR_SPEED = "100000";

const RUPEE = 1_000_000_000n;
const PAISA = 10_000_000n;

let admin: { id: string };
let user: { id: string };
let org: { id: string };
let regionId: string;
/** What the hypervisor was told, in order: "allow a,b" (a firewall push) and "guest a,b". */
let seen: string[];
/** What the guest answers. */
let guest: GuestNetworkResult;
let vmOn: boolean;

/** The pool is 203.0.113.10 and up; a server's first address is its primary. */
const addIps = (from: number, count: number) =>
  prisma.vpsIpAddress.createMany({
    data: Array.from({ length: count }, (_, i) => ({ regionId, address: `203.0.113.${from + i}`, gateway: "203.0.113.1" })),
  });

beforeEach(async () => {
  await resetDatabase();
  setCouponGuessStore(new MemoryRateLimitStore());
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test", city: "Testpur" } });
  regionId = region.id;
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId,
      driver: "SIMULATOR",
      status: "ONLINE",
      accepting: true,
      cpuCores: 16,
      cpuThreads: 32,
      ramMb: 131072,
      diskGb: 4000,
    },
  });
  const image = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  await prisma.vpsNodeImage.create({ data: { nodeId: node.id, imageId: image.id, templateRef: "9001" } });
  await prisma.vpsPlan.create({
    data: { slug: "small", name: "Small", vcpu: 1, ramMb: 1024, diskGb: 20, bandwidthGb: 1000, priceMonthlyCents: 52_900 },
  });
  await addIps(10, 5);
  admin = await createUser({ platformRole: "SUPER_ADMIN" });
  user = await createUser();
  org = (await createOrg(user.id, { balanceNano: 10_000n * RUPEE })).org;
  await prisma.organization.update({ where: { id: org.id }, data: { vpsServerLimit: 20 } });
  await setIpv4MonthlyCents(admin.id, 20_000);

  seen = [];
  guest = { state: "applied" };
  vmOn = true;
  vi.spyOn(SimulatorDriver.prototype, "applyFirewall").mockImplementation(async (_r, _e, _rules, addresses) => {
    seen.push(`allow ${last(addresses)}`);
  });
  vi.spyOn(SimulatorDriver.prototype, "setGuestAddresses").mockImplementation(async (_r, _i, _os, extra) => {
    seen.push(`guest ${last(extra)}`);
    return guest;
  });
  vi.spyOn(SimulatorDriver.prototype, "vmRunning").mockImplementation(async () => vmOn);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

/** "10,11" for 203.0.113.10 and 203.0.113.11. */
const last = (addresses: string[]) => addresses.map((a) => a.split(".")[3]).sort().join(",");
const create = (o: Partial<CreateInstanceInput> = {}) =>
  createInstance(user.id, org.id, { name: "web-1", region: "in-test-1", image: "ubuntu-24-04", plan: "small", ...o });
const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id }, include: { ips: { orderBy: { address: "asc" } } } });
const ip = (n: number) => prisma.vpsIpAddress.findUniqueOrThrow({ where: { address: `203.0.113.${n}` } });
const shown = async (id: string) => serializeInstance(await loadInstance(id, { organizationId: org.id }));
const balance = async () => (await prisma.creditBalance.findUniqueOrThrow({ where: { organizationId: org.id } })).balanceNano;
const setBalance = (balanceNano: bigint) =>
  prisma.creditBalance.update({ where: { organizationId: org.id }, data: { balanceNano } });
async function spent(run: () => Promise<unknown>): Promise<number> {
  const before = await balance();
  await run();
  return Number((before - (await balance())) / PAISA);
}
const networkJobs = () => prisma.vpsJob.findMany({ where: { kind: "network.apply" }, orderBy: { createdAt: "asc" } });
const add = (id: string, count = 1, requestId: string = randomUUID()) => addExtraIps(user.id, org.id, id, { count, requestId });

/** Runs due jobs, and the retries of failed ones, until nothing is left. */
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
/** The first boot finishes, and what it queued runs. */
/** The holding rows of an address (VpsIpHolding), oldest first: which server, and whether still open. */
const holdings = async (n: number) =>
  (await prisma.vpsIpHolding.findMany({ where: { address: `203.0.113.${n}` }, orderBy: { from: "asc" } })).map(
    (h) => ({ instanceId: h.instanceId, open: h.to === null }),
  );
async function firstBoot() {
  await checkGuestSetup(new Date(Date.now() + 60_000));
  return drain();
}
async function running(o: Partial<CreateInstanceInput> = {}) {
  const { instance } = await create(o);
  await drain();
  await firstBoot();
  seen = [];
  return row(instance.id);
}
async function power(id: string, action: "start" | "stop" | "reboot") {
  await powerAction(user.id, org.id, id, action);
  vmOn = action !== "stop";
  return drain();
}

describe("buying", () => {
  it("charges a full month each, opens the allow-list, then sets them up in the guest", async () => {
    const s = await running();
    const before = new Date();
    let bought: Awaited<ReturnType<typeof add>> | undefined;
    expect(await spent(async () => (bought = await add(s.id, 2)))).toBe(40_000);
    expect(bought).toMatchObject({ addresses: ["203.0.113.11", "203.0.113.12"], chargedCents: 40_000 });
    expect(new Date(bought!.paidThrough).getTime()).toBeGreaterThanOrEqual(addMonthsUtc(before, 1).getTime());
    expect((await shown(s.id)).ips.map((i) => i.configured)).toEqual([true, false, false]);
    // A queued setup never blocks the server.
    expect((await shown(s.id)).pendingJob).toBeNull();
    expect(await drain()).toEqual(["network.apply:done"]);
    expect(seen).toEqual(["allow 10,11,12", "guest 11,12"]);
    const after = await shown(s.id);
    expect(after.ips).toMatchObject([
      { address: "203.0.113.10", primary: true, priceMonthlyCents: null },
      { address: "203.0.113.11", primary: false, priceMonthlyCents: 20_000, configured: true, note: null },
      { address: "203.0.113.12", primary: false, paidThrough: bought!.paidThrough, configured: true },
    ]);
    expect(after).toMatchObject({ ipv4: "203.0.113.10", extraIpsMonthlyCents: 40_000, totalMonthlyCents: 112_900 });
    expect((await row(s.id)).networkPendingAt).toBeNull();
    const entry = await prisma.creditTransaction.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect(entry.description).toMatch(/^Cloud VPS · web-1 · 2 extra IPs · \d+ \w+ \d{4} – \d+ \w+ \d{4}$/);
    // The CERT-In record: each address is held by this server from the moment it was bought.
    for (const n of [10, 11, 12]) expect(await holdings(n)).toEqual([{ instanceId: s.id, open: true }]);
  });

  it("sells the last address once when two servers race for it", async () => {
    const a = await running();
    const b = await running({ name: "web-2" });
    await prisma.vpsIpAddress.deleteMany({ where: { status: "FREE", address: { not: "203.0.113.14" } } });
    const charged = await spent(async () => {
      const results = await Promise.allSettled([add(a.id), add(b.id)]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(refused.reason.message).toMatch(/No extra IP addresses are free/);
    });
    expect(charged).toBe(20_000);
  });

  it("sells all or nothing", async () => {
    const s = await running();
    expect(await spent(() => expect(add(s.id, 5)).rejects.toThrow(/Only 4 extra IP addresses are free/))).toBe(0);
    expect((await row(s.id)).ips).toHaveLength(1);
  });

  it("charges a double click once, and a later repeat never", async () => {
    const s = await running();
    const id = randomUUID();
    const charged = await spent(async () => {
      const [one, two] = await Promise.all([add(s.id, 2, id), add(s.id, 2, id)]);
      expect(two).toEqual(one);
      await drain();
      expect(await add(s.id, 2, id)).toEqual(one);
      await expect(add(s.id, 1, id)).rejects.toThrow(/already used/);
    });
    expect(charged).toBe(40_000);
    expect((await row(s.id)).ips).toHaveLength(3);
  });

  it("never takes a server over ten addresses, also when two purchases race", async () => {
    await addIps(20, 20);
    const s = await running({ extraIps: 4 });
    await expect(add(s.id, 6)).rejects.toThrow(/has 5, so you can add 5 more/);
    const results = await Promise.allSettled([add(s.id, 3), add(s.id, 3)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await add(s.id, 2);
    await expect(add(s.id)).rejects.toThrow(/already has 10 IP addresses/);
    expect((await row(s.id)).ips).toHaveLength(10);
    for (const n of [0, 10, 1.5]) await expect(add(s.id, n)).rejects.toThrow(/between 1 and 9/);
  });

  it("takes nothing from a short wallet, and the same request works once it is topped up", async () => {
    const s = await running();
    await setBalance(399n * RUPEE);
    const id = randomUUID();
    await expect(add(s.id, 2, id)).rejects.toMatchObject({ code: "insufficient_credits", status: 402 });
    await expect(add(s.id, 2, id)).rejects.toThrow(/add ₹1\b/);
    expect(await previewExtraIps(org.id, s.id, 2)).toMatchObject({ dueNowCents: 40_000, shortfallCents: 100, freeIps: 4, maxCount: 4 });
    expect((await row(s.id)).ips).toHaveLength(1);
    await setBalance(400n * RUPEE);
    // Two purchases that the wallet covers only once.
    const results = await Promise.allSettled([add(s.id, 2, id), add(s.id, 2)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await balance()).toBe(0n);
  });

  it("renews with the server: the preview's renewal amount is what the renewal charges", async () => {
    const s = await running();
    // The server's month ends in ten days.
    const end = new Date(Date.now() + 10 * 86_400_000);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { billedThrough: end, billingAnchorAt: addMonthsUtc(end, -1) } });
    const preview = await previewExtraIps(org.id, s.id, 1);
    expect(preview.renewal.at).toBe(end.toISOString());
    await add(s.id);
    const charged = await spent(() => renewInstance(s.id, new Date(end.getTime() + 1000)));
    expect(charged).toBeGreaterThan(72_900);
    expect(charged).toBeLessThan(72_900 + 20_000);
    expect(Math.abs(charged - preview.renewal.amountCents)).toBeLessThanOrEqual(1);
    expect((await ip(11)).paidThrough).toEqual(addMonthsUtc(addMonthsUtc(end, -1), 2));
  });

  it("refuses when not on sale, when the server is not up, unpaid or someone else's", async () => {
    const s = await running();
    await setIpv4MonthlyCents(admin.id, null);
    await expect(add(s.id)).rejects.toThrow(/not on sale/);
    await setIpv4MonthlyCents(admin.id, 20_000);
    const stranger = await createUser();
    await expect(addExtraIps(stranger.id, org.id, s.id, { count: 1, requestId: randomUUID() })).rejects.toThrow();
    const other = (await createOrg(stranger.id, { balanceNano: 1000n * RUPEE })).org;
    await expect(addExtraIps(stranger.id, other.id, s.id, { count: 1, requestId: randomUUID() })).rejects.toThrow(/not found/);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { status: "SUSPENDED", suspendedReason: "billing" } });
    await expect(add(s.id)).rejects.toThrow(/while the server is suspended/);
    const end = new Date(Date.now() - 60_000);
    await prisma.vpsInstance.update({
      where: { id: s.id },
      data: { status: "RUNNING", suspendedReason: null, billedThrough: end, billingAnchorAt: addMonthsUtc(end, -1) },
    });
    // Enough for the address, not for the renewal that is due.
    await setBalance(300n * RUPEE);
    await expect(add(s.id)).rejects.toThrow(/renewal has to be paid first/);
    expect(await balance()).toBe(300n * RUPEE);
  });

  it("is free on a staff test server", async () => {
    const s = await running();
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { staffTest: true } });
    const id = randomUUID();
    expect(await spent(async () => (await add(s.id, 1, id), await add(s.id, 1, id)))).toBe(0);
    expect((await row(s.id)).ips).toHaveLength(2);
    expect(await ip(11)).toMatchObject({ priceMonthlyCents: 0 });
  });
});

describe("removing", () => {
  it("returns the address to the pool only after the allow-list change, with no refund", async () => {
    const s = await running({ extraIps: 2 });
    const eleven = await ip(11);
    expect(await spent(() => removeExtraIp(user.id, org.id, s.id, eleven.id))).toBe(0);
    // A second click.
    await removeExtraIp(user.id, org.id, s.id, eleven.id);
    expect(await networkJobs().then((j) => j.filter((x) => x.status === "QUEUED"))).toHaveLength(1);
    // Gone for the customer and from the renewal, but nobody else can get it yet.
    expect(await shown(s.id)).toMatchObject({ extraIpsMonthlyCents: 20_000, renewal: { amountCents: 92_900 } });
    expect(await ip(11)).toMatchObject({ status: "ASSIGNED", instanceId: s.id });

    const push = vi.spyOn(SimulatorDriver.prototype, "applyFirewall").mockRejectedValue(new DriverError("hypervisor down"));
    expect((await drain()).at(-1)).toBe("network.apply:failed");
    expect(await ip(11)).toMatchObject({ status: "ASSIGNED", instanceId: s.id });
    expect((await row(s.id)).lastError).toBeNull();
    // Still on the server's allow-list, so its traffic is still this customer's.
    expect(await holdings(11)).toEqual([{ instanceId: s.id, open: true }]);

    // The machine is back: the janitor finishes it.
    push.mockImplementation(async (_r, _e, _rules, addresses) => {
      expect(await ip(11)).toMatchObject({ status: "ASSIGNED" });
      seen.push(`allow ${last(addresses)}`);
    });
    expect(await reconcileNetworks()).toBe(1);
    expect(await reconcileNetworks()).toBe(0);
    expect(await drain()).toEqual(["network.apply:done"]);
    expect(seen).toEqual(["allow 10,12", "guest 12"]);
    expect(await ip(11)).toMatchObject({ status: "FREE", instanceId: null, priceMonthlyCents: null, paidThrough: null });
    expect(await holdings(11)).toEqual([{ instanceId: s.id, open: false }]);
    expect(await holdings(12)).toEqual([{ instanceId: s.id, open: true }]);
  });

  it("hands out never-used addresses first, then the one released longest ago", async () => {
    const s = await running({ extraIps: 2 });
    for (const n of [12, 11]) {
      await removeExtraIp(user.id, org.id, s.id, (await ip(n)).id);
      await drain();
    }
    expect((await add(s.id, 3)).addresses).toEqual(["203.0.113.12", "203.0.113.13", "203.0.113.14"]);
    expect(await ip(12)).toMatchObject({ releasedAt: null });
  });

  it("is enough at the hypervisor while the server is off; the guest follows at the next start", async () => {
    const s = await running({ extraIps: 1 });
    await power(s.id, "stop");
    seen = [];
    await removeExtraIp(user.id, org.id, s.id, (await ip(11)).id);
    await drain();
    expect(seen).toEqual(["allow 10"]);
    expect(await ip(11)).toMatchObject({ status: "FREE" });
    expect(await power(s.id, "start")).toEqual(["instance.power:done", "network.apply:done"]);
    expect(seen.at(-1)).toBe("guest ");
  });

  it("works on a server suspended for billing, but never removes the primary or another server's", async () => {
    const s = await running({ extraIps: 1 });
    const b = await running({ name: "web-2" });
    await expect(removeExtraIp(user.id, org.id, s.id, (await ip(10)).id)).rejects.toThrow(/main IP address/);
    await expect(removeExtraIp(user.id, org.id, b.id, (await ip(11)).id)).rejects.toThrow(/not found/);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { status: "SUSPENDED", suspendedReason: "admin" } });
    await expect(removeExtraIp(user.id, org.id, s.id, (await ip(11)).id)).rejects.toThrow(/suspended/);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { suspendedReason: "billing" } });
    await removeExtraIp(user.id, org.id, s.id, (await ip(11)).id);
    await drain();
    expect(await ip(11)).toMatchObject({ status: "FREE" });
  });
});

describe("setting up inside the server", () => {
  it("waits for the first boot of a new server", async () => {
    const { instance } = await create({ extraIps: 2 });
    expect(await drain()).toEqual(["instance.provision:done"]);
    expect(seen).toEqual(["allow 10,11,12"]);
    // Bought while the first boot still runs: the allow-list now, the guest later.
    await add(instance.id);
    await drain();
    expect(seen.slice(1)).toEqual(["allow 10,11,12,13"]);
    expect(await firstBoot()).toEqual(["network.apply:done"]);
    expect(seen.at(-1)).toBe("guest 11,12,13");
    expect((await shown(instance.id)).ips.every((i) => i.configured)).toBe(true);
  });

  it("leaves a server without extra addresses alone", async () => {
    const s = await running();
    await power(s.id, "reboot");
    const snap = await createSnapshot(user.id, org.id, s.id, "a");
    await drain();
    await restoreSnapshot(user.id, org.id, s.id, snap.id);
    await drain();
    expect(await networkJobs()).toEqual([]);
  });

  it("keeps them through a reinstall", async () => {
    const s = await running({ extraIps: 2 });
    expect(await spent(() => reinstallInstance(user.id, org.id, s.id, { image: "ubuntu-24-04" }))).toBe(0);
    expect(await drain()).toEqual(["instance.reinstall:done"]);
    expect((await shown(s.id)).ips.map((i) => i.configured)).toEqual([true, false, false]);
    expect(await firstBoot()).toEqual(["network.apply:done"]);
    expect(seen).toEqual(["allow 10,11,12", "allow 10,11,12", "guest 11,12"]);
    expect((await row(s.id)).ips.filter((i) => !i.isPrimary && i.configuredAt)).toHaveLength(2);
  });

  it("sets them up again after a restore, also when the last one was removed since the copy", async () => {
    const s = await running({ extraIps: 1 });
    const snap = await createSnapshot(user.id, org.id, s.id, "a");
    await drain();
    await removeExtraIp(user.id, org.id, s.id, (await ip(11)).id);
    await drain();
    seen = [];
    await restoreSnapshot(user.id, org.id, s.id, snap.id);
    expect(await drain()).toEqual(["snapshot.restore:done", "network.apply:done"]);
    expect(seen).toEqual(["allow 10", "guest "]);
  });

  it("applies to a stopped server after its next start", async () => {
    const s = await running();
    await power(s.id, "stop");
    seen = [];
    await add(s.id);
    await drain();
    expect(seen).toEqual(["allow 10,11"]);
    expect((await shown(s.id)).ips[1]).toMatchObject({ configured: false, note: expect.stringMatching(/server is off/) });
    await power(s.id, "start");
    expect(seen.at(-1)).toBe("guest 11");
    expect((await shown(s.id)).ips[1]).toMatchObject({ configured: true, note: null });
  });

  it("no guest agent: retries without blocking the server, then ends DONE with a note", async () => {
    const s = await running({ extraIps: 1 });
    guest = { state: "no_agent" };
    await add(s.id);
    const job = await claimVpsJob();
    expect(await runVpsJob(job!)).toBe("retry");
    expect((await shown(s.id)).pendingJob).toBeNull();
    // Another action runs while the retry waits.
    await powerAction(user.id, org.id, s.id, "reboot");
    expect((await drain()).filter((o) => o === "network.apply:failed")).toEqual([]);
    const [, old, fresh] = (await shown(s.id)).ips;
    // The one set up earlier still is.
    expect(old).toMatchObject({ configured: true, note: null });
    expect(fresh).toMatchObject({ configured: false, note: expect.stringMatching(/guest agent/) });
    expect((await row(s.id)).lastError).toBeNull();
    // Once the agent runs, the hourly check sets it up; a day later only a start does.
    expect(await reconcileNetworks(new Date(Date.now() + 25 * 3_600_000))).toBe(0);
    guest = { state: "applied" };
    expect(await reconcileNetworks()).toBe(1);
    await drain();
    expect((await shown(s.id)).ips[2]).toMatchObject({ configured: true, note: null });
  });

  it("survives a NUL byte in what the customer's server answered", async () => {
    const s = await running();
    guest = { state: "failed", detail: "boom\0" };
    await add(s.id);
    const job = await claimVpsJob();
    expect(await runVpsJob(job!)).toBe("retry");
    expect((await prisma.vpsJob.findUniqueOrThrow({ where: { id: job!.id } })).error).toMatch(/boom/);
  });

  it("a server it can never reach, a rescue boot and a script that fails each get their note", async () => {
    const s = await running();
    const note = async () => (await shown(s.id)).ips[1]!.note;
    guest = { state: "unsupported" };
    await add(s.id);
    expect(await drain()).toEqual(["network.apply:done"]);
    expect(await note()).toMatch(/by hand/);
    expect(await reconcileNetworks()).toBe(0);
    guest = { state: "failed", detail: "No network card with a default route was found." };
    await power(s.id, "reboot");
    expect(await note()).toMatch(/\(No network card with a default route was found\)\. INRENT tries again/);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { bootMode: "RESCUE" } });
    seen = [];
    await power(s.id, "reboot");
    expect(seen).toEqual(["allow 10,11"]);
    expect(await note()).toMatch(/rescue system/);
  });

  it("a change made while the job runs is not lost", async () => {
    const s = await running();
    await add(s.id);
    vi.spyOn(SimulatorDriver.prototype, "setGuestAddresses").mockImplementationOnce(async () => {
      await add(s.id);
      return { state: "applied" };
    });
    const job = await claimVpsJob();
    expect(await runVpsJob(job!)).toBe("done");
    expect((await row(s.id)).networkPendingAt).not.toBeNull();
    expect((await shown(s.id)).ips.map((i) => i.configured)).toEqual([true, true, false]);
    await drain();
    expect((await shown(s.id)).ips.every((i) => i.configured)).toBe(true);
  });
});

it("deleting a server frees all its addresses, once the VM is gone", async () => {
  const s = await running({ extraIps: 2 });
  await removeExtraIp(user.id, org.id, s.id, (await ip(12)).id);
  const gone = vi.spyOn(SimulatorDriver.prototype, "deleteVm").mockRejectedValueOnce(new DriverError("busy"));
  await deleteInstance(user.id, org.id, s.id);
  expect(await runVpsJob((await claimVpsJob())!)).toBe("retry");
  expect(await prisma.vpsIpAddress.count({ where: { instanceId: s.id } })).toBe(3);
  expect(await drain()).toEqual(["instance.delete:done"]);
  expect(gone).toHaveBeenCalledTimes(2);
  for (const n of [10, 11, 12]) expect(await ip(n)).toMatchObject({ status: "FREE", instanceId: null, releasedAt: expect.any(Date) });
  for (const n of [10, 11, 12]) expect(await holdings(n)).toEqual([{ instanceId: s.id, open: false }]);
});

it("shows what one server was charged this month, extra addresses included and refunds taken off", async () => {
  const a = await create({ extraIps: 1 });
  const b = await create({ name: "web-2" });
  await drain();
  await add(a.instance.id, 1);
  expect(await serverMonthToDateNano(org.id, a.instance.id)).toBe(1_129n * RUPEE);
  expect(await serverMonthToDateNano(org.id, b.instance.id)).toBe(729n * RUPEE);
  // Deleted before it was built: refunded.
  const c = await create({ name: "web-3" });
  expect(await serverMonthToDateNano(org.id, c.instance.id)).toBe(729n * RUPEE);
  await deleteInstance(user.id, org.id, c.instance.id);
  await drain();
  expect(await serverMonthToDateNano(org.id, c.instance.id)).toBe(0n);
});
