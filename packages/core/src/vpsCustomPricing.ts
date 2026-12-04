/**
 * Cloud VPS custom servers: the customer picks vCPU, memory and SSD, and the price comes from the
 * owner's formula (monthly, in rupees):
 *
 *   P = [ (L + I/A + I·(m + r)) / N ] × [ (C/2 + R/4 + S/50) / 3 ]
 *
 *   C = vCPU count, R = memory in GB, S = SSD in GB.
 *   L = monthly fixed cost of the machine (colocation, power, bandwidth) in ₹
 *   I = what the machine cost (investment) in ₹, A = months it is written off over (default 36)
 *   m = monthly maintenance share of I (default 0.01), r = monthly target return on I (default 0.03)
 *   N = benchmark servers one machine is sold as (default 14)
 *
 * The second bracket is 1 for the benchmark size (2 vCPU / 4 GB / 50 GB), so the first bracket is
 * "the benchmark price". The price is rounded UP to a whole rupee. The fixed plans are this formula
 * rounded by hand.
 *
 * Stored as JSON in the platform setting "vps.custom_pricing". L and I have no default: custom
 * servers cannot be ordered until the owner has entered them. The parameters reveal the owner's
 * costs, so only prices (never the parameters) are shown to customers.
 */

export const VPS_CUSTOM_PRICING_SETTING = "vps.custom_pricing";

export interface VpsCustomPricingParams {
  /** Monthly fixed cost in ₹. Null until the owner enters it. */
  L: number | null;
  /** Investment (hardware cost) in ₹. Null until the owner enters it. */
  I: number | null;
  /** Monthly target return on I (0.03 = 3%). */
  r: number;
  /** Months the investment is written off over. */
  A: number;
  /** Monthly maintenance as a share of I (0.01 = 1%). */
  m: number;
  /** Benchmark servers per machine. */
  N: number;
}

/** The sizes a customer may choose (whole numbers; disk in steps of diskGbStep from diskGbMin). */
export interface VpsCustomLimits {
  vcpuMin: number;
  vcpuMax: number;
  ramGbMin: number;
  ramGbMax: number;
  diskGbMin: number;
  diskGbMax: number;
  diskGbStep: number;
}

export interface VpsCustomPricing extends VpsCustomPricingParams {
  /** Customers may order (and resize to) custom sizes. Never true while L or I is missing. */
  enabled: boolean;
  limits: VpsCustomLimits;
}

export interface VpsCustomSpec {
  vcpu: number;
  ramGb: number;
  diskGb: number;
}

export const VPS_CUSTOM_DEFAULT_LIMITS: VpsCustomLimits = {
  vcpuMin: 1,
  vcpuMax: 8,
  ramGbMin: 1,
  ramGbMax: 32,
  diskGbMin: 25,
  diskGbMax: 400,
  diskGbStep: 5,
};

export const VPS_CUSTOM_PRICING_DEFAULTS: VpsCustomPricing = {
  enabled: false,
  L: null,
  I: null,
  r: 0.03,
  A: 36,
  m: 0.01,
  N: 14,
  limits: { ...VPS_CUSTOM_DEFAULT_LIMITS },
};

/** The size the first bracket is the price of. */
export const VPS_CUSTOM_BENCHMARK: VpsCustomSpec = { vcpu: 2, ramGb: 4, diskGb: 50 };

/** What staff may set the limits to. */
export const VPS_CUSTOM_LIMIT_BOUNDS: Record<
  keyof VpsCustomLimits,
  { label: string; min: number; max: number }
> = {
  vcpuMin: { label: "Smallest vCPU", min: 1, max: 64 },
  vcpuMax: { label: "Largest vCPU", min: 1, max: 64 },
  ramGbMin: { label: "Smallest memory (GB)", min: 1, max: 512 },
  ramGbMax: { label: "Largest memory (GB)", min: 1, max: 512 },
  diskGbMin: { label: "Smallest SSD (GB)", min: 10, max: 10_000 },
  diskGbMax: { label: "Largest SSD (GB)", min: 10, max: 10_000 },
  diskGbStep: { label: "SSD step (GB)", min: 1, max: 100 },
};

