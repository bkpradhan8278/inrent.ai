import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotFoundError } from "@inrent/services";
import { loadInstance } from "@inrent/services/vps";
import { requireOrgPermission } from "@/lib/session";
import { SerialConsole } from "@/components/vps/serial-console";

export const metadata: Metadata = { title: "Console" };

export default async function ConsolePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // A console is root access to the server: same permission as power and delete.
  const ws = await requireOrgPermission("compute:write");
  const row = await loadInstance(id, { organizationId: ws.org.id }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  return (
    <SerialConsole
      id={row.id}
      name={row.name}
      ipv4={row.ips[0]?.address ?? null}
      running={row.status === "RUNNING"}
      simulated={row.node?.driver === "SIMULATOR"}
    />
  );
}
