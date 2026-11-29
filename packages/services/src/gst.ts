import {
  computeGst,
  GST_MAX_RATE_BP,
  GST_SETTING_KEYS,
  gstStateName,
  isGstStateCode,
  isValidInvoicePrefix,
  isValidSacCode,
  normalizeGstin,
  parseGstRatePct,
  parseGstSettings,
  validateGstin,
  type GstBreakdown,
  type GstSettings,
} from "@inrent/core";
import { prisma, type BillingProfile, type TransactionClient } from "@inrent/db";
import { recordAudit } from "./audit";
import { requireAdminPermission, requireOrgPermission } from "./authz";
import { ValidationError } from "./errors";

/**
 * GST on credit purchases, and the billing profile invoices are made out to.
 *
 * GST is off unless the platform setting "gst.enabled" is exactly "true" (Admin → Billing). The
 * owner switches it on only after a chartered accountant has confirmed the registration, rate,
 * SAC code and place-of-supply treatment. While it is off, a purchase charges exactly the credit
 * amount (as it always has) and invoices carry no tax.
 *
 * While it is on, a purchase charges credits + GST and still adds the pre-tax amount in credits.
 * The breakdown shown at checkout is fixed on the Payment (metadata.gst) when checkout starts, and
 * the invoice is issued from that record, so a later change of settings or billing profile never
 * changes what a customer was charged or what their invoice says.
 *
 * Invoices have their own switch, "invoices.enabled", also off by default (see invoices.ts). While
 * it is off no payment is numbered into the invoice series and receipts carry no invoice link. It
 * can be turned on only once the seller's legal name, address and an invoice prefix have been
 * saved, and GST can be turned on only while invoices are on.
 */

const TTL_MS = 15_000;
let cached: { at: number; settings: GstSettings } | null = null;

const KEYS = Object.values(GST_SETTING_KEYS);

/** Reads the settings straight from the database (use inside a transaction). */
export async function readGstSettings(db: TransactionClient = prisma): Promise<GstSettings> {
  const rows = await db.platformSetting.findMany({ where: { key: { in: KEYS } } });
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  return parseGstSettings({
    enabled: value(GST_SETTING_KEYS.enabled),
    invoicesEnabled: value(GST_SETTING_KEYS.invoicesEnabled),
    ratePct: value(GST_SETTING_KEYS.ratePct),
    sellerLegalName: value(GST_SETTING_KEYS.sellerLegalName),
    sellerGstin: value(GST_SETTING_KEYS.sellerGstin),
    sellerState: value(GST_SETTING_KEYS.sellerState),
    sellerAddress: value(GST_SETTING_KEYS.sellerAddress),
    invoicePrefix: value(GST_SETTING_KEYS.invoicePrefix),
    sacCode: value(GST_SETTING_KEYS.sacCode),
  });
}

/** The settings, cached for 15 seconds. */
export async function getGstSettings(): Promise<GstSettings> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.settings;
  const settings = await readGstSettings();
  cached = { at: Date.now(), settings };
  return settings;
}

export function invalidateGstCache(): void {
  cached = null;
}

export interface GstSettingsInput {
  enabled: boolean;
  invoicesEnabled: boolean;
  ratePct: string;
  sellerLegalName: string;
  sellerGstin: string;
  sellerStateCode: string;
  sellerAddress: string;
  /** Empty: not chosen yet (the default is shown, but invoices cannot be switched on). */
  invoicePrefix: string;
  sacCode: string;
}

/**
 * Staff: change the GST and invoice settings. Issuing invoices needs the seller's legal name, the
 * address and an invoice prefix chosen on purpose, because every invoice carries them and issued
 * invoices never change. Charging GST also needs invoices on, a valid GSTIN and its state.
 */