const LIMIT_KEYS = Object.keys(VPS_CUSTOM_DEFAULT_LIMITS) as Array<keyof VpsCustomLimits>;

/** Largest L or I accepted (₹100 crore): anything above is a typo. */
const MAX_RUPEES = 1_000_000_000;

/** The first problem with the parameters, or null. L and I may be null (not entered yet). */
export function customPricingParamsProblem(p: VpsCustomPricingParams): string | null {
  const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  for (const [key, label] of [
    ["L", "L (monthly fixed cost)"],
    ["I", "I (investment)"],
  ] as const) {
    const v = p[key];
    if (v === null) continue;
    if (!finite(v) || v < 0 || v > MAX_RUPEES)
      return `${label}: enter an amount in rupees from 0 to ${MAX_RUPEES.toLocaleString("en-IN")}.`;
  }
  if (!finite(p.r) || p.r < 0 || p.r > 1)
    return "r (target return): enter a share from 0 to 1 (0.03 = 3%).";
  if (!finite(p.m) || p.m < 0 || p.m > 1)
    return "m (maintenance): enter a share from 0 to 1 (0.01 = 1%).";
  if (!finite(p.A) || p.A < 1 || p.A > 600)
    return "A (months written off over): enter a number from 1 to 600.";
  if (!finite(p.N) || p.N <= 0 || p.N > 10_000)
    return "N (servers per machine): enter a number above 0.";
  return null;
}

/** The first problem with a set of size limits, or null. */
export function customLimitsProblem(l: VpsCustomLimits): string | null {
  for (const key of LIMIT_KEYS) {
    const v = l[key];
    const b = VPS_CUSTOM_LIMIT_BOUNDS[key];
    if (!Number.isInteger(v) || v < b.min || v > b.max)
      return `${b.label}: enter a whole number from ${b.min} to ${b.max.toLocaleString("en-IN")}.`;
  }
  if (l.vcpuMin > l.vcpuMax) return "The smallest vCPU count is more than the largest.";
  if (l.ramGbMin > l.ramGbMax) return "The smallest memory is more than the largest.";
  if (l.diskGbMin > l.diskGbMax) return "The smallest SSD is more than the largest.";
  return null;
}

/** The first problem with a whole custom pricing setting (as staff would save it), or null. */
export function customPricingProblem(p: VpsCustomPricing): string | null {
  const params = customPricingParamsProblem(p);
  if (params) return params;
  const limits = customLimitsProblem(p.limits);
  if (limits) return limits;
  if (p.enabled && (p.L === null || p.I === null))
    return "Enter L (monthly fixed cost) and I (investment) before turning custom servers on.";
  // L = I = 0 would give servers away.
  if (p.enabled && (customBenchmarkRupees(p) ?? 0) <= 0)
    return "With these L and I every custom size would cost ₹0: enter the real costs before turning custom servers on.";
  return null;
}

/** Whether the formula can price anything (L and I entered). */
export function customPricingReady(
  p: VpsCustomPricingParams,
): p is VpsCustomPricingParams & { L: number; I: number } {
  return p.L !== null && p.I !== null && customPricingParamsProblem(p) === null;
}

/**
 * A stored "vps.custom_pricing" → the setting. Anything unreadable falls back to the default, field
 * by field; it is never enabled unless L and I are present and everything is valid.
 */
