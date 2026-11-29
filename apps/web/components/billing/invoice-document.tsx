import { gstStateName, rupeesInWords } from "@inrent/core";
import type { InvoiceDocument, InvoiceParty } from "@inrent/services";
import { LogoMark } from "@/components/brand/logo";
import { Badge } from "@/components/ui/badge";

const IST: Intl.DateTimeFormatOptions = { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" };

function inr(paise: number) {
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A printable invoice, shared by the customer's Billing page and the admin console. It uses the
 * light palette in both themes (it is paper), and the print stylesheet drops the console around
 * it, so "Save as PDF" in the print dialog gives a clean A4 page.
 */
export function InvoiceView({ invoice: inv }: { invoice: InvoiceDocument }) {
  const refunded = inv.paymentStatus === "REFUNDED";
  // An invoice names its issuer. One issued before the seller details were set (dev and test
  // databases; production cannot issue invoices until they are) is shown as a receipt instead.
  const sellerSet = inv.seller.legalName !== "INRENT" || inv.seller.addressLines.length > 0;
  const title = inv.taxCharged ? "Tax invoice" : sellerSet ? "Invoice" : "Payment receipt";
  const halfRate = inv.taxCharged ? String(Number(inv.taxRate) / 2) : "0";
  return (
    <article
      data-theme="light"
      aria-label={`${title} ${inv.number}`}
      className="mx-auto max-w-[820px] rounded-xl border border-border bg-surface p-6 text-fg shadow-sm sm:p-10 print:max-w-none print:rounded-none print:border-0 print:p-0 print:shadow-none"
    >
      <header className="flex flex-col gap-6 border-b border-border pb-6 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <LogoMark className="size-8" gradientId="inrent-tile-invoice" />
            <span className="font-display text-lg font-semibold tracking-[0.16em]">INRENT</span>
          </div>
          {/* Until the seller details are set in Admin → Billing there is nothing to print beyond the brand. */}
          {inv.seller.legalName !== "INRENT" || inv.seller.gstin || inv.seller.addressLines.length ? <Party party={inv.seller} className="mt-4" /> : null}
        </div>
        <div className="sm:text-right">
          <h1 className="font-display text-2xl font-semibold tracking-tight">{title}</h1>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px] sm:justify-end">
            <dt className="text-fg-subtle">Number</dt>
            <dd className="font-mono">{inv.number}</dd>
            <dt className="text-fg-subtle">Date</dt>
            <dd>{inv.issuedAt.toLocaleDateString("en-IN", IST)}</dd>
            {inv.financialYear ? (
              <>
                <dt className="text-fg-subtle">Financial year</dt>
                <dd>{inv.financialYear}</dd>
              </>
            ) : null}
          </dl>
          <div className="mt-3">{refunded ? <Badge variant="amber">Refunded</Badge> : inv.status === "PAID" ? <Badge variant="success">Paid</Badge> : <Badge>{inv.status.toLowerCase()}</Badge>}</div>
        </div>
      </header>

      <section className="grid gap-6 border-b border-border py-6 sm:grid-cols-2">
        <div>
          <h2 className="text-[11px] font-medium uppercase tracking-[0.12em] text-fg-subtle">Billed to</h2>
          <Party party={inv.buyer} className="mt-2" />
        </div>
        <dl className="grid content-start grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px] sm:justify-self-end">
          {inv.taxCharged ? (
            <>
              <dt className="text-fg-subtle">Place of supply</dt>
              <dd>{inv.placeOfSupplyLabel || "Not provided"}</dd>
            </>
          ) : null}
          {inv.paymentProvider ? (
            <>
              <dt className="text-fg-subtle">Paid via</dt>
              <dd>{inv.paymentProvider}</dd>
            </>
          ) : null}
          {inv.paymentRef ? (
            <>
              <dt className="text-fg-subtle">Payment reference</dt>
              <dd className="break-all font-mono text-[12px]">{inv.paymentRef}</dd>
            </>
          ) : null}
          <dt className="text-fg-subtle">Workspace</dt>
          <dd className="break-words">{inv.workspaceName}</dd>
        </dl>
      </section>

      <section className="py-6">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-b border-border text-left text-[11px] uppercase tracking-[0.08em] text-fg-subtle">
              <th className="pb-2 pr-4 font-medium">Description</th>
              {inv.taxCharged && inv.sacCode ? <th className="hidden pb-2 pr-4 font-medium sm:table-cell print:table-cell">SAC</th> : null}
              <th className="pb-2 text-right font-medium">{inv.taxCharged ? "Taxable value" : "Amount"}</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-border align-top">
              <td className="py-3 pr-4">
                {inv.description}
                {inv.taxCharged && inv.sacCode ? <div className="mt-0.5 text-[12px] text-fg-subtle sm:hidden print:hidden">SAC {inv.sacCode}</div> : null}
              </td>
              {inv.taxCharged && inv.sacCode ? <td className="hidden py-3 pr-4 font-mono sm:table-cell print:table-cell">{inv.sacCode}</td> : null}
              <td className="whitespace-nowrap py-3 text-right font-mono tabular-nums">{inr(inv.taxablePaise)}</td>
            </tr>
          </tbody>
        </table>

        <dl className="ml-auto mt-4 grid max-w-xs grid-cols-[1fr_auto] gap-y-1.5 text-[13px] [&_dd]:pl-6">
          {inv.taxCharged ? (
            <>
              <dt className="text-fg-muted">Taxable value</dt>
              <dd className="text-right font-mono tabular-nums">{inr(inv.taxablePaise)}</dd>
              {inv.supply === "intra" ? (
                <>
                  <dt className="text-fg-muted">CGST {halfRate}%</dt>
                  <dd className="text-right font-mono tabular-nums">{inr(inv.cgstPaise)}</dd>
                  <dt className="text-fg-muted">SGST {halfRate}%</dt>
                  <dd className="text-right font-mono tabular-nums">{inr(inv.sgstPaise)}</dd>
                </>
              ) : (
                <>
                  <dt className="text-fg-muted">IGST {inv.taxRate}%</dt>
                  <dd className="text-right font-mono tabular-nums">{inr(inv.igstPaise)}</dd>
                </>
              )}
            </>
          ) : null}
          <dt className="border-t border-border pt-2 font-semibold">Total</dt>
          <dd className="border-t border-border pt-2 text-right font-mono font-semibold tabular-nums">{inr(inv.totalPaise)}</dd>
        </dl>
        <p className="mt-3 text-right text-[12px] text-fg-muted">{rupeesInWords(inv.totalPaise)}</p>
      </section>

      <footer className="grid gap-2 border-t border-border pt-5 text-[12px] leading-relaxed text-fg-muted">
        {!inv.taxCharged ? <p>No GST was charged on this payment.</p> : null}
        {refunded ? <p>This payment was refunded and the credits were removed from the wallet.</p> : null}
        <p>Credits are prepaid and are used for INRENT AI API usage and Cloud VPS servers at the listed prices.</p>
        <p>
          This invoice was generated from the billing details provided by the customer and the seller details on file.{" "}
          The tax treatment of this purchase should be confirmed with a chartered accountant.
        </p>
      </footer>
    </article>
  );
}

function Party({ party, className }: { party: InvoiceParty; className?: string }) {
  const state = party.stateCode ? gstStateName(party.stateCode) : null;
  return (
    <div className={className}>
      <div className="text-[14px] font-medium">{party.legalName}</div>
      <address className="mt-1 text-[13px] not-italic leading-relaxed text-fg-muted">
        {party.addressLines.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
        {party.gstin ? (
          <div className="mt-1">
            GSTIN <span className="font-mono text-fg">{party.gstin}</span>
          </div>
        ) : null}
        {state && party.gstin ? (
          <div>
            State: {state} ({party.stateCode})
          </div>
        ) : null}
        {party.email ? <div className="break-all">{party.email}</div> : null}
      </address>
    </div>
  );
}
