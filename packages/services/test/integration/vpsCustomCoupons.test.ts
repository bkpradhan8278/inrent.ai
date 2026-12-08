import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryRateLimitStore,
  VPS_CUSTOM_DEFAULT_LIMITS,
  WINDOWS_CUSTOMER_SETTING,
} from "@inrent/core";
import { prisma } from "@inrent/db";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { adminCreateTestServer } from "../../src/vps/admin";
import { settleInstance, sweepVpsDiscounts } from "../../src/vps/billing";
import {
  createVpsCoupon,
  deactivateVpsCoupon,
  listVpsCouponRedemptions,
  listVpsCoupons,
  updateVpsCoupon,
  type VpsCouponInput,
} from "../../src/vps/coupons";
import {
  getVpsCustomPricingAdmin,
  invalidateVpsCustomPricingCache,
  setVpsCustomPricing,
} from "../../src/vps/customPricing";
import {
  createInstance,
  deleteInstance,
  nodeCapacity,
  orderCatalog,
  powerAction,
  type CreateInstanceInput,
} from "../../src/vps/instances";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";
import {
  customResizeOptions,
  previewVpsResizePrice,
  resizeInstance,
  resizeOptions,
} from "../../src/vps/manage";
import {
  activeDiscountTerms,
  COUPON_FAILED_CODES_PER_WINDOW,
  listPublicVpsOffers,
  previewVpsOrderPrice,
  setCouponGuessStore,
} from "../../src/vps/orderPrice";
import { orderDepositNano } from "../../src/vps/pricing";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";
import { invalidateWindowsSettingCache } from "../../src/vps/windows";

/** Emails go to a queue: record what was queued instead of reaching Redis. */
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

/**
 * Cloud VPS custom sizes (the owner's formula) and coupons/offers against a real database, on the
 * simulator driver: prices, placement, use limits under concurrency, the discount ending (billed
 * at the list price after it, never an hour twice), resize, and failed builds giving a coupon back.
 */
process.env.SIMULATOR_SPEED = "100000";

const RUPEE = 1_000_000_000n;
const HOUR = 3_600_000;
/** L and I that make the benchmark (2 vCPU / 4 GB / 50 GB) exactly ₹1,049. */
const L = 8_586;
const I = 90_000;
const SMALL_LIMITS = {
  diskReadIops: 1000,
  diskWriteIops: 500,
  diskReadMBps: 100,
  diskWriteMBps: 50,
  netRateMbps: 100,
};
const BIG_LIMITS = {
  diskReadIops: 2000,
  diskWriteIops: 1000,
  diskReadMBps: 200,
  diskWriteMBps: 100,
  netRateMbps: 200,
};

beforeEach(async () => {
  await resetDatabase();
  invalidateVpsCustomPricingCache();
  invalidateWindowsSettingCache();
  // Failed coupon codes are counted in memory, fresh for each test (Redis in production).
  setCouponGuessStore(new MemoryRateLimitStore());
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
      ramMb: 131072,
      diskGb: 4000,
    },
  });
  const ubuntu = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  const windows = await prisma.vpsImage.create({
    data: {
      slug: "windows-server-2022",
      name: "Windows Server 2022",
      family: "windows",
      version: "2022",
      minDiskGb: 40,
      minRamMb: 2048,
      defaultUser: "Administrator",
    },
  });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: ubuntu.id, templateRef: "9001" },
  });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: windows.id, templateRef: "9010", license: "LICENSED" },
  });
  const small = await prisma.vpsPlan.create({
    data: {
      slug: "small",
      name: "Small",
      vcpu: 1,
      ramMb: 1024,
      diskGb: 20,
      bandwidthGb: 1000,
      priceMonthlyCents: 73_000,
      sortOrder: 1,
      ...SMALL_LIMITS,
    },
  });
  const big = await prisma.vpsPlan.create({
    data: {
      slug: "big",
      name: "Big",
      vcpu: 2,
      ramMb: 2048,
      diskGb: 40,
      bandwidthGb: 2000,
      priceMonthlyCents: 146_000,
      windowsLicenseMonthlyCents: 73_000,
      sortOrder: 2,
      ...BIG_LIMITS,
    },
  });
  await prisma.vpsIpAddress.createMany({
    data: Array.from({ length: 12 }, (_, i) => ({
      regionId: region.id,
      address: `203.0.113.${10 + i}`,
      gateway: "203.0.113.1",
    })),
  });
  return { region, node, small, big };
}

async function customer(balanceNano = 10_000n * RUPEE) {
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano });
  // Room for several servers before a first payment (the new-account cap is 2).
  await prisma.organization.update({ where: { id: org.id }, data: { vpsServerLimit: 20 } });
  return { user, org };
}

async function setup() {
  const cat = await catalog();
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  await createOrg(admin.id, { balanceNano: 0n });
  const { user, org } = await customer();
  return { ...cat, admin, user, org };
}

const pricingInput = (enabled = true) => ({
  enabled,
  L,
  I,
  r: 0.03,
  A: 36,
  m: 0.01,
  N: 14,
  limits: { ...VPS_CUSTOM_DEFAULT_LIMITS },
});

const order = (o: Partial<CreateInstanceInput> = {}): CreateInstanceInput => ({
  name: "web-1",
  region: "in-test-1",
  image: "ubuntu-24-04",
  ...o,
});

