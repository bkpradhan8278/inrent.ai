/** Client-safe formatters. Money values arrive from the server as decimal rupee strings. */

export function formatNumber(n: number, opts: Intl.NumberFormatOptions = {}): string {
  return new Intl.NumberFormat("en-US", opts).format(n);
}

export function formatCompact(n: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

/** "1234.5" → "₹1,234.50" (Indian digit grouping); amounts under one paisa keep 6 decimals. */
export function formatRupees(rupees: string | number | null | undefined, opts: { precise?: boolean } = {}): string {
  if (rupees === null || rupees === undefined || rupees === "") return "—";
  const n = Number(rupees);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const digits = opts.precise || (abs > 0 && abs < 0.01) ? 6 : 2;
  return `${n < 0 ? "-" : ""}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}

export function formatPerMillion(price: string | null | undefined): string | null {
  if (price === null || price === undefined) return null;
  const [w = "0", f = ""] = price.split(".");
  const frac = f.replace(/0+$/, "");
  const whole = Number(w).toLocaleString("en-IN");
  return frac ? `₹${whole}.${frac}` : `₹${whole}`;
}

/**
 * Dates and times are shown in India Standard Time, whoever renders them. A fixed zone makes the
 * text the same on the server (UTC in production) and in the browser, so a client component's
 * server HTML hydrates without a mismatch (React error #418). INRENT's account currency, billing
 * days and lifecycle dates are Indian too (formatLifecycleDate). A caller may pass its own zone.
 * Customers and integrators outside India read these pages too, so any output that carries a time
 * of day must also say its zone (formatDateTime adds "GMT+5:30"; a custom format adds "IST").
 */
export const DISPLAY_TIME_ZONE = "Asia/Kolkata";

export function formatDate(d: string | Date, opts: Intl.DateTimeFormatOptions = { dateStyle: "medium" }): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: DISPLAY_TIME_ZONE, ...opts }).format(typeof d === "string" ? new Date(d) : d);
}

/** "Nov 29, 2026, 5:09:12 PM GMT+5:30": the zone is named ("long" time style; Intl does not allow timeZoneName with timeStyle). */
export function formatDateTime(d: string | Date): string {
  return formatDate(d, { dateStyle: "medium", timeStyle: "long" });
}

/**
 * "3 minutes ago". Depends on the clock, so in a client component render it with <TimeAgo>
 * (components/ui/time-ago.tsx), which hydrates without a mismatch and keeps itself current.
 */
export function formatRelative(d: string | Date, now: number = Date.now()): string {
  const date = typeof d === "string" ? new Date(d) : d;
  const diff = (date.getTime() - now) / 1000;
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const abs = Math.abs(diff);
  if (abs < 60) return rtf.format(Math.round(diff), "second");
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), "day");
  return formatDate(date);
}

export function formatContext(tokens: number | null | undefined): string | null {
  if (!tokens) return null;
  if (tokens >= 1_000_000) return `${+(tokens / 1_048_576).toFixed(tokens % 1_048_576 === 0 ? 0 : 1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1024)}K`;
  return String(tokens);
}

/**
 * An IP address as people write it. Better Auth stores IPv6 fully expanded
 * ("2401:4900:1c2a:0000:0000:0000:0000:0000"); this gives the short form ("2401:4900:1c2a::").
 * Anything that is not a plain eight-group IPv6 address comes back unchanged.
 */
export function formatIp(ip: string): string {
  const groups = ip.split(":");
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return ip;
  const short = groups.map((g) => g.replace(/^0+(?=.)/, "").toLowerCase());
  // The longest run of two or more zero groups (the first one on a tie) becomes "::".
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (short[i] !== "0") { i++; continue; }
    let j = i;
    while (j < 8 && short[j] === "0") j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  if (best < 0) return short.join(":");
  return `${short.slice(0, best).join(":")}::${short.slice(best + bestLen).join(":")}`;
}

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}
