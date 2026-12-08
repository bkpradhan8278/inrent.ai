import {
  applyVpsDiscount,
  addMonthsUtc,
  customImageProblem,
  customPriceCents,
  customPricingReady,
  customSpecProblem,
  formatCustomSpec,
  formatLifecycleDate,
  normalizeCouponCode,
  planImageProblem,
  VPS_COUPON_CODE,
  VPS_MAX_EXTRA_IPS,
  windowsLicenseAddonCents,
  type ImageShape,
  type RateLimitStore,
  type VpsCustomSpec,
  type VpsDiscountedPrice,
  type VpsDiscountKind,
  type VpsDiscountTerms,
  type VpsPriceParts,
} from "@inrent/core";
import { prisma, type TransactionClient, type VpsCategory, type VpsCoupon } from "@inrent/db";
import { requireOrgPermission } from "../authz";
import { getBalance } from "../billing";
import { ServiceError, ValidationError } from "../errors";
import { customLicenseCents, getVpsCustomPricing, profilePlanFor } from "./customPricing";
import { customerMayOrder, nodeCapacity, UnavailableError } from "./instances";
import { getIpv4MonthlyCents } from "./ipPrice";
import { orderRequiredNano, shortfallCents } from "./pricing";
import { RedisRateLimitStore } from "../redis";

/**
 * What a Cloud VPS order costs: the size (a plan, or a custom size priced by the owner's formula)
 * with its included public IPv4, the Windows licence, the one coupon or offer that applies, and the
 * extra IPv4 addresses (never discounted). Shared by createInstance (which
 * re-checks the discount under locks), the order page's live preview and resize. Prices are
 * always worked out here, on the server: a price from the client is never trusted.
 */

/** A size the customer chose: a plan slug, or a custom size (exactly one). */
export type VpsSizeChoice =
  { plan: string; custom?: undefined } | { custom: VpsCustomSpec; plan?: undefined };

export interface OrderSize {
  custom: boolean;
  /** The plan (null for a custom size). */
  planId: string | null;
  planSlug: string | null;
  /** "Small", or "Custom (2 vCPU · 4 GB · 50 GB SSD)". */
  name: string;
  category: VpsCategory;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  bandwidthGb: number;
  /** A custom size's profile plan (its transfer and disk/network limits); null for a plan. */
  limitsPlanId: string | null;
  /** The price before any discount: the part a discount applies to, plus the Windows licence. */
  parts: VpsPriceParts;
  /** The part of parts.baseMonthlyCents that is the included public IPv4. */
  includedIpCents: number;
}

/** The number of extra IPv4 addresses of an order: 0 to 9. */
export function extraIpCount(value: number | null | undefined): number {
  const n = value ?? 0;
  if (!Number.isInteger(n) || n < 0 || n > VPS_MAX_EXTRA_IPS)
    throw new ValidationError(`Choose 0 to ${VPS_MAX_EXTRA_IPS} extra IP addresses.`);
  return n;
}

/** Extra IPv4 addresses were asked for while staff have set no price for them. */
export const EXTRA_IPS_NOT_FOR_SALE = "Extra IP addresses are not on sale right now.";

/** Which of `plan` and `custom` was given; refuses neither or both. */
export function sizeChoiceOf(input: {
  plan?: string | null;
  custom?: VpsCustomSpec | null;
}): VpsSizeChoice {
  const hasPlan = typeof input.plan === "string" && input.plan !== "";
  const hasCustom = input.custom !== undefined && input.custom !== null;
  if (hasPlan === hasCustom) throw new ValidationError("Choose either a plan or a custom size.");
  return hasPlan ? { plan: input.plan! } : { custom: input.custom! };
}

/**
 * Validates a size for an image and prices it (before discounts). Plans: active, on sale (staff
 * test servers may use unpriced ones), fit for the image. Custom sizes: on sale, inside the size
 * limits, fit for the image (Windows starts at 2 vCPU / 2 GB, with the licence add-on the plans
 * charge, if any), and a shared plan on sale to take limits from. Staff test servers may use custom sizes
 * while they are off, with any image; they are free.
 */
