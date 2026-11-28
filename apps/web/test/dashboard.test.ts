import { describe, expect, it } from "vitest";
import { LEDGER_PRODUCT_SQL, ledgerProduct, monthLabelUtc, monthStartUtc, walletActivitySql } from "@/lib/dashboard";

describe("billing month", () => {
  it("starts on the first instant of the UTC month", () => {
    expect(monthStartUtc(new Date("2026-11-28T15:00:00Z")).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(monthStartUtc(new Date("2026-11-01T00:00:00Z")).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    // The last millisecond of a month still belongs to it.
    expect(monthStartUtc(new Date("2026-11-30T23:59:59.999Z")).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  it("follows UTC, not local time, across a year boundary", () => {
    expect(monthStartUtc(new Date("2026-12-31T23:59:59.999Z")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(monthStartUtc(new Date("2027-01-01T00:00:00Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(monthLabelUtc(new Date("2026-12-31T23:59:59.999Z"))).toBe("December 2026");
    expect(monthLabelUtc(new Date("2027-01-01T00:00:00Z"))).toBe("January 2027");
  });
});

describe("ledger product classification", () => {
  it("uses metadata.product when the writer set one", () => {
    expect(ledgerProduct("USAGE", "vps")).toBe("vps");
    expect(ledgerProduct("REFUND", "vps")).toBe("vps");
    expect(ledgerProduct("USAGE", "ai")).toBe("ai");
    // A product added later stays itself: never folded into AI usage or payments.
    expect(ledgerProduct("USAGE", "gpu")).toBe("gpu");
  });

  it("treats untagged usage as AI API and everything else as the wallet", () => {
    expect(ledgerProduct("USAGE", null)).toBe("ai");
    expect(ledgerProduct("USAGE", undefined)).toBe("ai");
    expect(ledgerProduct("USAGE", "")).toBe("ai");
    for (const type of ["PURCHASE", "AUTO_RECHARGE", "PROMO", "REFUND", "ADJUSTMENT"]) expect(ledgerProduct(type, null)).toBe("wallet");
  });

  it("keeps the SQL expression on the same rule", () => {
    const sql = LEDGER_PRODUCT_SQL.sql;
    expect(sql).toContain("nullif(metadata->>'product', '')");
    expect(sql).toContain("CASE WHEN type = 'USAGE' THEN 'ai' ELSE 'wallet' END");
  });
});

describe("wallet activity query", () => {
  const org = "00000000-0000-0000-0000-000000000001";
  const since = new Date("2026-09-01T00:00:00Z");

  it("rolls AI usage up by day only when AI rows can be shown", () => {
    for (const filter of ["all", "ai"] as const) expect(walletActivitySql(org, filter, since, 26).sql).toContain("GROUP BY date_trunc('day', \"createdAt\")");
    for (const filter of ["vps", "payments"] as const) {
      const q = walletActivitySql(org, filter, since, 26);
      expect(q.sql).not.toContain("GROUP BY");
      expect(q.sql).not.toContain("UNION");
    }
  });

  it("filters by product inside the query and binds every value", () => {
    expect(walletActivitySql(org, "all", since, 26).values).toEqual([org, since, org, since, 26]);
    expect(walletActivitySql(org, "ai", since, 26).values).toEqual([org, since, "ai", org, since, 26]);
    expect(walletActivitySql(org, "vps", since, 51).values).toEqual([org, since, "vps", 51]);
    expect(walletActivitySql(org, "payments", since, 26).values).toEqual([org, since, "wallet", 26]);
    // Per-request AI usage is never listed row by row.
    expect(walletActivitySql(org, "all", since, 26).sql).toContain("NOT (product = 'ai' AND type = 'USAGE')");
  });
});
