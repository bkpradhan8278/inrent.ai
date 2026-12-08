import {
  customLimitsProblem,
  customPriceCents,
  customPricingProblem,
  customPricingReady,
  customWindowsAddonCents,
  isWindowsImage,
  parseCustomPricing,
  VPS_CUSTOM_BENCHMARK,
  VPS_CUSTOM_PRICING_SETTING,
  type VpsCustomLimits,
  type VpsCustomPricing,
  type VpsCustomSpec,
} from "@inrent/core";
import { prisma, type Prisma, type TransactionClient } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";
import { getIpv4MonthlyCents } from "./ipPrice";

/**
 * Cloud VPS custom servers: the platform setting "vps.custom_pricing" (the owner's formula
 * parameters L, I, r, A, m, N and the sizes customers may choose) and the "profile plan" a custom
 * server takes its transfer and disk/network limits from. The maths is in
 * packages/core/src/vpsCustomPricing.ts. The parameters are the owner's costs: only prices leave
 * this module for customers (customServerOffer), never the parameters.
 */

const TTL_MS = 60_000;

let cached: { at: number; value: VpsCustomPricing } | null = null;

/** The custom pricing setting, cached for a minute. Off (and unpriceable) until staff set it up. */
export async function getVpsCustomPricing(): Promise<VpsCustomPricing> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const row = await prisma.platformSetting.findUnique({
    where: { key: VPS_CUSTOM_PRICING_SETTING },
  });
  const value = parseCustomPricing(row?.value);
  cached = { at: Date.now(), value };
  return value;
}

export function invalidateVpsCustomPricingCache(): void {
  cached = null;
}

/** Example sizes staff see priced next to the parameters. */
const EXAMPLES: VpsCustomSpec[] = [
  { vcpu: 1, ramGb: 1, diskGb: 25 },
  VPS_CUSTOM_BENCHMARK,
  { vcpu: 4, ramGb: 8, diskGb: 160 },
];

export interface VpsCustomPricingAdminView extends VpsCustomPricing {
  /** The benchmark size's monthly price in paise (2 vCPU / 4 GB / 50 GB), null before L and I. */
  benchmarkMonthlyCents: number | null;
  examples: Array<VpsCustomSpec & { monthlyCents: number | null }>;
}

function adminView(p: VpsCustomPricing): VpsCustomPricingAdminView {
  const ready = customPricingReady(p);
  return {
    ...p,
    benchmarkMonthlyCents: ready ? customPriceCents(p, VPS_CUSTOM_BENCHMARK) : null,
    examples: EXAMPLES.map((spec) => ({
      ...spec,
      monthlyCents: ready ? customPriceCents(p, spec) : null,
    })),
  };
}

/** Staff: the setting with its parameters and example prices (the admin console's card). */
export async function getVpsCustomPricingAdmin(
  adminUserId: string,
): Promise<VpsCustomPricingAdminView> {
  await requireAdminPermission(adminUserId, "compute:read");
  return adminView(await getVpsCustomPricing());
}

export interface VpsCustomPricingInput {
  enabled: boolean;
  /** ₹ a month; null = not entered (custom servers stay off). */
  L: number | null;
  /** ₹; null = not entered. */
  I: number | null;
  r: number;
  A: number;
  m: number;
  N: number;
  limits: VpsCustomLimits;
}

/**
 * Staff: change the custom pricing setting. Refused while it is invalid, and turning custom
 * servers on is refused while L or I is missing. Existing servers keep the price they were
 * ordered (or resized) at; a change applies to new orders and resizes.
 */
