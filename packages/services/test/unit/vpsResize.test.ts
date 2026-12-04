import { describe, expect, it } from "vitest";
import { resizeUnavailableReason } from "../../src/vps/manage";

/** Resize availability: the console shows the reason instead of plans resizeInstance would refuse. */
describe("resizeUnavailableReason", () => {
  it("refuses staff test servers (free, never moved onto a priced plan)", () => {
    expect(resizeUnavailableReason({ staffTest: true, priceMonthlyCents: 0 })).toMatch(/Staff test servers cannot be resized/);
    // Either mark is enough: a free server is a staff test server.
    expect(resizeUnavailableReason({ staffTest: true, priceMonthlyCents: 87_900 })).not.toBeNull();
    expect(resizeUnavailableReason({ staffTest: false, priceMonthlyCents: 0 })).not.toBeNull();
  });

  it("allows customers' servers", () => {
    expect(resizeUnavailableReason({ staffTest: false, priceMonthlyCents: 87_900 })).toBeNull();
    // Free only because of a 100% discount: the list price is what counts.
    expect(
      resizeUnavailableReason({ staffTest: false, priceMonthlyCents: 0, listPriceMonthlyCents: 104_900 }),
    ).toBeNull();
    expect(
      resizeUnavailableReason({ staffTest: true, priceMonthlyCents: 0, listPriceMonthlyCents: 104_900 }),
    ).not.toBeNull();
  });
});
