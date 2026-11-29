import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getInvoiceForAdmin, NotFoundError } from "@inrent/services";
import { InvoiceView } from "@/components/billing/invoice-document";
import { PrintButton } from "@/components/billing/print-button";
import Link from "@/components/ui/link";
import { requireAdmin } from "@/lib/session";

export const metadata: Metadata = { title: "Invoice" };

export default async function AdminInvoice({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin("billing:read");
  const { id } = await params;
  const invoice = await getInvoiceForAdmin(admin.user.id, id).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  return (
    <>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1.5 text-[13px]">
          <Link href="/admin/invoices" className="inline-flex items-center gap-1.5 text-fg-muted hover:text-fg">
            <ArrowLeft className="size-4" /> Invoices
          </Link>
          <Link href={`/admin/organizations?q=${encodeURIComponent(invoice.workspaceName)}`} className="text-accent hover:underline">
            {invoice.workspaceName}
          </Link>
        </div>
        <PrintButton filename={`INRENT invoice ${invoice.number.replaceAll("/", "-")}`} />
      </div>
      <InvoiceView invoice={invoice} />
    </>
  );
}
