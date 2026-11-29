import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { financialYearOf } from "@inrent/core";
import { prisma } from "@inrent/db";
import { getBalance } from "../../src/billing";
import { invalidateGstCache, readGstSettings, setGstSettings, updateBillingProfile, type GstSettingsInput } from "../../src/gst";
import { backfillInvoices, exportInvoicesCsv, getInvoiceForUser, issueInvoiceForPayment, INVOICE_CSV_COLUMNS } from "../../src/invoices";
import { CheckoutTotalChangedError, processPaymentWebhook, setPaymentProvider, startCreditPurchase, type PaymentProvider, type PaymentWebhookEvent } from "../../src/payments";
import { closeQueues } from "../../src/queue";
import { closeRedis } from "../../src/redis";
import { createOrg, createUser, resetDatabase } from "../../src/testing";

class FakeProvider implements PaymentProvider {
  readonly name = "STRIPE" as const;
  readonly supportsAutoRecharge = false;
  counter = 0;
  lastAmount = 0;
  async createCheckout(input: { amountCents: number }) {
    this.lastAmount = input.amountCents;
    return { kind: "redirect" as const, url: "https://pay.example/checkout", providerPaymentId: `cs_inv_${++this.counter}` };
  }
  async parseWebhook(rawBody: string): Promise<PaymentWebhookEvent> {
    return JSON.parse(rawBody) as PaymentWebhookEvent;
  }
}

const provider = new FakeProvider();
let event = 0;

beforeEach(async () => {
  await resetDatabase();
  invalidateGstCache();
  setPaymentProvider("STRIPE", provider);
});
afterAll(async () => {
  setPaymentProvider("STRIPE", null);
  invalidateGstCache();
  await closeQueues();
  await closeRedis();
  await prisma.$disconnect();
});

const SELLER: Omit<GstSettingsInput, "enabled" | "invoicesEnabled"> = {
  ratePct: "18",
  sellerLegalName: "Seller Test Pvt Ltd",
  sellerGstin: "29AAGCB7383J1Z4",
  sellerStateCode: "29",
  sellerAddress: "1 Test Street\nBengaluru 560001",
  invoicePrefix: "INRT",
  sacCode: "998315",
};

async function enableGst() {
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  await setGstSettings(admin.id, { ...SELLER, invoicesEnabled: true, enabled: true });
  return admin;
}

/** Invoices on, GST off. */
async function enableInvoices() {
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  await setGstSettings(admin.id, { ...SELLER, invoicesEnabled: true, enabled: false });
  return admin;
}

/** Buys credits and delivers the success webhook for the amount the provider was asked to charge. */
async function buy(userId: string, orgId: string, amountPaise: number, expectedTotalPaise?: number) {
  const { paymentId } = await startCreditPurchase(userId, orgId, { amountPaise, provider: "STRIPE", expectedTotalPaise });
  const p = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const outcome = await processPaymentWebhook("STRIPE", JSON.stringify({ eventId: `evt_${++event}`, type: "succeeded", rawType: "x", providerPaymentId: p.providerPaymentId, amountCents: p.amountCents }), new Headers());
  expect(outcome).toBe("processed");
  return prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { invoice: true } });
}

const profile = (over: Partial<Parameters<typeof updateBillingProfile>[2]> = {}) => ({
  legalName: "Buyer Co",
  gstin: "",
  addressLine1: "2 Market Road",
  addressLine2: "",
  city: "Bengaluru",
  postalCode: "560002",
  stateCode: "29",
  email: "",
  ...over,
});

