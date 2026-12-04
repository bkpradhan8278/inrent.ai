import { describe, expect, it } from "vitest";
import {
  addMonthsUtc,
  applyVpsDiscount,
  couponTermsProblem,
  formatVpsDiscount,
  formatVpsDiscountDuration,
  normalizeCouponCode,
  vpsListPrice,
  type VpsCouponTermsInput,
} from "../src/vpsDiscounts";

describe("discount maths", () => {
  const linux = { baseMonthlyCents: 104_900, baseHourlyCents: null, licenseMonthlyCents: 0 };

  it("no discount: the list price", () => {
    expect(applyVpsDiscount(linux, null)).toEqual({
      listMonthlyCents: 104_900,
      listHourlyCents: null,
      monthlyCents: 104_900,
      hourlyCents: null,
      discountCents: 0,
    });
  });

  it("percent rounds the discounted price down to the paisa", () => {
    // ₹1,049 less 33% = ₹702.83 exactly; 104,901 paise × 0.67 = 70,283.67 → 70,283.
    expect(applyVpsDiscount(linux, { kind: "PERCENT", percentOff: 33 }).monthlyCents).toBe(70_283);
    expect(
      applyVpsDiscount({ ...linux, baseMonthlyCents: 104_901 }, { kind: "PERCENT", percentOff: 33 })
        .monthlyCents,
    ).toBe(70_283);
    expect(applyVpsDiscount(linux, { kind: "PERCENT", percentOff: 100 })).toMatchObject({
      monthlyCents: 0,
      discountCents: 104_900,
    });
  });

  it("fixed takes the amount off, never below 0", () => {
    expect(applyVpsDiscount(linux, { kind: "FIXED", amountOffCents: 20_000 })).toMatchObject({
      monthlyCents: 84_900,
      discountCents: 20_000,
    });
    expect(applyVpsDiscount(linux, { kind: "FIXED", amountOffCents: 500_000 })).toMatchObject({
      monthlyCents: 0,
      discountCents: 104_900,
    });
  });

  it("never discounts the Windows licence", () => {
    const windows = {
      baseMonthlyCents: 200_000,
      baseHourlyCents: 300,
      licenseMonthlyCents: 73_000,
    };
    expect(vpsListPrice(windows)).toEqual({ monthlyCents: 273_000, hourlyCents: 400 });
    const half = applyVpsDiscount(windows, { kind: "PERCENT", percentOff: 50 });
    expect(half).toEqual({
      listMonthlyCents: 273_000,
      listHourlyCents: 400,
      monthlyCents: 100_000 + 73_000,
      hourlyCents: 150 + 100,
      discountCents: 100_000,
    });
    const all = applyVpsDiscount(windows, { kind: "FIXED", amountOffCents: 1_000_000 });
    expect(all).toMatchObject({ monthlyCents: 73_000, hourlyCents: 100 });
  });

  it("discounts an explicit hourly price the same way", () => {
    const plan = { baseMonthlyCents: 73_000, baseHourlyCents: 110, licenseMonthlyCents: 0 };
    expect(applyVpsDiscount(plan, { kind: "PERCENT", percentOff: 25 }).hourlyCents).toBe(82); // 82.5 ↓
    // ₹100 a month off = 13.7 paise an hour → 14 off (rounded up, the customer never pays more).
    expect(applyVpsDiscount(plan, { kind: "FIXED", amountOffCents: 10_000 }).hourlyCents).toBe(96);
  });
});

describe("coupon codes and terms", () => {
  const ok: VpsCouponTermsInput = {
    code: "LAUNCH20",
    name: "Launch offer",
    kind: "PERCENT",
    percentOff: 20,
    amountOffCents: null,
    durationMonths: 3,
    autoApply: false,
    startsAt: null,
    endsAt: null,
    maxRedemptions: null,
    perOrgLimit: 1,
  };

  it("normalizes codes", () => {
    expect(normalizeCouponCode("  launch20 ")).toBe("LAUNCH20");
  });

  it("accepts sensible terms and explains bad ones", () => {
    expect(couponTermsProblem(ok)).toBeNull();
    expect(couponTermsProblem({ ...ok, code: null, autoApply: true })).toBeNull();
    expect(couponTermsProblem({ ...ok, autoApply: true })).toMatch(/no code/);
    expect(couponTermsProblem({ ...ok, code: null })).toMatch(/Enter a coupon code/);
    expect(couponTermsProblem({ ...ok, code: "AB" })).toMatch(/3–32/);
    expect(couponTermsProblem({ ...ok, code: "SAVE 20" })).toMatch(/3–32/);
    expect(couponTermsProblem({ ...ok, percentOff: 0 })).toMatch(/1 to 100/);
    expect(couponTermsProblem({ ...ok, percentOff: 101 })).toMatch(/1 to 100/);
    expect(
      couponTermsProblem({ ...ok, kind: "FIXED", percentOff: null, amountOffCents: 0 }),
    ).toMatch(/amount/);
    expect(
      couponTermsProblem({ ...ok, kind: "FIXED", percentOff: null, amountOffCents: 20_000 }),
    ).toBeNull();
    expect(couponTermsProblem({ ...ok, durationMonths: 37 })).toMatch(/1–36/);
    expect(couponTermsProblem({ ...ok, durationMonths: null })).toBeNull();
    expect(
      couponTermsProblem({
        ...ok,
        startsAt: new Date("2027-01-02"),
        endsAt: new Date("2027-01-01"),
      }),
    ).toMatch(/after the start/);
    expect(couponTermsProblem({ ...ok, perOrgLimit: 0 })).toMatch(/per organization/);
    expect(couponTermsProblem({ ...ok, maxRedemptions: 0 })).toMatch(/Total uses/);
  });

  it("describes a discount", () => {
    expect(formatVpsDiscount({ kind: "PERCENT", percentOff: 20 })).toBe("20% off");
    expect(formatVpsDiscount({ kind: "FIXED", amountOffCents: 20_000 })).toBe("₹200 off a month");
    expect(formatVpsDiscountDuration(1)).toBe("for 1 month");
    expect(formatVpsDiscountDuration(null)).toBe("for the life of the server");
  });
});

describe("addMonthsUtc", () => {
  it("adds calendar months, clamping the day", () => {
    expect(addMonthsUtc(new Date("2026-01-31T10:30:00Z"), 1).toISOString()).toBe(
      "2026-02-28T10:30:00.000Z",
    );
    expect(addMonthsUtc(new Date("2028-01-31T00:00:00Z"), 1).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    expect(addMonthsUtc(new Date("2026-12-04T09:00:00Z"), 3).toISOString()).toBe(
      "2027-03-04T09:00:00.000Z",
    );
    expect(addMonthsUtc(new Date("2026-03-31T00:00:00Z"), 12).toISOString()).toBe(
      "2027-03-31T00:00:00.000Z",
    );
    expect(addMonthsUtc(new Date("2026-05-31T00:00:00Z"), 1).toISOString()).toBe(
      "2026-06-30T00:00:00.000Z",
    );
  });
});