const coupon = (adminId: string, input: Partial<VpsCouponInput> = {}) =>
  createVpsCoupon(adminId, {
    code: "SAVE20",
    name: "Save 20%",
    kind: "PERCENT",
    percentOff: 20,
    durationMonths: 3,
    ...input,
  });

const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id } });
const balanceOf = async (organizationId: string) =>
  (await prisma.creditBalance.findUniqueOrThrow({ where: { organizationId } })).balanceNano;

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

async function running(
  userId: string,
  organizationId: string,
  input: Partial<CreateInstanceInput>,
) {
  const { instance } = await createInstance(userId, organizationId, order(input));
  await drain();
  return row(instance.id);
}

async function stopped(
  userId: string,
  organizationId: string,
  input: Partial<CreateInstanceInput>,
) {
  const server = await running(userId, organizationId, input);
  await powerAction(userId, organizationId, server.id, "stop");
  await drain();
  return server;
}

describe("custom pricing settings", () => {
  it("cannot be turned on without L and I; changes are audited and refused to non-staff", async () => {
    const { admin, user } = await setup();
    const view = await getVpsCustomPricingAdmin(admin.id);
    expect(view).toMatchObject({
      enabled: false,
      L: null,
      I: null,
      r: 0.03,
      A: 36,
      m: 0.01,
      N: 14,
      benchmarkMonthlyCents: null,
    });
    await expect(setVpsCustomPricing(admin.id, { ...pricingInput(), L: null })).rejects.toThrow(
      /Enter L/,
    );
    await expect(setVpsCustomPricing(admin.id, { ...pricingInput(), N: 0 })).rejects.toThrow(/^N/);
    await expect(setVpsCustomPricing(user.id, pricingInput())).rejects.toThrow();

    const saved = await setVpsCustomPricing(admin.id, pricingInput());
    expect(saved.enabled).toBe(true);
    expect(saved.benchmarkMonthlyCents).toBe(104_900);
    expect(saved.examples.map((e) => e.monthlyCents)).toEqual([43_800, 104_900, 251_800]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "admin.vps_custom_pricing_updated" },
    });
    expect(audit.metadata).toMatchObject({
      from: { enabled: false, L: null },
      to: { enabled: true, L, I },
    });
  });
});

