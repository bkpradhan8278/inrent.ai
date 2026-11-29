import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getInvoiceForUser, NotFoundError } from "@inrent/services";
import { InvoiceView } from "@/components/billing/invoice-document";
import { PrintButton } from "@/components/billing/print-button";
import Link from "@/components/ui/link";
import { getWorkspace } from "@/lib/session";

export const metadata: Metadata = { title: "Invoice" };

/** One invoice, for anyone who can see the organization's billing (whichever workspace is active). */
export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ws = await getWorkspace();
  const invoice = await getInvoiceForUser(ws.user.id, id).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  return (
    <>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3 print:hidden">
        <Link href="/dashboard/billing" className="inline-flex items-center gap-1.5 pt-1.5 text-[13px] text-fg-muted hover:text-fg">
          <ArrowLeft className="size-4" /> Billing
        </Link>
        <PrintButton filename={`INRENT invoice ${invoice.number.replaceAll("/", "-")}`} />
      </div>
      <InvoiceView invoice={invoice} />
    </>
  );
}
