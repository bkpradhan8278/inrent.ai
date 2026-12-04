import { describe, expect, it } from "vitest";
import {
  customBenchmarkRupees,
  customDiskAtLeast,
  customLimitsProblem,
  customPriceCents,
  customPricingProblem,
  customPricingReady,
  customSizeFactor,
  customSpecProblem,
  parseCustomPricing,
  VPS_CUSTOM_BENCHMARK,
  VPS_CUSTOM_DEFAULT_LIMITS,
  VPS_CUSTOM_PRICING_DEFAULTS,
  type VpsCustomPricing,
} from "../src/vpsCustomPricing";

/** L and I chosen so the benchmark is exactly ₹1,049: (L + I/36 + I·0.04) / 14. */
const owner: VpsCustomPricing = {
  ...VPS_CUSTOM_PRICING_DEFAULTS,
  enabled: true,
  // I/36 + 0.04·I = 2,500 + 3,600 = 6,100 for I = 90,000; L = 14,686 − 6,100 = 8,586.
  L: 8_586,
  I: 90_000,
};

describe("custom server formula", () => {
  it("the size factor is 1 at the benchmark size", () => {
    expect(customSizeFactor(VPS_CUSTOM_BENCHMARK)).toBe(1);
    expect(customSizeFactor({ vcpu: 4, ramGb: 8, diskGb: 100 })).toBe(2);
  });

  it("prices the benchmark at the first bracket, rounded up to a whole rupee", () => {
    expect(customBenchmarkRupees(owner)).toBeCloseTo(1049, 6);
    expect(customPriceCents(owner, VPS_CUSTOM_BENCHMARK)).toBe(104_900);
    // Double the size, double the price.
    expect(customPriceCents(owner, { vcpu: 4, ramGb: 8, diskGb: 100 })).toBe(209_800);
  });

  it("rounds a fraction of a rupee up, but not floating-point noise", () => {
    // 1 vCPU / 1 GB / 25 GB: (0.5 + 0.25 + 0.5) / 3 = 0.41666… → ₹437.08… → ₹438.
    expect(customPriceCents(owner, { vcpu: 1, ramGb: 1, diskGb: 25 })).toBe(43_800);
    // 0.1 + 0.2 style noise: a benchmark of exactly ₹1,000 stays ₹1,000.
    const thousand = { ...owner, L: 14_000 - 6_100 + 0.1 + 0.2 - 0.3 };
    expect(customPriceCents(thousand, VPS_CUSTOM_BENCHMARK)).toBe(100_000);
  });

  it("uses every parameter", () => {
    const base = customPriceCents(owner, VPS_CUSTOM_BENCHMARK);
    expect(customPriceCents({ ...owner, r: 0.05 }, VPS_CUSTOM_BENCHMARK)).toBeGreaterThan(base);
    expect(customPriceCents({ ...owner, m: 0.02 }, VPS_CUSTOM_BENCHMARK)).toBeGreaterThan(base);
    expect(customPriceCents({ ...owner, A: 60 }, VPS_CUSTOM_BENCHMARK)).toBeLessThan(base);
    expect(customPriceCents({ ...owner, N: 20 }, VPS_CUSTOM_BENCHMARK)).toBeLessThan(base);
    expect(customPriceCents({ ...owner, L: 0, I: 0 }, VPS_CUSTOM_BENCHMARK)).toBe(0);
  });

  it("cannot price anything before L and I are entered", () => {
    expect(customPricingReady(VPS_CUSTOM_PRICING_DEFAULTS)).toBe(false);
    expect(customBenchmarkRupees(VPS_CUSTOM_PRICING_DEFAULTS)).toBeNull();
    expect(() => customPriceCents(VPS_CUSTOM_PRICING_DEFAULTS, VPS_CUSTOM_BENCHMARK)).toThrow(
      /L and I/,
    );
  });
});

