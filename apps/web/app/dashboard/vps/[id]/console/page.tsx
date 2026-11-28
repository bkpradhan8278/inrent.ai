import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotFoundError } from "@inrent/services";
import { loadInstance } from "@inrent/services/vps";
import { requireOrgPermission } from "@/lib/session";
import { SerialConsole } from "@/components/vps/serial-console";
import { VncConsole } from "@/components/vps/vnc-console";

export const metadata: Metadata = { title: "Console" };

export default async function ConsolePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const [{ id }, { view }] = await Promise.all([params, searchParams]);
  // A console is root access to the server: same permission as power and delete.
  const ws = await requireOrgPermission("compute:write");
  const row = await loadInstance(id, { organizationId: ws.org.id }).catch((e: unknown) => {
    if (e instanceof NotFoundError) notFound();
    throw e;
  });
  const props = {
    id: row.id,
    name: row.name,
    running: row.status === "RUNNING",
    simulated: row.node?.driver === "SIMULATOR",
  };
  // Text (serial) by default; ?view=screen opens the graphical console.
  if (view === "screen") return <VncConsole key="screen" {...props} />;
  return <SerialConsole key="text" {...props} ipv4={row.ips[0]?.address ?? null} />;
}
