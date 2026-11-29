/**
 * GST (Indian goods and services tax) for INRENT credit purchases, shared by the control plane
 * (packages/services/src/gst.ts, which stores the settings and issues invoices) and the web app
 * (which shows the tax line before checkout).
 *
 * Nothing here decides whether GST applies: that is the platform setting "gst.enabled", which is
 * off until the owner has confirmed the treatment with a chartered accountant. With it off, credit
 * purchases charge exactly the credit amount and invoices show no tax.
 *
 * With it on, a purchase of N rupees of credits charges N + GST and still adds N rupees of
 * credits. A buyer in the seller's state pays CGST + SGST (half the rate each); any other buyer,
 * and a buyer whose state is unknown, pays IGST at the full rate. Tax is computed per invoice and
 * each component is rounded to the nearest paisa (half up).
 *
 * Invoices are a second switch, "invoices.enabled", also off by default. While it is off no
 * invoice is numbered or issued for any payment; whether a payment without GST should get a
 * numbered invoice, and under which prefix, is for the owner (with a chartered accountant) to
 * decide. It can be switched on only once the seller's legal name, address and invoice prefix have
 * been entered, and GST can be charged only while it is on. Payments made while it was off are
 * invoiced, oldest first, once it is switched on.
 */

/** Platform settings (PlatformSetting rows), edited in Admin → Billing. */
export const GST_SETTING_KEYS = {
  enabled: "gst.enabled",
  invoicesEnabled: "invoices.enabled",
  ratePct: "gst.rate_pct",
  sellerLegalName: "gst.seller_legal_name",
  sellerGstin: "gst.seller_gstin",
  sellerState: "gst.seller_state",
  sellerAddress: "gst.seller_address",
  invoicePrefix: "gst.invoice_prefix",
  sacCode: "gst.sac_code",
} as const;

export const GST_DEFAULT_RATE_PCT = "18";
/** Basis points: 18% = 1800. */
export const GST_DEFAULT_RATE_BP = 1800;
export const GST_MAX_RATE_BP = 2800;
export const GST_DEFAULT_INVOICE_PREFIX = "INRT";
/**
 * Editable default only. 998315 is the SAC heading commonly used for hosting and IT infrastructure
 * provisioning; the code INRENT actually uses must be confirmed by a chartered accountant.
 */
export const GST_DEFAULT_SAC_CODE = "998315";

/** GST state and union-territory codes (the first two digits of a GSTIN). */
export const GST_STATES: ReadonlyArray<{ code: string; name: string }> = [
  { code: "35", name: "Andaman and Nicobar Islands" },
  { code: "37", name: "Andhra Pradesh" },
  { code: "12", name: "Arunachal Pradesh" },
  { code: "18", name: "Assam" },
  { code: "10", name: "Bihar" },
  { code: "04", name: "Chandigarh" },
  { code: "22", name: "Chhattisgarh" },
  { code: "26", name: "Dadra and Nagar Haveli and Daman and Diu" },
  { code: "07", name: "Delhi" },
  { code: "30", name: "Goa" },
  { code: "24", name: "Gujarat" },
  { code: "06", name: "Haryana" },
  { code: "02", name: "Himachal Pradesh" },
  { code: "01", name: "Jammu and Kashmir" },
  { code: "20", name: "Jharkhand" },
  { code: "29", name: "Karnataka" },
  { code: "32", name: "Kerala" },
  { code: "38", name: "Ladakh" },
  { code: "31", name: "Lakshadweep" },
  { code: "23", name: "Madhya Pradesh" },
  { code: "27", name: "Maharashtra" },
  { code: "14", name: "Manipur" },
  { code: "17", name: "Meghalaya" },
  { code: "15", name: "Mizoram" },
  { code: "13", name: "Nagaland" },
  { code: "21", name: "Odisha" },
  { code: "97", name: "Other Territory" },
  { code: "34", name: "Puducherry" },
  { code: "03", name: "Punjab" },
  { code: "08", name: "Rajasthan" },
  { code: "11", name: "Sikkim" },
  { code: "33", name: "Tamil Nadu" },
  { code: "36", name: "Telangana" },
  { code: "16", name: "Tripura" },
  { code: "09", name: "Uttar Pradesh" },
  { code: "05", name: "Uttarakhand" },
  { code: "19", name: "West Bengal" },
];

const STATE_BY_CODE = new Map(GST_STATES.map((s) => [s.code, s.name]));

export function isGstStateCode(code: string | null | undefined): code is string {
  return typeof code === "string" && STATE_BY_CODE.has(code);
}

/** "29" → "Karnataka"; unknown codes come back as null. */
export function gstStateName(code: string | null | undefined): string | null {
  return code ? (STATE_BY_CODE.get(code) ?? null) : null;
}