describe("custom servers", () => {
  it("are priced by the formula, take the profile plan's transfer and limits, and are placed like plans", async () => {
    const { admin, user, org, small, big, node } = await setup();
    // Not on sale yet: customers are refused; the catalog says so.
    await expect(
      createInstance(user.id, org.id, order({ custom: { vcpu: 2, ramGb: 4, diskGb: 50 } })),
    ).rejects.toThrow(/not on sale/);
    expect((await orderCatalog()).custom).toMatchObject({ enabled: false, fromMonthlyCents: null });

    await setVpsCustomPricing(admin.id, pricingInput());
    const cat = await orderCatalog();
    expect(cat.custom).toEqual({
      enabled: true,
      limits: VPS_CUSTOM_DEFAULT_LIMITS,
      fromMonthlyCents: 43_800,
    });
    expect(cat.regions[0]!.customAvailable).toBe(true);
    expect(JSON.stringify(cat)).not.toMatch(/"L"|"I"|8586|90000/); // the owner's costs stay private

    const configure = vi.spyOn(SimulatorDriver.prototype, "configureVm");
    const server = await running(user.id, org.id, { custom: { vcpu: 2, ramGb: 4, diskGb: 50 } });
    expect(server).toMatchObject({
      planId: null,
      limitsPlanId: small.id, // ₹1,049: the dearest plan not above it is Small (₹730)
      category: "SHARED",
      vcpu: 2,
      ramMb: 4096,
      diskGb: 50,
      bandwidthGb: 1000,
      priceMonthlyCents: 104_900,
      priceHourlyCents: null,
      listPriceMonthlyCents: 104_900,
      status: "RUNNING",
    });
    expect((configure.mock.calls[0] as unknown[])[1]).toMatchObject({ limits: SMALL_LIMITS });

    // ₹2,098 a month: Big's limits and transfer.
    const large = await running(user.id, org.id, {
      name: "web-2",
      custom: { vcpu: 4, ramGb: 8, diskGb: 100 },
    });
    expect(large).toMatchObject({
      limitsPlanId: big.id,
      bandwidthGb: 2000,
      priceMonthlyCents: 209_800,
    });
    // Capacity counts custom servers like any other.
    const cap = (await nodeCapacity()).find((n) => n.id === node.id)!;
    expect(cap.ramMb.used).toBe(4096 + 8192);

    // Sizes outside the limits, too small for Windows, and no room are refused.
    await expect(
      createInstance(
        user.id,
        org.id,
        order({ name: "x1", custom: { vcpu: 9, ramGb: 4, diskGb: 50 } }),
      ),
    ).rejects.toThrow(/1–8 vCPU/);
    await expect(
      createInstance(
        user.id,
        org.id,
        order({ name: "x2", custom: { vcpu: 2, ramGb: 4, diskGb: 52 } }),
      ),
    ).rejects.toThrow(/steps of 5/);
    await prisma.platformSetting.create({ data: { key: WINDOWS_CUSTOMER_SETTING, value: "true" } });
    invalidateWindowsSettingCache();
    await expect(
      createInstance(
        user.id,
        org.id,
        order({ name: "x3", custom: { vcpu: 2, ramGb: 4, diskGb: 50 }, plan: "small" }),
      ),
    ).rejects.toThrow(/either a plan or a custom size/);
    await expect(
      createInstance(
        user.id,
        org.id,
        order({
          name: "x4",
          image: "windows-server-2022",
          custom: { vcpu: 1, ramGb: 2, diskGb: 40 },
        }),
      ),
    ).rejects.toThrow(/start at 2 vCPU and 2 GB/);
    await prisma.vpsNode.update({ where: { id: node.id }, data: { ramMb: 16384 } });
    await expect(
      createInstance(
        user.id,
        org.id,
        order({ name: "x5", custom: { vcpu: 2, ramGb: 32, diskGb: 50 } }),
      ),
    ).rejects.toThrow(/no capacity/);
  });

  it("sells Windows on custom sizes from 2 vCPU / 2 GB, with the plans' licence add-on if they have one", async () => {
    const { admin, user, org } = await setup();
    await setVpsCustomPricing(admin.id, pricingInput());
    const custom = { vcpu: 2, ramGb: 2, diskGb: 40 };
    // Closed to customers: as if the image did not exist.
    await expect(
      createInstance(user.id, org.id, order({ name: "w0", image: "windows-server-2022", custom })),
    ).rejects.toThrow(/Unknown image/);
    await prisma.platformSetting.create({ data: { key: WINDOWS_CUSTOMER_SETTING, value: "true" } });
    invalidateWindowsSettingCache();
    const linux = await previewVpsOrderPrice(user.id, org.id, { custom, image: "ubuntu-24-04" });
    const start = (await orderCatalog()).images.find((i) => i.slug === "windows-server-2022")!.customMin;
    expect(start).toEqual({ ...custom, monthlyCents: linux.listMonthlyCents + 73_000 });
    const addon = await createInstance(user.id, org.id, order({ name: "w1", image: "windows-server-2022", custom }));
    expect(addon.instance.priceMonthlyCents).toBe(linux.listMonthlyCents + 73_000);
    await prisma.vpsPlan.updateMany({ data: { windowsLicenseMonthlyCents: null } });
    const included = await createInstance(user.id, org.id, order({ name: "w2", image: "windows-server-2022", custom }));
    expect(included.instance.priceMonthlyCents).toBe(linux.listMonthlyCents);
    expect(await customResizeOptions(org.id, included.instance.id)).toMatchObject({ min: custom, unavailable: null });
  });

  it("checks the image's minimums against a custom size", async () => {
    const { admin, user, org } = await setup();
    await setVpsCustomPricing(admin.id, pricingInput());
    await prisma.vpsImage.update({
      where: { slug: "ubuntu-24-04" },
      data: { minDiskGb: 30, minRamMb: 2048 },
    });
    await expect(
      createInstance(user.id, org.id, order({ custom: { vcpu: 1, ramGb: 4, diskGb: 25 } })),
    ).rejects.toThrow(/at least 30 GB of disk \(this size has 25 GB\)/);
    await expect(
      createInstance(user.id, org.id, order({ custom: { vcpu: 1, ramGb: 1, diskGb: 30 } })),
    ).rejects.toThrow(/at least 2 GB of memory/);
  });

  it("staff test servers may use custom sizes while they are off, any image, free, never with a coupon", async () => {
    const { admin, small } = await setup();
    const test = await adminCreateTestServer(admin.id, {
      name: "test-1",
      region: "in-test-1",
      image: "windows-server-2022",
      custom: { vcpu: 2, ramGb: 4, diskGb: 50 },
    });
    expect(await row(test.id)).toMatchObject({
      planId: null,
      limitsPlanId: small.id,
      priceMonthlyCents: 0,
      staffTest: true,
      couponId: null,
    });
    const membership = await prisma.membership.findFirstOrThrow({ where: { userId: admin.id } });
    await coupon(admin.id);
    await expect(
      createInstance(
        admin.id,
        membership.organizationId,
        order({ name: "test-2", plan: "small", coupon: "SAVE20" }),
        {},
        { staffTest: true },
      ),
    ).rejects.toThrow(/coupons do not apply/);
  });
});

