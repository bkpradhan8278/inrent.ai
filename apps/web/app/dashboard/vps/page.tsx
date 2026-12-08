import { FlaskConical, KeyRound, Plus, Server } from "lucide-react";
import type { Metadata } from "next";
import { formatMoney } from "@inrent/core";
import { listInstances, vpsSpendSummary } from "@inrent/services/vps";
import { EmptyState, PageHeader, StatCard } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatCents, formatRam, showsProvision, STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { LiveRefresh } from "@/components/vps/live-refresh";
import { ProvisionProgressCompact } from "@/components/vps/provision-progress";
import { formatRelative } from "@/lib/format";
import { requireOrgPermission } from "@/lib/session";

export const metadata: Metadata = { title: "Cloud VPS" };

export default async function VpsPage() {
  const ws = await requireOrgPermission("compute:read");
  const [servers, spend] = await Promise.all([listInstances(ws.org.id), vpsSpendSummary(ws.org.id)]);
  const canWrite = ws.can("compute:write");
  const busy = servers.some((s) => s.pendingJob || s.status === "PROVISIONING" || s.status === "DELETING");
  // A server finishing its first boot changes less often: refresh a little slower.
  const settingUp = servers.some((s) => s.setup && s.status === "RUNNING");

  return (
    <>
      <LiveRefresh active={busy || settingUp} intervalMs={busy ? 3000 : 5000} />
      <PageHeader
        title="Cloud VPS"
        description="Servers with root access and a public IPv4 address, paid monthly in advance from your wallet."
        actions={
          <>
            <Button asChild variant="secondary" size="sm">
              <Link href="/dashboard/vps/ssh-keys">
                <KeyRound /> SSH keys
              </Link>
            </Button>
            {canWrite ? (
              <Button asChild size="sm">
                <Link href="/dashboard/vps/new">
                  <Plus /> Create server
                </Link>
              </Button>
            ) : null}
          </>
        }
      />

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <StatCard label="Servers" value={servers.length} hint={`${servers.filter((s) => s.status === "RUNNING").length} running`} icon={Server} />
        <StatCard label="Spent this month" value={formatMoney(spend.monthToDateNano)} hint="From your wallet, alongside AI usage" tone="accent" />
        <StatCard label="Monthly total" value={formatCents(spend.monthlyRunRateCents)} hint="What your servers cost each month" />
      </div>

      {servers.length === 0 ? (
        <EmptyState
          icon={Server}
          title="No servers yet"
          description="Create a server in under a minute: pick a region, an image and a size. It is paid from the same wallet as your AI usage."
          action={
            canWrite ? (
              <Button asChild>
                <Link href="/dashboard/vps/new">
                  <Plus /> Create your first server
                </Link>
              </Button>
            ) : null
          }
        />
      ) : (
        <div className="panel overflow-hidden rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>Status</TH>
                <TH>IPv4</TH>
                <TH className="hidden md:table-cell">Region</TH>
                <TH className="hidden lg:table-cell">Size</TH>
                <TH className="text-right">Monthly</TH>
              </TR>
            </THead>
            <TBody>
              {servers.map((s) => (
                <TR key={s.id} className="relative hover:bg-surface-2/60">
                  <TD>
                    <Link href={`/dashboard/vps/${s.id}`} className="font-medium text-fg after:absolute after:inset-0 hover:text-accent">
                      {s.name}
                    </Link>
                    <div className="text-[12px] text-fg-subtle">
                      {s.image.name} · created {formatRelative(s.createdAt)}
                    </div>
                  </TD>
                  <TD>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={STATUS_VARIANT[s.status] ?? "neutral"}>{s.pendingJob && s.status !== "PROVISIONING" && s.status !== "DELETING" ? "Working…" : (STATUS_LABEL[s.status] ?? s.status)}</Badge>
                      {s.simulated ? (
                        <Badge variant="outline" title="Runs on a simulator node: no real machine">
                          <FlaskConical /> Simulated
                        </Badge>
                      ) : null}
                    </div>
                    {showsProvision(s) ? <ProvisionProgressCompact provision={s.provision} installer={s.blank} /> : null}
                  </TD>
                  <TD className="font-mono text-[13px]">
                    {s.ipv4 ?? "—"}
                    {s.ips.length > 1 ? <span className="whitespace-nowrap text-[12px] text-fg-subtle"> +{s.ips.length - 1} more</span> : null}
                  </TD>
                  <TD className="hidden text-fg-muted md:table-cell">{s.region.name}</TD>
                  <TD className="hidden text-fg-muted lg:table-cell">
                    {s.vcpu} vCPU · {formatRam(s.ramMb)} · {s.diskGb} GB
                  </TD>
                  <TD className="text-right tabular-nums" title={s.backupsEnabled || s.extraIpsMonthlyCents ? `Includes ${[s.backupsEnabled ? "backups" : "", s.extraIpsMonthlyCents ? "extra IP addresses" : ""].filter(Boolean).join(" and ")}` : undefined}>
                    {formatCents(s.totalMonthlyCents)}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </>
  );
}