/** "29" → "29-Karnataka", the form GST returns use for the place of supply. */
export function placeOfSupplyLabel(code: string | null | undefined): string {
  const name = gstStateName(code);
  return name ? `${code}-${name}` : "";
}

// ── GSTIN ────────────────────────────────────────────────────────────────────

const GSTIN_CHARSET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/**
 * A regular GSTIN: state code (2 digits), PAN (5 letters, 4 digits, 1 letter), entity number
 * (1-9 or A-Z), "Z", check character. Other formats (UN bodies, non-resident online service
 * providers, TDS/TCS registrations) are not accepted; those buyers can leave the GSTIN empty.
 */
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Upper-cases and drops spaces, so " 29aagcb7383j1z4 " is accepted as typed. */
export function normalizeGstin(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/** The check character for the first 14 characters of a GSTIN (base-36 Luhn). */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARSET.indexOf(first14[i] ?? "");
    if (v < 0) throw new Error("Invalid GSTIN character");
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARSET[(36 - (sum % 36)) % 36]!;
}

export type GstinCheck =
  | { ok: true; gstin: string; stateCode: string; pan: string }
  | { ok: false; error: string };

/** Format, state-code and checksum validation. It cannot tell whether the GSTIN is registered. */
export function validateGstin(value: string): GstinCheck {
  const gstin = normalizeGstin(value);
  if (gstin.length !== 15) return { ok: false, error: "A GSTIN has 15 characters." };
  if (!GSTIN_RE.test(gstin)) {
    return { ok: false, error: "That doesn't look like a GSTIN. It should look like 29ABCDE1234F1Z5." };
  }
  const stateCode = gstin.slice(0, 2);
  if (!isGstStateCode(stateCode)) {
    return { ok: false, error: `The GSTIN starts with ${stateCode}, which is not an Indian state code.` };
  }
  if (gstinCheckChar(gstin.slice(0, 14)) !== gstin[14]) {
    return { ok: false, error: "The GSTIN's last character doesn't match. Check it for typos." };
  }
  return { ok: true, gstin, stateCode, pan: gstin.slice(2, 12) };
}

// ── Rate and tax ─────────────────────────────────────────────────────────────

/**
 * A rate in percent ("18", "12.5") → basis points. Returns null for anything that isn't a rate
 * from 0 to 28 with at most two decimals.
 */
export function parseGstRatePct(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const v = value.trim();
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(v)) return null;
  const [whole, frac = ""] = v.split(".");
  const bp = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return bp >= 0 && bp <= GST_MAX_RATE_BP ? bp : null;
}

/** Basis points → percent: 1800 → "18", 1250 → "12.5", 625 → "6.25". Half a basis point (a CGST half of an odd rate) shows as "9.005". */
export function formatGstRate(bp: number): string {
  return String(Math.round(bp * 10) / 1000);
}

export type GstSupply = "intra" | "inter";

export interface GstBreakdown {
  /** Value of the credits bought: the taxable value. Paise. */
  taxablePaise: number;
  rateBp: number;
  /** intra = CGST + SGST (buyer in the seller's state); inter = IGST. */
  supply: GstSupply;
  /** The buyer's state code when known. Unknown buyers are treated as inter-state. */
  placeOfSupply: string | null;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  taxPaise: number;
  totalPaise: number;
}

/** amount × bp / divisor, rounded half up. Integer maths only. */
function roundShare(amount: number, bp: number, divisor: number): number {
  const product = BigInt(amount) * BigInt(bp);
  const d = BigInt(divisor);
  return Number((product * 2n + d) / (2n * d));
}

/**
 * GST on a credit purchase. CGST and SGST are each rounded on their own, so for an odd half-rate
 * amount the intra-state total can differ from IGST by one paisa.
 */
export function computeGst(input: {
  taxablePaise: number;
  rateBp: number;
  sellerStateCode: string | null | undefined;
  buyerStateCode: string | null | undefined;
}): GstBreakdown {
  const { taxablePaise, rateBp } = input;
  if (!Number.isSafeInteger(taxablePaise) || taxablePaise < 0) throw new Error("Invalid taxable amount");
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > GST_MAX_RATE_BP) throw new Error("Invalid GST rate");
  const buyer = isGstStateCode(input.buyerStateCode) ? input.buyerStateCode : null;
  const seller = isGstStateCode(input.sellerStateCode) ? input.sellerStateCode : null;
  const supply: GstSupply = buyer && seller && buyer === seller ? "intra" : "inter";
  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  if (supply === "intra") {
    cgstPaise = roundShare(taxablePaise, rateBp, 20_000);
    sgstPaise = cgstPaise;
  } else {
    igstPaise = roundShare(taxablePaise, rateBp, 10_000);
  }
  const taxPaise = cgstPaise + sgstPaise + igstPaise;
  return { taxablePaise, rateBp, supply, placeOfSupply: buyer, cgstPaise, sgstPaise, igstPaise, taxPaise, totalPaise: taxablePaise + taxPaise };
}

