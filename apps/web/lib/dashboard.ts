import "server-only";
import { groupIndian, nanoToDecimalString } from "@inrent/core";
import { Prisma } from "@inrent/db";
import type { UsageOverview } from "@inrent/services";
import type { ChartPoint } from "@/components/dashboard/charts";

/** Rupee amount for display, with Indian digit grouping: "12,34,567.89" (prefix it with ₹). */
export const rupees = (nano: bigint | null | undefined, digits = 2) => {
  const s = nanoToDecimalString(nano ?? 0n, digits);
  const negative = s.startsWith("-");
  const [whole = "0", frac] = s.replace("-", "").split(".");
  return `${negative ? "-" : ""}${groupIndian(whole)}${frac !== undefined ? `.${frac}` : ""}`;
};

/** Plain decimal rupee string for form inputs ("1234.50", no grouping). */
export const rupeesPlain = (nano: bigint | null | undefined, digits = 2) => nanoToDecimalString(nano ?? 0n, digits);

export function toChartPoints(overview: UsageOverview): ChartPoint[] {
  return overview.series.map((p) => ({
    date: p.date,
    requests: p.requests,
    errors: p.errors,
    tokens: p.inputTokens + p.outputTokens,
    spendInr: Number(nanoToDecimalString(p.spendNano, 6)),
    latencyMs: p.avgLatencyMs,
  }));
}

export function pct(n: number, digits = 1) {
  return `${(n * 100).toFixed(digits)}%`;
}

/** Reads a `days` search param, clamped to the supported windows. */
export function parseDays(v: string | undefined, fallback = 30) {
  const n = Number(v);
  return [7, 14, 30, 90].includes(n) ? n : fallback;
}

/** First instant of the current calendar month in UTC — the billing month everywhere in INRENT. */
export function monthStartUtc(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** "November 2026" for the current UTC billing month. */
export function monthLabelUtc(d = new Date()): string {
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/**
 * Which product a wallet ledger entry belongs to. Product charges carry `metadata.product`
 * (Cloud VPS writes "vps"); AI API usage predates that field, so a USAGE entry without it is AI.
 * Everything else — purchases, auto-recharges, refunds, promotional credit, adjustments — is the
 * wallet itself. A product INRENT adds later keeps its own `metadata.product` value, so it is never
 * mistaken for AI usage or for a payment.
 */
export type LedgerProduct = "ai" | "vps" | "wallet";

export const PRODUCT_LABEL: Record<LedgerProduct, string> = { ai: "AI API", vps: "Cloud VPS", wallet: "Wallet" };

export const PRODUCT_BADGE: Record<LedgerProduct, "iris" | "accent" | "neutral"> = { ai: "iris", vps: "accent", wallet: "neutral" };

export function ledgerProduct(type: string, metadataProduct: string | null | undefined): string {
  if (metadataProduct) return metadataProduct;
  return type === "USAGE" ? "ai" : "wallet";
}

/**
 * `ledgerProduct()` as SQL over a "CreditTransaction" row, so the database can filter and group by
 * product. Keep the two in step: test/dashboard.test.ts checks the JS rule, and the expression
 * mirrors it case for case (an empty `metadata.product` counts as missing, as it does in JS).
 */
export const LEDGER_PRODUCT_SQL = Prisma.sql`coalesce(nullif(metadata->>'product', ''), CASE WHEN type = 'USAGE' THEN 'ai' ELSE 'wallet' END)`;

/** Wallet activity filters. "payments" is everything that is not product usage. */
export const ACTIVITY_FILTERS = [
  { id: "all", label: "All" },
  { id: "ai", label: "AI API" },
  { id: "vps", label: "Cloud VPS" },
  { id: "payments", label: "Payments" },
] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number]["id"];

const ACTIVITY_PRODUCT: Record<Exclude<ActivityFilter, "all">, LedgerProduct> = { ai: "ai", vps: "vps", payments: "wallet" };

/**
 * The wallet activity query: ledger entries since `since`, newest first, at most `take` rows.
 * AI API usage (one ledger row per request) is summed into one row per UTC day with id
 * `ai-YYYY-MM-DD`; every other entry is listed as it is. The product filter is applied inside each
 * branch, so filtering to Cloud VPS or payments never reads or groups the per-request AI rows.
 */
export function walletActivitySql(organizationId: string, filter: ActivityFilter, since: Date, take: number): Prisma.Sql {
  const scope = Prisma.sql`"organizationId" = ${organizationId}::uuid AND "createdAt" >= ${since}`;
  const only = filter === "all" ? Prisma.empty : Prisma.sql`AND product = ${ACTIVITY_PRODUCT[filter]}`;
  const entries = Prisma.sql`
    SELECT id, at, type, description, amount, 1 AS count, product, "instanceId"
    FROM (
      SELECT id::text AS id, "createdAt" AS at, type::text AS type, description, "amountNano" AS amount,
             ${LEDGER_PRODUCT_SQL} AS product, metadata->>'instanceId' AS "instanceId"
      FROM "CreditTransaction"
      WHERE ${scope}
    ) e
    WHERE NOT (product = 'ai' AND type = 'USAGE') ${only}`;
  const aiDays = Prisma.sql`
    SELECT 'ai-' || to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD'), max("createdAt"), 'USAGE', NULL, sum("amountNano")::bigint, count(*)::int, 'ai', NULL
    FROM "CreditTransaction"
    WHERE ${scope} AND type = 'USAGE' AND ${LEDGER_PRODUCT_SQL} = 'ai'
    GROUP BY date_trunc('day', "createdAt")`;
  const body = filter === "all" || filter === "ai" ? Prisma.sql`${entries} UNION ALL ${aiDays}` : entries;
  return Prisma.sql`SELECT * FROM (${body}) rows ORDER BY at DESC, id DESC LIMIT ${take}`;
}