export async function resolveOrderSize(
  choice: VpsSizeChoice,
  image: ImageShape | null,
  opts: { staffTest?: boolean } = {},
): Promise<OrderSize> {
  const staffTest = Boolean(opts.staffTest);
  // The public IPv4 every server comes with is part of its price, and of what a discount covers.
  const includedIpCents = (await getIpv4MonthlyCents()) ?? 0;
  if (choice.plan !== undefined) {
    const plan = await prisma.vpsPlan.findFirst({ where: { slug: choice.plan, active: true } });
    if (!plan) throw new ValidationError(`Unknown plan "${choice.plan}".`);
    if (plan.priceMonthlyCents === null && !staffTest)
      throw new UnavailableError(`${plan.name} is not on sale yet.`);
    const unfit = image ? planImageProblem(plan, image) : null;
    if (unfit) throw new ValidationError(unfit);
    // Any separately configured Windows licence charge is added to the plan price.
    const licenseCents = image ? windowsLicenseAddonCents(plan, image, { staffTest }) : 0;
    return {
      custom: false,
      planId: plan.id,
      planSlug: plan.slug,
      name: plan.name,
      category: plan.category,
      vcpu: plan.vcpu,
      ramMb: plan.ramMb,
      diskGb: plan.diskGb,
      bandwidthGb: plan.bandwidthGb,
      limitsPlanId: null,
      parts: {
        baseMonthlyCents: (plan.priceMonthlyCents ?? 0) + includedIpCents,
        licenseMonthlyCents: licenseCents,
      },
      includedIpCents,
    };
  }

  const spec = choice.custom;
  const pricing = await getVpsCustomPricing();
  if (!pricing.enabled && !staffTest)
    throw new UnavailableError("Custom sizes are not on sale right now. Choose a plan instead.");
  const problem = customSpecProblem(spec, pricing.limits);
  if (problem) throw new ValidationError(problem);
  const ramMb = spec.ramGb * 1024;
  const unfit = customImageProblem(spec, image);
  if (unfit) throw new ValidationError(unfit);
  const ready = customPricingReady(pricing);
  const listCents = ready ? customPriceCents(pricing, spec) : null;
  const profile = await profilePlanFor(listCents);
  if (!profile)
    throw new UnavailableError("Custom sizes cannot be ordered right now. Choose a plan instead.");
  return {
    custom: true,
    planId: null,
    planSlug: null,
    name: `Custom (${formatCustomSpec(spec)})`,
    category: "SHARED",
    vcpu: spec.vcpu,
    ramMb,
    diskGb: spec.diskGb,
    bandwidthGb: profile.bandwidthGb,
    limitsPlanId: profile.id,
    parts: {
      baseMonthlyCents: (listCents ?? 0) + includedIpCents,
      licenseMonthlyCents: staffTest ? 0 : await customLicenseCents(image, spec.vcpu),
    },
    includedIpCents,
  };
}

// ── Coupons and offers ───────────────────────────────────────────────────────

/** A coupon a customer typed that cannot be used, with a specific code for API clients. */
export class CouponError extends ServiceError {
  constructor(code: string, message: string) {
    super(code, message, 400);
  }
}

export interface OrderDiscountContext {
  organizationId: string;
  /** The person ordering: "new customers only" and the per-organization limit also apply to them. */
  userId: string | null;
  /** Null for a custom size. */
  planSlug: string | null;
  planName: string;
  parts: VpsPriceParts;
  now: Date;
}

export interface ChosenDiscount {
  coupon: VpsCoupon;
  source: "code" | "offer";
  price: VpsDiscountedPrice;
  /** When the discount ends (null = the life of the server). */
  endsAt: Date | null;
}

const termsOf = (
  c: Pick<VpsCoupon, "kind" | "percentOff" | "amountOffCents">,
): VpsDiscountTerms => ({
  kind: c.kind,
  percentOff: c.percentOff,
  amountOffCents: c.amountOffCents,
});

