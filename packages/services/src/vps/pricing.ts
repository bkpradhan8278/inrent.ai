import { ceilDiv, paiseToNano } from "@inrent/core";

/**
 * Cloud VPS pricing, in the same nano-rupees as the rest of the wallet. Prices are in paise.
 *
 * A server costs its hourly price per hour — set explicitly on the plan, or the monthly price ÷ 730
 * (730 ≈ hours in an average month) — and never more than the monthly price within one calendar
 * month (UTC). Hours are counted from the moment the server first runs. The worker charges whole
 * elapsed hours every few hours; deleting a server charges the hours used since the last charge,
 * rounding a started hour up.
 */
export const HOURS_PER_MONTH = 730;
const HOUR_MS = 3_600_000;

/** Monthly price plus an optional explicit hourly price, both in paise. */
export interface VpsPrice {
  priceMonthlyCents: number;
  priceHourlyCents?: number | null;
}

const asPrice = (p: number | VpsPrice): VpsPrice => (typeof p === "number" ? { priceMonthlyCents: p } : p);

export function monthlyNano(priceMonthlyCents: number): bigint {
  return paiseToNano(priceMonthlyCents);
}

/**
 * Hourly rate in nano-rupees: the explicit hourly price when set, otherwise monthly ÷ 730 rounded up
 * to the next nano-rupee so 730 hours always reach the monthly price.
 */
export function hourlyNano(price: number | VpsPrice): bigint {
  const p = asPrice(price);
  if (p.priceHourlyCents !== null && p.priceHourlyCents !== undefined) return paiseToNano(p.priceHourlyCents);
  return ceilDiv(monthlyNano(p.priceMonthlyCents), BigInt(HOURS_PER_MONTH));
}

/** "YYYY-MM" of a UTC instant. */
export function billingPeriod(d: Date): string {
  return d.toISOString().slice(0, 7);
}

export interface AccrualEntry {
  period: string;
  hours: number;
  amountNano: bigint;
}

export interface Accrual {
  entries: AccrualEntry[];
  totalNano: bigint;
  hours: number;
  /** New billing cursor: the end of the last hour charged. */
  billedThrough: Date;
}

/**
 * Works out what a server owes between `from` (its billing cursor) and `to`.
 * - Regular runs charge only whole elapsed hours (`final = false`).
 * - A final settlement (delete, suspend) rounds a started hour up.
 * `spentByPeriod` is what was already charged for this server in each calendar month, so the
 * monthly cap holds across many runs.
 */
export function accrue(input: {
  priceMonthlyCents: number;
  priceHourlyCents?: number | null;
  from: Date;
  to: Date;
  final?: boolean;
  spentByPeriod?: Record<string, bigint>;
}): Accrual {
  const { priceMonthlyCents, from } = input;
  const elapsed = Math.max(0, input.to.getTime() - from.getTime());
  const hours = input.final ? Math.ceil(elapsed / HOUR_MS) : Math.floor(elapsed / HOUR_MS);
  const rate = hourlyNano({ priceMonthlyCents, priceHourlyCents: input.priceHourlyCents });
  const cap = monthlyNano(priceMonthlyCents);
  const spent = { ...(input.spentByPeriod ?? {}) };

  // Each hour belongs to the calendar month it starts in.
  const byPeriod = new Map<string, number>();
  for (let h = 0; h < hours; h++) {
    const p = billingPeriod(new Date(from.getTime() + h * HOUR_MS));
    byPeriod.set(p, (byPeriod.get(p) ?? 0) + 1);
  }

  const entries: AccrualEntry[] = [];
  let totalNano = 0n;
  for (const [period, n] of byPeriod) {
    const already = spent[period] ?? 0n;
    const room = cap > already ? cap - already : 0n;
    const raw = rate * BigInt(n);
    const amountNano = raw < room ? raw : room;
    spent[period] = already + amountNano;
    entries.push({ period, hours: n, amountNano });
    totalNano += amountNano;
  }
  return { entries, totalNano, hours, billedThrough: new Date(from.getTime() + hours * HOUR_MS) };
}

/** Money a customer must hold to order a server: one day of it, so a new server cannot start in debt. */
export function orderDepositNano(price: number | VpsPrice): bigint {
  return hourlyNano(price) * 24n;
}

/** Automated daily backups add this share of the plan price while they are on. */
export const BACKUP_SURCHARGE_PCT = 20;

const withBackups = (paise: number, on: boolean) => paise + (on ? Math.round((paise * BACKUP_SURCHARGE_PCT) / 100) : 0);

/** Monthly price of a server right now: plan price plus the backup surcharge when backups are on. */
export function effectiveMonthlyCents(inst: {
  priceMonthlyCents: number;
  backupsEnabled: boolean;
}): number {
  return withBackups(inst.priceMonthlyCents, inst.backupsEnabled);
}

/** Monthly and hourly price of a server right now, backup surcharge included. */
export function effectivePrice(inst: {
  priceMonthlyCents: number;
  priceHourlyCents?: number | null;
  backupsEnabled: boolean;
}): VpsPrice {
  return {
    priceMonthlyCents: withBackups(inst.priceMonthlyCents, inst.backupsEnabled),
    priceHourlyCents: inst.priceHourlyCents === null || inst.priceHourlyCents === undefined ? null : withBackups(inst.priceHourlyCents, inst.backupsEnabled),
  };
}
