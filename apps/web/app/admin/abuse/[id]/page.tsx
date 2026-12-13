import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotFoundError } from "@inrent/services";
import { PLACEHOLDER_EMAIL_DOMAIN } from "@inrent/services/email";
import { abuseServerDetail, BLOCKLISTS, mxtoolboxLink } from "@inrent/services/vps";
import { requireAdmin } from "@/lib/session";
import { ServerAbuse } from "./server-abuse";

export const metadata: Metadata = { title: "Abuse monitor · server" };

export default async function AdminAbuseServerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const admin = await requireAdmin("compute:read");
  let detail: Awaited<ReturnType<typeof abuseServerDetail>>;
  try {
    detail = await abuseServerDetail(admin.user.id, id);
  } catch (e) {
    if (e instanceof NotFoundError) notFound();
    throw e;
  }
  // Phone-only accounts carry a made-up address; it is not a way to reach anyone.
  const placeholder = `@${PLACEHOLDER_EMAIL_DOMAIN}`;
  const members = detail.customer.members.map((m) => ({ ...m, email: m.email.endsWith(placeholder) ? null : m.email }));
  // Every IP against every list; the list objects hold functions, so the links are made here.
  const ipLists = detail.server.ips.map(({ address }) => ({
    ip: address,
    mxtoolbox: mxtoolboxLink(address),
    lists: BLOCKLISTS.map((l) => {
      const row = detail.blocklists.find((b) => b.ip === address && b.list === l.key);
      return { key: l.key, label: l.label, href: l.link(address), status: row?.status ?? null, detail: row?.detail ?? null, checkedAt: row?.checkedAt ?? null, listedSince: row?.listedSince ?? null };
    }),
  }));
  return <ServerAbuse detail={{ ...detail, customer: { ...detail.customer, members } }} ipLists={ipLists} canWrite={admin.can("compute:write")} />;
}
