import { addMonthsUtc } from "./vpsDiscounts";

/**
 * Cloud VPS monthly billing: the rules that need no database, shared by the services, the worker
 * and the console.
 *
 * - A server is paid a month in advance. Its paid periods follow one another from an anchor: period
 *   n ends at addMonthsUtc(anchor, n), so a server ordered on the 31st comes back to the 31st after
 *   a short month instead of drifting.
 * - Each public IPv4 has a monthly price (platform setting "vps.ipv4_monthly_cents"). The one that
 *   comes with a server is part of the server price (and of what a coupon discounts). Extra ones
 *   are added on top and never discounted.
 * - Amounts for a part of a period are worked out by time and rounded down to the paisa.
 */

export const VPS_IPV4_MONTHLY_SETTING = "vps.ipv4_monthly_cents";
/** Highest price staff can set for one public IPv4 a month, in paise. */
export const VPS_IPV4_MONTHLY_MAX_CENTS = 1_000_000;
/** Public IPv4 addresses one server may have in all: the included one and up to 9 extra. */
export const VPS_MAX_IPS_PER_SERVER = 10;
export const VPS_MAX_EXTRA_IPS = VPS_MAX_IPS_PER_SERVER - 1;

/** How long a server keeps running after a renewal the wallet could not pay. */
export const VPS_RENEWAL_GRACE_MS = 24 * 3_600_000;
/** A renewal the wallet does not cover is announced every day, from this many days before it. */
export const VPS_RENEWAL_REMINDER_DAYS = 7;

/** The stored setting → paise a month, or null (not set, or unreadable: extra IPs are not for sale). */
export function parseIpv4MonthlyCents(value: string | null | undefined): number | null {
  const v = value?.trim() ?? "";
  if (!/^\d{1,7}$/.test(v)) return null;
  const n = Number(v);
  return n <= VPS_IPV4_MONTHLY_MAX_CENTS ? n : null;
}

/** Whole months from `anchor` to `end` when `end` is one of its period ends (0 = the anchor), else null. */
function periodIndex(anchor: Date, end: Date): number | null {
  const n =
    (end.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + end.getUTCMonth() - anchor.getUTCMonth();
  return n >= 0 && addMonthsUtc(anchor, n).getTime() === end.getTime() ? n : null;
}

export interface VpsPeriod {
  anchor: Date;
  start: Date;
  end: Date;
}

/** The period that follows the one ending at `paidThrough` (an end that is off the anchor starts a new run). */
export function nextVpsPeriod(anchor: Date, paidThrough: Date): VpsPeriod {
  const n = periodIndex(anchor, paidThrough);
  return n === null
    ? { anchor: paidThrough, start: paidThrough, end: addMonthsUtc(paidThrough, 1) }
    : { anchor, start: paidThrough, end: addMonthsUtc(anchor, n + 1) };
}

/** The first period of a new run starting at `start` (an order, or a resume). */
export function newVpsPeriod(start: Date): VpsPeriod {
  return { anchor: start, start, end: addMonthsUtc(start, 1) };
}

/** When the paid period that ends at `paidThrough` started. */
export function vpsPeriodStart(anchor: Date, paidThrough: Date): Date {
  const n = periodIndex(anchor, paidThrough);
  return n ? addMonthsUtc(anchor, n - 1) : addMonthsUtc(paidThrough, -1);
}

/** `cents` × the part of start..end that lies after `from`, rounded down to the paisa. */
export function prorateCents(cents: number, from: Date, start: Date, end: Date): number {
  const whole = end.getTime() - start.getTime();
  const left = Math.min(whole, end.getTime() - Math.max(from.getTime(), start.getTime()));
  if (cents <= 0 || whole <= 0 || left <= 0) return 0;
  return Number((BigInt(cents) * BigInt(left)) / BigInt(whole));
}

/**
 * What an extra IP costs for the period start..end: the part it is not paid for yet. One bought in
 * the middle of a period was paid a full month, so its first renewal costs less and from then on
 * it renews on the server's date.
 */
export function extraIpRenewalCents(
  ip: { priceMonthlyCents: number | null; paidThrough: Date | null },
  period: { start: Date; end: Date },
): number {
  return prorateCents(ip.priceMonthlyCents ?? 0, ip.paidThrough ?? period.start, period.start, period.end);
}

/**
 * The end of a discount when a new run of periods starts at `start`, after a break. The end date
 * stands, but the new dates must not squeeze in more discounted months than were left of it.
 */
export function discountEndAfterBreak(
  discountEndsAt: Date | null,
  anchor: Date,
  paidThrough: Date,
  start: Date,
): Date | null {
  if (!discountEndsAt) return null;
  const from = periodIndex(anchor, paidThrough);
  if (from === null) return discountEndsAt;
  let left = 0;
  while (addMonthsUtc(anchor, from + left) < discountEndsAt) left++;
  const capped = addMonthsUtc(start, left);
  return capped < discountEndsAt ? capped : discountEndsAt;
}

/** Days left to a renewal at `at`, rounded up, while reminders are sent (7 down to 1); null otherwise. */
export function renewalReminderDay(at: Date, now: Date): number | null {
  const days = Math.ceil((at.getTime() - now.getTime()) / 86_400_000);
  return days >= 1 && days <= VPS_RENEWAL_REMINDER_DAYS ? days : null;
}
