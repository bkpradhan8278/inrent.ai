import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isPlatformAdminWith, NotFoundError } from "@inrent/services";
import {
  BACKUP_SURCHARGE_PCT,
  getFirewall,
  getSuspendedDeleteDays,
  instanceActivity,
  instanceMetrics,
  listSnapshots,
  listSshKeys,
  loadInstance,
  orderCatalog,
  resizeOptions,
  serializeInstance,
} from "@inrent/services/vps";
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
  const [metrics, activity, keys, catalog, spent, firewall, copies, sizes, deleteDays] = await Promise.all([
    instanceMetrics(id, "1h"),
    instanceActivity(ws.org.id, id),
    listSshKeys(ws.org.id),
    // A staff test server may also be reinstalled with staff-only images (Windows evaluation).
    // Only to staff: other members of the organization see the customer catalog.
    orderCatalog({ staffTest: row.staffTest && (await isPlatformAdminWith(ws.user.id, "compute:write")) }),
    prisma.spendCounter.findUnique({
      where: {
        scope_scopeId_period: {
          scope: "vps",
          scopeId: id,
          period: new Date().toISOString().slice(0, 7),
        },
      },
    }),
    getFirewall(ws.org.id, id),
    listSnapshots(ws.org.id, id),
    resizeOptions(ws.org.id, id),
    getSuspendedDeleteDays(),
  ]);
  const server = serializeInstance(row);
  return (
    <ServerDetail
      initial={{ server, metrics }}
      activity={activity}
      canWrite={ws.can("compute:write")}
      images={catalog.images.map((i) => ({ slug: i.slug, name: i.name, minDiskGb: i.minDiskGb, minRamMb: i.minRamMb, os: i.os }))}
      sshKeys={keys.map((k) => ({ id: k.id, name: k.name }))}
      spentThisMonthNano={(spent?.spentNano ?? 0n).toString()}
      firewall={{
        enabled: firewall.enabled,
        outboundSmtpAllowed: firewall.outboundSmtpAllowed,
        rules: firewall.rules.map((r) => ({
          protocol: r.protocol as "tcp",
          portRange: r.portRange,
          sourceCidr: r.sourceCidr,
          note: r.note,
        })),
      }}
      copies={copies.map((c) => ({ ...c, kind: c.kind as "SNAPSHOT" | "BACKUP" }))}
      resizeOptions={sizes}
      surchargePct={BACKUP_SURCHARGE_PCT}
      suspendedDeleteDays={deleteDays}
    />
  );
}
