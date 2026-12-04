import type { Metadata } from "next";
import { getBalance } from "@inrent/services";
import { isoOptions, listPublicVpsOffers, listSshKeys, orderCatalog } from "@inrent/services/vps";
import { PageHeader } from "@/components/dashboard/ui";
import { requireOrgPermission } from "@/lib/session";
import { CreateServer } from "./create-server";

export const metadata: Metadata = { title: "Create server" };

export default async function NewServerPage() {
  const ws = await requireOrgPermission("compute:write");
  const [catalog, keys, balance, isos, offers] = await Promise.all([orderCatalog(), listSshKeys(ws.org.id), getBalance(ws.org.id), isoOptions(ws.org.id), listPublicVpsOffers()]);
  return (
    <>
      <PageHeader title="Create a server" description="Pick a region, an image and a size. Billing starts when the server is running and comes out of your wallet by the hour." />
      <CreateServer
        catalog={catalog}
        sshKeys={keys.map((k) => ({ id: k.id, name: k.name, fingerprint: k.fingerprint }))}
        balanceNano={balance.toString()}
        offers={offers}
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