describe("invoices switched off (the default)", () => {
  it("credits the payment but numbers no invoice until invoices are switched on, then backfills it", async () => {
    const settings = await readGstSettings();
    expect(settings).toMatchObject({ enabled: false, invoicesEnabled: false, invoicePrefixChosen: false });
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const payment = await buy(user.id, org.id, 100_000);
    expect(payment.status).toBe("SUCCEEDED");
    expect(await getBalance(org.id)).toBe(1_000_000_000_000n);
    expect(payment.invoice).toBeNull();
    expect(await backfillInvoices()).toBe(0);
    expect(await prisma.invoice.count()).toBe(0);
    expect(await prisma.invoiceSequence.count()).toBe(0);

    await enableInvoices();
    expect(await backfillInvoices()).toBe(1);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { paymentId: payment.id } });
    expect(inv).toMatchObject({ sequence: 1, taxCharged: false, amountCents: 100_000, currency: "inr" });
    expect(inv.seller).toMatchObject({ legalName: "Seller Test Pvt Ltd" });
  });

  it("refuses to switch invoices on without the seller's name, address and a chosen prefix", async () => {
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await expect(setGstSettings(admin.id, { ...SELLER, sellerLegalName: "", invoicesEnabled: true, enabled: false })).rejects.toThrow(/legal name/);
    await expect(setGstSettings(admin.id, { ...SELLER, sellerAddress: "", invoicesEnabled: true, enabled: false })).rejects.toThrow(/address/);
    await expect(setGstSettings(admin.id, { ...SELLER, invoicePrefix: "", invoicesEnabled: true, enabled: false })).rejects.toThrow(/prefix/);
    // GST needs invoices on.
    await expect(setGstSettings(admin.id, { ...SELLER, invoicesEnabled: false, enabled: true })).rejects.toThrow(/switch on invoices/);
    // Saving without a prefix keeps it unchosen.
    await setGstSettings(admin.id, { ...SELLER, invoicePrefix: "", invoicesEnabled: false, enabled: false });
    expect(await readGstSettings()).toMatchObject({ invoicesEnabled: false, invoicePrefixChosen: false });
  });
});

describe("GST switched off, invoices on", () => {
  it("charges exactly the credit amount and issues an untaxed invoice", async () => {
    await enableInvoices();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const payment = await buy(user.id, org.id, 100_000);
    expect(provider.lastAmount).toBe(100_000);
    expect(payment.amountCents).toBe(100_000);
    expect(payment.metadata).toBeNull();
    expect(await getBalance(org.id)).toBe(1_000_000_000_000n);

    const inv = payment.invoice!;
    const fy = financialYearOf(new Date());
    expect(inv.number).toBe(`INRT/${fy.short}/00001`);
    expect(inv).toMatchObject({ financialYear: fy.label, sequence: 1, status: "PAID", currency: "inr", amountCents: 100_000, taxableCents: 100_000, cgstCents: 0, sgstCents: 0, igstCents: 0, taxCharged: false, sacCode: null });
    expect(inv.buyer).toMatchObject({ legalName: org.name, gstin: null });
  });

  it("numbers invoices sequentially and issues one per payment however often the webhook comes", async () => {
    await enableInvoices();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const a = await buy(user.id, org.id, 50_000);
    const b = await buy(user.id, org.id, 60_000);
    const again = await processPaymentWebhook("STRIPE", JSON.stringify({ eventId: "evt_replay", type: "succeeded", rawType: "x", providerPaymentId: a.providerPaymentId, amountCents: a.amountCents }), new Headers());
    expect(again).toBe("duplicate");
    expect([a.invoice!.sequence, b.invoice!.sequence]).toEqual([1, 2]);
    expect(await prisma.invoice.count()).toBe(2);
    // Issuing again for a payment that has one returns it unchanged.
    const same = await prisma.$transaction((tx) => issueInvoiceForPayment(tx, a.id));
    expect(same!.id).toBe(a.invoice!.id);
  });

  it("keeps the invoice when the payment is refunded", async () => {
    await enableInvoices();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const p = await buy(user.id, org.id, 100_000);
    await processPaymentWebhook("STRIPE", JSON.stringify({ eventId: "evt_refund", type: "refunded", rawType: "x", providerPaymentId: p.providerPaymentId }), new Headers());
    const doc = await getInvoiceForUser(user.id, p.invoice!.id);
    expect(doc.paymentStatus).toBe("REFUNDED");
    expect(doc.number).toBe(p.invoice!.number);
  });
});

