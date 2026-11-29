import {
  financialYearOf,
  formatGstRate,
  formatInvoiceNumber,
  gstStateName,
  istDateString,
  formatMoney,
  placeOfSupplyLabel,
} from "@inrent/core";
import { Prisma, prisma, type Invoice, type Payment, type PaymentStatus, type TransactionClient } from "@inrent/db";
import { requireAdminPermission, requireOrgPermission } from "./authz";
import { NotFoundError } from "./errors";
import { buyerParty, paymentBuyer, paymentGst, readGstSettings, sellerParty, type InvoiceParty } from "./gst";

/**
 * Invoices. Off until the owner switches on "invoices.enabled" (Admin → Billing), which needs the
 * seller's legal name, address and an invoice prefix first. While it is on, every successful
 * rupee payment gets exactly one, issued in the same transaction that grants its credits
 * (payments/index.ts). Payments made while it was off are invoiced by the worker's backfill once
 * it is switched on. Numbers are
 * <prefix>/<FY>/<sequence>, e.g. INRT/26-27/00042: the sequence restarts every Indian financial
 * year and has no gaps, because the counter row is incremented inside the issuing transaction.
 *
 * Only rupee payments are invoiced. Payments from before the wallet moved to INR (2026-11-28) were
 * charged in US dollars and get no GST invoice: if documents are wanted for them, that needs a
 * separate USD receipt flow, not this rupee series.
 *
 * An invoice is a snapshot: the buyer (billing profile) and seller (GST settings) are copied in
 * when it is issued. GST is taken from the Payment, where checkout fixed it; a payment made with
 * GST off gets an invoice without tax lines.
 *
 * The invoice says it was generated from the details the customer and INRENT provided. Whether the
 * tax treatment is right is for a chartered accountant to confirm; nothing here claims compliance.
 */

