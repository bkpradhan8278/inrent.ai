import { describe, expect, it } from "vitest";
import { discountTerms, discountUntil, offerConditions } from "@/components/vps/discount";

describe("Cloud VPS discount wording", () => {
  it("states the discount and how long it lasts", () => {
    expect(
      discountTerms({ kind: "PERCENT", percentOff: 20, amountOffCents: null, durationMonths: 3 }),
    ).toBe("20% off for 3 months");
    expect(
      discountTerms({ kind: "PERCENT", percentOff: 50, amountOffCents: null, durationMonths: 1 }),
    ).toBe("50% off for 1 month");
    expect(
      discountTerms({
        kind: "FIXED",
        percentOff: null,
        amountOffCents: 20_000,
        durationMonths: null,
      }),
    ).toBe("₹200 off a month for the life of the server");
  });

  it("says when a discount ends, in India time", () => {
    expect(discountUntil(null)).toBe("for the life of the server");
    // 20:00 UTC on 3 March is already 4 March in India.
    expect(discountUntil("2027-03-03T20:00:00Z")).toBe("until 4 Mar 2027");
  });

  it("lists who an offer is for, with plan names", () => {
    const names = new Map([
      ["small", "Small"],
      ["medium", "Medium"],
    ]);
    const open = { planSlugs: [], allowCustom: true, newCustomersOnly: false, endsAt: null };
    expect(offerConditions(open)).toEqual([]);
    expect(offerConditions({ ...open, allowCustom: false })).toEqual([
      "plans only, not custom sizes",
    ]);
    expect(offerConditions({ ...open, planSlugs: ["small"], allowCustom: false }, names)).toEqual([
      "Small plan",
    ]);
    expect(
      offerConditions(
        {
          planSlugs: ["small", "medium", "big"],
          allowCustom: true,
          newCustomersOnly: true,
          endsAt: "2026-12-31T12:00:00Z",
        },
        names,
      ),
    ).toEqual([
      "new customers only",
      "Small, Medium and big plans and custom sizes",
      "order by 31 Dec 2026",
    ]);
  });
});
