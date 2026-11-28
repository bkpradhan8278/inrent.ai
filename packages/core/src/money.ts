/**
 * The account currency is the Indian rupee. Money is represented as BigInt nano-rupees
 * (₹1 = 1e9 nano) everywhere money moves: wallets, ledgers, limits and request charges.
 * Minor-unit columns (named "...Cents", e.g. VpsPlan.priceMonthlyCents) hold paise (₹1 = 100).
 *
 * AI catalog prices are provider list prices in US dollars per 1M tokens (decimal strings). They
 * are converted to rupees with the platform USD→INR rate (setting "fx.usd_inr") before a request
 * is priced — see convertDecimal. All arithmetic is exact integer math, never floating point.
 */

export const CURRENCY = "INR";
export const CURRENCY_SYMBOL = "₹";
export const NANO_PER_RUPEE = 1_000_000_000n;
export const NANO_PER_PAISA = 10_000_000n;

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/** Parses a decimal string and returns value × 10^scale as a BigInt (truncating extra digits is refused). */
export function parseDecimalScaled(value: string | number, scale: number): bigint {
  const str = typeof value === "number" ? numberToPlainString(value) : value.trim();
  if (!DECIMAL_RE.test(str)) {
    throw new Error(`Invalid decimal value: ${String(value)}`);
  }
  const negative = str.startsWith("-");
  const unsigned = negative ? str.slice(1) : str;
  const [whole = "0", frac = ""] = unsigned.split(".");
  if (frac.length > scale) {
    const extra = frac.slice(scale);
    if (/[1-9]/.test(extra)) {
      throw new Error(`Decimal ${str} has more than ${scale} significant fractional digits`);
    }
  }
  const fracPadded = (frac + "0".repeat(scale)).slice(0, scale);
  const result = BigInt(whole) * 10n ** BigInt(scale) + BigInt(fracPadded || "0");
  return negative ? -result : result;
}

function numberToPlainString(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Invalid number: ${n}`);
  // Avoid exponent notation for small/large numbers.
  const s = n.toString();
  if (!/e/i.test(s)) return s;
  return n.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

/** "12.5" rupees → nano-rupees. */
export function rupeesToNano(rupees: string | number): bigint {
  return parseDecimalScaled(rupees, 9);
}

/** Paise (minor units) → nano-rupees. */
export function paiseToNano(paise: number | bigint): bigint {
  return BigInt(paise) * NANO_PER_PAISA;
}

/** Converts nano-rupees to a fixed decimal rupee string ("12.34"), rounding half away from zero. */
export function nanoToDecimalString(nano: bigint, decimals = 2): string {
  const negative = nano < 0n;
  const abs = negative ? -nano : nano;
  const scale = 10n ** BigInt(9 - decimals);
  let rounded = abs / scale;
  if ((abs % scale) * 2n >= scale) rounded += 1n;
  const base = 10n ** BigInt(decimals);
  const whole = rounded / base;
  const frac = (rounded % base).toString().padStart(decimals, "0");
  const body = decimals > 0 ? `${whole}.${frac}` : `${whole}`;
  return negative && rounded !== 0n ? `-${body}` : body;
}

/** Indian digit grouping: "1234567" → "12,34,567". */
export function groupIndian(whole: string): string {
  if (whole.length <= 3) return whole;
  const head = whole.slice(0, -3);
  return `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${whole.slice(-3)}`;
}

/** Human formatting: "₹1,23,456.78"; amounts under one paisa keep more precision ("₹0.000412"). */
export function formatMoney(nano: bigint, opts: { precise?: boolean } = {}): string {
  const abs = nano < 0n ? -nano : nano;
  let decimals = 2;
  if (opts.precise || (abs > 0n && abs < NANO_PER_PAISA)) decimals = 6;
  const s = nanoToDecimalString(nano, decimals);
  const [whole, frac] = s.replace("-", "").split(".");
  const sign = s.startsWith("-") ? "-" : "";
  return `${sign}${CURRENCY_SYMBOL}${groupIndian(whole ?? "0")}${frac !== undefined ? `.${frac}` : ""}`;
}

/** Paise → "₹529" or "₹1,049.50" (whole rupees drop the ".00"). Null → "—". */
export function formatPaise(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return "—";
  const negative = paise < 0;
  const abs = Math.abs(Math.round(paise));
  const whole = groupIndian(String(Math.floor(abs / 100)));
  const frac = abs % 100;
  return `${negative ? "-" : ""}${CURRENCY_SYMBOL}${whole}${frac ? `.${String(frac).padStart(2, "0")}` : ""}`;
}

/** Ceil division for non-negative bigints. */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error("Division by non-positive bigint");
  if (a <= 0n) return a / b;
  return (a + b - 1n) / b;
}

export function maxBigInt(...values: bigint[]): bigint {
  return values.reduce((m, v) => (v > m ? v : m));
}

export function minBigInt(...values: bigint[]): bigint {
  return values.reduce((m, v) => (v < m ? v : m));
}

/**
 * Multiplies a non-negative decimal string by a positive decimal rate and rounds UP to `scale`
 * fractional digits, exactly. Turns a USD catalog price into rupees:
 * convertDecimal("0.15", "90", 6) === "13.5". Rounding up means a converted price never charges
 * less than the provider cost.
 */
export function convertDecimal(value: string, rate: string, scale: number): string {
  const v = parseDecimalScaled(value, 12);
  const r = parseDecimalScaled(rate, 6);
  if (r <= 0n) throw new Error("Conversion rate must be positive");
  if (v < 0n) throw new Error("Cannot convert a negative price");
  const scaled = ceilDiv(v * r, 10n ** BigInt(18 - scale)); // v·r is scaled by 10^18
  const base = 10n ** BigInt(scale);
  const frac = (scaled % base).toString().padStart(scale, "0").replace(/0+$/, "");
  return frac ? `${scaled / base}.${frac}` : `${scaled / base}`;
}

/** Formats a price per 1M tokens (already in rupees) for display, e.g. "₹13.5". Exact — no float rounding. */
export function formatPerMillion(price: string | null | undefined): string | null {
  if (price === null || price === undefined) return null;
  const str = String(price).trim();
  if (!DECIMAL_RE.test(str)) return null;
  const [whole = "0", frac = ""] = str.split(".");
  const trimmed = frac.replace(/0+$/, "");
  const wholeNorm = whole.replace(/^(-?)0+(?=\d)/, "$1");
  return trimmed ? `${CURRENCY_SYMBOL}${groupIndian(wholeNorm)}.${trimmed}` : `${CURRENCY_SYMBOL}${groupIndian(wholeNorm)}`;
}
