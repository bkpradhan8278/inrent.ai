import { formatPaise } from "./money";

/**
 * Cloud VPS coupons and offers: the maths and rules that do not need a database, shared by the
 * services (ordering, resize, the expiry job), the admin console and the order page.
 *
 * - A COUPON has a code the customer types. An OFFER (autoApply) has no code and applies by itself
 *   when it fits the order; the best one (largest monthly saving) wins. A code replaces any offer.
 *   One discount per server.
 * - The discount applies to the plan (or custom size) price and never to a separately charged
 *   Windows licence add-on. If the licence is included in the plan price, the discount applies to
 *   that plan price as usual.
 * - PERCENT rounds the discounted price DOWN to the paisa, so the customer is never overcharged.
 *   FIXED takes the amount off the monthly price (never below 0), and amount ÷ 730 (rounded up)
 *   off an explicit hourly price.
 * - A discount lasts `durationMonths` calendar months from the order (null = the life of the
 *   server); then the server is billed at its list price.
 */

export type VpsDiscountKind = "PERCENT" | "FIXED";

export interface VpsDiscountTerms {
  kind: VpsDiscountKind;
  /** 1–100 for PERCENT. */
  percentOff?: number | null;
  /** Paise off per month for FIXED. */
  amountOffCents?: number | null;
}

/** A server's price before any discount, in paise. */
export interface VpsPriceParts {
  /** The plan's (or custom size's) monthly price: the part a discount applies to. */
  baseMonthlyCents: number;
  /** The plan's explicit hourly price, or null (monthly ÷ 730). */
  baseHourlyCents: number | null;
  /** Separate Windows licence charge per month (0 for Linux or when included in the plan). Never discounted. */
  licenseMonthlyCents: number;
}

export interface VpsDiscountedPrice {
  /** Price before the discount (licence included). */
  listMonthlyCents: number;
  listHourlyCents: number | null;
  /** Price the server is billed at (licence included). */
  monthlyCents: number;
  hourlyCents: number | null;
  /** Monthly saving (list − discounted). */
  discountCents: number;
}

const HOURS_PER_MONTH = 730;

/** List price of a server: plan part plus licence (hourly licence = monthly ÷ 730, rounded up). */
export function vpsListPrice(parts: VpsPriceParts): {
  monthlyCents: number;
  hourlyCents: number | null;
} {
  const lic = parts.licenseMonthlyCents;
  return {
    monthlyCents: parts.baseMonthlyCents + lic,
    hourlyCents:
      parts.baseHourlyCents === null
        ? null
        : parts.baseHourlyCents + Math.ceil(lic / HOURS_PER_MONTH),
  };
}

/** The price after a discount (none: the list price). Only the plan part is discounted. */
export function applyVpsDiscount(
  parts: VpsPriceParts,
  terms: VpsDiscountTerms | null,
): VpsDiscountedPrice {
  const list = vpsListPrice(parts);
  const lic = parts.licenseMonthlyCents;
  const licHourly = Math.ceil(lic / HOURS_PER_MONTH);
  let base = parts.baseMonthlyCents;
  let baseHourly = parts.baseHourlyCents;
  if (terms?.kind === "PERCENT") {
    const pct = Math.min(100, Math.max(0, terms.percentOff ?? 0));
    base = Math.floor((base * (100 - pct)) / 100);
    baseHourly = baseHourly === null ? null : Math.floor((baseHourly * (100 - pct)) / 100);
  } else if (terms?.kind === "FIXED") {
    const amount = Math.max(0, terms.amountOffCents ?? 0);
    base = Math.max(0, base - amount);
    baseHourly =
      baseHourly === null ? null : Math.max(0, baseHourly - Math.ceil(amount / HOURS_PER_MONTH));
  }
  const monthlyCents = base + lic;
  return {
    listMonthlyCents: list.monthlyCents,
    listHourlyCents: list.hourlyCents,
    monthlyCents,
    hourlyCents: baseHourly === null ? null : baseHourly + licHourly,
    discountCents: list.monthlyCents - monthlyCents,
  };
}