export async function setGstSettings(adminUserId: string, input: GstSettingsInput): Promise<GstSettings> {
  await requireAdminPermission(adminUserId, "pricing:write");
  const rateBp = parseGstRatePct(input.ratePct);
  if (rateBp === null) throw new ValidationError(`Enter the GST rate as a percentage from 0 to ${GST_MAX_RATE_BP / 100}, e.g. 18.`);
  const sellerLegalName = input.sellerLegalName.trim();
  if (sellerLegalName.length > 200) throw new ValidationError("The legal name can be at most 200 characters.");
  const sellerAddress = input.sellerAddress.trim();
  if (sellerAddress.length > 500) throw new ValidationError("The address can be at most 500 characters.");
  const sellerStateCode = input.sellerStateCode.trim();
  if (sellerStateCode && !isGstStateCode(sellerStateCode)) throw new ValidationError("Choose the state the GSTIN is registered in.");
  let sellerGstin = normalizeGstin(input.sellerGstin);
  if (sellerGstin) {
    const check = validateGstin(sellerGstin);
    if (!check.ok) throw new ValidationError(`Seller GSTIN: ${check.error}`);
    sellerGstin = check.gstin;
    if (sellerStateCode && check.stateCode !== sellerStateCode) {
      throw new ValidationError(`The seller GSTIN is registered in ${gstStateName(check.stateCode)} (${check.stateCode}), but the state chosen is ${gstStateName(sellerStateCode)}.`);
    }
  }
  const invoicePrefix = input.invoicePrefix.trim().toUpperCase();
  if (invoicePrefix && !isValidInvoicePrefix(invoicePrefix)) throw new ValidationError("The invoice prefix is 1 to 4 letters or digits, e.g. INRT.");
  const sacCode = input.sacCode.trim();
  if (!isValidSacCode(sacCode)) throw new ValidationError("The SAC code is 6 digits.");
  if (input.invoicesEnabled) {
    const missing = [
      !sellerLegalName && "the seller's legal name",
      !sellerAddress && "the seller's address",
      !invoicePrefix && "the invoice number prefix",
    ].filter(Boolean);
    if (missing.length) throw new ValidationError(`To issue invoices, first enter ${missing.join(", ")}.`);
  }
  if (input.enabled) {
    if (!input.invoicesEnabled) throw new ValidationError("To charge GST, also switch on invoices: every purchase with GST needs its invoice.");
    const missing = [
      !sellerLegalName && "the seller's legal name",
      !sellerGstin && "the seller GSTIN",
      !sellerStateCode && "the seller's state",
      !sellerAddress && "the registered address",
    ].filter(Boolean);
    if (missing.length) throw new ValidationError(`To charge GST, first enter ${missing.join(", ")}.`);
  }

  const values: Record<string, string> = {
    [GST_SETTING_KEYS.enabled]: input.enabled ? "true" : "false",
    [GST_SETTING_KEYS.invoicesEnabled]: input.invoicesEnabled ? "true" : "false",
    [GST_SETTING_KEYS.ratePct]: String(rateBp / 100),
    [GST_SETTING_KEYS.sellerLegalName]: sellerLegalName,
    [GST_SETTING_KEYS.sellerGstin]: sellerGstin,
    [GST_SETTING_KEYS.sellerState]: sellerStateCode,
    [GST_SETTING_KEYS.sellerAddress]: sellerAddress,
    [GST_SETTING_KEYS.invoicePrefix]: invoicePrefix,
    [GST_SETTING_KEYS.sacCode]: sacCode,
  };
  const before = await readGstSettings();
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of Object.entries(values)) {
      await tx.platformSetting.upsert({ where: { key }, create: { key, value, updatedById: adminUserId }, update: { value, updatedById: adminUserId } });
    }
    const after = await readGstSettings(tx);
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminUserId,
        action: "admin.gst_settings_updated",
        targetType: "platform_setting",
        targetId: "gst",
        metadata: { from: { ...before }, to: { ...after } },
      },
      tx,
    );
  });
  invalidateGstCache();
  return readGstSettings();
}

// ── Billing profile ─────────────────────────────────────────────────────────

const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,}$/;
const PIN_RE = /^[1-9]\d{5}$/;

export interface BillingProfileInput {
  legalName: string;
  gstin: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postalCode: string;
  stateCode: string;
  /**
   * Email printed on invoices (Organization.billingEmail). Receipts go to the payer first; this
   * address is used only when the payment has no reachable creator (e.g. auto-recharge).
   */
  email: string;
}

export async function getBillingProfile(organizationId: string): Promise<BillingProfile | null> {
  return prisma.billingProfile.findUnique({ where: { organizationId } });
}

function limit(value: string, max: number, label: string): string {
  const v = value.trim().replace(/\s+/g, " ");
  if (v.length > max) throw new ValidationError(`${label} can be at most ${max} characters.`);
  return v;
}