describe("GST switched on", () => {
  it("charges CGST + SGST to a buyer in the seller's state, crediting the pre-tax amount", async () => {
    await enableGst();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    await updateBillingProfile(user.id, org.id, profile({ gstin: "29aagcb7383j1z4" }));
    const payment = await buy(user.id, org.id, 100_000, 118_000);
    expect(provider.lastAmount).toBe(118_000);
    expect(payment.amountCents).toBe(118_000);
    expect(payment.creditsNano).toBe(1_000_000_000_000n);
    expect(await getBalance(org.id)).toBe(1_000_000_000_000n);
    expect(payment.invoice).toMatchObject({ taxCharged: true, taxRateBp: 1800, taxableCents: 100_000, cgstCents: 9_000, sgstCents: 9_000, igstCents: 0, amountCents: 118_000, placeOfSupply: "29", sacCode: "998315" });
    expect(payment.invoice!.buyer).toMatchObject({ legalName: "Buyer Co", gstin: "29AAGCB7383J1Z4", stateCode: "29" });
    expect(payment.invoice!.seller).toMatchObject({ legalName: "Seller Test Pvt Ltd", gstin: "29AAGCB7383J1Z4", stateCode: "29" });
    const doc = await getInvoiceForUser(user.id, payment.invoice!.id);
    expect(doc).toMatchObject({ supply: "intra", taxRate: "18", taxPaise: 18_000, placeOfSupplyLabel: "29-Karnataka" });
  });

  it("charges IGST to another state and to a buyer with no billing state", async () => {
    await enableGst();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const unknown = await buy(user.id, org.id, 10_003);
    expect(unknown.invoice).toMatchObject({ igstCents: 1_801, cgstCents: 0, amountCents: 11_804, placeOfSupply: null });

    await updateBillingProfile(user.id, org.id, profile({ stateCode: "27", city: "Mumbai", postalCode: "400001" }));
    const other = await buy(user.id, org.id, 10_003);
    expect(other.invoice).toMatchObject({ igstCents: 1_801, amountCents: 11_804, placeOfSupply: "27" });
    expect(await getBalance(org.id)).toBe(2n * 100_030_000_000n);
  });

  it("refuses to charge a total the checkout screen did not show", async () => {
    await enableGst();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    await expect(startCreditPurchase(user.id, org.id, { amountPaise: 100_000, provider: "STRIPE", expectedTotalPaise: 100_000 })).rejects.toBeInstanceOf(CheckoutTotalChangedError);
    expect(await prisma.payment.count()).toBe(0);
  });

  it("keeps the tax fixed at checkout even if the settings change before the payment completes", async () => {
    const admin = await enableGst();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const { paymentId } = await startCreditPurchase(user.id, org.id, { amountPaise: 100_000, provider: "STRIPE" });
    await setGstSettings(admin.id, { ...SELLER, invoicesEnabled: true, enabled: false });
    const p = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    await processPaymentWebhook("STRIPE", JSON.stringify({ eventId: "evt_late", type: "succeeded", rawType: "x", providerPaymentId: p.providerPaymentId, amountCents: 118_000 }), new Headers());
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { paymentId } });
    expect(inv).toMatchObject({ taxCharged: true, igstCents: 18_000, amountCents: 118_000 });
  });
});