/**
 * Whether an order comes from a new customer: neither the organization, nor the person ordering,
 * nor any other organization they belong to ever had a server, deleted ones included. A new
 * organization made by an existing customer is not a new customer. Staff test servers and servers
 * that were never built (refunded) do not count.
 */
async function isNewCustomer(
  db: TransactionClient,
  organizationId: string,
  userId: string | null,
): Promise<boolean> {
  const had = await db.vpsInstance.count({
    where: {
      staffTest: false,
      orderRefundedAt: null,
      jobs: { none: { kind: "instance.provision", status: "FAILED" } },
      OR: [
        { organizationId },
        ...(userId
          ? [{ createdById: userId }, { organization: { memberships: { some: { userId } } } }]
          : []),
      ],
    },
  });
  return had === 0;
}

/** Why this coupon cannot be used on this order ([code, message]), or null. */
async function couponProblem(
  db: TransactionClient,
  c: VpsCoupon,
  ctx: OrderDiscountContext,
): Promise<[string, string] | null> {
  const label = c.code ? `Coupon ${c.code}` : `The offer "${c.name}"`;
  const lower = c.code ? `coupon ${c.code}` : `the offer "${c.name}"`;
  if (!c.active) return ["coupon_inactive", `${label} is no longer active.`];
  if (c.startsAt && c.startsAt > ctx.now)
    return ["coupon_not_started", `${label} can be used from ${formatLifecycleDate(c.startsAt)}.`];
  if (c.endsAt && c.endsAt <= ctx.now)
    return ["coupon_expired", `${label} expired on ${formatLifecycleDate(c.endsAt)}.`];
  if (ctx.planSlug === null && !c.allowCustom)
    return ["coupon_not_applicable", `${label} is not valid for custom sizes.`];
  if (ctx.planSlug !== null && c.planSlugs.length && !c.planSlugs.includes(ctx.planSlug))
    return ["coupon_not_applicable", `${label} is not valid for the ${ctx.planName} plan.`];
  if (c.maxRedemptions !== null) {
    const used = await db.vpsCouponRedemption.count({ where: { couponId: c.id } });
    if (used >= c.maxRedemptions) return ["coupon_used_up", `${label} has been used up.`];
  }
  const mine = await db.vpsCouponRedemption.count({
    where: { couponId: c.id, organizationId: ctx.organizationId },
  });
  if (mine >= c.perOrgLimit)
    return [
      "coupon_already_used",
      c.perOrgLimit === 1
        ? `Your organization has already used ${lower}.`
        : `Your organization has already used ${lower} ${c.perOrgLimit} times, the most it may.`,
    ];
  // The same limit for the person ordering, across every organization they order for: a new
  // organization does not get a fresh allowance.
  const byUser = ctx.userId
    ? await db.vpsCouponRedemption.count({ where: { couponId: c.id, userId: ctx.userId } })
    : 0;
  if (byUser >= c.perOrgLimit)
    return [
      "coupon_already_used",
      c.perOrgLimit === 1
        ? `You have already used ${lower}.`
        : `You have already used ${lower} ${c.perOrgLimit} times, the most you may.`,
    ];
  if (c.newCustomersOnly && !(await isNewCustomer(db, ctx.organizationId, ctx.userId)))
    return ["coupon_new_customers_only", `${label} is for new customers only.`];
  return null;
}

// ── Guessing codes ───────────────────────────────────────────────────────────

/** Different coupon codes that may fail per organization, and per person, in the window. */
export const COUPON_FAILED_CODES_PER_WINDOW = 10;
export const COUPON_FAILED_CODES_WINDOW_MS = 10 * 60_000;

let guessStore: RateLimitStore | null = null;

/** Tests: the store failed coupon codes are counted in (default: Redis). */
export function setCouponGuessStore(store: RateLimitStore | null): void {
  guessStore = store;
}

const NOT_FOUND = (shown: string | null) =>
  new CouponError(
    "coupon_not_found",
    shown
      ? `There is no coupon "${shown}". Check the code and try again.`
      : "There is no such coupon. Check the code and try again.",
  );

