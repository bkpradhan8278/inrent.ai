import { describe, expect, it } from "vitest";
import { buyerParty, paymentBuyer, paymentGst, quoteCredits, sellerParty } from "../../src/gst";
import { parseGstSettings } from "@inrent/core";

const profile = {
  organizationId: "o",
  legalName: "Acme Private Limited",
  gstin: "29AAGCB7383J1Z4",
  addressLine1: "12 MG Road",
  addressLine2: null,
  city: "Bengaluru",
  postalCode: "560001",
  stateCode: "29",
  updatedById: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("credit purchase pricing", () => {
  it("charges exactly the credit amount while GST is off", () => {
    expect(quoteCredits({ enabled: false }, 100_000)).toEqual({ creditsPaise: 100_000, gst: null, totalPaise: 100_000 });
  });

  it("adds GST on top of the credits while it is on", () => {
    const intra = quoteCredits({ enabled: true, rateBp: 1800, sellerStateCode: "29", buyerStateCode: "29" }, 100_000);
    expect(intra.creditsPaise).toBe(100_000);
    expect(intra.totalPaise).toBe(118_000);
    expect(intra.gst).toMatchObject({ supply: "intra", cgstPaise: 9_000, sgstPaise: 9_000, igstPaise: 0 });
    const unknown = quoteCredits({ enabled: true, rateBp: 1800, sellerStateCode: "29", buyerStateCode: null }, 100_000);
    expect(unknown.gst).toMatchObject({ supply: "inter", igstPaise: 18_000, placeOfSupply: null });
  });
});

describe("payment tax metadata", () => {
  const gst = { taxablePaise: 100_000, rateBp: 1800, supply: "inter", placeOfSupply: "27", cgstPaise: 0, sgstPaise: 0, igstPaise: 18_000, taxPaise: 18_000, totalPaise: 118_000 };

  it("reads back what checkout stored", () => {
    expect(paymentGst({ gst })).toEqual(gst);
    expect(paymentGst(JSON.parse(JSON.stringify({ gst })))).toEqual(gst);
  });

  it("treats missing or inconsistent records as no GST", () => {
    expect(paymentGst(null)).toBeNull();
    expect(paymentGst({})).toBeNull();
    expect(paymentGst({ gst: { ...gst, totalPaise: 118_001 } })).toBeNull();
    expect(paymentGst({ gst: { ...gst, igstPaise: 17_999 } })).toBeNull();
    expect(paymentGst({ gst: { ...gst, supply: "export" } })).toBeNull();
    expect(paymentGst({ gst: { ...gst, taxablePaise: -1, totalPaise: 17_999 } })).toBeNull();
    expect(paymentGst({ gst: { ...gst, placeOfSupply: "99" } })).toMatchObject({ placeOfSupply: null });
  });

  it("reads the buyer snapshot", () => {
    expect(paymentBuyer({ buyer: { legalName: "A", gstin: null, addressLines: ["x", 3], stateCode: "29", email: "a@b.in" } })).toEqual({ legalName: "A", gstin: null, addressLines: ["x"], stateCode: "29", email: "a@b.in" });
    expect(paymentBuyer({ buyer: { gstin: "x" } })).toBeNull();
  });
});

describe("invoice parties", () => {
  it("makes the invoice out to the billing profile", () => {
    expect(buyerParty({ name: "Acme workspace", billingEmail: "ap@acme.in" }, profile)).toEqual({
      legalName: "Acme Private Limited",
      gstin: "29AAGCB7383J1Z4",
      addressLines: ["12 MG Road", "Bengaluru 560001", "Karnataka, India"],
      stateCode: "29",
      email: "ap@acme.in",
    });
  });

  it("falls back to the workspace name without a profile", () => {
    expect(buyerParty({ name: "Asha's workspace", billingEmail: null }, null)).toEqual({ legalName: "Asha's workspace", gstin: null, addressLines: [], stateCode: null, email: null });
  });

  it("prints the seller from the settings", () => {
    const s = parseGstSettings({ sellerLegalName: "INRENT Technologies", sellerGstin: "29AAGCB7383J1Z4", sellerState: "29", sellerAddress: "Line 1\r\n\r\nLine 2 " });
    expect(sellerParty(s)).toEqual({ legalName: "INRENT Technologies", gstin: "29AAGCB7383J1Z4", addressLines: ["Line 1", "Line 2"], stateCode: "29", email: null });
    expect(sellerParty(parseGstSettings({})).legalName).toBe("INRENT");
  });
});
