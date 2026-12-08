import { addMonthsUtc, MemoryRateLimitStore, newVpsPeriod } from "@inrent/core";
import { prisma } from "@inrent/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setOrganizationSuspended } from "../../src/admin";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { adminVpsInstanceAction } from "../../src/vps/admin";
import {
  enforceVpsBalances,
  refundFailedResize,
  renewInstance,
  resumeFundedVpsServers,
  sweepVpsBilling,
  vpsResumeTopUps,
  vpsSpendSummary,
} from "../../src/vps/billing";
import { createVpsCoupon } from "../../src/vps/coupons";
import { addExtraIps } from "../../src/vps/extraIps";
import {
  createInstance,
  deleteInstance,
  orderCatalog,
  powerAction,
  reinstallInstance,
  type CreateInstanceInput,
} from "../../src/vps/instances";
import { setIpv4MonthlyCents } from "../../src/vps/ipPrice";
import { claimVpsJob, recoverStaleVpsJobs, runVpsJob } from "../../src/vps/jobs";
import { previewBackups, previewVpsResizePrice, resizeInstance, setBackups } from "../../src/vps/manage";
import { previewVpsOrderPrice, setCouponGuessStore } from "../../src/vps/orderPrice";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

vi.mock("bullmq", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Queue: class {
    async add() {
      return { id: "1" };
    }
    async close() {}
  },
}));

/**
 * Cloud VPS monthly prepaid billing against a real database, on the simulator driver. Plans: Small
 * ₹529 and Big ₹1,049; one public IPv4 is ₹200, so Small costs ₹729 and Big ₹1,249 a month.
 */
process.env.SIMULATOR_SPEED = "100000";

const RUPEE = 1_000_000_000n;
const PAISA = 10_000_000n;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let admin: { id: string };
let user: { id: string };
let org: { id: string };

beforeEach(async () => {
  await resetDatabase();
  setCouponGuessStore(new MemoryRateLimitStore());
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test", city: "Testpur" } });
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId: region.id,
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
  const plan = { bandwidthGb: 1000 };
  await prisma.vpsPlan.create({
    data: { ...plan, slug: "small", name: "Small", vcpu: 1, ramMb: 1024, diskGb: 20, priceMonthlyCents: 52_900 },
  });
  await prisma.vpsPlan.create({
    data: { ...plan, slug: "big", name: "Big", vcpu: 2, ramMb: 4096, diskGb: 20, priceMonthlyCents: 104_900 },
  });
  await prisma.vpsIpAddress.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({ regionId: region.id, address: `203.0.113.${10 + i}`, gateway: "203.0.113.1" })),
  });
  admin = await createUser({ platformRole: "SUPER_ADMIN" });
  user = await createUser();
  org = (await createOrg(user.id, { balanceNano: 10_000n * RUPEE })).org;
  await prisma.organization.update({ where: { id: org.id }, data: { vpsServerLimit: 20 } });
  await setIpv4MonthlyCents(admin.id, 20_000);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

const order = (o: Partial<CreateInstanceInput> = {}): CreateInstanceInput => ({
  name: "web-1",
  region: "in-test-1",
  image: "ubuntu-24-04",
  plan: "small",
  ...o,
});
const create = (o: Partial<CreateInstanceInput> = {}) => createInstance(user.id, org.id, order(o));
const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id }, include: { ips: true } });
const balance = async () => (await prisma.creditBalance.findUniqueOrThrow({ where: { organizationId: org.id } })).balanceNano;
const setBalance = (balanceNano: bigint) =>
  prisma.creditBalance.update({ where: { organizationId: org.id }, data: { balanceNano } });
/** Paise taken from the wallet by `run`. */
async function spent(run: () => Promise<unknown>): Promise<number> {
  const before = await balance();
  await run();
  return Number((before - (await balance())) / PAISA);
}
const notices = (type: string) =>
  prisma.notification.findMany({ where: { organizationId: org.id, type }, orderBy: { createdAt: "asc" } });
const ledger = (type: "USAGE" | "REFUND") =>
  prisma.creditTransaction.findMany({ where: { organizationId: org.id, type }, orderBy: { createdAt: "asc" } });

async function drain(max = 20): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    outcomes.push(`${job.kind}:${await runVpsJob(job)}`);
  }
  return outcomes;
}

async function running(o: Partial<CreateInstanceInput> = {}) {
  const { instance } = await create(o);
  await drain();
  return row(instance.id);
}
async function stopped(o: Partial<CreateInstanceInput> = {}) {
  const s = await running(o);
  await powerAction(user.id, org.id, s.id, "stop");
  await drain();
  return s;
}

