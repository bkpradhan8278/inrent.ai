import { describe, expect, it } from "vitest";
import {
  computeGst,
  financialYearOf,
  formatGstRate,
  formatInvoiceNumber,
  GST_DEFAULT_INVOICE_PREFIX,
  GST_DEFAULT_RATE_BP,
  GST_DEFAULT_SAC_CODE,
  gstinCheckChar,
  gstStateName,
  istDateString,
  parseGstRatePct,
  parseGstSettings,
  placeOfSupplyLabel,
  rupeesInWords,
  validateGstin,
} from "../src/gst";

describe("GSTIN validation", () => {
  it("accepts well-formed GSTINs with a correct check character", () => {
    for (const g of ["27AAPFU0939F1ZV", "29AAGCB7383J1Z4", "24AAACC1206D1ZM"]) {
      const r = validateGstin(g);
      expect(r).toMatchObject({ ok: true, gstin: g, stateCode: g.slice(0, 2), pan: g.slice(2, 12) });
    }
  });

  it("normalizes case and spaces", () => {
    expect(validateGstin(" 29aagcb7383j1z4 ")).toMatchObject({ ok: true, gstin: "29AAGCB7383J1Z4" });
  });

  it("rejects a wrong check character, a bad shape and an unknown state code", () => {
    expect(validateGstin("29AAGCB7383J1Z5")).toMatchObject({ ok: false, error: expect.stringMatching(/last character/) });
    expect(validateGstin("29AAGCB7383J1Z")).toMatchObject({ ok: false, error: expect.stringMatching(/15 characters/) });
    expect(validateGstin("29AAGC17383J1Z4")).toMatchObject({ ok: false });
    expect(validateGstin("29AAGCB7383J1A4")).toMatchObject({ ok: false }); // 14th must be Z
    const bogusState = "99AAGCB7383J1Z";
    expect(validateGstin(bogusState + gstinCheckChar(bogusState))).toMatchObject({ ok: false, error: expect.stringMatching(/state code/) });
  });

  it("computes the check character the GSTN way", () => {
    expect(gstinCheckChar("27AAPFU0939F1Z")).toBe("V");
    expect(gstinCheckChar("29AAGCB7383J1Z")).toBe("4");
  });
});

describe("GST rate", () => {
  it("parses percentages to basis points", () => {
    expect(parseGstRatePct("18")).toBe(1800);
    expect(parseGstRatePct("12.5")).toBe(1250);
    expect(parseGstRatePct("0")).toBe(0);
    expect(parseGstRatePct("28")).toBe(2800);
    expect(parseGstRatePct("28.01")).toBeNull();
    expect(parseGstRatePct("18.005")).toBeNull();
    expect(parseGstRatePct("-1")).toBeNull();
    expect(parseGstRatePct("abc")).toBeNull();
    expect(parseGstRatePct(undefined)).toBeNull();
  });

  it("formats basis points back", () => {
    expect(formatGstRate(1800)).toBe("18");
    expect(formatGstRate(1250)).toBe("12.5");
    expect(formatGstRate(625)).toBe("6.25");
    expect(formatGstRate(900)).toBe("9");
    expect(formatGstRate(900.5)).toBe("9.005");
  });
});