/**
 * Coupon codes must not be guessable by trying many: each organization, and each person, may try
 * COUPON_FAILED_CODES_PER_WINDOW different codes that fail per window. Typing the same failing code
 * again (the order page re-checks it on every change) costs nothing more and gives the same answer.
 * Codes that work never count. Fails closed: without the limit store, typed codes are refused.
 */
async function guardCouponGuess<T>(
  who: { organizationId: string; userId: string | null },
  code: string,
  check: () => Promise<T>,
): Promise<T> {
  const store = guessStore ?? new RedisRateLimitStore();
  const W = COUPON_FAILED_CODES_WINDOW_MS;
  const keys = [
    `inrent:coupon-fail:org:${who.organizationId}`,
    ...(who.userId ? [`inrent:coupon-fail:user:${who.userId}`] : []),
  ];
  const seenKey = `inrent:coupon-fail:seen:${who.organizationId}:${code}`;
  const now = Date.now();
  let seen = false;
  try {
    // Cost 0: a look at the counters, nothing used.
    seen = (await store.hit(seenKey, 1, W, 0, now)).current >= 1;
    if (!seen)
      for (const k of keys) {
        const r = await store.hit(k, COUPON_FAILED_CODES_PER_WINDOW, W, 0, now);
        if (!r.allowed || r.current >= COUPON_FAILED_CODES_PER_WINDOW)
          throw new CouponError(
            "coupon_rate_limited",
            "Too many coupon codes tried. Wait a few minutes and try again.",
          );
      }
  } catch (e) {
    if (e instanceof CouponError) throw e;
    console.error(`Coupon guess limit unavailable: ${e instanceof Error ? e.message : String(e)}`);
    throw new CouponError(
      "coupon_unavailable",
      "Coupons cannot be checked right now. Try again shortly, or order without the code.",
    );
  }
  try {
    return await check();
  } catch (e) {
    if (e instanceof CouponError && !seen) {
      try {
        await store.add(seenKey, W, 1, now);
        for (const k of keys) await store.add(k, W, 1, now);
      } catch (err) {
        console.error(
          `Could not count a failed coupon code: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    throw e;
  }
}

/**
 * The discount for an order. A typed code must be usable (otherwise a CouponError says why) and
 * replaces any offer. Without one, the automatic offer with the largest monthly saving that fits
 * the order applies, or none. `lock` (inside the order transaction, after the organization lock):
 * the coupon rows are locked FOR UPDATE so the use limits hold under concurrency. `guard`: a typed
 * code counts against the guessing limit (guardCouponGuess); used where the customer types it
 * (the preview and the order), not under the order's locks.
 */
export async function chooseDiscount(
  db: TransactionClient,
  ctx: OrderDiscountContext,
  code: string | null | undefined,
  opts: { lock?: boolean; guard?: boolean } = {},
): Promise<ChosenDiscount | null> {
  const endsAtOf = (c: VpsCoupon) =>
    c.durationMonths ? addMonthsUtc(ctx.now, c.durationMonths) : null;
  const typed = code ? normalizeCouponCode(code) : "";
  if (typed) {
    // Not even the shape of a code: no lookup, no lock, and the text is not repeated back.
    if (!VPS_COUPON_CODE.test(typed)) throw NOT_FOUND(null);
    const check = async (): Promise<ChosenDiscount> => {
      if (opts.lock)
        await db.$queryRaw`SELECT id FROM "VpsCoupon" WHERE code = ${typed} FOR UPDATE`;
      const c = await db.vpsCoupon.findUnique({ where: { code: typed } });
      if (!c) throw NOT_FOUND(typed);
      const problem = await couponProblem(db, c, ctx);
      if (problem) throw new CouponError(...problem);
      return {
        coupon: c,
        source: "code",
        price: applyVpsDiscount(ctx.parts, termsOf(c)),
        endsAt: endsAtOf(c),
      };
    };
    return opts.guard ? guardCouponGuess(ctx, typed, check) : check();
  }
  const open = {
    autoApply: true,
    active: true,
    OR: [{ startsAt: null }, { startsAt: { lte: ctx.now } }],
    AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: ctx.now } }] }],
  };
  let offers = await db.vpsCoupon.findMany({ where: open, orderBy: { createdAt: "asc" } });
  if (!offers.length) return null;
  // Lock every candidate at once, in id order: two orders can never wait on each other's offers.
  // Then read them again under the lock: staff may have changed or ended one in between, and the
  // order must use the offer as it is now.
  if (opts.lock) {
    const ids = offers.map((o) => o.id).sort();
    await db.$queryRaw`SELECT id FROM "VpsCoupon" WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    offers = await db.vpsCoupon.findMany({
      where: { id: { in: ids }, ...open },
      orderBy: { createdAt: "asc" },
    });
  }
  const ranked = offers
    .map((c) => ({ c, price: applyVpsDiscount(ctx.parts, termsOf(c)) }))
    .filter((o) => o.price.discountCents > 0)
    .sort((a, b) => b.price.discountCents - a.price.discountCents);
  for (const { c, price } of ranked) {
    if (await couponProblem(db, c, ctx)) continue;
    return { coupon: c, source: "offer", price, endsAt: endsAtOf(c) };
  }
  return null;
}

/** A discount as the console and the API show it. */
export interface AppliedDiscount {
  source: "code" | "offer";
  couponId: string;
  /** The code typed (null for an automatic offer). */
  code: string | null;
  name: string;
  description: string;
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
  /** Paise saved a month. */
  savingMonthlyCents: number;
  /** ISO time the discount ends if the server were ordered now (null = its life). */
  endsAt: string | null;
}

export function appliedDiscountOf(d: ChosenDiscount): AppliedDiscount {
  return {
    source: d.source,
    couponId: d.coupon.id,
    code: d.coupon.code,
    name: d.coupon.name,
    description: d.coupon.description,
    kind: d.coupon.kind,
    percentOff: d.coupon.percentOff,
    amountOffCents: d.coupon.amountOffCents,
    durationMonths: d.coupon.durationMonths,
    savingMonthlyCents: d.price.discountCents,
    endsAt: d.endsAt?.toISOString() ?? null,
  };
}

/**
 * The discount terms a server keeps when it moves to `target` (resize): PERCENT from the server,
 * FIXED from its redemption (the amount as ordered, not a saving that was capped at a smaller
 * price). Null when it has none, or the coupon is not valid for the new size (not one of its plans,
 * or a custom size it does not allow): the discount then ends with the resize. A discount counts
 * until billing ends it, when the period paid with it is over.
 */
export async function activeDiscountTerms(
  db: TransactionClient,
  row: {
    id: string;
    couponId: string | null;
    discountCents: number | null;
    discountPct: number | null;
  },
  target: { planSlug: string | null },
): Promise<VpsDiscountTerms | null> {
  if (row.discountCents === null) return null;
  const r = await db.vpsCouponRedemption.findUnique({
    where: { instanceId: row.id },
    select: { kind: true, amountOffCents: true, percentOff: true, couponId: true },
  });
  const couponId = row.couponId ?? r?.couponId ?? null;
  const coupon = couponId
    ? await db.vpsCoupon.findUnique({
        where: { id: couponId },
        select: { planSlugs: true, allowCustom: true },
      })
    : null;
  if (coupon) {
    if (target.planSlug === null && !coupon.allowCustom) return null;
    if (
      target.planSlug !== null &&
      coupon.planSlugs.length &&
      !coupon.planSlugs.includes(target.planSlug)
    )
      return null;
  }
  if (row.discountPct !== null) return { kind: "PERCENT", percentOff: row.discountPct };
  if (r?.kind === "FIXED" && r.amountOffCents)
    return { kind: "FIXED", amountOffCents: r.amountOffCents };
  if (r?.kind === "PERCENT" && r.percentOff) return { kind: "PERCENT", percentOff: r.percentOff };
  return null;
}

// ── Customer-facing ──────────────────────────────────────────────────────────

export interface VpsOrderPriceInput {
  plan?: string | null;
  custom?: VpsCustomSpec | null;
  /** The image slug (Windows adds its licence charge, if any). Omit for a blank server. */
  image?: string | null;
  /** A coupon code the customer typed. */
  coupon?: string | null;
  /** A region slug: also says whether the size fits there now, and how many addresses are free. */
  region?: string | null;
  /** Extra public IPv4 addresses, 0 to 9 (default 0). */
  extraIps?: number | null;
}

export interface VpsOrderPricePreview {
  custom: boolean;
  name: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  bandwidthGb: number;
  /** The server's price before the discount (its public IPv4 and any Windows licence included). */
  listMonthlyCents: number;
  /** The Windows licence add-on (never discounted). */
  licenseMonthlyCents: number;
  /** The server's price with the discount, its public IPv4 included (backups add 20% when turned on). */
  monthlyCents: number;
  /** The part of listMonthlyCents that is the included public IPv4. */
  includedIpCents: number;
  /** Extra public IPv4 addresses in this order, and what they cost a month (never discounted). */
  extraIps: number;
  /** The price of one extra address a month; null while they are not for sale. */
  extraIpUnitCents: number | null;
  extraIpsCents: number;
  /** The first month: server and extra addresses. This is what is charged when ordering. */
  totalMonthlyCents: number;
  dueNowCents: number;
  /** What the second month costs (more than the first when the discount covers one month only). */
  renewalMonthlyCents: number;
  /** ISO time of the first renewal if the server were ordered now. */
  renewsAt: string;
  /** Free public IPv4 addresses in `region`, the included one counted too (null when no region was given). */
  freeIps: number | null;
  walletNano: string;
  /**
   * Paise to add to the wallet before ordering (0 = covered). The wallet must hold the charge, and at
   * least one day of the list price whatever the discount.
   */
  shortfallCents: number;
  discount: AppliedDiscount | null;
  /** Why the typed coupon cannot be used (the price is then shown with the best offer, if any). */
  couponError: string | null;
  couponErrorCode: string | null;
  /** Whether the size fits on a node of `region` now (null when no region was given). */
  fitsRegion: boolean | null;
}

/**
 * The order page's live price: list price, the discount (the typed code, or else the best
 * automatic offer), the final price and when the discount ends. Size problems throw (the page
 * shows them); a coupon problem is returned as `couponError` with the price without it.
 */
export async function previewVpsOrderPrice(
  userId: string,
  organizationId: string,
  input: VpsOrderPriceInput,
): Promise<VpsOrderPricePreview> {
  await requireOrgPermission(userId, organizationId, "compute:read");
  const choice = sizeChoiceOf(input);
  const extraIps = extraIpCount(input.extraIps);
  const image = input.image
    ? await prisma.vpsImage.findFirst({ where: { slug: input.image, enabled: true } })
    : null;
  // Like createInstance: a Windows image a customer may not order looks exactly like one that
  // does not exist.
  if (input.image && (!image || !(await customerMayOrder(image))))
    throw new ValidationError(`Unknown image "${input.image}".`);
  const [size, extraIpUnitCents] = await Promise.all([resolveOrderSize(choice, image), getIpv4MonthlyCents()]);
  if (extraIps && extraIpUnitCents === null) throw new UnavailableError(EXTRA_IPS_NOT_FOR_SALE);
  const now = new Date();
  const ctx: OrderDiscountContext = {
    organizationId,
    userId,
    planSlug: size.planSlug,
    planName: size.name,
    parts: size.parts,
    now,
  };
  let couponError: CouponError | null = null;
  let chosen: ChosenDiscount | null = null;
  try {
    chosen = await chooseDiscount(prisma, ctx, input.coupon, { guard: true });
  } catch (e) {
    if (!(e instanceof CouponError)) throw e;
    couponError = e;
    chosen = await chooseDiscount(prisma, ctx, null);
  }
  const price = chosen?.price ?? applyVpsDiscount(size.parts, null);
  let fitsRegion: boolean | null = null;
  let freeIps: number | null = null;
  if (input.region) {
    const region = await prisma.vpsRegion.findFirst({
      where: { slug: input.region, enabled: true },
    });
    if (!region) throw new ValidationError(`Unknown region "${input.region}".`);
    freeIps = await prisma.vpsIpAddress.count({ where: { regionId: region.id, status: "FREE", version: 4 } });
    const nodes = await nodeCapacity(prisma, region.id);
    fitsRegion = nodes.some(
      (n) =>
        !n.vmStorageCritical &&
        n.status === "ONLINE" &&
        n.accepting &&
        n.cpu.used + (size.category === "DEDICATED" ? size.vcpu * n.cpuOvercommit : size.vcpu) <=
          n.cpu.total &&
        n.ramMb.used + size.ramMb <= n.ramMb.total &&
        n.diskGb.used + size.diskGb <= n.diskGb.total,
    );
  }
  const extraIpsCents = extraIps * (extraIpUnitCents ?? 0);
  const totalMonthlyCents = price.monthlyCents + extraIpsCents;
  const renewsAt = addMonthsUtc(now, 1);
  const discounted = chosen && (chosen.endsAt === null || chosen.endsAt > renewsAt);
  const balance = await getBalance(organizationId);
  return {
    custom: size.custom,
    name: size.name,
    vcpu: size.vcpu,
    ramMb: size.ramMb,
    diskGb: size.diskGb,
    bandwidthGb: size.bandwidthGb,
    listMonthlyCents: price.listMonthlyCents,
    licenseMonthlyCents: size.parts.licenseMonthlyCents,
    monthlyCents: price.monthlyCents,
    includedIpCents: size.includedIpCents,
    extraIps,
    extraIpUnitCents,
    extraIpsCents,
    totalMonthlyCents,
    dueNowCents: totalMonthlyCents,
    renewalMonthlyCents: (discounted ? price.monthlyCents : price.listMonthlyCents) + extraIpsCents,
    renewsAt: renewsAt.toISOString(),
    freeIps,
    walletNano: balance.toString(),
    shortfallCents: shortfallCents(orderRequiredNano(totalMonthlyCents, price.listMonthlyCents), balance),
    discount: chosen ? appliedDiscountOf(chosen) : null,
    couponError: couponError?.message ?? null,
    couponErrorCode: couponError?.code ?? null,
    fitsRegion,
  };
}

/** An automatic offer as customers (and the marketing site) see it. Never a coupon code. */
export interface PublicVpsOffer {
  id: string;
  name: string;
  description: string;
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
  /** ISO time the offer closes (null = open-ended). */
  endsAt: string | null;
  /** Plans it applies to (empty = all), and whether custom sizes get it. */
  planSlugs: string[];
  allowCustom: boolean;
  newCustomersOnly: boolean;
}

/** Automatic offers open now (active, within their dates, not used up), largest discount first. */
export async function listPublicVpsOffers(now = new Date()): Promise<PublicVpsOffer[]> {
  const offers = await prisma.vpsCoupon.findMany({
    where: {
      autoApply: true,
      active: true,
      OR: [{ startsAt: null }, { startsAt: { lte: now } }],
      AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    },
    include: { _count: { select: { redemptions: true } } },
    orderBy: [
      { percentOff: { sort: "desc", nulls: "last" } },
      { amountOffCents: { sort: "desc", nulls: "last" } },
    ],
  });
  return offers
    .filter((o) => o.maxRedemptions === null || o._count.redemptions < o.maxRedemptions)
    .map((o) => ({
      id: o.id,
      name: o.name,
      description: o.description,
      kind: o.kind,
      percentOff: o.percentOff,
      amountOffCents: o.amountOffCents,
      durationMonths: o.durationMonths,
      endsAt: o.endsAt?.toISOString() ?? null,
      planSlugs: [...o.planSlugs],
      allowCustom: o.allowCustom,
      newCustomersOnly: o.newCustomersOnly,
    }));
}
