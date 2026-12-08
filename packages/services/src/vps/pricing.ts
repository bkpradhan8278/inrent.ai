import { ceilDiv, extraIpRenewalCents, NANO_PER_PAISA, paiseToNano, prorateCents, vpsPeriodStart } from "@inrent/core";

/**
 * Cloud VPS pricing. Prices are in paise a month; the wallet counts nano-rupees. A server is paid a
 * month in advance: its price (included IPv4 and any discount), the backup surcharge while backups
 * are on, and its extra IPv4 addresses. No database here: billing.ts charges these amounts.
 */

/** "YYYY-MM" of a UTC instant. */
export function billingPeriod(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** Automated daily backups add this share of the server price (extra IPs not counted) while on. */
export const BACKUP_SURCHARGE_PCT = 20;

/** The monthly backup surcharge on a server price. */
export function backupSurchargeCents(priceMonthlyCents: number): number {
  return Math.round((priceMonthlyCents * BACKUP_SURCHARGE_PCT) / 100);
}

/** Monthly price of a server now: its price plus the backup surcharge when on, without extra IPs. */
export function effectiveMonthlyCents(inst: { priceMonthlyCents: number; backupsEnabled: boolean }): number {
  return inst.priceMonthlyCents + (inst.backupsEnabled ? backupSurchargeCents(inst.priceMonthlyCents) : 0);
}

/**
 * What the wallet must hold to order: the charge, and never less than one day of the list price
 * (1/30). So a 100% coupon does not let a server be ordered from an empty wallet.
 */
export function orderRequiredNano(chargeCents: number, listMonthlyCents: number): bigint {
  const charge = paiseToNano(chargeCents);
  const day = ceilDiv(paiseToNano(listMonthlyCents), 30n);
  return charge > day ? charge : day;
}

/** Paise missing from a wallet that must hold `requiredNano` (rounded up; 0 when it is covered). */
export function shortfallCents(requiredNano: bigint, balanceNano: bigint): number {
  return requiredNano > balanceNano ? Number(ceilDiv(requiredNano - balanceNano, NANO_PER_PAISA)) : 0;
}

/** The fields of a server (and its addresses) its next month is priced from. */
export interface RenewableServer {
  priceMonthlyCents: number;
  listPriceMonthlyCents: number | null;
  discountEndsAt: Date | null;
  backupsEnabled: boolean;
  ips: Array<{ isPrimary: boolean; priceMonthlyCents: number | null; paidThrough: Date | null }>;
}

/** The server price of a period starting at `start`: a discount that has ended by then is gone. */
export function serverPriceAt(s: Omit<RenewableServer, "ips" | "backupsEnabled">, start: Date): number {
  return s.discountEndsAt && s.discountEndsAt <= start
    ? (s.listPriceMonthlyCents ?? s.priceMonthlyCents)
    : s.priceMonthlyCents;
}

export interface PeriodCost {
  serverCents: number;
  backupsCents: number;
  extraIps: number;
  extraIpsCents: number;
  totalCents: number;
}

/**
 * What a server costs for one paid period. A new month after a break (a resume) passes `ipPeriod`,
 * the month that would have followed the last paid one: extra IPs are priced for that one, so the
 * amount the customer was told to add stays right however long the server has been off.
 */
export function periodCost(
  s: RenewableServer,
  period: { start: Date; end: Date },
  ipPeriod: { start: Date; end: Date } = period,
): PeriodCost {
  const serverCents = serverPriceAt(s, period.start);
  const backupsCents = s.backupsEnabled ? backupSurchargeCents(serverCents) : 0;
  const extra = s.ips.filter((i) => !i.isPrimary);
  const extraIpsCents = extra.reduce((sum, i) => sum + extraIpRenewalCents(i, ipPeriod), 0);
  return {
    serverCents,
    backupsCents,
    extraIps: extra.length,
    extraIpsCents,
    totalCents: serverCents + backupsCents + extraIpsCents,
  };
}

/** What the current period was paid at (VpsInstance columns). */
export interface PaidPeriod {
  billedThrough: Date;
  billingAnchorAt: Date;
  periodPriceCents: number;
  backupsPaidThrough: Date | null;
  backupsPriceCents: number | null;
}

/**
 * What is due now when a server changes within its paid period (a resize, backups turned on): only
 * what the period was not paid for yet, for the time left of it. Going down, or back to something
 * already paid in this period, costs nothing. 0 once the period is over: the next one is paid whole.
 */
export function changeCost(
  paid: PaidPeriod,
  next: { priceMonthlyCents: number; backupsEnabled: boolean },
  now: Date,
): { serverCents: number; backupsCents: number; totalCents: number } {
  const end = paid.billedThrough;
  const start = vpsPeriodStart(paid.billingAnchorAt, end);
  const serverCents = prorateCents(next.priceMonthlyCents - paid.periodPriceCents, now, start, end);
  const backupsPaid =
    paid.backupsPaidThrough && paid.backupsPaidThrough >= end ? backupSurchargeCents(paid.backupsPriceCents ?? 0) : 0;
  const backupsCents = next.backupsEnabled
    ? prorateCents(backupSurchargeCents(next.priceMonthlyCents) - backupsPaid, now, start, end)
    : 0;
  return { serverCents, backupsCents, totalCents: serverCents + backupsCents };
}

/** The paid-period columns after such a change was paid. */
export function paidAfterChange(
  paid: PaidPeriod,
  next: { priceMonthlyCents: number; backupsEnabled: boolean },
): Pick<PaidPeriod, "periodPriceCents" | "backupsPaidThrough" | "backupsPriceCents"> {
  const end = paid.billedThrough;
  const before = paid.backupsPaidThrough && paid.backupsPaidThrough >= end ? (paid.backupsPriceCents ?? 0) : 0;
  return {
    periodPriceCents: Math.max(paid.periodPriceCents, next.priceMonthlyCents),
    ...(next.backupsEnabled
      ? { backupsPaidThrough: end, backupsPriceCents: Math.max(before, next.priceMonthlyCents) }
      : { backupsPaidThrough: paid.backupsPaidThrough, backupsPriceCents: paid.backupsPriceCents }),
  };
}