describe("settings and profile validation", () => {
  it("needs the seller's details before GST can be turned on", async () => {
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const on = { invoicesEnabled: true, enabled: true };
    const off = { invoicesEnabled: false, enabled: false };
    await expect(setGstSettings(admin.id, { ...SELLER, sellerGstin: "", ...on })).rejects.toThrow(/seller GSTIN/);
    await expect(setGstSettings(admin.id, { ...SELLER, sellerGstin: "29AAGCB7383J1Z5", ...off })).rejects.toThrow(/last character/);
    await expect(setGstSettings(admin.id, { ...SELLER, sellerStateCode: "27", ...off })).rejects.toThrow(/registered in Karnataka/);
    await expect(setGstSettings(admin.id, { ...SELLER, ratePct: "30", ...off })).rejects.toThrow(/rate/);
    await expect(setGstSettings(admin.id, { ...SELLER, invoicePrefix: "TOOLONG", ...off })).rejects.toThrow(/prefix/);
    const viewer = await createUser({ platformRole: "FINANCE" });
    await expect(setGstSettings(viewer.id, { ...SELLER, ...off })).rejects.toThrow(/permission/);
    expect((await readGstSettings()).enabled).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: "admin.gst_settings_updated" } })).toBe(0);
    await setGstSettings(admin.id, { ...SELLER, ...on });
    expect((await readGstSettings()).enabled).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: "admin.gst_settings_updated" } })).toBe(1);
  });

  it("validates the billing profile and lets billing managers only change it", async () => {
    const owner = await createUser();
    const dev = await createUser();
    const { org } = await createOrg(owner.id);
    await prisma.membership.create({ data: { organizationId: org.id, userId: dev.id, role: "DEVELOPER" } });
    await expect(updateBillingProfile(dev.id, org.id, profile())).rejects.toThrow(/permission/);
    await expect(updateBillingProfile(owner.id, org.id, profile({ postalCode: "012345" }))).rejects.toThrow(/PIN/);
    await expect(updateBillingProfile(owner.id, org.id, profile({ gstin: "29AAGCB7383J1Z4", stateCode: "27" }))).rejects.toThrow(/registered in Karnataka/);
    await expect(updateBillingProfile(owner.id, org.id, profile({ stateCode: "" }))).rejects.toThrow(/state/);
    await expect(updateBillingProfile(owner.id, org.id, profile({ email: "nope" }))).rejects.toThrow(/email/);

    await updateBillingProfile(owner.id, org.id, profile({ email: "AP@Buyer.in" }));
    expect(await prisma.billingProfile.findUnique({ where: { organizationId: org.id } })).toMatchObject({ legalName: "Buyer Co", stateCode: "29", gstin: null });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).billingEmail).toBe("ap@buyer.in");

    // Clearing only the address is refused with what removing takes, so the name is never dropped unasked.
    await expect(updateBillingProfile(owner.id, org.id, profile({ addressLine1: "", city: "", postalCode: "" }))).rejects.toThrow(/also clear the legal name, GSTIN and state/);
    expect(await prisma.billingProfile.count()).toBe(1);

    // Clearing every profile field removes the profile but keeps the contact email.
    await updateBillingProfile(owner.id, org.id, { legalName: "", gstin: "", addressLine1: "", addressLine2: "", city: "", postalCode: "", stateCode: "", email: "ap@buyer.in" });
    expect(await prisma.billingProfile.count()).toBe(0);
  });
});

