import { describe, expect, it } from "vitest";
import { Prisma } from "@inrent/db";
import { computeCost, customerPricePerMTok } from "@inrent/core";
import { priceToConfig } from "../../src/catalog";
import { changeCost, effectiveMonthlyCents, orderRequiredNano, paidAfterChange, shortfallCents } from "../../src/vps/pricing";

const RUPEE = 1_000_000_000n;
const PAISA = 10_000_000n;

describe("Cloud VPS monthly prices in rupees", () => {
  it("adds the 20% backup surcharge", () => {
    expect(effectiveMonthlyCents({ priceMonthlyCents: 52_900, backupsEnabled: true })).toBe(63_480);
    expect(effectiveMonthlyCents({ priceMonthlyCents: 52_900, backupsEnabled: false })).toBe(52_900);
  });

  it("needs the whole charge in the wallet, and a day of the list price whatever the discount", () => {
    expect(orderRequiredNano(72_900, 72_900)).toBe(72_900n * PAISA);
    expect(orderRequiredNano(0, 60_000)).toBe(20n * RUPEE);
    expect(shortfallCents(729n * RUPEE, 500n * RUPEE - 1n)).toBe(22_901);
    expect(shortfallCents(729n * RUPEE, 729n * RUPEE)).toBe(0);
  });

  it("charges a change only for what the period was not paid for", () => {
    const end = new Date("2027-01-31T00:00:00Z");
    const now = new Date("2027-01-15T12:00:00Z"); // half of the 31 days left
    const paid = {
      billedThrough: end,
      billingAnchorAt: new Date("2026-12-31T00:00:00Z"),
      periodPriceCents: 50_000,
      backupsPaidThrough: null,
      backupsPriceCents: null,
    };
    const big = { priceMonthlyCents: 100_000, backupsEnabled: true };
    expect(changeCost(paid, big, now)).toEqual({ serverCents: 25_000, backupsCents: 10_000, totalCents: 35_000 });
    const after = { ...paid, ...paidAfterChange(paid, big) };
    expect(changeCost(after, big, now).totalCents).toBe(0);
    // Down, then up again: still paid.
    const small = { priceMonthlyCents: 50_000, backupsEnabled: true };
    expect(changeCost(after, small, now).totalCents).toBe(0);
    expect(changeCost({ ...after, ...paidAfterChange(after, small) }, big, now).totalCents).toBe(0);
    // Backups paid on the small price owe the difference on the big one.
    const onSmall = { ...paid, ...paidAfterChange(paid, small) };
    expect(changeCost(onSmall, big, now)).toMatchObject({ serverCents: 25_000, backupsCents: 5_000 });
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
