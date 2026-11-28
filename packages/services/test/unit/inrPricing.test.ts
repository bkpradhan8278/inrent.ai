import { describe, expect, it } from "vitest";
import { Prisma } from "@inrent/db";
import { computeCost, customerPricePerMTok } from "@inrent/core";
import { priceToConfig } from "../../src/catalog";
import { accrue, effectivePrice, hourlyNano, orderDepositNano } from "../../src/vps/pricing";

const RUPEE = 1_000_000_000n;
const PAISA = 10_000_000n;

describe("Cloud VPS prices in rupees with an explicit hourly rate", () => {
  const nano = { priceMonthlyCents: 52_900, priceHourlyCents: 98 }; // ₹529/mo, ₹0.98/h

  it("charges the explicit hourly price", () => {
    expect(hourlyNano(nano)).toBe(98n * PAISA);
    expect(orderDepositNano(nano)).toBe(98n * PAISA * 24n);
  });

  it("falls back to monthly ÷ 730 without an hourly price", () => {
    expect(hourlyNano({ priceMonthlyCents: 52_900 })).toBe(hourlyNano(52_900));
    expect(hourlyNano({ priceMonthlyCents: 73_000, priceHourlyCents: null })).toBe(100n * PAISA);
  });

  it("never charges more than the monthly price in a calendar month", () => {
    const from = new Date("2026-12-01T00:00:00Z");
    const bill = accrue({ ...nano, from, to: new Date("2026-12-31T00:00:00Z") }); // 720 hours
    expect(bill.hours).toBe(720);
    expect(bill.totalNano).toBe(529n * RUPEE); // 720 × ₹0.98 = ₹705.60, capped at ₹529
    const short = accrue({ ...nano, from, to: new Date("2026-12-01T10:00:00Z") });
    expect(short.totalNano).toBe(980n * PAISA); // 10 hours × ₹0.98
  });

  it("adds the 20% backup surcharge to both prices", () => {
    expect(effectivePrice({ ...nano, backupsEnabled: true })).toEqual({ priceMonthlyCents: 63_480, priceHourlyCents: 118 });
    expect(effectivePrice({ ...nano, backupsEnabled: false })).toEqual({ priceMonthlyCents: 52_900, priceHourlyCents: 98 });
    expect(effectivePrice({ priceMonthlyCents: 52_900, backupsEnabled: true }).priceHourlyCents).toBeNull();
  });
});

describe("AI catalog prices are converted from USD to rupees", () => {
  const row = (over: Record<string, unknown> = {}) =>
    ({
      currency: "USD",
      inputPerMTok: new Prisma.Decimal("0.15"),
      outputPerMTok: new Prisma.Decimal("0.6"),
      cachedInputPerMTok: null,
      reasoningPerMTok: null,
      perImage: new Prisma.Decimal("0.04"),
      perRequest: null,
      platformMarkupPct: new Prisma.Decimal("5.5"),
      ...over,
    }) as unknown as Parameters<typeof priceToConfig>[0];

  it("multiplies every price by the rate, exactly", () => {
    expect(priceToConfig(row(), "90")).toEqual({
      inputPerMTok: "13.5",
      outputPerMTok: "54",
      cachedInputPerMTok: null,
      reasoningPerMTok: null,
      perImage: "3.6",
      perRequest: null,
      platformMarkupPct: "5.5",
    });
  });

  it("rounds a converted price up, never down", () => {
    expect(priceToConfig(row({ inputPerMTok: new Prisma.Decimal("0.000001") }), "88.3333")!.inputPerMTok).toBe("0.000089");
  });

  it("shows a per-image price converted at a rate with decimals without throwing", () => {
    // $0.035 × 83.3333 = ₹2.9166655 — 7 fractional digits, more than a per-token price keeps.
    const config = priceToConfig(row({ perImage: new Prisma.Decimal("0.035"), platformMarkupPct: new Prisma.Decimal("0") }), "83.3333")!;
    expect(config.perImage).toBe("2.9166655");
    // The public catalog (toPublic) shows perImage at scale 9.
    expect(customerPricePerMTok(config.perImage, config.platformMarkupPct, 9)).toBe("2.9166655");
    expect(customerPricePerMTok(config.inputPerMTok, config.platformMarkupPct)).toBe("12.499995");
  });

  it("leaves prices already in rupees unchanged", () => {
    expect(priceToConfig(row({ currency: "INR" }), "90")!.inputPerMTok).toBe("0.15");
  });

  it("charges a request in nano-rupees", () => {
    // 1M input + 1M output tokens at $0.15 / $0.60 → ₹13.50 + ₹54 = ₹67.50, +5.5% markup = ₹71.2125
    const cost = computeCost(priceToConfig(row(), "90")!, { inputTokens: 1_000_000, outputTokens: 1_000_000 }, { billingMode: "PLATFORM" });
    expect(cost.listCostNano).toBe(67_500_000_000n);
    expect(cost.userChargeNano).toBe(71_212_500_000n);
  });
});
