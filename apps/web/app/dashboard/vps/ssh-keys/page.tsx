import type { Metadata } from "next";
import { listSshKeys } from "@inrent/services/vps";
import { PageHeader } from "@/components/dashboard/ui";
import Link from "@/components/ui/link";
import { requireOrgPermission } from "@/lib/session";
import { SshKeysManager } from "./ssh-keys-manager";

export const metadata: Metadata = { title: "SSH keys" };

export default async function SshKeysPage() {
  const ws = await requireOrgPermission("compute:read");
  const keys = await listSshKeys(ws.org.id);
  return (
    <>
      <Link href="/dashboard/vps" className="mb-3 inline-flex text-[13px] text-fg-subtle hover:text-fg">
        ← Servers
      </Link>
      <PageHeader title="SSH keys" description="Public keys shared by everyone in this organization. Pick them when you create or reinstall a server; INRENT installs them for root." />
      <SshKeysManager keys={keys} canWrite={ws.can("compute:write")} />
    </>
  );
}