describe("custom pricing settings", () => {
  it("defaults: off, L and I empty, owner defaults for the rest", () => {
    expect(parseCustomPricing(undefined)).toEqual(VPS_CUSTOM_PRICING_DEFAULTS);
    expect(VPS_CUSTOM_PRICING_DEFAULTS).toMatchObject({
      enabled: false,
      L: null,
      I: null,
      r: 0.03,
      A: 36,
      m: 0.01,
      N: 14,
    });
    expect(VPS_CUSTOM_DEFAULT_LIMITS).toEqual({
      vcpuMin: 1,
      vcpuMax: 8,
      ramGbMin: 1,
      ramGbMax: 32,
      diskGbMin: 25,
      diskGbMax: 400,
      diskGbStep: 5,
    });
  });

  it("reads a stored setting and falls back field by field", () => {
    expect(parseCustomPricing(JSON.stringify(owner))).toEqual(owner);
    for (const bad of ["", "not json", "[]", "null", "42"])
      expect(parseCustomPricing(bad)).toEqual(VPS_CUSTOM_PRICING_DEFAULTS);
    const mixed = parseCustomPricing(
      JSON.stringify({ ...owner, r: 7, A: 0, limits: { vcpuMin: 9, vcpuMax: 2 } }),
    );
    expect(mixed.r).toBe(0.03);
    expect(mixed.A).toBe(36);
    expect(mixed.L).toBe(owner.L);
    expect(mixed.limits).toEqual(VPS_CUSTOM_DEFAULT_LIMITS);
  });

  it("is never enabled without L and I, whatever is stored", () => {
    expect(parseCustomPricing(JSON.stringify({ ...owner, I: null })).enabled).toBe(false);
    expect(parseCustomPricing(JSON.stringify({ ...owner, L: -5 })).enabled).toBe(false);
    expect(parseCustomPricing(JSON.stringify({ ...owner, enabled: "true" })).enabled).toBe(false);
  });

  it("validates what staff save", () => {
    expect(customPricingProblem(owner)).toBeNull();
    expect(customPricingProblem({ ...owner, L: null })).toMatch(/Enter L/);
    expect(customPricingProblem({ ...owner, enabled: false, L: null, I: null })).toBeNull();
    expect(customPricingProblem({ ...owner, L: 0, I: 0 })).toMatch(/₹0/);
    expect(customPricingProblem({ ...owner, enabled: false, L: 0, I: 0 })).toBeNull();
    expect(customPricingProblem({ ...owner, L: -1 })).toMatch(/^L/);
    expect(customPricingProblem({ ...owner, I: Number.NaN })).toMatch(/^I/);
    expect(customPricingProblem({ ...owner, r: 1.5 })).toMatch(/^r/);
    expect(customPricingProblem({ ...owner, m: -0.1 })).toMatch(/^m/);
    expect(customPricingProblem({ ...owner, A: 0.5 })).toMatch(/^A/);
    expect(customPricingProblem({ ...owner, N: 0 })).toMatch(/^N/);
    expect(customPricingProblem({ ...owner, N: Number.POSITIVE_INFINITY })).toMatch(/^N/);
    expect(customLimitsProblem({ ...VPS_CUSTOM_DEFAULT_LIMITS, ramGbMin: 64 })).toMatch(/memory/);
    expect(customLimitsProblem({ ...VPS_CUSTOM_DEFAULT_LIMITS, diskGbStep: 0 })).toMatch(/step/);
    expect(customLimitsProblem({ ...VPS_CUSTOM_DEFAULT_LIMITS, vcpuMax: 2.5 })).toMatch(/vCPU/);
  });
});

describe("custom sizes", () => {
  const l = VPS_CUSTOM_DEFAULT_LIMITS;
  it("accepts whole sizes inside the limits, disk on the step grid", () => {
    expect(customSpecProblem({ vcpu: 1, ramGb: 1, diskGb: 25 }, l)).toBeNull();
    expect(customSpecProblem({ vcpu: 8, ramGb: 32, diskGb: 400 }, l)).toBeNull();
    expect(customSpecProblem({ vcpu: 0, ramGb: 1, diskGb: 25 }, l)).toMatch(/vCPU/);
    expect(customSpecProblem({ vcpu: 9, ramGb: 1, diskGb: 25 }, l)).toMatch(/vCPU/);
    expect(customSpecProblem({ vcpu: 1.5, ramGb: 1, diskGb: 25 }, l)).toMatch(/vCPU/);
    expect(customSpecProblem({ vcpu: 1, ramGb: 33, diskGb: 25 }, l)).toMatch(/memory/);
    expect(customSpecProblem({ vcpu: 1, ramGb: 1, diskGb: 20 }, l)).toMatch(/SSD/);
    expect(customSpecProblem({ vcpu: 1, ramGb: 1, diskGb: 27 }, l)).toMatch(/steps of 5/);
  });

  it("finds the smallest allowed disk at least as big as the current one", () => {
    expect(customDiskAtLeast(20, l)).toBe(25);
    expect(customDiskAtLeast(40, l)).toBe(40);
    expect(customDiskAtLeast(42, l)).toBe(45);
    expect(customDiskAtLeast(400, l)).toBe(400);
    expect(customDiskAtLeast(401, l)).toBeNull();
  });
});