describe("coupons", () => {
  it("applies a code to the plan price and records the redemption", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id);
    const before = Date.now();
    const server = await running(user.id, org.id, { plan: "small", coupon: " save20 " });
    expect(server).toMatchObject({
      priceMonthlyCents: 58_400, // ₹730 less 20%
      listPriceMonthlyCents: 73_000,
      discountPct: 20,
      discountCents: 14_600,
    });
    const ends = server.discountEndsAt!.getTime();
    expect(ends).toBeGreaterThan(before + 88 * 24 * HOUR); // three calendar months
    expect(ends).toBeLessThan(before + 93 * 24 * HOUR);
    const [red] = await listVpsCouponRedemptions(admin.id, server.couponId!);
    expect(red).toMatchObject({
      kind: "PERCENT",
      percentOff: 20,
      listMonthlyCents: 73_000,
      discountCents: 14_600,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "vps.created", targetId: server.id },
    });
    expect(audit.metadata).toMatchObject({
      coupon: "SAVE20",
      listPriceMonthlyCents: 73_000,
      priceMonthlyCents: 58_400,
    });
  });

  it("explains every reason a code cannot be used", async () => {
    const { admin, user, org } = await setup();
    const now = Date.now();
    await coupon(admin.id, { code: "LATER", startsAt: new Date(now + 24 * HOUR) });
    await coupon(admin.id, {
      code: "OLD",
      startsAt: new Date(now - 48 * HOUR),
      endsAt: new Date(now - 24 * HOUR),
    });
    await coupon(admin.id, { code: "BIGONLY", planSlugs: ["big"], allowCustom: false });
    await coupon(admin.id, { code: "OFF", active: false });
    await setVpsCustomPricing(admin.id, pricingInput());
    const attempt = (code: string, o: Partial<CreateInstanceInput> = { plan: "small" }) =>
      createInstance(user.id, org.id, order({ ...o, coupon: code }));
    await expect(attempt("NOPE")).rejects.toMatchObject({
      code: "coupon_not_found",
      message: expect.stringMatching(/There is no coupon "NOPE"/),
    });
    await expect(attempt("LATER")).rejects.toMatchObject({ code: "coupon_not_started" });
    await expect(attempt("OLD")).rejects.toMatchObject({
      code: "coupon_expired",
      message: expect.stringMatching(/expired on/),
    });
    await expect(attempt("OFF")).rejects.toMatchObject({ code: "coupon_inactive" });
    await expect(attempt("BIGONLY")).rejects.toThrow(/not valid for the Small plan/);
    await expect(attempt("BIGONLY", { custom: { vcpu: 2, ramGb: 4, diskGb: 50 } })).rejects.toThrow(
      /not valid for custom sizes/,
    );
    // Nothing was created by the refused orders.
    expect(await prisma.vpsInstance.count()).toBe(0);
    expect(
      (await running(user.id, org.id, { plan: "big", coupon: "BIGONLY" })).priceMonthlyCents,
    ).toBe(116_800);
  });

  it("holds the total and per-organization limits and the new-customers rule", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "TWICE", maxRedemptions: 2 });
    await coupon(admin.id, { code: "WELCOME", newCustomersOnly: true });
    await running(user.id, org.id, { plan: "small", coupon: "TWICE" });
    await expect(
      createInstance(user.id, org.id, order({ name: "web-2", plan: "small", coupon: "TWICE" })),
    ).rejects.toMatchObject({
      code: "coupon_already_used",
      message: "Your organization has already used coupon TWICE.",
    });
    // This organization already has a server: not a new customer.
    await expect(
      createInstance(user.id, org.id, order({ name: "web-2", plan: "small", coupon: "WELCOME" })),
    ).rejects.toMatchObject({ code: "coupon_new_customers_only" });
    const b = await customer();
    await running(b.user.id, b.org.id, { plan: "small", coupon: "TWICE" });
    const c = await customer();
    await expect(
      createInstance(c.user.id, c.org.id, order({ plan: "small", coupon: "TWICE" })),
    ).rejects.toMatchObject({ code: "coupon_used_up" });
    // A new customer gets the welcome coupon.
    expect(
      (await running(c.user.id, c.org.id, { plan: "small", coupon: "WELCOME" })).couponId,
    ).not.toBeNull();
  });

  it("lets only one of two racing orders take the last use", async () => {
    const { admin } = await setup();
    await coupon(admin.id, { code: "LAST1", maxRedemptions: 1 });
    const a = await customer();
    const b = await customer();
    const results = await Promise.allSettled([
      createInstance(a.user.id, a.org.id, order({ plan: "small", coupon: "LAST1" })),
      createInstance(b.user.id, b.org.id, order({ plan: "small", coupon: "LAST1" })),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "coupon_used_up" });
    expect(await prisma.vpsCouponRedemption.count()).toBe(1);
  });

  it("never discounts the Windows licence", async () => {
    const { admin, user, org } = await setup();
    await prisma.platformSetting.create({ data: { key: WINDOWS_CUSTOMER_SETTING, value: "true" } });
    invalidateWindowsSettingCache();
    await coupon(admin.id, { code: "HALF", percentOff: 50, durationMonths: null });
    const { instance } = await createInstance(
      user.id,
      org.id,
      order({ image: "windows-server-2022", plan: "big", coupon: "HALF" }),
    );
    expect(await row(instance.id)).toMatchObject({
      listPriceMonthlyCents: 146_000 + 73_000,
      priceMonthlyCents: 73_000 + 73_000, // half the plan, all of the licence
      discountCents: 73_000,
      discountEndsAt: null,
    });
  });
});