// ── Settings ────────────────────────────────────────────────────────────────

export interface GstSettings {
  enabled: boolean;
  /** Issue numbered invoices for payments ("invoices.enabled"). Off by default. */
  invoicesEnabled: boolean;
  rateBp: number;
  sellerLegalName: string;
  sellerGstin: string;
  sellerStateCode: string;
  sellerAddress: string;
  /** The prefix in use: the one saved, else the default. */
  invoicePrefix: string;
  /** Whether a prefix has been saved on purpose (false: invoicePrefix is only the default). */
  invoicePrefixChosen: boolean;
  sacCode: string;
}

const PREFIX_RE = /^[A-Z0-9]{1,4}$/;
const SAC_RE = /^\d{6}$/;

export function isValidInvoicePrefix(value: string): boolean {
  return PREFIX_RE.test(value);
}

export function isValidSacCode(value: string): boolean {
  return SAC_RE.test(value);
}

/** Stored setting values → settings. Missing or unreadable values fall back to the defaults (GST and invoices off). */
export function parseGstSettings(values: Partial<Record<keyof typeof GST_SETTING_KEYS, string | null | undefined>>): GstSettings {
  const str = (v: string | null | undefined) => (v ?? "").trim();
  const prefix = str(values.invoicePrefix).toUpperCase();
  const sac = str(values.sacCode);
  const state = str(values.sellerState);
  const prefixChosen = isValidInvoicePrefix(prefix);
  return {
    enabled: str(values.enabled) === "true",
    invoicesEnabled: str(values.invoicesEnabled) === "true",
    rateBp: parseGstRatePct(values.ratePct) ?? GST_DEFAULT_RATE_BP,
    sellerLegalName: str(values.sellerLegalName),
    sellerGstin: normalizeGstin(str(values.sellerGstin)),
    sellerStateCode: isGstStateCode(state) ? state : "",
    sellerAddress: str(values.sellerAddress),
    invoicePrefix: prefixChosen ? prefix : GST_DEFAULT_INVOICE_PREFIX,
    invoicePrefixChosen: prefixChosen,
    sacCode: isValidSacCode(sac) ? sac : GST_DEFAULT_SAC_CODE,
  };
}

// ── Invoice numbering ────────────────────────────────────────────────────────

const IST_OFFSET_MS = 330 * 60_000;

export interface FinancialYear {
  /** "2026-27" */
  label: string;
  /** "26-27", used inside invoice numbers. */
  short: string;
  /** First calendar year (2026 for April 2026 – March 2027). */
  startYear: number;
}

/** The Indian financial year (1 April – 31 March, India time) a moment falls in. */
export function financialYearOf(at: Date): FinancialYear {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const startYear = ist.getUTCMonth() >= 3 ? y : y - 1;
  const two = (n: number) => String(n % 100).padStart(2, "0");
  return { label: `${startYear}-${two(startYear + 1)}`, short: `${two(startYear)}-${two(startYear + 1)}`, startYear };
}

/** "INRT", 2026-27, 7 → "INRT/26-27/00007" (16 characters with a four-character prefix). */
export function formatInvoiceNumber(prefix: string, fy: FinancialYear, sequence: number): string {
  return `${prefix}/${fy.short}/${String(sequence).padStart(5, "0")}`;
}

/** The calendar date in India ("2026-11-29") for a moment, as GST returns use it. */
export function istDateString(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// ── Amount in words ──────────────────────────────────────────────────────────

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function belowHundred(n: number): string {
  if (n < 20) return ONES[n]!;
  const t = TENS[Math.floor(n / 10)]!;
  return n % 10 ? `${t} ${ONES[n % 10]}` : t;
}

function belowThousand(n: number): string {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", rest ? belowHundred(rest) : ""].filter(Boolean).join(" ");
}

function wholeInWords(n: number): string {
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${wholeInWords(crore)} Crore`);
  if (lakh) parts.push(`${belowHundred(lakh)} Lakh`);
  if (thousand) parts.push(`${belowHundred(thousand)} Thousand`);
  if (rest) parts.push(belowThousand(rest));
  return parts.join(" ");
}

/** 118000 paise → "Rupees One Thousand One Hundred Eighty Only" (Indian numbering: lakh, crore). */
export function rupeesInWords(paise: number): string {
  if (!Number.isSafeInteger(paise) || paise < 0) throw new Error("Invalid amount");
  const rupees = Math.floor(paise / 100);
  const p = paise % 100;
  return `Rupees ${wholeInWords(rupees)}${p ? ` and ${belowHundred(p)} Paise` : ""} Only`;
}