describe("numbering", () => {
  async function successfulPayment(orgId: string) {
    return prisma.payment.create({ data: { organizationId: orgId, provider: "STRIPE", providerPaymentId: `pi_${crypto.randomUUID()}`, amountCents: 10_000, currency: "inr", creditsNano: 100_000_000_000n, status: "SUCCEEDED" } });
  }

  it("has no gaps or duplicates when many invoices are issued at once", async () => {
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const payments = await Promise.all(Array.from({ length: 12 }, () => successfulPayment(org.id)));
    const invoices = await Promise.all(payments.map((p) => prisma.$transaction((tx) => issueInvoiceForPayment(tx, p.id))));
    expect(invoices.map((i) => i!.sequence).sort((a, b) => a! - b!)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it("restarts every financial year", async () => {
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const [a, b, c] = await Promise.all([successfulPayment(org.id), successfulPayment(org.id), successfulPayment(org.id)]);
    const march = await prisma.$transaction((tx) => issueInvoiceForPayment(tx, a!.id, { issuedAt: new Date("2027-03-31T18:00:00Z") }));
    const april = await prisma.$transaction((tx) => issueInvoiceForPayment(tx, b!.id, { issuedAt: new Date("2027-03-31T18:31:00Z") }));
    const april2 = await prisma.$transaction((tx) => issueInvoiceForPayment(tx, c!.id, { issuedAt: new Date("2027-04-02T10:00:00Z") }));
    expect([march!.number, april!.number, april2!.number]).toEqual(["INRT/26-27/00001", "INRT/27-28/00001", "INRT/27-28/00002"]);
  });

  it("backfills payments made while invoices were off, dated now and showing when their credits were granted", async () => {
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const p = await successfulPayment(org.id);
    const grantedAt = new Date(Date.now() - 3 * 86_400_000);
    await prisma.creditTransaction.create({ data: { organizationId: org.id, type: "PURCHASE", amountNano: p.creditsNano, balanceAfterNano: p.creditsNano, description: "x", idempotencyKey: `payment:${p.id}`, paymentId: p.id, createdAt: grantedAt } });
    await prisma.payment.create({ data: { organizationId: org.id, provider: "STRIPE", providerPaymentId: "pi_pending", amountCents: 10_000, currency: "inr", creditsNano: 1n, status: "PENDING" } });
    expect(await backfillInvoices()).toBe(0); // invoices still off
    const before = Date.now();
    await enableInvoices();
    expect(await backfillInvoices()).toBe(1);
    expect(await backfillInvoices()).toBe(0);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { paymentId: p.id } });
    expect(inv.issuedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(inv.periodStart.toISOString()).toBe(grantedAt.toISOString());
    expect(inv.taxCharged).toBe(false);
    const doc = await getInvoiceForUser(user.id, inv.id);
    expect(doc.paidAt.toISOString()).toBe(grantedAt.toISOString());
  });

  it("never invoices a pre-INR US dollar payment, and leaves the numbering alone", async () => {
    await enableInvoices();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    const usd = await prisma.payment.create({ data: { organizationId: org.id, provider: "STRIPE", providerPaymentId: "pi_usd", amountCents: 1_000, currency: "usd", creditsNano: 900_000_000_000n, status: "SUCCEEDED" } });
    // A rupee payment from before the switch is left out too: its credits were converted afterwards.
    await prisma.payment.create({ data: { organizationId: org.id, provider: "RAZORPAY", providerPaymentId: "pay_old", amountCents: 90_000, currency: "inr", creditsNano: 81_000_000_000_000n, status: "SUCCEEDED", createdAt: new Date("2026-10-01T06:00:00Z") } });
    const sequences = await prisma.invoiceSequence.findMany();
    expect(await backfillInvoices()).toBe(0);
    expect(await prisma.invoice.count()).toBe(0);
    expect(await prisma.invoiceSequence.findMany()).toEqual(sequences);
    // Issuing directly skips it rather than failing the transaction it runs in.
    expect(await prisma.$transaction((tx) => issueInvoiceForPayment(tx, usd.id))).toBeNull();
    expect(await prisma.invoiceSequence.findMany()).toEqual(sequences);
  });
});

describe("access and export", () => {
  it("shows an invoice only to people who can see the organization's billing", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    const dev = await createUser();
    const { org } = await createOrg(owner.id);
    await prisma.membership.create({ data: { organizationId: org.id, userId: dev.id, role: "DEVELOPER" } });
    await enableInvoices();
    const p = await buy(owner.id, org.id, 100_000);
    await expect(getInvoiceForUser(owner.id, p.invoice!.id)).resolves.toMatchObject({ number: p.invoice!.number });
    await expect(getInvoiceForUser(outsider.id, p.invoice!.id)).rejects.toThrow(/not found/);
    await expect(getInvoiceForUser(dev.id, p.invoice!.id)).rejects.toThrow(/not found/);
    await expect(getInvoiceForUser(owner.id, "not-a-uuid")).rejects.toThrow(/not found/);
  });

  it("exports a GSTR-1 working CSV for staff", async () => {
    const admin = await enableGst();
    const user = await createUser();
    const { org } = await createOrg(user.id);
    await updateBillingProfile(user.id, org.id, profile({ legalName: "=Buyer, \"Quoted\"", gstin: "29AAGCB7383J1Z4" }));
    const p = await buy(user.id, org.id, 100_000);
    const finance = await createUser({ platformRole: "FINANCE" });
    const { body, filename } = await exportInvoicesCsv(finance.id, { from: "2000-01-01", to: "2100-12-31" });
    expect(filename).toBe("inrent-invoices-2000-01-01_to_2100-12-31.csv");
    const [header, row] = body.trim().split("\r\n");
    expect(header).toBe(INVOICE_CSV_COLUMNS.join(","));
    expect(row).toContain(`${p.invoice!.number},`);
    expect(row).toContain(",B2B,29AAGCB7383J1Z4,\"'=Buyer, \"\"Quoted\"\"\",29-Karnataka,29-Karnataka,Intra-State,N,998315,18,1000.00,0.00,90.00,90.00,0.00,1180.00,Y,succeeded,");
    // A range with nothing in it has only the header.
    const empty = await exportInvoicesCsv(admin.id, { from: "2000-01-01", to: "2000-01-31" });
    expect(empty.body.trim().split("\r\n")).toHaveLength(1);
    const plain = await createUser();
    await expect(exportInvoicesCsv(plain.id, {})).rejects.toThrow(/permission/);
  });
});