describe("offers", () => {
  it("apply the largest saving automatically; a code replaces them", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: null, autoApply: true, name: "Ten percent", percentOff: 10 });
    await coupon(admin.id, {
      code: null,
      autoApply: true,
      name: "₹200 off",
      kind: "FIXED",
      percentOff: null,
      amountOffCents: 20_000,
    });
    await coupon(admin.id, {
      code: null,
      autoApply: true,
      name: "Big deal",
      percentOff: 20,
      planSlugs: ["big"],
    });
    await coupon(admin.id, { code: "TINY", name: "Tiny", percentOff: 5 });
    await coupon(admin.id, {
      code: null,
      autoApply: true,
      name: "Gone",
      percentOff: 90,
      endsAt: new Date(Date.now() - HOUR),
      startsAt: new Date(Date.now() - 2 * HOUR),
    });

    // Small (₹730): ₹200 off beats 10% (₹73); the 90% offer has ended.
    const s = await running(user.id, org.id, { plan: "small" });
    expect(s).toMatchObject({
      priceMonthlyCents: 53_000,
      discountCents: 20_000,
      discountPct: null,
    });
    // Big (₹1,460): 20% (₹292) beats ₹200.
    const b = await running(user.id, org.id, { name: "web-2", plan: "big" });
    expect(b).toMatchObject({ priceMonthlyCents: 116_800, discountPct: 20 });
    // A typed code always wins, even when an offer would save more.
    const t = await running(user.id, org.id, { name: "web-3", plan: "big", coupon: "TINY" });
    expect(t).toMatchObject({ priceMonthlyCents: 138_700, discountPct: 5 });

    // Only open automatic offers are public, and never with a code.
    const offers = await listPublicVpsOffers();
    expect(offers.map((o) => o.name).sort()).toEqual(["Big deal", "Ten percent", "₹200 off"]);
    expect(JSON.stringify(offers)).not.toMatch(/TINY/);
  });

  it("previews the order price live, with the coupon problem separate", async () => {
    const { admin, user, org } = await setup();
    await setVpsCustomPricing(admin.id, pricingInput());
    await coupon(admin.id, {
      code: null,
      autoApply: true,
      name: "Launch",
      percentOff: 10,
      durationMonths: 1,
    });
    const p = await previewVpsOrderPrice(user.id, org.id, {
      custom: { vcpu: 2, ramGb: 4, diskGb: 50 },
      coupon: "WHAT",
      region: "in-test-1",
    });
    expect(p).toMatchObject({
      custom: true,
      listMonthlyCents: 104_900,
      monthlyCents: 94_410,
      couponErrorCode: "coupon_not_found",
      discount: { source: "offer", name: "Launch", savingMonthlyCents: 10_490, durationMonths: 1 },
      fitsRegion: true,
    });
    expect(p.discount!.endsAt).not.toBeNull();
    // The deposit is a day at the list price, not the discounted one.
    expect(BigInt(p.depositNano)).toBe(orderDepositNano(104_900));
    expect(BigInt(p.depositNano)).toBeGreaterThan(BigInt(p.hourlyNano) * 24n);
  });
});

describe("discount ending", () => {
  async function discounted() {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "MONTH", durationMonths: 1 });
    const server = await running(user.id, org.id, { plan: "small", coupon: "MONTH" });
    // ₹584 a month = ₹0.80 an hour while discounted; ₹730 = ₹1 an hour after.
    const now = new Date();
    const t0 = new Date(now.getTime() - 10 * HOUR);
    const endsAt = new Date(t0.getTime() + 4.5 * HOUR);
    await prisma.vpsInstance.update({
      where: { id: server.id },
      data: { billedThrough: t0, discountEndsAt: endsAt },
    });
    return { user, org, server, now, t0, endsAt };
  }

  it("charges the discounted price up to the end, then the list price, never an hour twice", async () => {
    const { org, server, now, t0 } = await discounted();
    const start = await balanceOf(org.id);
    expect(await sweepVpsDiscounts(now)).toEqual({ ended: 1 });
    // 4.5 discounted hours → 5 (the started hour in the customer's favour) at ₹0.80.
    expect(start - (await balanceOf(org.id))).toBe(4n * RUPEE);
    const after = await row(server.id);
    expect(after).toMatchObject({
      priceMonthlyCents: 73_000,
      discountPct: null,
      discountCents: null,
      discountEndsAt: null,
      couponId: expect.any(String),
    });
    expect(after.billedThrough.getTime()).toBe(t0.getTime() + 5 * HOUR);
    // The rest at the list price: 5 hours at ₹1.
    await settleInstance(server.id, { now });
    expect(start - (await balanceOf(org.id))).toBe(9n * RUPEE);
    // Again: nothing more.
    expect(await sweepVpsDiscounts(now)).toEqual({ ended: 0 });
    await settleInstance(server.id, { now });
    expect(start - (await balanceOf(org.id))).toBe(9n * RUPEE);
    expect(await prisma.notification.count({ where: { type: "vps.discount_ended" } })).toBe(1);
    expect(
      await prisma.auditLog.count({ where: { action: "vps.discount_ended", targetId: server.id } }),
    ).toBe(1);
  });

  it("is ended by an ordinary charge too, with the same total, and two sweeps at once end it once", async () => {
    const { org, server, now } = await discounted();
    const start = await balanceOf(org.id);
    await Promise.all([settleInstance(server.id, { now }), sweepVpsDiscounts(now)]);
    await settleInstance(server.id, { now });
    expect(start - (await balanceOf(org.id))).toBe(9n * RUPEE);
    expect((await row(server.id)).priceMonthlyCents).toBe(73_000);
    expect(await prisma.notification.count({ where: { type: "vps.discount_ended" } })).toBe(1);
  });
});