/** Moves a server's paid month so that it ended `agoMs` ago (or, negative, ends that far ahead). */
async function endedAgo(id: string, agoMs: number) {
  const end = new Date(Date.now() - agoMs);
  await prisma.vpsInstance.update({
    where: { id },
    data: { billedThrough: end, billingAnchorAt: addMonthsUtc(end, -1) },
  });
  await prisma.vpsIpAddress.updateMany({ where: { instanceId: id, isPrimary: false }, data: { paidThrough: end } });
  return end;
}

/** Suspends a server through the real rules: its month ended and the wallet was short. */
async function suspendUnpaid(id: string) {
  await endedAgo(id, 60_000);
  await setBalance(0n);
  await sweepVpsBilling();
  expect(await enforceVpsBalances()).toMatchObject({ suspended: 1 });
  await drain();
  expect(await row(id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
}

describe("ordering", () => {
  it("charges the full month at once, server with its IP plus extra IPs", async () => {
    const before = Date.now();
    expect(await spent(() => create({ extraIps: 2 }))).toBe(52_900 + 20_000 + 2 * 20_000);
    const server = await prisma.vpsInstance.findFirstOrThrow({ include: { ips: true } });
    expect(server).toMatchObject({ priceMonthlyCents: 72_900, periodPriceCents: 72_900 });
    expect(server.billingAnchorAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(server.billedThrough).toEqual(addMonthsUtc(server.billingAnchorAt, 1));
    const extra = server.ips.filter((i) => !i.isPrimary);
    expect(server.ips).toHaveLength(3);
    for (const ip of extra)
      expect(ip).toMatchObject({ status: "ASSIGNED", priceMonthlyCents: 20_000, paidThrough: server.billedThrough });
    const [entry] = await ledger("USAGE");
    expect(entry!.description).toMatch(/^Cloud VPS · web-1 · \d+ \w+ \d{4} – \d+ \w+ \d{4} · 2 extra IPs$/);
    expect(entry!.metadata).toMatchObject({ product: "vps", instanceId: server.id });
    // Building and running it charges nothing more.
    expect(await spent(async () => (await drain(), await sweepVpsBilling(), await enforceVpsBalances()))).toBe(0);
  });

  it("refuses when the wallet is one paisa short, and takes nothing", async () => {
    await setBalance(72_900n * PAISA - 1n);
    await expect(create()).rejects.toMatchObject({ code: "insufficient_credits", status: 402 });
    expect(await prisma.vpsInstance.count()).toBe(0);
    expect(await prisma.vpsIpAddress.count({ where: { status: "FREE" } })).toBe(8);
    expect(await balance()).toBe(72_900n * PAISA - 1n);
    await setBalance(72_900n * PAISA);
    await create();
    expect(await balance()).toBe(0n);
  });

  it("never charges more than the page showed", async () => {
    const refused = { code: "price_changed" };
    expect(
      await spent(() => expect(create({ extraIps: 1, maxChargeCents: 92_899 })).rejects.toMatchObject(refused)),
    ).toBe(0);
    expect(await prisma.vpsInstance.count()).toBe(0);
    const s = await stopped({ extraIps: 1, maxChargeCents: 92_900 });
    const none = await spent(async () => {
      const ips = { count: 1, requestId: "request-1", maxChargeCents: 19_999 };
      await expect(addExtraIps(user.id, org.id, s.id, ips)).rejects.toMatchObject(refused);
      await expect(setBackups(user.id, org.id, s.id, true, {}, 1)).rejects.toMatchObject(refused);
      await expect(resizeInstance(user.id, org.id, s.id, "big", {}, 1)).rejects.toMatchObject(refused);
    });
    expect(none).toBe(0);
    expect(await row(s.id)).toMatchObject({ backupsEnabled: false, vcpu: 1 });
  });

  it("lets only one of two concurrent orders through on a wallet that covers one", async () => {
    await setBalance(1_000n * RUPEE);
    const r = await Promise.allSettled([create({ name: "a" }), create({ name: "b" })]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = r.find((x): x is PromiseRejectedResult => x.status === "rejected")!;
    expect(refused.reason).toMatchObject({ code: "insufficient_credits" });
    expect(await balance()).toBe(271n * RUPEE);
    expect(await prisma.vpsInstance.count()).toBe(1);
  });

  it("gives all the extra IPs or no server, and sells none without a price", async () => {
    await expect(create({ extraIps: 8 })).rejects.toThrow(/Only 7 extra IP addresses are free/);
    await expect(create({ extraIps: 10 })).rejects.toThrow(/0 to 9/);
    expect(await balance()).toBe(10_000n * RUPEE);
    expect(await prisma.vpsIpAddress.count({ where: { status: "FREE" } })).toBe(8);
    await setIpv4MonthlyCents(admin.id, null);
    await expect(create({ extraIps: 1 })).rejects.toThrow(/not on sale/);
    expect(await spent(() => create())).toBe(52_900);
  });

  it("discounts the included IP, never the extra ones, and previews what is due", async () => {
    await createVpsCoupon(admin.id, { code: "SAVE20", name: "20%", kind: "PERCENT", percentOff: 20, durationMonths: 1 });
    await setBalance(500n * RUPEE);
    const input = { plan: "small", image: "ubuntu-24-04", region: "in-test-1", coupon: "SAVE20", extraIps: 2 };
    expect(await previewVpsOrderPrice(user.id, org.id, input)).toMatchObject({
      listMonthlyCents: 72_900,
      monthlyCents: 58_320,
      includedIpCents: 20_000,
      extraIpUnitCents: 20_000,
      extraIpsCents: 40_000,
      totalMonthlyCents: 98_320,
      dueNowCents: 98_320,
      renewalMonthlyCents: 112_900,
      freeIps: 8,
      walletNano: (500n * RUPEE).toString(),
      shortfallCents: 48_320,
    });
    await setBalance(10_000n * RUPEE);
    expect(await spent(() => create({ coupon: "SAVE20", extraIps: 2 }))).toBe(58_320 + 40_000);
    const catalog = await orderCatalog();
    expect(catalog.plans.map((p) => p.priceMonthlyCents)).toEqual([72_900, 124_900]);
    expect(catalog.ipv4).toEqual({ monthlyCents: 20_000, maxPerServer: 10 });
  });

  it("never charges staff test servers, extra IPs included", async () => {
    await setBalance(0n);
    const { instance } = await createInstance(user.id, org.id, order({ extraIps: 2 }), {}, { staffTest: true });
    await drain();
    await endedAgo(instance.id, 40 * DAY);
    await sweepVpsBilling();
    expect(await enforceVpsBalances()).toEqual({ suspended: 0, resumed: 0, warned: 0 });
    const r = await row(instance.id);
    expect(r.status).toBe("RUNNING");
    expect(r.billedThrough.getTime()).toBeGreaterThan(Date.now());
    expect(r.ips.filter((i) => !i.isPrimary).map((i) => i.priceMonthlyCents)).toEqual([0, 0]);
    expect(await ledger("USAGE")).toHaveLength(0);
  });
});

describe("renewals", () => {
  it("cover exactly the coupon's months with the discount, then the list price", async () => {
    await createVpsCoupon(admin.id, { code: "TWO", name: "20%", kind: "PERCENT", percentOff: 20, durationMonths: 2 });
    const s = await running({ coupon: "TWO" });
    const at = (n: number) => addMonthsUtc(s.billingAnchorAt, n);
    expect(await spent(() => sweepVpsBilling(new Date(at(1).getTime() - 1)))).toBe(0);
    expect(await spent(() => sweepVpsBilling(at(1)))).toBe(58_320);
    expect(await spent(() => sweepVpsBilling(at(1)))).toBe(0);
    expect(await spent(() => sweepVpsBilling(at(2)))).toBe(72_900);
    expect(await row(s.id)).toMatchObject({ discountEndsAt: null, priceMonthlyCents: 72_900, billedThrough: at(3) });
    expect(await notices("vps.discount_ended")).toHaveLength(1);
  });

  it("keep the 31st, catching up one month at a time after the worker was down", async () => {
    const s = await running();
    const p = newVpsPeriod(new Date("2027-01-31T10:00:00Z"));
    await prisma.vpsInstance.update({
      where: { id: s.id },
      data: { billingAnchorAt: p.anchor, billedThrough: p.end },
    });
    await sweepVpsBilling(new Date("2027-02-28T10:00:00Z"));
    expect((await row(s.id)).billedThrough.toISOString()).toBe("2027-03-31T10:00:00.000Z");
    expect(await spent(() => sweepVpsBilling(new Date("2027-05-01T00:00:00Z")))).toBe(2 * 72_900);
    expect((await row(s.id)).billedThrough.toISOString()).toBe("2027-05-31T10:00:00.000Z");
    // Money for one of two missed months: one is paid, the other is owed. Never below zero.
    await setBalance(1_000n * RUPEE);
    expect(await renewInstance(s.id, new Date("2027-07-01T00:00:00Z"))).toMatchObject({ renewed: 1, due: true });
    expect(await balance()).toBe(271n * RUPEE);
    expect((await row(s.id)).billedThrough.toISOString()).toBe("2027-06-30T10:00:00.000Z");
  });

  it("charge once under concurrent sweeps", async () => {
    const s = await running();
    const now = new Date(s.billedThrough.getTime() + HOUR);
    const sweeps = () => Promise.all(Array.from({ length: 4 }, () => sweepVpsBilling(now)));
    expect(await spent(sweeps)).toBe(72_900);
    expect((await row(s.id)).billedThrough).toEqual(addMonthsUtc(s.billingAnchorAt, 2));
  });

  it("never overdraw a wallet that covers one of two servers", async () => {
    const a = await running({ name: "a" });
    const b = await running({ name: "b" });
    await setBalance(800n * RUPEE);
    const now = new Date(b.billedThrough.getTime() + HOUR);
    await Promise.all([renewInstance(a.id, now), renewInstance(b.id, now), sweepVpsBilling(now)]);
    expect(await balance()).toBe(71n * RUPEE);
    expect(await prisma.vpsInstance.count({ where: { billedThrough: { lte: now } } })).toBe(1);
  });

  it("charge an IP bought mid-month only for what it is not paid for, then on the server's date", async () => {
    const s = await running({ extraIps: 1 });
    const start = s.billedThrough;
    const end = addMonthsUtc(s.billingAnchorAt, 2);
    const ip = s.ips.find((i) => !i.isPrimary)!;
    const quarter = (end.getTime() - start.getTime()) / 4;
    await prisma.vpsIpAddress.update({ where: { id: ip.id }, data: { paidThrough: new Date(start.getTime() + quarter) } });
    expect(await spent(() => sweepVpsBilling(start))).toBe(72_900 + 15_000);
    expect((await row(s.id)).ips.find((i) => !i.isPrimary)!.paidThrough).toEqual(end);
    expect(await spent(() => sweepVpsBilling(end))).toBe(72_900 + 20_000);
    expect((await vpsSpendSummary(org.id)).monthlyRunRateCents).toBe(92_900);
  });

  it("wait for a resize that was paid within the old month", async () => {
    const s = await stopped();
    await resizeInstance(user.id, org.id, s.id, "big");
    await endedAgo(s.id, HOUR);
    expect(await spent(() => sweepVpsBilling())).toBe(0);
    await drain();
    expect(await spent(() => sweepVpsBilling())).toBe(124_900);
  });
});

describe("a renewal the wallet does not cover", () => {
  it("is powered off straight away, once, without debt, and the notice names the amount and the deletion time", async () => {
    const s = await running();
    await setBalance(100n * RUPEE);
    expect(await enforceVpsBalances(new Date(s.billedThrough.getTime() - 1000))).toMatchObject({ suspended: 0 });
    await endedAgo(s.id, 1000);
    await sweepVpsBilling();
    const both = await Promise.all([enforceVpsBalances(), enforceVpsBalances()]);
    expect(both.reduce((n, r) => n + r.suspended, 0)).toBe(1);
    expect(await drain()).toEqual(["instance.suspend:done"]);
    const off = await row(s.id);
    expect(off).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
    expect(off.ips).toHaveLength(1);
    expect(await balance()).toBe(100n * RUPEE);
    const [notice, ...more] = await notices("vps.suspended");
    expect(more).toHaveLength(0);
    expect(notice!.body).toMatch(/Add ₹629(\.00)? or more by \d+ \w+ \d{4}, \d+:\d\d [ap]m IST .*Otherwise it is deleted then.*cannot be undone\.$/);
    expect(await enforceVpsBalances()).toEqual({ suspended: 0, resumed: 0, warned: 0 });
  });

  it("is powered off right after the job it is busy with, so staying busy is never free", async () => {
    const s = await running();
    await endedAgo(s.id, 1000);
    await setBalance(0n);
    await powerAction(user.id, org.id, s.id, "reboot");
    expect(await enforceVpsBalances()).toMatchObject({ suspended: 1 });
    expect(await enforceVpsBalances()).toMatchObject({ suspended: 0 });
    expect(await drain()).toEqual(["instance.power:done", "instance.suspend:done"]);
    expect(await row(s.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
  });

  it("starts for exactly the amount in the notice, however late it is paid, also with an IP bought mid-month", async () => {
    const s = await running({ extraIps: 1 });
    const end = await endedAgo(s.id, 1000);
    await prisma.vpsIpAddress.updateMany({
      where: { instanceId: s.id, isPrimary: false },
      data: { paidThrough: new Date(end.getTime() + 12 * DAY) },
    });
    await setBalance(0n);
    await enforceVpsBalances();
    await drain();
    const [notice] = await notices("vps.suspended");
    const quoted = /Add ₹([\d,]+(?:\.\d+)?) or more/.exec(notice!.body)![1]!.replaceAll(",", "");
    const cents = Math.round(Number(quoted) * 100);
    expect(cents).toBeGreaterThan(72_900);
    expect(cents).toBeLessThan(92_900);
    expect((await vpsResumeTopUps(org.id)).get(s.id)).toEqual({ cents, others: false });
    await setBalance(BigInt(cents - 1) * PAISA);
    expect(await resumeFundedVpsServers(org.id, new Date(Date.now() + 23 * HOUR))).toBe(0);
    await setBalance(BigInt(cents) * PAISA);
    expect(await enforceVpsBalances(new Date(Date.now() + 23 * HOUR))).toMatchObject({ resumed: 1 });
    expect(await balance()).toBe(0n);
  });

  it("starts although an automatic backup is still waiting its turn", async () => {
    const s = await running();
    await suspendUnpaid(s.id);
    await prisma.vpsJob.create({
      data: { kind: "snapshot.create", instanceId: s.id, organizationId: org.id, priority: 10, backup: true, runAt: new Date(Date.now() + HOUR) },
    });
    await setBalance(729n * RUPEE);
    expect(await resumeFundedVpsServers(org.id)).toBe(1);
    // The start is queued: it is neither queued nor paid twice.
    expect(await resumeFundedVpsServers(org.id)).toBe(0);
  });

  it("is paid from the old date when credits arrive before the power-off runs, even if no sweep ran since", async () => {
    const s = await running();
    const end = await endedAgo(s.id, HOUR);
    await setBalance(0n);
    expect(await enforceVpsBalances()).toMatchObject({ suspended: 1 });
    await setBalance(729n * RUPEE);
    const stop = vi.spyOn(SimulatorDriver.prototype, "stopVm");
    expect(await drain()).toEqual(["instance.suspend:done"]);
    expect(stop).not.toHaveBeenCalled();
    expect(await row(s.id)).toMatchObject({ status: "RUNNING", billedThrough: addMonthsUtc(end, 1) });
    expect(await balance()).toBe(0n);
    expect(await notices("vps.suspended")).toHaveLength(0);
  });

  it("is reminded every day from 7 days before, once a day, and not when the wallet covers it", async () => {
    const a = await running({ name: "a" });
    await running({ name: "b" });
    const before = (days: number) => new Date(a.billedThrough.getTime() - days * DAY);
    await setBalance(1_458n * RUPEE);
    expect(await enforceVpsBalances(before(6.5))).toMatchObject({ warned: 0 });
    // Enough for one of the two, not for both.
    await setBalance(1_000n * RUPEE);
    expect(await enforceVpsBalances(before(8))).toMatchObject({ warned: 0 });
    for (const days of [6.5, 5.5, 4.5, 3.5, 2.5, 1.5, 0.5]) {
      expect(await enforceVpsBalances(before(days))).toMatchObject({ warned: 1 });
      expect(await enforceVpsBalances(before(days - 0.1))).toMatchObject({ warned: 0 });
    }
    const sent = await notices("vps.renewal_reminder");
    expect(sent).toHaveLength(7);
    expect(sent[0]!.body).toMatch(
      /^a, b renew on .* for ₹1,458.*Add ₹458.* before \d+ \w+ \d{4}, \d+:\d\d [ap]m IST\. .*powered off then and deleted 24 hours later/,
    );
  });

  it("keeps the deletion warning inside the 500 characters of a notice, whatever the names and amounts", async () => {
    const ids: string[] = [];
    for (const c of ["a", "b", "c", "d"]) ids.push((await running({ name: c.repeat(63) })).id);
    const off = await running({ name: "off" });
    await suspendUnpaid(off.id); // adds "In all, ... is due by then."
    const end = new Date(Date.now() + 3 * DAY);
    await prisma.vpsInstance.updateMany({
      where: { id: { in: ids } },
      data: { priceMonthlyCents: 12_345_678, billedThrough: end, billingAnchorAt: addMonthsUtc(end, -1) },
    });
    await setBalance(1n * RUPEE);
    expect(await enforceVpsBalances()).toMatchObject({ warned: 1 });
    const [sent] = await notices("vps.renewal_reminder");
    expect(sent!.body).toMatch(/and 1 more renew on .*In all, .*deleted 24 hours later with their disks, snapshots and backups\.$/);
  });
});

describe("starting again", () => {
  it("charges once for a new month from the resume, under concurrent sweeps", async () => {
    const s = await running({ extraIps: 1 });
    await suspendUnpaid(s.id);
    await setBalance(928n * RUPEE);
    expect(await resumeFundedVpsServers()).toBe(0);
    await setBalance(1_000n * RUPEE);
    const before = Date.now();
    const r = await Promise.all([resumeFundedVpsServers(), resumeFundedVpsServers(), resumeFundedVpsServers()]);
    expect(r.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await drain()).toEqual(["instance.unsuspend:done", "network.apply:done"]);
    expect(await balance()).toBe(71n * RUPEE);
    const after = await row(s.id);
    expect(after).toMatchObject({ status: "RUNNING", suspendedReason: null });
    expect(after.billingAnchorAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(after.billedThrough).toEqual(addMonthsUtc(after.billingAnchorAt, 1));
  });

  it("tells each server what to add, with the servers that start before it", async () => {
    const a = await running();
    const b = await running({ name: "web-2" });
    await suspendUnpaid(a.id);
    await suspendUnpaid(b.id);
    await setBalance(100n * RUPEE);
    expect(await vpsResumeTopUps(org.id)).toEqual(
      new Map([
        [a.id, { cents: 62_900, others: false }],
        [b.id, { cents: 135_800, others: true }],
      ]),
    );
  });

  it("resumes the oldest suspension first, each server on its own", async () => {
    const a = await running({ name: "a", plan: "big" });
    const b = await running({ name: "b" });
    const c = await running({ name: "c" });
    for (const [i, s] of [a, b, c].entries())
      await prisma.vpsInstance.update({
        where: { id: s.id },
        data: { status: "SUSPENDED", suspendedReason: "billing", suspendedAt: new Date(Date.now() - (9 - i) * DAY) },
      });
    for (const s of [a, b, c]) await endedAgo(s.id, 5 * DAY);
    await setBalance(800n * RUPEE);
    expect(await resumeFundedVpsServers()).toBe(1);
    await drain();
    expect([(await row(a.id)).status, (await row(b.id)).status, (await row(c.id)).status]).toEqual([
      "SUSPENDED",
      "RUNNING",
      "SUSPENDED",
    ]);
  });

  it("does not charge again when the start failed", async () => {
    const s = await running();
    await suspendUnpaid(s.id);
    await setBalance(729n * RUPEE);
    vi.spyOn(SimulatorDriver.prototype, "startVm").mockRejectedValueOnce(new DriverError("node is down", false));
    await resumeFundedVpsServers();
    expect(await drain()).toEqual(["instance.unsuspend:failed"]);
    expect(await balance()).toBe(0n);
    expect(await resumeFundedVpsServers()).toBe(1);
    await drain();
    expect((await row(s.id)).status).toBe("RUNNING");
    expect(await balance()).toBe(0n);
  });

  it("keeps the paid month of a server held by staff or with its organization", async () => {
    const s = await running();
    expect(
      await spent(async () => {
        await adminVpsInstanceAction(admin.id, s.id, "suspend");
        await drain();
        expect(await row(s.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "admin", billedThrough: s.billedThrough });
        await adminVpsInstanceAction(admin.id, s.id, "unsuspend");
        await drain();
        await setOrganizationSuspended(admin.id, org.id, true, "review");
        await drain();
        expect((await row(s.id)).suspendedReason).toBe("org");
        await setOrganizationSuspended(admin.id, org.id, false);
        await drain();
      }),
    ).toBe(0);
    expect(await row(s.id)).toMatchObject({ status: "RUNNING", billedThrough: s.billedThrough });
  });

  it("starts a new month when the paid one ran out during a staff hold, through the wallet", async () => {
    const s = await running();
    await adminVpsInstanceAction(admin.id, s.id, "suspend");
    await drain();
    await endedAgo(s.id, 5 * DAY);
    expect(await spent(() => sweepVpsBilling())).toBe(0);
    await setBalance(10n * RUPEE);
    await adminVpsInstanceAction(admin.id, s.id, "unsuspend");
    expect(await drain()).toEqual([]);
    expect(await row(s.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
    await setBalance(800n * RUPEE);
    expect(await enforceVpsBalances()).toMatchObject({ resumed: 1 });
    await drain();
    expect((await row(s.id)).status).toBe("RUNNING");
    expect(await balance()).toBe(71n * RUPEE);
  });
});

describe("servers that were never built", () => {
  const failBuild = (afterClone = false) =>
    vi
      .spyOn(SimulatorDriver.prototype, afterClone ? "configureVm" : "cloneVm")
      .mockRejectedValueOnce(new DriverError("template missing", false));

  it("refunds a failed build once, extra IPs included, and cannot be reinstalled for free", async () => {
    failBuild(true);
    const { instance } = await create({ extraIps: 1 });
    await setBackups(user.id, org.id, instance.id, true);
    expect(await drain()).toEqual(["instance.provision:failed"]);
    expect(await balance()).toBe(10_000n * RUPEE);
    const failed = await row(instance.id);
    expect(failed).toMatchObject({ status: "ERROR", orderRefundedAt: expect.any(Date), driverRef: expect.any(String) });
    await expect(reinstallInstance(user.id, org.id, instance.id, { image: "ubuntu-24-04" })).rejects.toThrow(/refunded/);
    await deleteInstance(user.id, org.id, instance.id);
    await drain();
    expect(await balance()).toBe(10_000n * RUPEE);
    expect(await ledger("REFUND")).toHaveLength(1);
    expect((await vpsSpendSummary(org.id)).monthToDateNano).toBe(0n);
    const ips = await prisma.vpsIpAddress.findMany({ where: { status: "FREE", releasedAt: { not: null } } });
    expect(ips).toHaveLength(2);
    for (const ip of ips) expect(ip).toMatchObject({ paidThrough: null, priceMonthlyCents: null, isPrimary: false });
  });

  it("refunds a build whose worker died before it handled the failure", async () => {
    const { instance } = await create();
    await prisma.vpsJob.updateMany({
      data: { status: "FAILED", error: "boom", finishedAt: new Date(Date.now() - HOUR) },
    });
    await Promise.all([recoverStaleVpsJobs(), recoverStaleVpsJobs()]);
    expect((await row(instance.id)).status).toBe("ERROR");
    expect(await balance()).toBe(10_000n * RUPEE);
    expect(await ledger("REFUND")).toHaveLength(1);
  });

  it("does not refund a server that is running although its build job was lost", async () => {
    const s = await running();
    await prisma.vpsJob.updateMany({
      where: { instanceId: s.id },
      data: { status: "RUNNING", attempts: 99, lockedAt: new Date(Date.now() - DAY) },
    });
    await recoverStaleVpsJobs();
    expect((await row(s.id)).status).toBe("RUNNING");
    expect(await ledger("REFUND")).toHaveLength(0);
  });

  it("refunds a server deleted before it was built, waiting or building, once", async () => {
    const { instance: a } = await create({ name: "a" });
    const r = await Promise.allSettled([
      deleteInstance(user.id, org.id, a.id),
      deleteInstance(user.id, org.id, a.id),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await balance()).toBe(10_000n * RUPEE);
    await drain();
    const { instance: b } = await create({ name: "b" });
    const build = await claimVpsJob();
    await deleteInstance(user.id, org.id, b.id);
    expect(await balance()).toBe(10_000n * RUPEE);
    await runVpsJob(build!);
    await drain();
    expect((await row(b.id)).status).toBe("DELETED");
    expect(await balance()).toBe(10_000n * RUPEE);
  });

  it("refunds nothing once the server was built", async () => {
    const s = await running();
    expect(await spent(async () => (await deleteInstance(user.id, org.id, s.id), await drain()))).toBe(0);
    expect(await ledger("REFUND")).toHaveLength(0);
  });

  it("asks a new month of a failed server whose paid one is over before reinstalling it", async () => {
    const s = await running();
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { status: "ERROR" } });
    await endedAgo(s.id, 3 * DAY);
    expect(await spent(() => sweepVpsBilling())).toBe(0);
    await setBalance(0n);
    const again = () => reinstallInstance(user.id, org.id, s.id, { image: "ubuntu-24-04" });
    await expect(again()).rejects.toMatchObject({ code: "insufficient_credits" });
    expect((await row(s.id)).status).toBe("ERROR");
    await setBalance(729n * RUPEE);
    await again();
    expect(await balance()).toBe(0n);
    await drain();
    expect((await row(s.id)).status).toBe("RUNNING");
  });
});

describe("changes within the paid month", () => {
  /** Puts the server exactly halfway through a paid month (give or take the test's run time). */
  async function halfway(id: string) {
    const now = Date.now();
    const anchor = new Date(now - 15 * DAY);
    const end = addMonthsUtc(anchor, 1);
    await prisma.vpsInstance.update({ where: { id }, data: { billingAnchorAt: anchor, billedThrough: end } });
    return (cents: number) => Math.floor((cents * (end.getTime() - now)) / (end.getTime() - anchor.getTime()));
  }
  /** Equal to within a few paise: a second of a month of ₹1,249 is 0.05 paise. */
  const near = (actual: number, expected: number) => {
    expect(actual).toBeLessThanOrEqual(expected);
    expect(actual).toBeGreaterThanOrEqual(expected - 3);
  };

  it("backups cost the part of the month that is left, once, also after off and on", async () => {
    const s = await running();
    const part = await halfway(s.id);
    const preview = await previewBackups(org.id, s.id);
    near(preview.dueNowCents, part(14_580));
    expect(preview).toMatchObject({ effectiveMonthlyCents: 87_480, shortfallCents: 0 });
    await setBalance(1n * RUPEE);
    await expect(setBackups(user.id, org.id, s.id, true)).rejects.toMatchObject({ code: "insufficient_credits" });
    expect((await row(s.id)).backupsEnabled).toBe(false);
    await setBalance(10_000n * RUPEE);
    const twice = () => Promise.all([1, 2].map(() => setBackups(user.id, org.id, s.id, true)));
    near(await spent(twice), part(14_580));
    expect(await spent(() => setBackups(user.id, org.id, s.id, false))).toBe(0);
    expect(await spent(() => setBackups(user.id, org.id, s.id, true))).toBe(0);
    // On at the renewal: 20% of the server. Off: nothing.
    const end = (await row(s.id)).billedThrough;
    expect(await spent(() => sweepVpsBilling(end))).toBe(87_480);
    await setBackups(user.id, org.id, s.id, false);
    const next = (await row(s.id)).billedThrough;
    expect(await spent(() => sweepVpsBilling(next))).toBe(72_900);
  });

  it("a resize up pays the difference for the rest of the month; down and up again is free", async () => {
    const s = await stopped();
    const part = await halfway(s.id);
    const resize = async (plan: string) => {
      const cents = await spent(() => resizeInstance(user.id, org.id, s.id, plan));
      await drain();
      return cents;
    };
    const preview = await previewVpsResizePrice(org.id, s.id, "big");
    near(preview.dueNowCents, part(52_000));
    expect(preview).toMatchObject({ priceMonthlyCents: 124_900, renewalCents: 124_900, shortfallCents: 0 });
    near(await resize("big"), part(52_000));
    expect(await row(s.id)).toMatchObject({ priceMonthlyCents: 124_900, periodPriceCents: 124_900 });
    expect(await resize("small")).toBe(0);
    expect(await resize("big")).toBe(0);
    expect(await resize("small")).toBe(0);
    // The lower price counts from the renewal, and the next month starts from it.
    expect(await spent(async () => sweepVpsBilling((await row(s.id)).billedThrough))).toBe(72_900);
    expect((await row(s.id)).periodPriceCents).toBe(72_900);
  });

  it("a resize with backups on pays their difference too", async () => {
    const s = await stopped();
    await setBackups(user.id, org.id, s.id, true);
    const part = await halfway(s.id);
    await prisma.vpsInstance.update({
      where: { id: s.id },
      data: { backupsPaidThrough: (await row(s.id)).billedThrough },
    });
    near(await spent(() => resizeInstance(user.id, org.id, s.id, "big")), part(52_000) + part(10_400));
  });

  it("refuses a resize the wallet does not cover, and refunds one that fails, once", async () => {
    const s = await stopped();
    await setBalance(1n * RUPEE);
    await expect(resizeInstance(user.id, org.id, s.id, "big")).rejects.toMatchObject({ code: "insufficient_credits" });
    expect((await row(s.id)).vcpu).toBe(1);
    expect(await prisma.vpsJob.count({ where: { kind: "instance.resize" } })).toBe(0);
    await setBalance(10_000n * RUPEE);
    vi.spyOn(SimulatorDriver.prototype, "resizeVm").mockRejectedValueOnce(new DriverError("disk is locked", false));
    expect(await spent(() => resizeInstance(user.id, org.id, s.id, "big"))).toBeGreaterThan(51_900);
    expect(await drain()).toEqual(["instance.resize:failed"]);
    expect(await balance()).toBe(10_000n * RUPEE);
    expect(await row(s.id)).toMatchObject({ vcpu: 1, priceMonthlyCents: 72_900, periodPriceCents: 72_900 });
    const job = await prisma.vpsJob.findFirstOrThrow({ where: { kind: "instance.resize" } });
    expect(await refundFailedResize(job.id)).toBe(false);
    // Paid again when it is tried again.
    expect(await spent(() => resizeInstance(user.id, org.id, s.id, "big"))).toBeGreaterThan(51_900);
  });

  it("refunds a resize cut short by deleting the server, or by a worker that died", async () => {
    const s = await stopped();
    await resizeInstance(user.id, org.id, s.id, "big");
    await deleteInstance(user.id, org.id, s.id);
    await Promise.all([recoverStaleVpsJobs(), recoverStaleVpsJobs()]);
    expect(await balance()).toBe((10_000n - 729n) * RUPEE);
    expect(await ledger("REFUND")).toHaveLength(1);
  });
});
