import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isPlatformAdminWith, NotFoundError } from "@inrent/services";
import {
  BACKUP_SURCHARGE_PCT,
  customResizeOptions,
  getFirewall,
  getSuspendedDeleteDays,
  getVpsMaxSnapshots,
  instanceActivity,
  instanceMetrics,
  isoOptions,
  listSnapshots,
  listSshKeys,
  loadInstance,
  orderCatalog,
  resizeOptions,
  resizeUnavailableReason,
  serializeInstance,
} from "@inrent/services/vps";
import { prisma } from "@inrent/db";
import { paymentOptions } from "@/lib/payment-options";
import { requireOrgPermission } from "@/lib/session";
import { ServerDetail } from "./server-detail";

export const metadata: Metadata = { title: "Server" };

export default async function ServerPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ payment?: string | string[] }> }) {
  const { id } = await params;
  const ws = await requireOrgPermission("compute:read");
  const row = await loadInstance(id, { organizationId: ws.org.id }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  // A staff test server may also be reinstalled with staff-only images (Windows evaluation) and
  // boot any library ISO. Only to staff: other members of the organization get the customer rules.
  const staff = row.staffTest && (await isPlatformAdminWith(ws.user.id, "compute:write"));
  const [metrics, activity, keys, catalog, spent, firewall, copies, sizes, deleteDays, isos, maxSnapshots, customSizes, payment, sp] = await Promise.all([
    instanceMetrics(id, "1h"),
    instanceActivity(ws.org.id, id),
    listSshKeys(ws.org.id),
    orderCatalog({ staffTest: staff }),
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
    isoOptions(ws.org.id, { staff, nodeId: row.nodeId }),
    getVpsMaxSnapshots(),
    customResizeOptions(ws.org.id, id),
    paymentOptions(ws),
    searchParams,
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
      customResize={customSizes}
      resizeUnavailable={resizeUnavailableReason(row)}
      surchargePct={BACKUP_SURCHARGE_PCT}
      maxSnapshots={maxSnapshots}
      suspendedDeleteDays={deleteDays}
      isoOptions={isos}
      payment={payment}
      returned={typeof sp.payment === "string" ? sp.payment : null}
    />
  );
}