describe("resize with discounts and custom sizes", () => {
  it("re-applies a percentage to the new plan, and moves to a custom size with its profile plan's limits", async () => {
    const { admin, user, org, big } = await setup();
    await coupon(admin.id, { code: "FOREVER", durationMonths: null });
    const server = await stopped(user.id, org.id, { plan: "small", coupon: "FOREVER" });
    expect((await resizeOptions(org.id, server.id)).find((o) => o.slug === "big")).toMatchObject({
      listMonthlyCents: 146_000,
      priceMonthlyCents: 116_800,
      discountCents: 29_200,
    });
    await resizeInstance(user.id, org.id, server.id, "big");
    await drain();
    expect(await row(server.id)).toMatchObject({
      planId: big.id,
      priceMonthlyCents: 116_800,
      listPriceMonthlyCents: 146_000,
      discountCents: 29_200,
      discountPct: 20,
    });

    await setVpsCustomPricing(admin.id, pricingInput());
    expect(await customResizeOptions(org.id, server.id)).toMatchObject({
      min: { vcpu: 1, ramGb: 1, diskGb: 40 },
      unavailable: null,
    });
    await expect(
      resizeInstance(user.id, org.id, server.id, { custom: { vcpu: 2, ramGb: 4, diskGb: 35 } }),
    ).rejects.toThrow(/cannot shrink: choose at least 40 GB/);
    const preview = await previewVpsResizePrice(org.id, server.id, {
      custom: { vcpu: 4, ramGb: 8, diskGb: 100 },
    });
    expect(preview).toMatchObject({
      custom: true,
      listMonthlyCents: 209_800,
      priceMonthlyCents: 167_840,
      fits: true,
    });
    const resize = vi.spyOn(SimulatorDriver.prototype, "resizeVm");
    await resizeInstance(user.id, org.id, server.id, {
      custom: { vcpu: 4, ramGb: 8, diskGb: 100 },
    });
    await drain();
    expect(resize).toHaveBeenLastCalledWith(
      expect.any(String),
      { vcpu: 4, ramMb: 8192, diskGb: 100 },
      BIG_LIMITS,
    );
    expect(await row(server.id)).toMatchObject({
      planId: null,
      limitsPlanId: big.id,
      bandwidthGb: 2000,
      listPriceMonthlyCents: 209_800,
      priceMonthlyCents: 167_840,
      discountCents: 41_960,
    });
  });

  it("keeps a fixed amount up to the new price, and bills the list price once the discount has ended", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, {
      code: null,
      autoApply: true,
      name: "₹200 off",
      kind: "FIXED",
      percentOff: null,
      amountOffCents: 20_000,
      durationMonths: 2,
      perOrgLimit: 5,
    });
    const server = await stopped(user.id, org.id, { plan: "small" });
    expect(server.priceMonthlyCents).toBe(53_000);
    await resizeInstance(user.id, org.id, server.id, "big");
    await drain();
    expect(await row(server.id)).toMatchObject({
      priceMonthlyCents: 126_000,
      discountCents: 20_000,
    });

    // The discount ends while a resize waits for the worker: the new price is the list price.
    const other = await stopped(user.id, org.id, { name: "web-2", plan: "small" });
    await resizeInstance(user.id, org.id, other.id, "big");
    await prisma.vpsInstance.update({
      where: { id: other.id },
      data: { discountEndsAt: new Date(Date.now() - 1000) },
    });
    await drain();
    expect(await row(other.id)).toMatchObject({
      priceMonthlyCents: 146_000,
      listPriceMonthlyCents: 146_000,
      discountCents: null,
      discountEndsAt: null,
    });
  });

  it("rolls a failed custom-to-custom resize back (no plan on either side)", async () => {
    const { admin, user, org, small } = await setup();
    await setVpsCustomPricing(admin.id, pricingInput());
    const server = await stopped(user.id, org.id, { custom: { vcpu: 1, ramGb: 1, diskGb: 25 } });
    expect(server).toMatchObject({ priceMonthlyCents: 43_800, limitsPlanId: small.id });
    const resize = vi
      .spyOn(SimulatorDriver.prototype, "resizeVm")
      .mockRejectedValueOnce(new DriverError("disk is locked", false));
    await resizeInstance(user.id, org.id, server.id, { custom: { vcpu: 2, ramGb: 2, diskGb: 30 } });
    expect(await drain()).toEqual(["instance.resize:failed"]);
    // The old size goes back with its profile plan's limits.
    expect(resize).toHaveBeenLastCalledWith(
      expect.any(String),
      { vcpu: 1, ramMb: 1024, diskGb: 25 },
      SMALL_LIMITS,
    );
    expect(await row(server.id)).toMatchObject({
      vcpu: 1,
      ramMb: 1024,
      diskGb: 25,
      priceMonthlyCents: 43_800,
      planId: null,
      lastError: expect.stringMatching(/failed, so the server keeps its previous size and price/),
    });
  });

  it("a 100% discount does not lock a customer out of resizing", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "FREE", percentOff: 100 });
    const server = await stopped(user.id, org.id, { plan: "small", coupon: "FREE" });
    expect(server.priceMonthlyCents).toBe(0);
    expect((await resizeOptions(org.id, server.id)).map((o) => o.slug)).toEqual(["big"]);
  });
});

describe("failed builds", () => {
  it("give the coupon back: it counts against no limit and the organization stays a new customer", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "ONCE", maxRedemptions: 1, newCustomersOnly: true });
    const clone = vi
      .spyOn(SimulatorDriver.prototype, "cloneVm")
      .mockRejectedValueOnce(new DriverError("template missing", false));
    const { instance } = await createInstance(
      user.id,
      org.id,
      order({ plan: "small", coupon: "ONCE" }),
    );
    expect(await drain()).toEqual(["instance.provision:failed"]);
    clone.mockRestore();
    expect(await row(instance.id)).toMatchObject({
      status: "ERROR",
      couponId: null,
      discountCents: null,
      priceMonthlyCents: 73_000,
    });
    expect(await prisma.vpsCouponRedemption.count()).toBe(0);
    // The same organization may use it again (still new, and the use was given back).
    const again = await running(user.id, org.id, { name: "web-2", plan: "small", coupon: "ONCE" });
    expect(again.priceMonthlyCents).toBe(58_400);
  });
});

