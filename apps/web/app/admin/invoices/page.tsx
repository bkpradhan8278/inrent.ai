import { Download, FileText } from "lucide-react";
import type { Metadata } from "next";
import { financialYearOf, formatGstRate, istDateString } from "@inrent/core";
import { listInvoicesForAdmin, readGstSettings } from "@inrent/services";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { hrefFor } from "@/lib/hosts";
import { requireAdmin } from "@/lib/session";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Invoices" };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function inr(paise: number | null | undefined) {
  return `₹${((paise ?? 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Month and financial-year ranges in India dates, for the preset links. */
function presets(now: Date) {
  const today = istDateString(now);
  const [y, m] = today.split("-").map(Number) as [number, number];
  const pad = (n: number) => String(n).padStart(2, "0");
  const lastDay = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const fy = financialYearOf(now);
  return [
    { label: "This month", from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}` },
    { label: "Last month", from: `${prevY}-${pad(prevM)}-01`, to: `${prevY}-${pad(prevM)}-${pad(lastDay(prevY, prevM))}` },
    { label: `FY ${fy.label}`, from: `${fy.startYear}-04-01`, to: `${fy.startYear + 1}-03-31` },
  ];
}

export default async function AdminInvoices({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const admin = await requireAdmin("billing:read");
  const sp = await searchParams;
  const ranges = presets(new Date());
  const from = sp.from && DATE_RE.test(sp.from) ? sp.from : ranges[0]!.from;
  const to = sp.to && DATE_RE.test(sp.to) ? sp.to : ranges[0]!.to;
  const [{ invoices, total, sums }, gst] = await Promise.all([listInvoicesForAdmin(admin.user.id, { from, to, take: 200 }), readGstSettings()]);
  const tax = (sums.cgstCents ?? 0) + (sums.sgstCents ?? 0) + (sums.igstCents ?? 0);
  const exportHref = hrefFor(`/admin/invoices/export?from=${from}&to=${to}`);

  return (
    <>
      <PageHeader
        title="Invoices"
        description="Every invoice issued for a payment, by India date. The CSV export has one row per invoice with the columns a GSTR-1 return is prepared from; it is a working file for the accountant, not a return."
        badge={gst.enabled ? <Badge variant="accent">GST on · {formatGstRate(gst.rateBp)}%</Badge> : <Badge>GST off</Badge>}
      />

      <form method="get" className="panel mb-6 flex flex-col gap-4 rounded-xl p-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="inv-from">From</Label>
            <Input id="inv-from" name="from" type="date" defaultValue={from} className="h-9 w-40" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="inv-to">To</Label>
            <Input id="inv-to" name="to" type="date" defaultValue={to} className="h-9 w-40" />
          </div>
          <Button type="submit" size="sm" variant="outline" className="h-9">
            Show
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <nav aria-label="Date range" className="inline-flex h-9 items-center rounded-md border border-border bg-surface p-0.5 text-[12px]">
            {ranges.map((r) => {
              const active = r.from === from && r.to === to;
              return (
                <Link
                  key={r.label}
                  href={`/admin/invoices?from=${r.from}&to=${r.to}`}
                  aria-current={active ? "true" : undefined}
                  className={cn("whitespace-nowrap rounded px-2.5 py-1.5", active ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted")}
                >
                  {r.label}
                </Link>
              );
            })}
          </nav>
          <Button asChild size="sm" className="h-9">
            <a href={exportHref} download>
              <Download /> Export CSV
            </a>
          </Button>
        </div>
      </form>

      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="Invoices" value={total.toLocaleString("en-IN")} hint={`${from} to ${to}`} />
        <StatCard label="Invoice value" value={inr(sums.amountCents)} />
        <StatCard label="Taxable value" value={inr(sums.taxableCents)} />
        <StatCard label="GST" value={inr(tax)} hint={`IGST ${inr(sums.igstCents)} · CGST + SGST ${inr((sums.cgstCents ?? 0) + (sums.sgstCents ?? 0))}`} />
      </div>

      <Section title="Issued invoices" description={total > invoices.length ? `Showing the latest ${invoices.length} of ${total}. The export has all of them.` : undefined} contentClassName={invoices.length ? "p-0" : undefined}>
        {invoices.length ? (
          <Table>
            <THead>
              <TR>
                <TH>Number</TH>
                <TH>Date</TH>
                <TH>Buyer</TH>
                <TH className="hidden md:table-cell">Place of supply</TH>
                <TH className="text-right">Taxable</TH>
                <TH className="text-right">GST</TH>
                <TH className="text-right">Total</TH>
                <TH>Payment</TH>
              </TR>
            </THead>
            <TBody>
              {invoices.map((i) => (
                <TR key={i.id}>
                  <TD className="whitespace-nowrap font-mono text-[12.5px]">
                    <Link href={`/admin/invoices/${i.id}`} className="text-accent hover:underline">
                      {i.number}
                    </Link>
                  </TD>
                  <TD className="whitespace-nowrap text-[12.5px]">{istDateString(i.issuedAt)}</TD>
                  <TD className="max-w-56">
                    <div className="truncate text-fg">{i.buyer.legalName}</div>
                    <div className="truncate font-mono text-[11px] text-fg-subtle">{i.buyer.gstin ?? "B2C · no GSTIN"}</div>
                  </TD>
                  <TD className="hidden whitespace-nowrap text-[12.5px] md:table-cell">{i.placeOfSupplyLabel || "—"}</TD>
                  <TD className="whitespace-nowrap text-right font-mono tabular-nums">{inr(i.taxablePaise)}</TD>
                  <TD className="whitespace-nowrap text-right font-mono tabular-nums">
                    {i.taxCharged ? (
                      <>
                        {inr(i.taxPaise)}
                        <div className="text-[11px] text-fg-subtle">{i.supply === "intra" ? "CGST + SGST" : "IGST"}</div>
                      </>
                    ) : (
                      <span className="text-fg-subtle">—</span>
                    )}
                  </TD>
                  <TD className="whitespace-nowrap text-right font-mono tabular-nums text-fg">{inr(i.totalPaise)}</TD>
                  <TD>{i.paymentStatus === "REFUNDED" ? <Badge variant="amber">refunded</Badge> : <Badge variant="success">paid</Badge>}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        ) : (
          <EmptyState icon={FileText} title="No invoices in this range" description="An invoice is issued automatically for every successful payment." className="border-0 py-6" />
        )}
      </Section>
    </>
  );
}