/** Reserves the next number in a financial year. Must run inside the transaction that uses it. */
async function nextInvoiceSequence(tx: TransactionClient, financialYear: string): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
    INSERT INTO "InvoiceSequence" ("financialYear", "lastNumber") VALUES (${financialYear}, 1)
    ON CONFLICT ("financialYear") DO UPDATE SET "lastNumber" = "InvoiceSequence"."lastNumber" + 1
    RETURNING "lastNumber"`;
  return rows[0]!.lastNumber;
}

function invoiceDescription(payment: Pick<Payment, "isAutoRecharge" | "creditsNano">): string {
  return `INRENT prepaid credits${payment.isAutoRecharge ? " (auto-recharge)" : ""}: ${formatMoney(payment.creditsNano)} added to the wallet`;
}

/**
 * When the wallet moved to rupees (migration 20261128050249). Earlier payments are never
 * backfilled: Stripe charged them in US dollars, and their creditsNano was converted afterwards, so
 * even a rupee one would not match its description. If the owner wants documents for them, that is
 * a separate USD receipt flow, not GST invoices in this series.
 */
export const INR_SWITCH_AT = new Date("2026-11-28T00:00:00+05:30");

/** Whether invoices are switched on ("invoices.enabled"). Read inside the issuing transaction. */
export async function invoicesEnabled(db: TransactionClient = prisma): Promise<boolean> {
  return (await readGstSettings(db)).invoicesEnabled;
}

/**
 * Issues the invoice for a successful payment. Idempotent: a payment that already has one gets it
 * back unchanged. Call inside the transaction that marks the payment SUCCEEDED, and only while
 * invoices are switched on (the callers check). A payment not made in rupees (the pre-INR USD
 * payments) gets no GST invoice and null is returned, never an error, so a credit grant is never
 * undone by it.
 *
 * `paidAt` is when the credits were granted, printed as the payment date; `issuedAt` (default now)
 * dates the invoice and picks its financial year.
 */
export async function issueInvoiceForPayment(tx: TransactionClient, paymentId: string, opts: { issuedAt?: Date; paidAt?: Date } = {}): Promise<Invoice | null> {
  const existing = await tx.invoice.findUnique({ where: { paymentId } });
  if (existing) return existing;
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.currency.toLowerCase() !== "inr") return null;
  const [settings, org] = await Promise.all([
    readGstSettings(tx),
    tx.organization.findUniqueOrThrow({ where: { id: payment.organizationId }, select: { name: true, billingEmail: true, billingProfile: true } }),
  ]);
  const issuedAt = opts.issuedAt ?? new Date();
  const paidAt = opts.paidAt ?? issuedAt;
  const fy = financialYearOf(issuedAt);
  const sequence = await nextInvoiceSequence(tx, fy.label);
  const gst = paymentGst(payment.metadata);
  const buyer = (gst && paymentBuyer(payment.metadata)) || buyerParty(org, org.billingProfile);
  const seller = sellerParty(settings);
  return tx.invoice.create({
    data: {
      organizationId: payment.organizationId,
      number: formatInvoiceNumber(settings.invoicePrefix, fy, sequence),
      financialYear: fy.label,
      sequence,
      issuedAt,
      // The payment date: the same as issuedAt, except for a payment invoiced later by the backfill.
      periodStart: paidAt,
      periodEnd: paidAt,
      description: invoiceDescription(payment),
      amountCents: payment.amountCents,
      taxableCents: gst ? gst.taxablePaise : payment.amountCents,
      cgstCents: gst?.cgstPaise ?? 0,
      sgstCents: gst?.sgstPaise ?? 0,
      igstCents: gst?.igstPaise ?? 0,
      taxRateBp: gst?.rateBp ?? 0,
      taxCharged: Boolean(gst),
      placeOfSupply: gst ? gst.placeOfSupply : buyer.stateCode,
      sacCode: gst ? settings.sacCode : null,
      buyer: buyer as unknown as Prisma.InputJsonValue,
      seller: seller as unknown as Prisma.InputJsonValue,
      currency: payment.currency,
      status: "PAID",
      paymentId: payment.id,
    },
  });
}

/**
 * Issues invoices for successful rupee payments that have none (payments made while invoices were
 * switched off, or a transaction that failed half-way). Does nothing while invoices are off.
 * Oldest first; each invoice is dated now, so sequence order and date order agree within a
 * financial year and no earlier year is reopened, and it shows the date its credits were granted
 * as the payment date. Run by the worker; safe to run concurrently with webhooks.
 *
 * Pre-INR payments (currency "usd", or made before INR_SWITCH_AT) are left out: their amounts are
 * US cents, not paise, so they cannot go into the rupee series or the GSTR-1 export.
 */
export async function backfillInvoices(limit = 100): Promise<number> {
  if (!(await invoicesEnabled())) return 0;
  const payments = await prisma.payment.findMany({
    where: { status: { in: ["SUCCEEDED", "REFUNDED"] }, currency: { equals: "inr", mode: "insensitive" }, createdAt: { gte: INR_SWITCH_AT }, invoice: null },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true, updatedAt: true },
  });
  let issued = 0;
  for (const p of payments) {
    const granted = await prisma.creditTransaction.findFirst({ where: { paymentId: p.id, type: { in: ["PURCHASE", "AUTO_RECHARGE"] } }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
    try {
      const invoice = await prisma.$transaction(async (tx) => ((await invoicesEnabled(tx)) ? issueInvoiceForPayment(tx, p.id, { paidAt: granted?.createdAt ?? p.updatedAt }) : null));
      if (invoice) issued++;
    } catch (err) {
      // Another process issued it first.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
      throw err;
    }
  }
  return issued;
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** An invoice ready to print. */
export interface InvoiceDocument {
  id: string;
  number: string;
  financialYear: string | null;
  issuedAt: Date;
  /** When the payment was made (credits granted). The same as issuedAt, or earlier for a backfilled invoice. */
  paidAt: Date;
  status: Invoice["status"];
  paymentStatus: PaymentStatus | null;
  paymentRef: string | null;
  paymentProvider: string | null;
  description: string;
  currency: string;
  taxCharged: boolean;
  taxRate: string;
  sacCode: string | null;
  supply: "intra" | "inter" | null;
  placeOfSupply: string | null;
  placeOfSupplyLabel: string;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  taxPaise: number;
  totalPaise: number;
  buyer: InvoiceParty;
  seller: InvoiceParty;
  workspaceName: string;
}

function party(value: unknown, fallbackName: string): InvoiceParty {
  const v = (value && typeof value === "object" ? value : {}) as Partial<InvoiceParty>;
  return {
    legalName: typeof v.legalName === "string" && v.legalName ? v.legalName : fallbackName,
    gstin: typeof v.gstin === "string" ? v.gstin : null,
    addressLines: Array.isArray(v.addressLines) ? v.addressLines.filter((l): l is string => typeof l === "string") : [],
    stateCode: typeof v.stateCode === "string" ? v.stateCode : null,
    email: typeof v.email === "string" ? v.email : null,
  };
}

type InvoiceWithPayment = Invoice & { payment: Pick<Payment, "status" | "id" | "provider"> | null; organization: { name: string } };

export function toInvoiceDocument(i: InvoiceWithPayment): InvoiceDocument {
  const taxPaise = i.cgstCents + i.sgstCents + i.igstCents;
  const seller = party(i.seller, "INRENT");
  return {
    id: i.id,
    number: i.number,
    financialYear: i.financialYear,
    issuedAt: i.issuedAt,
    paidAt: i.periodStart,
    status: i.status,
    paymentStatus: i.payment?.status ?? null,
    paymentRef: i.payment?.id ?? i.paymentId,
    paymentProvider: i.payment ? (i.payment.provider === "STRIPE" ? "Stripe" : "Razorpay") : null,
    description: i.description ?? "INRENT services",
    currency: i.currency,
    taxCharged: i.taxCharged,
    taxRate: formatGstRate(i.taxRateBp),
    sacCode: i.sacCode,
    // The tax columns say which it was; at a 0% rate, fall back to computeGst's rule.
    supply: !i.taxCharged ? null : i.cgstCents + i.sgstCents > 0 ? "intra" : i.igstCents > 0 ? "inter" : seller.stateCode && i.placeOfSupply === seller.stateCode ? "intra" : "inter",
    placeOfSupply: i.placeOfSupply,
    placeOfSupplyLabel: placeOfSupplyLabel(i.placeOfSupply),
    taxablePaise: i.taxableCents,
    cgstPaise: i.cgstCents,
    sgstPaise: i.sgstCents,
    igstPaise: i.igstCents,
    taxPaise,
    totalPaise: i.amountCents,
    buyer: party(i.buyer, i.organization.name),
    seller,
    workspaceName: i.organization.name,
  };
}

const INCLUDE = { payment: { select: { status: true, id: true, provider: true } }, organization: { select: { name: true } } } as const;

/** An invoice for someone allowed to see the organization's billing. */
export async function getInvoiceForUser(userId: string, invoiceId: string): Promise<InvoiceDocument> {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new NotFoundError("Invoice");
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId }, include: INCLUDE });
  if (!invoice) throw new NotFoundError("Invoice");
  // Not a member, or not allowed to see billing: answer as if it did not exist.
  await requireOrgPermission(userId, invoice.organizationId, "billing:read").catch(() => {
    throw new NotFoundError("Invoice");
  });
  return toInvoiceDocument(invoice);
}

/** Staff: any invoice. */
export async function getInvoiceForAdmin(adminUserId: string, invoiceId: string): Promise<InvoiceDocument & { organizationId: string }> {
  await requireAdminPermission(adminUserId, "billing:read");
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new NotFoundError("Invoice");
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId }, include: INCLUDE });
  if (!invoice) throw new NotFoundError("Invoice");
  return { ...toInvoiceDocument(invoice), organizationId: invoice.organizationId };
}

export async function listOrgInvoices(organizationId: string, take = 24) {
  return prisma.invoice.findMany({ where: { organizationId }, orderBy: [{ issuedAt: "desc" }, { createdAt: "desc" }], take, include: { payment: { select: { status: true } } } });
}

// ── Staff ───────────────────────────────────────────────────────────────────

export interface InvoiceRange {
  /** Inclusive India dates, "2026-11-01". */
  from?: string;
  to?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** India calendar dates → a UTC range [gte, lt). Unreadable bounds are dropped. */
export function istRange(range: InvoiceRange): { gte?: Date; lt?: Date } {
  const out: { gte?: Date; lt?: Date } = {};
  const at = (d: string) => new Date(`${d}T00:00:00+05:30`);
  if (range.from && DATE_RE.test(range.from) && !Number.isNaN(at(range.from).getTime())) out.gte = at(range.from);
  if (range.to && DATE_RE.test(range.to) && !Number.isNaN(at(range.to).getTime())) out.lt = new Date(at(range.to).getTime() + 86_400_000);
  return out;
}

export async function listInvoicesForAdmin(adminUserId: string, range: InvoiceRange & { take?: number; skip?: number } = {}) {
  await requireAdminPermission(adminUserId, "billing:read");
  const where = { issuedAt: istRange(range) };
  const [rows, total, sums] = await Promise.all([
    prisma.invoice.findMany({ where, orderBy: [{ issuedAt: "desc" }, { createdAt: "desc" }], take: range.take ?? 100, skip: range.skip ?? 0, include: INCLUDE }),
    prisma.invoice.count({ where }),
    prisma.invoice.aggregate({ where, _sum: { amountCents: true, taxableCents: true, cgstCents: true, sgstCents: true, igstCents: true } }),
  ]);
  return { invoices: rows.map(toInvoiceDocument), total, sums: sums._sum };
}

function csvCell(value: string | number): string {
  const s = String(value);
  // Leading = + - @ would run as a formula in a spreadsheet; prefix them so they stay text.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const rupeesOf = (paise: number) => (paise / 100).toFixed(2);

export const INVOICE_CSV_COLUMNS = [
  "invoice_number",
  "invoice_date",
  "financial_year",
  "supply_category",
  "buyer_gstin",
  "buyer_legal_name",
  "buyer_state",
  "place_of_supply",
  "supply_type",
  "reverse_charge",
  "sac",
  "tax_rate_pct",
  "taxable_value",
  "igst",
  "cgst",
  "sgst",
  "cess",
  "invoice_value",
  "gst_charged",
  "payment_status",
  "payment_reference",
  "workspace",
] as const;

/**
 * Staff: invoices in a date range as CSV, one row per invoice, with the columns GSTR-1 preparation
 * needs (B2B rows have a buyer GSTIN; B2C rows do not). Amounts are rupees with two decimals. The
 * file is a working export for the accountant, not a return.
 */
export async function exportInvoicesCsv(adminUserId: string, range: InvoiceRange): Promise<{ filename: string; body: string }> {
  await requireAdminPermission(adminUserId, "billing:read");
  const invoices = await prisma.invoice.findMany({ where: { issuedAt: istRange(range) }, orderBy: [{ issuedAt: "asc" }, { createdAt: "asc" }], include: INCLUDE });
  const lines = [INVOICE_CSV_COLUMNS.join(",")];
  for (const raw of invoices) {
    const d = toInvoiceDocument(raw);
    const row: Array<string | number> = [
      d.number,
      istDateString(d.issuedAt),
      d.financialYear ?? "",
      d.buyer.gstin ? "B2B" : "B2C",
      d.buyer.gstin ?? "",
      d.buyer.legalName,
      d.buyer.stateCode ? `${d.buyer.stateCode}-${gstStateName(d.buyer.stateCode) ?? ""}` : "",
      d.placeOfSupplyLabel,
      d.supply === "intra" ? "Intra-State" : d.supply === "inter" ? "Inter-State" : "",
      "N",
      d.sacCode ?? "",
      d.taxCharged ? d.taxRate : "0",
      rupeesOf(d.taxablePaise),
      rupeesOf(d.igstPaise),
      rupeesOf(d.cgstPaise),
      rupeesOf(d.sgstPaise),
      "0.00",
      rupeesOf(d.totalPaise),
      d.taxCharged ? "Y" : "N",
      (d.paymentStatus ?? "").toLowerCase(),
      d.paymentRef ?? "",
      d.workspaceName,
    ];
    lines.push(row.map(csvCell).join(","));
  }
  const tag = [range.from, range.to].filter((x) => x && DATE_RE.test(x)).join("_to_") || "all";
  return { filename: `inrent-invoices-${tag}.csv`, body: `${lines.join("\r\n")}\r\n` };
}
