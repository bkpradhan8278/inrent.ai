import type { Metadata } from "next";
import { getBalance } from "@inrent/services";
import { getSuspendedDeleteDays, isoOptions, listPublicVpsOffers, listSshKeys, orderCatalog } from "@inrent/services/vps";
import { PageHeader } from "@/components/dashboard/ui";
import { paymentOptions } from "@/lib/payment-options";
import { requireOrgPermission } from "@/lib/session";
import { CreateServer } from "./create-server";

export const metadata: Metadata = { title: "Create server" };

export default async function NewServerPage({ searchParams }: { searchParams: Promise<{ payment?: string | string[] }> }) {
  const ws = await requireOrgPermission("compute:write");
  const [catalog, keys, balance, isos, offers, payment, deleteDays, sp] = await Promise.all([orderCatalog(), listSshKeys(ws.org.id), getBalance(ws.org.id), isoOptions(ws.org.id), listPublicVpsOffers(), paymentOptions(ws), getSuspendedDeleteDays(), searchParams]);
  return (
    <>
      <PageHeader title="Create a server" description="Pick a region, an image and a size. You pay a month in advance from your wallet." />
      <CreateServer
        catalog={catalog}
        sshKeys={keys.map((k) => ({ id: k.id, name: k.name, fingerprint: k.fingerprint }))}
        balanceNano={balance.toString()}
        offers={offers}
        orgId={ws.org.id}
        payment={payment}
        returned={typeof sp.payment === "string" ? sp.payment : null}
        deleteDays={deleteDays}
        isoInstall={{
          allowed: isos.allowed,
          customerUrls: isos.customerUrls,
          // Only ISOs ready somewhere: a blank server boots one at once.
          isos: isos.isos.filter((i) => i.status === "READY").map((i) => ({ id: i.id, name: i.name, own: i.own, size: i.size, regions: i.regions })),
        }}
      />
    </>
  );
}