export async function setVpsCustomPricing(
  adminUserId: string,
  input: VpsCustomPricingInput,
): Promise<VpsCustomPricingAdminView> {
  await requireAdminPermission(adminUserId, "compute:write");
  const next: VpsCustomPricing = {
    enabled: input.enabled === true,
    L: input.L,
    I: input.I,
    r: input.r,
    A: input.A,
    m: input.m,
    N: input.N,
    limits: {
      vcpuMin: input.limits.vcpuMin,
      vcpuMax: input.limits.vcpuMax,
      ramGbMin: input.limits.ramGbMin,
      ramGbMax: input.limits.ramGbMax,
      diskGbMin: input.limits.diskGbMin,
      diskGbMax: input.limits.diskGbMax,
      diskGbStep: input.limits.diskGbStep,
    },
  };
  const problem = customPricingProblem(next) ?? customLimitsProblem(next.limits);
  if (problem) throw new ValidationError(problem);
  cached = null;
  const before = await getVpsCustomPricing();
  await prisma.$transaction(async (tx) => {
    await tx.platformSetting.upsert({
      where: { key: VPS_CUSTOM_PRICING_SETTING },
      create: {
        key: VPS_CUSTOM_PRICING_SETTING,
        value: JSON.stringify(next),
        updatedById: adminUserId,
      },
      update: { value: JSON.stringify(next), updatedById: adminUserId },
    });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.vps_custom_pricing_updated",
        targetType: "platform_setting",
        targetId: VPS_CUSTOM_PRICING_SETTING,
        metadata: { from: before, to: next } as unknown as Prisma.InputJsonValue,
      },
      tx,
    );
  });
  cached = null;
  return adminView(await getVpsCustomPricing());
}

/** What customers may know about custom sizes: never the formula's parameters. */
export interface CustomServerOffer {
  /** Custom sizes can be ordered now. */
  enabled: boolean;
  limits: VpsCustomLimits;
  /** Monthly price of the smallest allowed size with its public IPv4 ("from ₹X"), in paise; null when not on sale. */
  fromMonthlyCents: number | null;
}

/**
 * Whether custom sizes can be ordered now, and from what price. They need the setting on and a
 * shared plan on sale to take limits from (profilePlanFor): without one every custom order and
 * resize is refused, so they are not offered either.
 */
export async function customServerOffer(): Promise<CustomServerOffer> {
  const p = await getVpsCustomPricing();
  const l = p.limits;
  const enabled = p.enabled && (await profilePlanFor(null)) !== null;
  return {
    enabled,
    limits: { ...l },
    fromMonthlyCents: enabled
      ? customPriceCents(p, { vcpu: l.vcpuMin, ramGb: l.ramGbMin, diskGb: l.diskGbMin }) +
        ((await getIpv4MonthlyCents()) ?? 0)
      : null,
  };
}

/** The Windows licence add-on of a custom size, from the shared plans on sale (0 for Linux). */
export async function customLicenseCents(
  image: { family: string } | null,
  vcpu: number,
): Promise<number> {
  if (!isWindowsImage(image)) return 0;
  const plans = await prisma.vpsPlan.findMany({
    where: { active: true, category: "SHARED", priceMonthlyCents: { not: null } },
    select: { vcpu: true, windowsLicenseMonthlyCents: true },
  });
  return customWindowsAddonCents(plans, vcpu);
}

export interface ProfilePlan {
  id: string;
  slug: string;
  name: string;
  bandwidthGb: number;
}

/**
 * The plan a custom server takes its transfer and disk/network limits from: the active priced
 * shared plan with the highest price not above the custom size's list price (before any discount,
 * without a licence or the included IPv4), or the cheapest one when every plan is dearer. Null when no shared plan is
 * on sale (then custom servers cannot be ordered: they would be built without limits).
 * `listMonthlyCents` null (staff test, formula not set up): the cheapest plan.
 */
export async function profilePlanFor(
  listMonthlyCents: number | null,
  db: TransactionClient = prisma,
): Promise<ProfilePlan | null> {
  const plans = await db.vpsPlan.findMany({
    where: { active: true, category: "SHARED", priceMonthlyCents: { not: null } },
    orderBy: [{ priceMonthlyCents: "asc" }, { sortOrder: "asc" }],
    select: { id: true, slug: true, name: true, bandwidthGb: true, priceMonthlyCents: true },
  });
  if (!plans.length) return null;
  const within =
    listMonthlyCents === null ? [] : plans.filter((p) => p.priceMonthlyCents! <= listMonthlyCents);
  const pick = within.length ? within[within.length - 1]! : plans[0]!;
  return { id: pick.id, slug: pick.slug, name: pick.name, bandwidthGb: pick.bandwidthGb };
}
