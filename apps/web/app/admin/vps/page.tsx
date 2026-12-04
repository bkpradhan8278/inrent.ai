import type { Metadata } from "next";
import { getVpsCustomPricingAdmin, listVpsCoupons, vpsAdminOverview } from "@inrent/services/vps";
import { PageHeader, StatCard } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { LiveRefresh } from "@/components/vps/live-refresh";
import { requireAdmin } from "@/lib/session";
import { VpsAdmin } from "./vps-admin";

export const metadata: Metadata = { title: "Cloud VPS" };

export default async function AdminVpsPage() {
  const admin = await requireAdmin("compute:read");
  const [data, customPricing, coupons] = await Promise.all([
    vpsAdminOverview(admin.user.id),
    getVpsCustomPricingAdmin(admin.user.id),
    listVpsCoupons(admin.user.id),
  ]);
  const real = data.nodes.filter((n) => n.driver === "PROXMOX");
  const online = data.nodes.filter((n) => n.status === "ONLINE");
  const freeIps = data.regions.reduce((s, r) => s + r.ips.free, 0);
  const priced = data.plans.filter((p) => p.priceMonthlyCents !== null && p.active).length;
  // Servers being built or finishing their first boot: re-read the page until they are done.
  const building = data.instances.some(
    (i) => i.status === "PROVISIONING" || i.status === "REINSTALLING" || (i.setup && i.status === "RUNNING"),
  );
  return (
    <>
      <LiveRefresh active={building} intervalMs={5000} />
      <PageHeader
        title="Cloud VPS"
        badge={
          real.length ? (
            <Badge variant="success">
              {real.length} Proxmox node{real.length === 1 ? "" : "s"}
            </Badge>
          ) : (
            <Badge variant="amber">No real hardware yet</Badge>
          )
        }
        description="Physical servers, IP pools, image templates and plans. Customers can order only where a region has an online, accepting node with the image mapped, a free IP and a priced plan."
      />
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label="Servers"
          value={data.instances.length}
          hint={`${data.instances.filter((i) => i.status === "RUNNING").length} running`}
        />
        <StatCard
          label="Nodes online"
          value={`${online.length}/${data.nodes.length}`}
          hint={`${real.length} Proxmox · ${data.nodes.length - real.length} simulator`}
        />
        <StatCard
          label="Free IPv4"
          value={freeIps}
          hint={`${data.regions.length} region${data.regions.length === 1 ? "" : "s"}`}
          tone={freeIps < 5 ? "amber" : "default"}
        />
        <StatCard
          label="Plans on sale"
          value={`${priced}/${data.plans.length}`}
          hint="A plan needs a price to be ordered"
          tone={priced ? "default" : "amber"}
        />
      </div>
      <VpsAdmin
        data={data}
        customPricing={customPricing}
        coupons={coupons}
        canWrite={admin.can("compute:write")}
      />
    </>
  );
}