describe("coupon administration", () => {
  it("fixes the discount terms once used, audits changes, and deactivates", async () => {
    const { admin, user, org } = await setup();
    const c = await coupon(admin.id, { code: "EDIT" });
    // Before any use everything may change.
    expect((await updateVpsCoupon(admin.id, c.id, { percentOff: 25 })).percentOff).toBe(25);
    await expect(updateVpsCoupon(user.id, c.id, { name: "Hack" })).rejects.toThrow();
    await expect(
      createVpsCoupon(admin.id, { code: "edit", name: "Dup", kind: "PERCENT", percentOff: 5 }),
    ).rejects.toThrow(/already exists/);
    await running(user.id, org.id, { plan: "small", coupon: "EDIT" });

    await expect(updateVpsCoupon(admin.id, c.id, { percentOff: 30 })).rejects.toThrow(
      /terms and code are fixed/,
    );
    await expect(updateVpsCoupon(admin.id, c.id, { durationMonths: 6 })).rejects.toThrow(/fixed/);
    await expect(updateVpsCoupon(admin.id, c.id, { code: "EDIT2" })).rejects.toThrow(/fixed/);
    const edited = await updateVpsCoupon(admin.id, c.id, {
      name: "Edited",
      maxRedemptions: 50,
      planSlugs: ["small"],
    });
    expect(edited).toMatchObject({
      name: "Edited",
      maxRedemptions: 50,
      redemptions: 1,
      termsLocked: true,
      percentOff: 25,
    });
    await expect(updateVpsCoupon(admin.id, c.id, { planSlugs: ["nope"] })).rejects.toThrow(
      /Unknown plan/,
    );
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "vps.coupon_updated", targetId: c.id },
      orderBy: { createdAt: "desc" },
    });
    expect(audit.metadata).toMatchObject({
      from: { name: "Save 20%", maxRedemptions: null },
      to: { name: "Edited", maxRedemptions: 50 },
    });

    expect((await deactivateVpsCoupon(admin.id, c.id)).status).toBe("inactive");
    await expect(
      createInstance(user.id, org.id, order({ name: "web-2", plan: "small", coupon: "EDIT" })),
    ).rejects.toMatchObject({ code: "coupon_inactive" });
    expect((await listVpsCoupons(admin.id)).map((x) => [x.code, x.redemptions])).toEqual([
      ["EDIT", 1],
    ]);
    expect(
      await prisma.auditLog.count({
        where: { action: { in: ["vps.coupon_created", "vps.coupon_deactivated"] } },
      }),
    ).toBe(2);
  });
});

describe("coupon abuse", () => {
  it("never lets a discount lower the deposit: an empty wallet cannot order a free server", async () => {
    const { admin } = await setup();
    await coupon(admin.id, { code: "FREE", percentOff: 100 });
    const empty = await customer(0n);
    await expect(
      createInstance(empty.user.id, empty.org.id, order({ plan: "small", coupon: "FREE" })),
    ).rejects.toMatchObject({ code: "insufficient_credits" });
    const p = await previewVpsOrderPrice(empty.user.id, empty.org.id, {
      plan: "small",
      coupon: "FREE",
    });
    expect(p).toMatchObject({ monthlyCents: 0, listMonthlyCents: 73_000 });
    expect(BigInt(p.depositNano)).toBe(orderDepositNano(73_000));
    expect(await prisma.vpsInstance.count()).toBe(0);
  });

  it("applies new-customers-only and the per-organization limit to the person too", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "WELCOME", newCustomersOnly: true });
    await coupon(admin.id, { code: "ONEEACH", perOrgLimit: 1 });
    await running(user.id, org.id, { plan: "small", coupon: "ONEEACH" });
    // The same person in a brand-new organization is neither new nor gets a fresh allowance.
    const { org: second } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
    await expect(
      createInstance(user.id, second.id, order({ plan: "small", coupon: "WELCOME" })),
    ).rejects.toMatchObject({ code: "coupon_new_customers_only" });
    await expect(
      createInstance(user.id, second.id, order({ plan: "small", coupon: "ONEEACH" })),
    ).rejects.toMatchObject({
      code: "coupon_already_used",
      message: "You have already used coupon ONEEACH.",
    });
    // Someone new joining that organization is not a new customer either: a member had servers.
    const other = await createUser();
    await prisma.membership.create({
      data: { organizationId: org.id, userId: other.id, role: "OWNER" },
    });
    const { org: third } = await createOrg(other.id, { balanceNano: 10_000n * RUPEE });
    await expect(
      createInstance(other.id, third.id, order({ plan: "small", coupon: "WELCOME" })),
    ).rejects.toMatchObject({ code: "coupon_new_customers_only" });
    // A genuinely new person still gets both.
    const fresh = await customer();
    const s = await running(fresh.user.id, fresh.org.id, { plan: "small", coupon: "WELCOME" });
    expect(s.couponId).not.toBeNull();
    expect(await prisma.vpsCouponRedemption.count({ where: { userId: fresh.user.id } })).toBe(1);
  });

  it("limits how many different failing codes can be tried, without counting repeats", async () => {
    const { user, org } = await setup();
    const quote = (code: string) =>
      previewVpsOrderPrice(user.id, org.id, { plan: "small", coupon: code });
    for (let i = 0; i < COUPON_FAILED_CODES_PER_WINDOW; i++)
      expect((await quote(`GUESS${i}`)).couponErrorCode).toBe("coupon_not_found");
    // The same code again gives the same answer and costs nothing.
    expect((await quote("GUESS0")).couponErrorCode).toBe("coupon_not_found");
    // A new code is refused without being looked up, also when ordering.
    expect(await quote("GUESSNEW")).toMatchObject({
      couponErrorCode: "coupon_rate_limited",
      monthlyCents: 73_000,
    });
    await expect(
      createInstance(user.id, org.id, order({ plan: "small", coupon: "ANOTHER" })),
    ).rejects.toMatchObject({ code: "coupon_rate_limited" });
    // Text that is not a code is not looked up nor repeated back.
    const other = await customer();
    const bad = await previewVpsOrderPrice(other.user.id, other.org.id, {
      plan: "small",
      coupon: "<script>".repeat(50),
    });
    expect(bad.couponErrorCode).toBe("coupon_not_found");
    expect(bad.couponError).not.toMatch(/script/);
  });

  it("previews a hidden Windows image exactly like one that does not exist", async () => {
    const { user, org } = await setup();
    // Windows is not open to customers.
    await expect(
      previewVpsOrderPrice(user.id, org.id, { plan: "big", image: "windows-server-2022" }),
    ).rejects.toThrow('Unknown image "windows-server-2022".');
    await expect(
      previewVpsOrderPrice(user.id, org.id, { plan: "big", image: "no-such-image" }),
    ).rejects.toThrow('Unknown image "no-such-image".');
  });
});