export function parseCustomPricing(value: string | null | undefined): VpsCustomPricing {
  const d = VPS_CUSTOM_PRICING_DEFAULTS;
  let raw: Record<string, unknown> = {};
  if (value) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        raw = parsed as Record<string, unknown>;
    } catch {
      raw = {};
    }
  }
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const params: VpsCustomPricingParams = {
    L: num(raw.L) ?? null,
    I: num(raw.I) ?? null,
    r: num(raw.r) ?? d.r,
    A: num(raw.A) ?? d.A,
    m: num(raw.m) ?? d.m,
    N: num(raw.N) ?? d.N,
  };
  // An unreadable parameter falls back on its own; L and I fall back to "not entered".
  for (const key of ["L", "I", "r", "A", "m", "N"] as const) {
    const one = { ...d, [key]: params[key] } as VpsCustomPricingParams;
    if (customPricingParamsProblem(one))
      (params as unknown as Record<string, unknown>)[key] = d[key];
  }
  const rawLimits =
    raw.limits && typeof raw.limits === "object" ? (raw.limits as Record<string, unknown>) : {};
  const limits = Object.fromEntries(
    LIMIT_KEYS.map((k) => [k, num(rawLimits[k]) ?? VPS_CUSTOM_DEFAULT_LIMITS[k]]),
  ) as unknown as VpsCustomLimits;
  const safeLimits = customLimitsProblem(limits) ? { ...VPS_CUSTOM_DEFAULT_LIMITS } : limits;
  const enabled =
    raw.enabled === true && customPricingReady(params) && (customBenchmarkRupees(params) ?? 0) > 0;
  return { enabled, ...params, limits: safeLimits };
}

/** Rounds away floating-point noise (1049.0000000001 must not become ₹1,050). */
const clean = (v: number) => Math.round(v * 1e6) / 1e6;

/** The benchmark price in rupees (the first bracket, unrounded), or null before L and I are set. */
export function customBenchmarkRupees(p: VpsCustomPricingParams): number | null {
  if (!customPricingReady(p)) return null;
  return (p.L + p.I / p.A + p.I * (p.m + p.r)) / p.N;
}

/** The size factor (the second bracket): 1 for 2 vCPU / 4 GB / 50 GB. */
export function customSizeFactor(spec: VpsCustomSpec): number {
  return (spec.vcpu / 2 + spec.ramGb / 4 + spec.diskGb / 50) / 3;
}

/**
 * Monthly price of a custom size in paise, rounded UP to a whole rupee. Throws while L or I is
 * missing (callers check customPricingReady or the setting's `enabled`).
 */
export function customPriceCents(p: VpsCustomPricingParams, spec: VpsCustomSpec): number {
  const benchmark = customBenchmarkRupees(p);
  if (benchmark === null) throw new Error("Custom pricing is not set up (L and I are missing).");
  return Math.ceil(clean(benchmark * customSizeFactor(spec))) * 100;
}

/** Why a custom size cannot be ordered, or null. */
export function customSpecProblem(spec: VpsCustomSpec, l: VpsCustomLimits): string | null {
  const { vcpu, ramGb, diskGb } = spec;
  if (!Number.isInteger(vcpu) || vcpu < l.vcpuMin || vcpu > l.vcpuMax)
    return `Choose ${l.vcpuMin}–${l.vcpuMax} vCPU (a whole number).`;
  if (!Number.isInteger(ramGb) || ramGb < l.ramGbMin || ramGb > l.ramGbMax)
    return `Choose ${l.ramGbMin}–${l.ramGbMax} GB of memory (a whole number).`;
  if (!Number.isInteger(diskGb) || diskGb < l.diskGbMin || diskGb > l.diskGbMax)
    return `Choose ${l.diskGbMin}–${l.diskGbMax} GB of SSD.`;
  if ((diskGb - l.diskGbMin) % l.diskGbStep !== 0)
    return `SSD sizes go up in steps of ${l.diskGbStep} GB from ${l.diskGbMin} GB.`;
  return null;
}

/**
 * The smallest SSD size on the step grid that is at least `gb` (a resize never shrinks the disk),
 * or null when no allowed size is that big.
 */
export function customDiskAtLeast(gb: number, l: VpsCustomLimits): number | null {
  if (gb <= l.diskGbMin) return l.diskGbMin;
  const size = l.diskGbMin + Math.ceil((gb - l.diskGbMin) / l.diskGbStep) * l.diskGbStep;
  return size <= l.diskGbMax ? size : null;
}

/** "4 vCPU · 8 GB · 160 GB SSD". */
export function formatCustomSpec(spec: VpsCustomSpec): string {
  return `${spec.vcpu} vCPU · ${spec.ramGb} GB · ${spec.diskGb} GB SSD`;
}