describe("GST split", () => {
  it("charges CGST + SGST when the buyer is in the seller's state", () => {
    const g = computeGst({ taxablePaise: 100_000, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" });
    expect(g).toEqual({
      taxablePaise: 100_000,
      rateBp: 1800,
      supply: "intra",
      placeOfSupply: "29",
      cgstPaise: 9_000,
      sgstPaise: 9_000,
      igstPaise: 0,
      taxPaise: 18_000,
      totalPaise: 118_000,
    });
  });

  it("charges IGST for another state", () => {
    const g = computeGst({ taxablePaise: 100_000, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "27" });
    expect(g).toMatchObject({ supply: "inter", placeOfSupply: "27", cgstPaise: 0, sgstPaise: 0, igstPaise: 18_000, totalPaise: 118_000 });
  });

  it("charges IGST when the buyer's state is unknown or invalid", () => {
    for (const buyerStateCode of [null, undefined, "", "99"]) {
      const g = computeGst({ taxablePaise: 50_000, rateBp: 1800, sellerStateCode: "29", buyerStateCode });
      expect(g).toMatchObject({ supply: "inter", placeOfSupply: null, igstPaise: 9_000, totalPaise: 59_000 });
    }
  });

  it("charges IGST when the seller's state is not set", () => {
    expect(computeGst({ taxablePaise: 10_000, rateBp: 1800, sellerStateCode: "", buyerStateCode: "29" }).supply).toBe("inter");
  });

  it("rounds each component to the nearest paisa, half up", () => {
    // ₹100.01 at 18%: IGST 1800.18 paise → 1800; each half 900.09 → 900.
    expect(computeGst({ taxablePaise: 10_001, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "07" }).igstPaise).toBe(1_800);
    // ₹100.03: IGST 1800.54 → 1801; halves 900.27 → 900 each, so intra-state totals one paisa less.
    expect(computeGst({ taxablePaise: 10_003, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "07" }).igstPaise).toBe(1_801);
    const intra = computeGst({ taxablePaise: 10_003, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" });
    expect([intra.cgstPaise, intra.sgstPaise, intra.taxPaise, intra.totalPaise]).toEqual([900, 900, 1_800, 11_803]);
    // Exactly half a paisa rounds up: 25 paise at 18% = 4.5 → 5; halves 2.25 → 2.
    expect(computeGst({ taxablePaise: 25, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "07" }).igstPaise).toBe(5);
    expect(computeGst({ taxablePaise: 25, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" }).cgstPaise).toBe(2);
    // An odd half rate (12.5% → 6.25% each).
    const odd = computeGst({ taxablePaise: 100_000, rateBp: 1250, sellerStateCode: "29", buyerStateCode: "29" });
    expect([odd.cgstPaise, odd.sgstPaise, odd.totalPaise]).toEqual([6_250, 6_250, 112_500]);
  });

  it("is exact at the purchase limit", () => {
    const g = computeGst({ taxablePaise: 50_000_000, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "33" });
    expect(g.igstPaise).toBe(9_000_000);
    expect(g.totalPaise).toBe(59_000_000);
  });

  it("refuses invalid input", () => {
    expect(() => computeGst({ taxablePaise: -1, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" })).toThrow();
    expect(() => computeGst({ taxablePaise: 1.5, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" })).toThrow();
    expect(() => computeGst({ taxablePaise: 100, rateBp: 2801, sellerStateCode: "29", buyerStateCode: "29" })).toThrow();
  });
});

describe("GST settings", () => {
  it("defaults to off, 18%, the default prefix and SAC", () => {
    expect(parseGstSettings({})).toEqual({
      enabled: false,
      invoicesEnabled: false,
      rateBp: GST_DEFAULT_RATE_BP,
      sellerLegalName: "",
      sellerGstin: "",
      sellerStateCode: "",
      sellerAddress: "",
      invoicePrefix: GST_DEFAULT_INVOICE_PREFIX,
      invoicePrefixChosen: false,
      sacCode: GST_DEFAULT_SAC_CODE,
    });
  });

  it("is only on for exactly \"true\" and ignores unreadable values", () => {
    expect(parseGstSettings({ enabled: "TRUE" }).enabled).toBe(false);
    expect(parseGstSettings({ enabled: "1" }).enabled).toBe(false);
    expect(parseGstSettings({ enabled: "true" }).enabled).toBe(true);
    expect(parseGstSettings({ invoicesEnabled: "yes" }).invoicesEnabled).toBe(false);
    expect(parseGstSettings({ invoicesEnabled: "true" }).invoicesEnabled).toBe(true);
    const s = parseGstSettings({ ratePct: "lots", invoicePrefix: "TOO-LONG", sacCode: "12", sellerState: "99" });
    expect([s.rateBp, s.invoicePrefix, s.invoicePrefixChosen, s.sacCode, s.sellerStateCode]).toEqual([1800, "INRT", false, "998315", ""]);
    expect(parseGstSettings({ invoicePrefix: "abc" })).toMatchObject({ invoicePrefix: "ABC", invoicePrefixChosen: true });
  });
});

describe("invoice numbering", () => {
  it("uses the Indian financial year in India time", () => {
    // 31 March 2027 23:59 IST is still 2026-27; 00:00 IST on 1 April starts 2027-28.
    expect(financialYearOf(new Date("2027-03-31T18:29:59Z")).label).toBe("2026-27");
    expect(financialYearOf(new Date("2027-03-31T18:30:00Z")).label).toBe("2027-28");
    expect(financialYearOf(new Date("2026-11-29T10:00:00Z"))).toEqual({ label: "2026-27", short: "26-27", startYear: 2026 });
    expect(financialYearOf(new Date("2026-01-15T10:00:00Z")).label).toBe("2025-26");
    expect(financialYearOf(new Date("2099-12-01T00:00:00Z")).label).toBe("2099-00");
  });

  it("formats numbers within GST's 16-character limit", () => {
    const n = formatInvoiceNumber("INRT", financialYearOf(new Date("2026-11-29T10:00:00Z")), 7);
    expect(n).toBe("INRT/26-27/00007");
    expect(n.length).toBeLessThanOrEqual(16);
    expect(/^[A-Za-z0-9/-]+$/.test(n)).toBe(true);
  });

  it("gives the India calendar date", () => {
    expect(istDateString(new Date("2026-11-29T19:00:00Z"))).toBe("2026-11-30");
  });
});

describe("helpers", () => {
  it("names states and places of supply", () => {
    expect(gstStateName("29")).toBe("Karnataka");
    expect(gstStateName("99")).toBeNull();
    expect(placeOfSupplyLabel("07")).toBe("07-Delhi");
    expect(placeOfSupplyLabel(null)).toBe("");
  });

  it("writes amounts in words with lakh and crore", () => {
    expect(rupeesInWords(118_000)).toBe("Rupees One Thousand One Hundred Eighty Only");
    expect(rupeesInWords(59_000_000)).toBe("Rupees Five Lakh Ninety Thousand Only");
    expect(rupeesInWords(11_803)).toBe("Rupees One Hundred Eighteen and Three Paise Only");
    expect(rupeesInWords(12_34_56_789_00)).toBe("Rupees Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine Only");
    expect(rupeesInWords(0)).toBe("Rupees Zero Only");
  });
});
