import { exportInvoicesCsv } from "@inrent/services";
import { requireAdmin } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Staff: invoices in an India-date range as CSV (GSTR-1 preparation). ?from=YYYY-MM-DD&to=YYYY-MM-DD */
export async function GET(req: Request) {
  const admin = await requireAdmin("billing:read");
  const url = new URL(req.url);
  const file = await exportInvoicesCsv(admin.user.id, { from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined });
  return new Response(file.body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${file.filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