/**
 * Billing managers: set who invoices are made out to. All profile fields empty (legal name, GSTIN,
 * address, city, PIN, state) removes the profile (invoices then carry the workspace name); the
 * email is saved either way. Applies to invoices issued from now on.
 */
export async function updateBillingProfile(userId: string, organizationId: string, input: BillingProfileInput): Promise<BillingProfile | null> {
  await requireOrgPermission(userId, organizationId, "billing:manage");
  const email = input.email.trim().toLowerCase();
  if (email && (email.length > 254 || !EMAIL_RE.test(email))) throw new ValidationError("Enter a valid billing contact email, or leave it empty.");
  const legalName = limit(input.legalName, 200, "The legal name");
  const addressLine1 = limit(input.addressLine1, 200, "Address line 1");
  const addressLine2 = limit(input.addressLine2, 200, "Address line 2");
  const city = limit(input.city, 100, "The city");
  const postalCode = input.postalCode.replace(/\s+/g, "");
  const stateCode = input.stateCode.trim();
  const gstinRaw = normalizeGstin(input.gstin);
  const clearing = !legalName && !addressLine1 && !addressLine2 && !city && !postalCode && !stateCode && !gstinRaw;

  let profile: BillingProfile | null = null;
  if (!clearing) {
    // Only the address was cleared: the customer may be trying to remove the details. Say what
    // removing takes rather than asking for a street, and never drop the name or GSTIN unasked.
    if (!addressLine1 && !addressLine2 && !city && !postalCode && (await prisma.billingProfile.count({ where: { organizationId } }))) {
      throw new ValidationError("To remove the billing details, also clear the legal name, GSTIN and state. To keep them, enter the street and city.");
    }
    if (!legalName) throw new ValidationError("Enter the legal name invoices should be made out to.");
    if (!addressLine1 || !city) throw new ValidationError("Enter the billing address: street and city.");
    if (!PIN_RE.test(postalCode)) throw new ValidationError("Enter a 6-digit PIN code.");
    if (!isGstStateCode(stateCode)) throw new ValidationError("Choose the state of the billing address.");
    let gstin: string | null = null;
    if (gstinRaw) {
      const check = validateGstin(gstinRaw);
      if (!check.ok) throw new ValidationError(`GSTIN: ${check.error}`);
      if (check.stateCode !== stateCode) {
        throw new ValidationError(`This GSTIN is registered in ${gstStateName(check.stateCode)} (${check.stateCode}). Choose that state, or check the GSTIN.`);
      }
      gstin = check.gstin;
    }
    const data = { legalName, gstin, addressLine1, addressLine2: addressLine2 || null, city, postalCode, stateCode, updatedById: userId };
    profile = await prisma.billingProfile.upsert({ where: { organizationId }, create: { organizationId, ...data }, update: data });
  } else {
    await prisma.billingProfile.deleteMany({ where: { organizationId } });
  }
  await prisma.organization.update({ where: { id: organizationId }, data: { billingEmail: email || null } });
  await recordAudit({
    organizationId,
    actorType: "USER",
    actorId: userId,
    action: clearing ? "billing.profile_cleared" : "billing.profile_updated",
    targetType: "organization",
    targetId: organizationId,
    metadata: { stateCode: profile?.stateCode ?? null, gstin: Boolean(profile?.gstin), invoiceEmail: Boolean(email) },
  });
  return profile;
}

// ── Parties and quotes ──────────────────────────────────────────────────────

/** A buyer or seller as printed on an invoice. Stored as JSON on the Invoice. */
export interface InvoiceParty {
  legalName: string;
  gstin: string | null;
  addressLines: string[];
  stateCode: string | null;
  email: string | null;
}

export function buyerParty(org: { name: string; billingEmail: string | null }, profile: BillingProfile | null): InvoiceParty {
  if (!profile) return { legalName: org.name, gstin: null, addressLines: [], stateCode: null, email: org.billingEmail };
  const stateName = gstStateName(profile.stateCode);
  return {
    legalName: profile.legalName,
    gstin: profile.gstin,
    addressLines: [profile.addressLine1, profile.addressLine2 ?? "", `${profile.city} ${profile.postalCode}`, stateName ? `${stateName}, India` : "India"].filter(Boolean),
    stateCode: profile.stateCode,
    email: org.billingEmail,
  };
}

export function sellerParty(settings: GstSettings): InvoiceParty {
  return {
    legalName: settings.sellerLegalName || "INRENT",
    gstin: settings.sellerGstin || null,
    addressLines: settings.sellerAddress ? settings.sellerAddress.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [],
    stateCode: settings.sellerStateCode || null,
    email: null,
  };
}

