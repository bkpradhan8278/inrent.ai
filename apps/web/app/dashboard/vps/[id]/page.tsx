import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotFoundError } from "@inrent/services";
import { instanceActivity, instanceMetrics, listSshKeys, loadInstance, orderCatalog, serializeInstance } from "@inrent/services/vps";
import { prisma } from "@inrent/db";
import { requireOrgPermission } from "@/lib/session";
import { ServerDetail } from "./server-detail";

export const metadata: Metadata = { title: "Server" };

export default async function ServerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ws = await requireOrgPermission("compute:read");
  const row = await loadInstance(id, { organizationId: ws.org.id }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  const [metrics, activity, keys, catalog, spent] = await Promise.all([
    instanceMetrics(id, "1h"),
    instanceActivity(ws.org.id, id),
    listSshKeys(ws.org.id),
    orderCatalog(),
    prisma.spendCounter.findUnique({ where: { scope_scopeId_period: { scope: "vps", scopeId: id, period: new Date().toISOString().slice(0, 7) } } }),
  ]);
  const server = serializeInstance(row);
  return (
    <ServerDetail
      initial={{ server, metrics }}
      activity={activity}
      canWrite={ws.can("compute:write")}
      images={catalog.images.map((i) => ({ slug: i.slug, name: i.name, minDiskGb: i.minDiskGb }))}
      sshKeys={keys.map((k) => ({ id: k.id, name: k.name }))}
      spentThisMonthNano={(spent?.spentNano ?? 0n).toString()}
    />
  );
}
