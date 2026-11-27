import { ceilDiv, centsToNano } from "@inrent/core";

/**
 * Cloud VPS pricing, in the same nano-USD as the rest of the wallet.
 *
 * A server costs its monthly price ÷ 730 per hour (730 ≈ hours in an average month), and never
 * more than the monthly price within one calendar month (UTC). Hours are counted from the moment
 * the server first runs. The worker charges whole elapsed hours every few hours; deleting a server
 * charges the hours used since the last charge, rounding a started hour up.
 */
export const HOURS_PER_MONTH = 730;
const HOUR_MS = 3_600_000;

export function monthlyNano(priceMonthlyCents: number): bigint {
  return centsToNano(priceMonthlyCents);
}

/** Hourly rate, rounded up to the next nano-dollar so 730 hours always reach the monthly price. */
export function hourlyNano(priceMonthlyCents: number): bigint {
  return ceilDiv(monthlyNano(priceMonthlyCents), BigInt(HOURS_PER_MONTH));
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
  from: Date;
  to: Date;
  final?: boolean;
  spentByPeriod?: Record<string, bigint>;
}): Accrual {
  const { priceMonthlyCents, from } = input;
  const elapsed = Math.max(0, input.to.getTime() - from.getTime());
  const hours = input.final ? Math.ceil(elapsed / HOUR_MS) : Math.floor(elapsed / HOUR_MS);
  const rate = hourlyNano(priceMonthlyCents);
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
export function orderDepositNano(priceMonthlyCents: number): bigint {
  return hourlyNano(priceMonthlyCents) * 24n;
}

/** Automated daily backups add this share of the plan price while they are on. */
export const BACKUP_SURCHARGE_PCT = 20;

/** Monthly price of a server right now: plan price plus the backup surcharge when backups are on. */
export function effectiveMonthlyCents(inst: {
  priceMonthlyCents: number;
  backupsEnabled: boolean;
}): number {
  return (
    inst.priceMonthlyCents +
    (inst.backupsEnabled ? Math.round((inst.priceMonthlyCents * BACKUP_SURCHARGE_PCT) / 100) : 0)
  );
}