/** What the checkout screen needs to show the tax line for any amount (no personal data). */
export type CreditTaxContext = { enabled: false } | { enabled: true; rateBp: number; sellerStateCode: string; buyerStateCode: string | null };

export async function creditTaxContext(organizationId: string, db: TransactionClient = prisma, settings?: GstSettings): Promise<CreditTaxContext> {
  const s = settings ?? (await getGstSettings());
  if (!s.enabled) return { enabled: false };
  const profile = await db.billingProfile.findUnique({ where: { organizationId }, select: { stateCode: true } });
  return { enabled: true, rateBp: s.rateBp, sellerStateCode: s.sellerStateCode, buyerStateCode: profile?.stateCode ?? null };
}

export interface CreditQuote {
  creditsPaise: number;
  gst: GstBreakdown | null;
  /** What the payment provider charges. */
  totalPaise: number;
}

export function quoteCredits(ctx: CreditTaxContext, creditsPaise: number): CreditQuote {
  if (!ctx.enabled) return { creditsPaise, gst: null, totalPaise: creditsPaise };
  const gst = computeGst({ taxablePaise: creditsPaise, rateBp: ctx.rateBp, sellerStateCode: ctx.sellerStateCode, buyerStateCode: ctx.buyerStateCode });
  return { creditsPaise, gst, totalPaise: gst.totalPaise };
}

/** Payment.metadata when GST was charged. */
export interface PaymentTaxMetadata {
  gst: GstBreakdown;
  buyer: InvoiceParty;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The GST fixed on a payment at checkout, or null (none charged, or a malformed record). */
export function paymentGst(metadata: unknown): GstBreakdown | null {
  if (!metadata || typeof metadata !== "object") return null;
  const g = (metadata as { gst?: unknown }).gst as Partial<GstBreakdown> | undefined;
  if (!g || typeof g !== "object") return null;
  const { taxablePaise, rateBp, cgstPaise, sgstPaise, igstPaise, taxPaise, totalPaise, supply, placeOfSupply } = g;
  if (![taxablePaise, rateBp, cgstPaise, sgstPaise, igstPaise, taxPaise, totalPaise].every(isInt)) return null;
  if (supply !== "intra" && supply !== "inter") return null;
  if (cgstPaise! + sgstPaise! + igstPaise! !== taxPaise || taxablePaise! + taxPaise! !== totalPaise) return null;
  return { taxablePaise: taxablePaise!, rateBp: rateBp!, cgstPaise: cgstPaise!, sgstPaise: sgstPaise!, igstPaise: igstPaise!, taxPaise: taxPaise!, totalPaise: totalPaise!, supply, placeOfSupply: isGstStateCode(placeOfSupply) ? placeOfSupply : null };
}

export function paymentBuyer(metadata: unknown): InvoiceParty | null {
  if (!metadata || typeof metadata !== "object") return null;
  const b = (metadata as { buyer?: unknown }).buyer as Partial<InvoiceParty> | undefined;
  if (!b || typeof b !== "object" || typeof b.legalName !== "string") return null;
  return {
    legalName: b.legalName,
    gstin: typeof b.gstin === "string" ? b.gstin : null,
    addressLines: Array.isArray(b.addressLines) ? b.addressLines.filter((l): l is string => typeof l === "string") : [],
    stateCode: typeof b.stateCode === "string" ? b.stateCode : null,
    email: typeof b.email === "string" ? b.email : null,
  };
}

/**
 * Prices a credit purchase for checkout: the amount to charge and, with GST on, the metadata to
 * store on the Payment. With GST off the result is the credit amount and no metadata, so the
 * payment is created exactly as it was before GST support existed.
 */
export async function priceCreditPurchase(organizationId: string, creditsPaise: number): Promise<{ quote: CreditQuote; metadata: PaymentTaxMetadata | null }> {
  const settings = await getGstSettings();
  const ctx = await creditTaxContext(organizationId, prisma, settings);
  const quote = quoteCredits(ctx, creditsPaise);
  if (!quote.gst) return { quote, metadata: null };
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, billingEmail: true, billingProfile: true } });
  return { quote, metadata: { gst: quote.gst, buyer: buyerParty(org, org.billingProfile) } };
}