// ── Codes and terms ──────────────────────────────────────────────────────────

export const VPS_COUPON_CODE = /^[A-Z0-9_-]{3,32}$/;

/** What a customer typed → the stored form (trimmed, upper case). */
export function normalizeCouponCode(code: string): string {
  return code.trim().toUpperCase();
}

export const VPS_COUPON_MAX_DURATION_MONTHS = 36;

export interface VpsCouponTermsInput {
  code: string | null;
  name: string;
  description?: string;
  kind: VpsDiscountKind;
  percentOff: number | null;
  amountOffCents: number | null;
  durationMonths: number | null;
  autoApply: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  maxRedemptions: number | null;
  perOrgLimit: number;
}

/** The first problem with a coupon or offer as staff typed it, or null. `code` must be normalized. */
export function couponTermsProblem(c: VpsCouponTermsInput): string | null {
  if (c.autoApply && c.code) return "An automatic offer has no code: leave the code empty.";
  if (!c.autoApply && !c.code) return "Enter a coupon code, or make it an automatic offer.";
  if (c.code && !VPS_COUPON_CODE.test(c.code))
    return "Coupon codes are 3–32 characters: letters, digits, hyphens and underscores.";
  const name = c.name.trim();
  if (name.length < 2 || name.length > 80)
    return "Give it a name of 2–80 characters (customers see it).";
  if ((c.description ?? "").length > 500) return "The description is at most 500 characters.";
  if (c.kind === "PERCENT") {
    if (!Number.isInteger(c.percentOff) || c.percentOff! < 1 || c.percentOff! > 100)
      return "The percentage off is a whole number from 1 to 100.";
    if (c.amountOffCents !== null) return "A percentage discount has no fixed amount.";
  } else if (c.kind === "FIXED") {
    if (
      !Number.isInteger(c.amountOffCents) ||
      c.amountOffCents! < 1 ||
      c.amountOffCents! > 10_000_000
    )
      return "The amount off is between ₹0.01 and ₹1,00,000 a month.";
    if (c.percentOff !== null) return "A fixed discount has no percentage.";
  } else return "Choose a percentage or a fixed amount off.";
  if (
    c.durationMonths !== null &&
    (!Number.isInteger(c.durationMonths) ||
      c.durationMonths < 1 ||
      c.durationMonths > VPS_COUPON_MAX_DURATION_MONTHS)
  )
    return `The discount lasts 1–${VPS_COUPON_MAX_DURATION_MONTHS} months, or leave it empty for the life of the server.`;
  if (c.startsAt && c.endsAt && c.startsAt >= c.endsAt)
    return "The end date must be after the start date.";
  if (
    c.maxRedemptions !== null &&
    (!Number.isInteger(c.maxRedemptions) || c.maxRedemptions < 1 || c.maxRedemptions > 1_000_000)
  )
    return "Total uses: a whole number from 1, or leave it empty for no limit.";
  if (!Number.isInteger(c.perOrgLimit) || c.perOrgLimit < 1 || c.perOrgLimit > 1000)
    return "Uses per organization: a whole number from 1 to 1,000.";
  return null;
}

/** "20% off" / "₹200 off a month". */
export function formatVpsDiscount(terms: VpsDiscountTerms): string {
  return terms.kind === "PERCENT"
    ? `${terms.percentOff ?? 0}% off`
    : `${formatPaise(terms.amountOffCents ?? 0)} off a month`;
}

/** "for 3 months" / "for 1 month" / "for the life of the server". */
export function formatVpsDiscountDuration(durationMonths: number | null): string {
  if (durationMonths === null) return "for the life of the server";
  return `for ${durationMonths} month${durationMonths === 1 ? "" : "s"}`;
}

// ── Dates ────────────────────────────────────────────────────────────────────

/**
 * `months` calendar months after `d` (UTC), keeping the time of day. The day is clamped to the
 * target month: 31 January + 1 month = 28 (or 29) February.
 */
export function addMonthsUtc(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const target = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, target + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      y,
      target,
      Math.min(d.getUTCDate(), lastDay),
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    ),
  );
}