describe("custom sizes need a shared plan on sale", () => {
  it("are not offered anywhere while no shared plan is priced", async () => {
    const { admin, user, org } = await setup();
    await setVpsCustomPricing(admin.id, pricingInput());
    const server = await stopped(user.id, org.id, { plan: "small" });
    await prisma.vpsPlan.updateMany({ data: { priceMonthlyCents: null } });
    const cat = await orderCatalog();
    expect(cat.custom).toMatchObject({ enabled: false, fromMonthlyCents: null });
    expect(cat.regions[0]!.customAvailable).toBe(false);
    expect(await customResizeOptions(org.id, server.id)).toMatchObject({
      unavailable: "Custom sizes cannot be ordered right now.",
    });
  });
});

describe("deleting a server before it was built", () => {
  it("gives the coupon back, like a failed build", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "ONCE", maxRedemptions: 1, newCustomersOnly: true });
    const { instance } = await createInstance(
      user.id,
      org.id,
      order({ plan: "small", coupon: "ONCE" }),
    );
    expect(await prisma.vpsCouponRedemption.count()).toBe(1);
    await deleteInstance(user.id, org.id, instance.id);
    expect(await prisma.vpsCouponRedemption.count()).toBe(0);
    expect(await row(instance.id)).toMatchObject({
      status: "DELETING",
      couponId: null,
      discountCents: null,
      priceMonthlyCents: 73_000,
    });
    // Still a new customer, and the only use is free again.
    const again = await running(user.id, org.id, { name: "web-2", plan: "small", coupon: "ONCE" });
    expect(again.priceMonthlyCents).toBe(58_400);
  });

  it("keeps the redemption of a server that was built and billed", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "ONCE", maxRedemptions: 1 });
    const server = await running(user.id, org.id, { plan: "small", coupon: "ONCE" });
    await deleteInstance(user.id, org.id, server.id);
    expect(await prisma.vpsCouponRedemption.count()).toBe(1);
  });
});

describe("resize and the coupon's plans", () => {
  it("ends a discount whose coupon is not valid for the new plan or for custom sizes", async () => {
    const { admin, user, org, big } = await setup();
    await coupon(admin.id, {
      code: "SMALLONLY",
      percentOff: 50,
      durationMonths: null,
      planSlugs: ["small"],
      allowCustom: false,
    });
    await setVpsCustomPricing(admin.id, pricingInput());
    const server = await stopped(user.id, org.id, { plan: "small", coupon: "SMALLONLY" });
    expect(server.priceMonthlyCents).toBe(36_500);
    expect((await resizeOptions(org.id, server.id)).find((o) => o.slug === "big")).toMatchObject({
      listMonthlyCents: 146_000,
      priceMonthlyCents: 146_000,
      discountCents: 0,
      discountLost: true,
    });
    expect(
      await previewVpsResizePrice(org.id, server.id, { custom: { vcpu: 2, ramGb: 4, diskGb: 50 } }),
    ).toMatchObject({ priceMonthlyCents: 104_900, discountCents: 0, discountLost: true });

    await resizeInstance(user.id, org.id, server.id, "big");
    await drain();
    expect(await row(server.id)).toMatchObject({
      planId: big.id,
      priceMonthlyCents: 146_000,
      listPriceMonthlyCents: 146_000,
      discountPct: null,
      discountCents: null,
      discountEndsAt: null,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: "vps.discount_ended", targetId: server.id },
    });
    expect(audit.metadata).toMatchObject({ reason: "resize_not_eligible", to: { plan: "big" } });
  });

  it("keeps a discount whose end has passed but that billing has not ended yet (the resize worker)", async () => {
    const { admin, user, org } = await setup();
    await coupon(admin.id, { code: "MONTH", durationMonths: 1 });
    const server = await running(user.id, org.id, { plan: "small", coupon: "MONTH" });
    const ended = await prisma.vpsInstance.update({
      where: { id: server.id },
      data: { discountEndsAt: new Date(Date.now() - 1000) },
    });
    // The console's preview: the discount is over.
    expect(await activeDiscountTerms(prisma, ended, { planSlug: "big" })).toBeNull();
    // The worker, applying a resize: the hours up to the end are still discounted, so the
    // discounted price stays until endVpsDiscount has charged them.
    expect(await activeDiscountTerms(prisma, ended, { planSlug: "big" }, null)).toEqual({
      kind: "PERCENT",
      percentOff: 20,
    });
  });
});
