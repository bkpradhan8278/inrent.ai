"use client";

import { AlertTriangle, FlaskConical, Plus, RefreshCw, Server } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  deletionDelayText,
  VPS_MIN_SUSPENDED_DELETE_DAYS,
  customSpecProblem,
  formatLifecycleMoment,
  formatPlanLimits,
  customImageProblem,
  planImageProblem,
  planLimitsProblem,
  VPS_MAX_BACKUP_CONCURRENCY,
  VPS_MAX_DAILY_CREATE_CAP,
  VPS_MAX_MAX_SNAPSHOTS,
  VPS_MAX_NEW_ORG_SERVER_CAP,
  VPS_MIN_MAX_SNAPSHOTS,
  VPS_STORAGE_CRITICAL_PCT,
  VPS_STORAGE_WARNING_PCT,
  VPS_MIN_DAILY_CREATE_CAP,
  VPS_MIN_BACKUP_CONCURRENCY,
  VPS_MIN_NEW_ORG_SERVER_CAP,
  VPS_MAX_CPU_OVERCOMMIT,
  VPS_MAX_RAM_OVERCOMMIT,
  VPS_MIN_CPU_OVERCOMMIT,
  VPS_MIN_RAM_OVERCOMMIT,
  VPS_MIN_UNRESERVED_RAM_MB,
  VPS_PLAN_LIMIT_BOUNDS,
  VPS_PLAN_LIMIT_FIELDS,
  vpsCapacityShrinkProblem,
  vpsNodeCapacityFigures,
  type VpsCustomLimits,
  type VpsNodeSizing,
  type VpsPlanLimits,
} from "@inrent/core";
import type { AdminVpsCoupon, VpsAdminOverview, VpsCustomPricingAdminView } from "@inrent/services/vps";
import { ConfirmDialog, SecretReveal, useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldHint, Input, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TimeAgo } from "@/components/ui/time-ago";
import { useResetOnChange } from "@/lib/hooks";
import { formatCents, formatRam, showsProvision, STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { ProvisionProgressCompact } from "@/components/vps/provision-progress";
import {
  addIpRangeAction,
  cancelJobAction,
  createNodeAction,
  createTestServerAction,
  createRegionAction,
  removeIpsAction,
  rescueServerAction,
  retryJobAction,
  serverAction,
  setImageEnabledAction,
  setSuspendedDeleteDaysAction,
  setVpsBackupPolicyAction,
  setVpsCreateCapsAction,
  setVpsMaxSnapshotsAction,
  setRegionEnabledAction,
  setTemplateAction,
  setWindowsCustomerEnabledAction,
  testNodeAction,
  updateNodeAction,
  updatePlanAction,
} from "./actions";
import { Ipv4Price } from "./ipv4-price";
import { IsoLibrary } from "./iso-library";
import { CouponsSection, CustomPricingCard } from "./pricing-offers";

type Data = VpsAdminOverview;
type NodeRow = Data["nodes"][number];
type JobRow = Data["jobs"][number];

function Meter({ used, total, unit }: { used: number; total: number; unit: string }) {
  const pct = total ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return (
    <div className="min-w-28">
      <div className="mb-1 flex justify-between text-[11.5px] text-fg-subtle">
        <span>
          {used}/{total} {unit}
        </span>
        <span>{pct}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
        <div
          className={
            pct > 85 ? "h-full bg-danger" : pct > 65 ? "h-full bg-amber" : "h-full bg-accent"
          }
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

const NODE_STATUS: Record<string, "success" | "amber" | "danger" | "neutral"> = {
  ONLINE: "success",
  OFFLINE: "amber",
  MAINTENANCE: "neutral",
  ERROR: "danger",
};

export function VpsAdmin({
  data,
  customPricing,
  coupons,
  canWrite,
}: {
  data: Data;
  /** The custom-size formula and limits ("vps.custom_pricing"). */
  customPricing: VpsCustomPricingAdminView;
  coupons: AdminVpsCoupon[];
  canWrite: boolean;
}) {
  const { pending, run } = useAction();
  const [nodeOpen, setNodeOpen] = React.useState(false);
  const [templatesFor, setTemplatesFor] = React.useState<NodeRow | null>(null);
  const [capacityFor, setCapacityFor] = React.useState<string | null>(null);
  const [regionOpen, setRegionOpen] = React.useState(false);
  const [ipsFor, setIpsFor] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<{
    id: string;
    name: string;
    action: "suspend" | "unsuspend" | "delete";
    /** A staff hold on a server the wallet suspended. */
    hold?: boolean;
  } | null>(null);
  const [testOpen, setTestOpen] = React.useState(false);
  const [rescue, setRescue] = React.useState<{ id: string; name: string; on: boolean } | null>(null);
  const [jobConfirm, setJobConfirm] = React.useState<{ job: JobRow; action: "retry" | "cancel" } | null>(null);

  return (
    <Tabs defaultValue="servers">
      <TabsList className="mb-4">
        <TabsTrigger value="servers">Servers</TabsTrigger>
        <TabsTrigger value="nodes">Nodes</TabsTrigger>
        <TabsTrigger value="regions">Regions &amp; IPs</TabsTrigger>
        <TabsTrigger value="plans">Plans</TabsTrigger>
        <TabsTrigger value="offers">Coupons &amp; offers</TabsTrigger>
        <TabsTrigger value="images">Images</TabsTrigger>
        <TabsTrigger value="jobs">Jobs</TabsTrigger>
      </TabsList>

      {/* ── Servers ── */}
      <TabsContent value="servers">
        {canWrite ? (
          <div className="mb-4 flex items-center justify-between gap-3">
            <p className="text-[13px] text-fg-muted">
              A test server is free and goes into your own organization. Use it to prove a new node
              before customers can order.
            </p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setTestOpen(true)}
              disabled={!data.regions.length || !data.plans.length}
            >
              <Plus /> Create test server
            </Button>
          </div>
        ) : null}
        <SuspendedPolicy
          days={data.suspendedDeleteDays}
          canWrite={canWrite}
          parked={data.instances.filter((i) => i.status === "SUSPENDED" && i.suspendedReason === "billing").length}
        />
        <CreateCapsPolicy caps={data.createCaps} canWrite={canWrite} />
        <SnapshotPolicy max={data.maxSnapshots} canWrite={canWrite} />
        {data.instances.length === 0 ? (
          <EmptyState icon={Server} title="No customer servers yet" />
        ) : (
          <div className="panel overflow-x-auto rounded-xl">
            <Table>
              <THead>
                <TR>
                  <TH>Server</TH>
                  <TH>Organization</TH>
                  <TH>Status</TH>
                  <TH>IPv4</TH>
                  <TH>Node</TH>
                  <TH className="text-right">Monthly</TH>
                  {canWrite ? <TH /> : null}
                </TR>
              </THead>
              <TBody>
                {data.instances.map((i) => (
                  <TR key={i.id}>
                    <TD>
                      <div className="font-medium text-fg">{i.name}</div>
                      <div className="text-[12px] text-fg-subtle">
                        {i.vcpu} vCPU · {formatRam(i.ramMb)} · {i.diskGb} GB · {i.image.name}
                      </div>
                    </TD>
                    <TD className="text-fg-muted">{i.organization.name}</TD>
                    <TD>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant={STATUS_VARIANT[i.status] ?? "neutral"}>
                          {STATUS_LABEL[i.status] ?? i.status}
                        </Badge>
                        {i.suspendedReason ? (
                          <Badge variant="outline">{i.suspendedReason}</Badge>
                        ) : null}
                        {i.pendingJob ? <Badge variant="amber">{i.pendingJob}</Badge> : null}
                        {i.boot.mode === "RESCUE" ? (
                          <Badge variant="danger">rescue</Badge>
                        ) : i.boot.mode === "ISO" ? (
                          <Badge variant="amber">ISO: {i.boot.iso?.name ?? "attached"}</Badge>
                        ) : null}
                      </div>
                      {showsProvision(i) ? <ProvisionProgressCompact provision={i.provision} installer={i.blank} /> : null}
                      {i.scheduledDeletionAt ? (
                        <div className="mt-1 text-[11.5px] text-amber">
                          Deleted {formatLifecycleMoment(i.scheduledDeletionAt)} unless the wallet covers it
                        </div>
                      ) : null}
                      {i.resumeTopUpCents ? (
                        <div className="text-[11.5px] text-amber">Add {formatCents(i.resumeTopUpCents)} to start it</div>
                      ) : null}
                      {i.lastError ? (
                        <div
                          className="mt-1 max-w-60 truncate text-[11.5px] text-danger"
                          title={i.lastError}
                        >
                          {i.lastError}
                        </div>
                      ) : null}
                    </TD>
                    <TD className="font-mono text-[12.5px]">
                      {i.ipv4 ?? "—"}
                      {i.ips.length > 1 ? <span className="text-fg-subtle" title={i.ips.map((x) => x.address).join(", ")}> +{i.ips.length - 1}</span> : null}
                    </TD>
                    <TD className="text-[12.5px] text-fg-muted">
                      {i.node}{" "}
                      {i.driverRef ? (
                        <span className="font-mono text-fg-subtle">#{i.driverRef}</span>
                      ) : null}
                    </TD>
                    <TD className="text-right tabular-nums" title="With backups and extra IPs">
                      {formatCents(i.totalMonthlyCents)}
                    </TD>
                    {canWrite ? (
                      <TD className="whitespace-nowrap text-right">
                        {i.status === "SUSPENDED" ? (
                          <>
                            {i.suspendedReason === "billing" ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                title="Keep it suspended by staff: a top-up no longer starts it and it is not deleted automatically"
                                onClick={() => setConfirm({ id: i.id, name: i.name, action: "suspend", hold: true })}
                              >
                                Hold
                              </Button>
                            ) : null}
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setConfirm({ id: i.id, name: i.name, action: "unsuspend" })
                              }
                            >
                              Resume
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={i.status === "DELETING"}
                            onClick={() =>
                              setConfirm({ id: i.id, name: i.name, action: "suspend" })
                            }
                          >
                            Suspend
                          </Button>
                        )}
                        {i.status === "RUNNING" || i.status === "STOPPED" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={Boolean(i.pendingJob)}
                            title={i.boot.mode === "RESCUE" ? "Boot the server from its disk again" : "Boot the server into the rescue system with its disk attached"}
                            onClick={() => setRescue({ id: i.id, name: i.name, on: i.boot.mode !== "RESCUE" })}
                          >
                            {i.boot.mode === "RESCUE" ? "Exit rescue" : "Rescue"}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-danger"
                          disabled={i.status === "DELETING"}
                          onClick={() => setConfirm({ id: i.id, name: i.name, action: "delete" })}
                        >
                          Delete
                        </Button>
                      </TD>
                    ) : null}
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </TabsContent>

      {/* ── Nodes ── */}
      <TabsContent value="nodes">
        <div className="mb-4 flex items-center justify-between gap-3">
          <p className="text-[13px] text-fg-muted">
            Each physical server is a node. A new Proxmox node starts with orders paused: map its
            templates, try a server, then switch on “Accepting”.
          </p>
          {canWrite ? (
            <Button
              size="sm"
              onClick={() => setNodeOpen(true)}
              disabled={!data.regions.length}
              title={data.regions.length ? undefined : "Create a region first"}
            >
              <Plus /> Add node
            </Button>
          ) : null}
        </div>
        {data.nodes.length === 0 ? (
          <EmptyState
            icon={Server}
            title="No nodes"
            description="Register your Proxmox server here once it is reachable from this app."
          />
        ) : (
          <div className="grid gap-3">
            {data.nodes.map((n) => (
              <div key={n.id} className="panel rounded-xl p-4">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[14px] font-medium text-fg">{n.name}</span>
                      <Badge variant={NODE_STATUS[n.status] ?? "neutral"}>
                        {n.status.toLowerCase()}
                      </Badge>
                      {n.driver === "SIMULATOR" ? (
                        <Badge variant="outline">
                          <FlaskConical /> Simulator
                        </Badge>
                      ) : (
                        <Badge variant="iris">Proxmox</Badge>
                      )}
                      {!n.accepting ? <Badge variant="amber">Not accepting orders</Badge> : null}
                    </div>
                    <div className="mt-1 text-[12.5px] text-fg-subtle">
                      {n.region.name} · {n.cpuModel || "unknown CPU"} · {n.cpuCores} cores /{" "}
                      {n.cpuThreads} threads · {formatRam(n.ramMb)} · {n.diskGb} GB
                      {n.apiUrl ? <> · {n.apiUrl}</> : null}
                      {n.credentialHint ? <> · token {n.credentialHint}</> : null}
                      {n.lastSeenAt ? <> · seen <TimeAgo date={n.lastSeenAt} /></> : null}
                    </div>
                    {n.lastError ? (
                      <div className="mt-1 text-[12px] text-danger">{n.lastError}</div>
                    ) : null}
                    {n.driver === "PROXMOX" ? (
                      <>
                        <VmDiskStorage node={n} canWrite={canWrite} />
                        <BackupStorage node={n} canWrite={canWrite} />
                      </>
                    ) : null}
                  </div>
                  {canWrite ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
                        <Switch
                          checked={n.accepting}
                          disabled={pending}
                          onCheckedChange={(v) =>
                            run(() => updateNodeAction(n.id, { accepting: v }), {
                              success: v ? "Accepting orders" : "Orders paused",
                            })
                          }
                        />
                        Accepting
                      </label>
                      <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
                        <Switch
                          checked={n.status === "MAINTENANCE"}
                          disabled={pending}
                          onCheckedChange={(v) =>
                            run(() => updateNodeAction(n.id, { maintenance: v }), {
                              success: v ? "Maintenance on" : "Maintenance off",
                            })
                          }
                        />
                        Maintenance
                      </label>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={pending}
                        onClick={async () => {
                          const r = await run(() => testNodeAction(n.id));
                          if (!r) return;
                          if (!r.ok) toast.error(r.error);
                          else if (r.warnings.length)
                            r.warnings.forEach((w) => toast.warning(w, { duration: 15_000 }));
                          else toast.success("Connection checked: ready to sell from");
                        }}
                      >
                        <RefreshCw /> Test
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setTemplatesFor(n)}>
                        Templates ({n.templates.length})
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setCapacityFor(n.id)}>
                        Capacity
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="mt-4 grid gap-4 sm:grid-cols-3">
                  <Meter used={n.capacity.cpu.used} total={n.capacity.cpu.total} unit="vCPU" />
                  <Meter
                    used={Math.round(n.capacity.ramMb.used / 1024)}
                    total={Math.round(n.capacity.ramMb.total / 1024)}
                    unit="GB RAM"
                  />
                  <Meter
                    used={n.capacity.diskGb.used}
                    total={n.capacity.diskGb.total}
                    unit="GB disk"
                  />
                </div>
                <StorageMeters node={n} />
                <div className="mt-2 text-[11.5px] text-fg-subtle">
                  {n.capacity.instances} server{n.capacity.instances === 1 ? "" : "s"} · CPU
                  overcommit {n.cpuOvercommit}× (shared vCPUs per core) · RAM overcommit{" "}
                  {n.ramOvercommit}× · reserved {gb(n.reservedRamMb)} GB RAM, {n.reservedDiskGb} GB
                  disk
                </div>
              </div>
            ))}
          </div>
        )}
      </TabsContent>

      {/* ── Regions & IPs ── */}
      <TabsContent value="regions">
        <div className="mb-4 flex justify-end">
          {canWrite ? (
            <Button size="sm" onClick={() => setRegionOpen(true)}>
              <Plus /> Add region
            </Button>
          ) : null}
        </div>
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Region</TH>
                <TH>Free</TH>
                <TH>Assigned</TH>
                <TH>Quarantine</TH>
                <TH>Enabled</TH>
                {canWrite ? <TH /> : null}
              </TR>
            </THead>
            <TBody>
              {data.regions.map((r) => (
                <TR key={r.id}>
                  <TD>
                    <div className="font-medium text-fg">{r.name}</div>
                    <div className="font-mono text-[12px] text-fg-subtle">
                      {r.slug} · {r.city}, {r.country}
                    </div>
                  </TD>
                  <TD className={r.ips.free < 5 ? "text-amber" : undefined}>{r.ips.free}</TD>
                  <TD>{r.ips.assigned}</TD>
                  <TD className="text-fg-subtle">{r.ips.quarantine}</TD>
                  <TD>
                    <Switch
                      checked={r.enabled}
                      disabled={!canWrite || pending}
                      onCheckedChange={(v) => run(() => setRegionEnabledAction(r.id, v))}
                      aria-label={`Region ${r.name} enabled`}
                    />
                  </TD>
                  {canWrite ? (
                    <TD className="text-right">
                      <Button size="sm" variant="secondary" onClick={() => setIpsFor(r.id)}>
                        Manage IPs
                      </Button>
                    </TD>
                  ) : null}
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
        <p className="mt-3 text-[12.5px] text-fg-subtle">
          Released addresses are free again as soon as the old server can no longer use them. New
          servers get never-used addresses first, then the one released longest ago. Quarantine holds an
          address for 24 hours when INRENT could not check that the old server is gone.
        </p>
      </TabsContent>

      {/* ── Plans ── */}
      <TabsContent value="plans">
        <p className="mb-4 text-[13px] text-fg-muted">
          Prices are in rupees a month, without the public IPv4: its price below is added to what
          customers see. Customers pay each month in advance from their wallet. Existing servers keep the price they were ordered at. Disk and network
          limits are enforced by the hypervisor on servers built, reinstalled or resized after a
          change; empty means no limit.
        </p>
        <Ipv4Price key={data.ipv4MonthlyCents} cents={data.ipv4MonthlyCents} canWrite={canWrite} />
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Plan</TH>
                <TH>Size</TH>
                <TH>Price (₹)</TH>
                <TH>Limits</TH>
                <TH>Servers</TH>
                <TH>On sale</TH>
              </TR>
            </THead>
            <TBody>
              {data.plans.map((p) => (
                <PlanRow key={p.id} plan={p} canWrite={canWrite} />
              ))}
            </TBody>
          </Table>
        </div>
        <CustomPricingCard pricing={customPricing} plans={data.plans} canWrite={canWrite} />
      </TabsContent>

      {/* ── Coupons & offers ── */}
      <TabsContent value="offers">
        <CouponsSection coupons={coupons} plans={data.plans} canWrite={canWrite} />
      </TabsContent>

      {/* ── Images ── */}
      <TabsContent value="images">
        <WindowsLicensing data={data} canWrite={canWrite} />
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Image</TH>
                <TH>Slug</TH>
                <TH>Minimum</TH>
                <TH>Templates</TH>
                <TH>Offered</TH>
              </TR>
            </THead>
            <TBody>
              {data.images.map((i) => (
                <TR key={i.id}>
                  <TD className="font-medium text-fg">
                    {i.name}
                    {i.windows ? (
                      <div className="mt-0.5 text-[11.5px] font-normal text-fg-subtle">
                        Login {i.defaultUser} · Remote Desktop · Screen console only
                      </div>
                    ) : null}
                  </TD>
                  <TD className="font-mono text-[12.5px] text-fg-subtle">{i.slug}</TD>
                  <TD className="text-[12.5px] text-fg-muted">
                    {i.minDiskGb} GB{i.minRamMb ? ` · ${formatRam(i.minRamMb)}` : ""}
                  </TD>
                  <TD>
                    <div className="grid gap-1">
                      {data.nodes.flatMap((n) =>
                        n.templates
                          .filter((t) => t.imageId === i.id)
                          .map((t) => (
                            <div key={n.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                              <span className="text-fg-muted">
                                {n.name} <span className="font-mono text-fg-subtle">{t.templateRef}</span>
                              </span>
                              {t.license === "EVALUATION" ? (
                                <Badge variant="amber" title="Built from Microsoft's evaluation media: internal testing only. Staff test servers only; never offered to customers.">
                                  <AlertTriangle /> Evaluation · staff only
                                </Badge>
                              ) : t.license === "LICENSED" ? (
                                <Badge variant="success" title="Covered by INRENT's SPLA licence">Licensed (SPLA)</Badge>
                              ) : null}
                            </div>
                          )),
                      )}
                      {data.nodes.every((n) => !n.templates.some((t) => t.imageId === i.id)) ? (
                        <span className="text-[12.5px] text-fg-subtle">None</span>
                      ) : null}
                    </div>
                  </TD>
                  <TD>
                    <Switch
                      checked={i.enabled}
                      disabled={!canWrite || pending}
                      onCheckedChange={(v) => run(() => setImageEnabledAction(i.id, v))}
                      aria-label={`Offer ${i.name}`}
                    />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
        <IsoLibrary isos={data.isos} customerIsoUrls={data.customerIsoUrls} canWrite={canWrite} />
      </TabsContent>

      {/* ── Jobs ── */}
      <TabsContent value="jobs">
        <BackupPolicy policy={data.backupPolicy} canWrite={canWrite} />
        <p className="mb-4 text-[13px] text-fg-muted">
          Due jobs run by lane: customer actions first, then snapshots and backups a customer asked
          for, then background work (automatic backups, policy rollouts, clean-up). Jobs of one
          server run one at a time. Up to {data.jobCounts.activeShown} queued or running jobs are
          listed, highest lane first, then the latest {data.jobCounts.finishedShown} finished ones.
        </p>
        {data.jobCounts.activeTotal > data.jobCounts.activeShown ? (
          <p className="mb-4 text-[13px] text-amber">
            Showing {data.jobCounts.activeShown} of {data.jobCounts.activeTotal} queued or running jobs.
          </p>
        ) : null}
        {data.jobs.length === 0 ? (
          <EmptyState icon={Server} title="No jobs yet" />
        ) : (
          <div className="panel overflow-x-auto rounded-xl">
            <Table>
              <THead>
                <TR>
                  <TH>Job</TH>
                  <TH>Server</TH>
                  <TH>Status</TH>
                  <TH>Attempts</TH>
                  <TH>When</TH>
                  {canWrite ? <TH /> : null}
                </TR>
              </THead>
              <TBody>
                {data.jobs.map((j) => (
                  <TR key={j.id}>
                    <TD>
                      <div className="font-mono text-[12.5px]">{j.kind}</div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {/* The lane matters while a job waits (finished jobs from before lanes existed all read 100). */}
                        {j.status === "QUEUED" || j.status === "RUNNING" ? (
                          <Badge variant={LANE_VARIANT[j.lane]}>{j.lane}</Badge>
                        ) : null}
                        {j.backup ? <Badge variant="outline">backup</Badge> : null}
                      </div>
                    </TD>
                    <TD>
                      <div>{j.server ?? "—"}</div>
                      {j.node ? <div className="text-[12px] text-fg-subtle">{j.node}</div> : null}
                    </TD>
                    <TD>
                      <Badge
                        variant={
                          j.status === "DONE" ? "success" : j.status === "FAILED" ? "danger" : "amber"
                        }
                      >
                        {j.status.toLowerCase()}
                      </Badge>
                      {j.error && j.status !== "DONE" ? (
                        <div
                          className="mt-1 max-w-96 truncate text-[11.5px] text-danger"
                          title={j.error}
                        >
                          {j.error}
                        </div>
                      ) : null}
                    </TD>
                    <TD className="tabular-nums">
                      {j.attempts}/{j.maxAttempts}
                    </TD>
                    <TD className="whitespace-nowrap text-fg-subtle">
                      <TimeAgo date={j.createdAt} />
                      {j.status === "QUEUED" && new Date(j.runAt) > new Date(j.createdAt) ? (
                        <div className="text-[11.5px]">
                          due <TimeAgo date={j.runAt} />
                        </div>
                      ) : null}
                    </TD>
                    {canWrite ? (
                      <TD className="whitespace-nowrap text-right">
                        {j.canRetry ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Retry ${j.kind}${j.server ? ` on ${j.server}` : ""}`}
                            onClick={() => setJobConfirm({ job: j, action: "retry" })}
                          >
                            <RefreshCw aria-hidden /> Retry
                          </Button>
                        ) : null}
                        {j.canCancel ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-danger"
                            aria-label={`Cancel ${j.kind}${j.server ? ` on ${j.server}` : ""}`}
                            onClick={() => setJobConfirm({ job: j, action: "cancel" })}
                          >
                            Cancel
                          </Button>
                        ) : null}
                      </TD>
                    ) : null}
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </TabsContent>

      <ConfirmDialog
        open={Boolean(jobConfirm)}
        onOpenChange={(o) => !o && setJobConfirm(null)}
        title={
          jobConfirm
            ? `${jobConfirm.action === "retry" ? "Retry" : "Cancel"} ${jobConfirm.job.kind}${jobConfirm.job.server ? ` on ${jobConfirm.job.server}` : ""}?`
            : ""
        }
        description={
          jobConfirm?.action === "retry"
            ? "The job runs again from its first attempt, in its own lane. A failed delete puts the server back to deleting. This is recorded in the audit log."
            : "The job will not run. It ends failed with “Cancelled by INRENT staff.”, and the customer sees that message. A cancelled build ends in an error; its address is freed only if no VM was made yet, and the customer's admins get a “could not be created” email and a server.failed webhook. A cancelled reinstall puts the server in an error state, stops its billing and fires a server.failed webhook. A cancelled resize keeps the old size and price. A cancelled backup or snapshot is marked failed (a backup also fires backup.failed); a cancelled restore keeps the copy as it was. Other jobs at most set the server's last error. This is recorded in the audit log."
        }
        confirmLabel={jobConfirm?.action === "retry" ? "Retry job" : "Cancel job"}
        cancelLabel={jobConfirm?.action === "retry" ? "Cancel" : "Keep job"}
        pending={pending}
        onConfirm={async () => {
          if (!jobConfirm) return;
          const { job, action } = jobConfirm;
          const ok = await run(
            () => (action === "retry" ? retryJobAction(job.id) : cancelJobAction(job.id)),
            { success: action === "retry" ? "Job queued again" : "Job cancelled" },
          );
          if (ok) setJobConfirm(null);
        }}
      />

      <TestServerDialog
        open={testOpen}
        onOpenChange={setTestOpen}
        data={data}
        customLimits={customPricing.limits}
      />
      <ConfirmDialog
        open={Boolean(rescue)}
        onOpenChange={(o) => !o && setRescue(null)}
        title={rescue?.on ? `Boot ${rescue.name} into rescue mode?` : `Exit rescue mode on ${rescue?.name ?? "the server"}?`}
        description={
          rescue?.on
            ? "The server shuts down (switched off after 90 seconds if it does not stop) and starts the rescue system with its disk attached. The organization's admins get an email. You may be asked to confirm it's you."
            : "The rescue ISO is ejected and the server starts from its own disk. The organization's admins get an email."
        }
        confirmLabel={rescue?.on ? "Boot into rescue" : "Exit rescue mode"}
        pending={pending}
        onConfirm={async () => {
          if (!rescue) return;
          const r = await run(() => rescueServerAction(rescue.id, rescue.on), {
            success: rescue.on ? "Starting rescue mode" : "Leaving rescue mode",
          });
          if (r) setRescue(null);
        }}
      />
      <NodeDialog
        open={nodeOpen}
        onOpenChange={setNodeOpen}
        regions={data.regions}
        simulatorAllowed={data.simulatorAllowed}
      />
      <TemplatesDialog
        key={templatesFor?.id ?? "none"}
        node={templatesFor}
        images={data.images}
        onClose={() => setTemplatesFor(null)}
      />
      <CapacityDialog
        key={capacityFor ?? "none"}
        node={data.nodes.find((n) => n.id === capacityFor) ?? null}
        onClose={() => setCapacityFor(null)}
      />
      <RegionDialog open={regionOpen} onOpenChange={setRegionOpen} />
      <IpDialog
        regionId={ipsFor}
        onClose={() => setIpsFor(null)}
        regionName={data.regions.find((r) => r.id === ipsFor)?.name ?? ""}
      />
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={
          confirm
            ? `${confirm.action === "delete" ? "Delete" : confirm.hold ? "Hold" : confirm.action === "suspend" ? "Suspend" : "Resume"} ${confirm.name}?`
            : ""
        }
        description={
          confirm?.action === "delete"
            ? "Destroys the customer's VM and disk. A server that was never built is refunded; otherwise there is no refund for the rest of the paid month. This cannot be undone."
            : confirm?.hold
              ? "The server stays off, now as a staff suspension: adding credits no longer starts it, and it is not deleted automatically. Resume it yourself when it should run again."
              : confirm?.action === "suspend"
              ? "Powers the VM off. The disk is kept and the paid month keeps running; no new month is charged while it is held."
              : "Starts the VM if its month is still paid, or if the wallet covers a new one. Otherwise it stays off until the customer adds credits, and the customer is told."
        }
        confirmLabel={confirm?.action === "delete" ? "Delete server" : "Confirm"}
        phrase={confirm?.action === "delete" ? confirm.name : undefined}
        pending={pending}
        onConfirm={async () => {
          if (!confirm) return;
          // The action returns no data: map success to true so a failure keeps the dialog open.
          const ok = await run(
            async () => {
              const r = await serverAction(confirm.id, confirm.action);
              return r.ok ? { ok: true as const, data: true } : r;
            },
            { success: confirm.hold ? "Held by staff" : confirm.action === "unsuspend" ? "Done. It starts now, or once the wallet covers a new month" : "Queued" },
          );
          if (ok) setConfirm(null);
        }}
      />
    </Tabs>
  );
}

const SHORTER_WARNING =
  "Changes apply to servers already suspended: lowering it can bring a server's deletion forward to 24 hours after a new notice, even if an earlier email gave a later date.";

/** How long servers suspended for an empty wallet are kept before they are deleted. */
function SuspendedPolicy({ days, canWrite, parked }: { days: number; canWrite: boolean; parked: number }) {
  const { pending, run } = useAction();
  const [value, setValue] = React.useState(String(days));
  const n = Number(value);
  const valid = /^\d{1,2}$/.test(value.trim()) && (n === 0 || (n >= VPS_MIN_SUSPENDED_DELETE_DAYS && n <= 90));
  return (
    <form
      className="panel mb-4 grid gap-2 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        // A shorter period applies to servers already suspended, whatever date their emails gave.
        if (
          n !== 0 &&
          (days === 0 || n < days) &&
          parked > 0 &&
          !window.confirm(
            `${parked} server${parked === 1 ? " is" : "s are"} suspended for an empty wallet now. ${SHORTER_WARNING}`,
          )
        )
          return;
        void run(() => setSuspendedDeleteDaysAction(n), {
          success: n ? `Suspended servers are deleted after ${deletionDelayText(n)}` : "Suspended servers are kept",
        });
      }}
    >
      <Label htmlFor="suspended-days">Delete servers suspended for an empty wallet after</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id="suspended-days"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          inputMode="numeric"
          className="h-9 w-20 font-mono"
          disabled={!canWrite}
          aria-invalid={!valid}
          aria-describedby="suspended-days-hint"
        />
        <span className="text-[13px] text-fg-subtle">days</span>
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !valid || n === days}>
            Save
          </Button>
        ) : null}
        <Badge variant={days ? "amber" : "neutral"}>{days ? `On · ${deletionDelayText(days)}` : "Off"}</Badge>
      </div>
      <FieldHint id="suspended-days-hint">
        {VPS_MIN_SUSPENDED_DELETE_DAYS} to 90 days, or 0 to keep them until staff act. A server is powered
        off as soon as its paid month ends and the wallet does not cover the next one. Billing contacts
        and staff are told then, with the exact deletion time; a server is never deleted less than 24
        hours after that notice. {SHORTER_WARNING} Servers suspended for a workspace suspension or by
        staff (Hold) are never deleted this way. The terms and customer docs state 24 hours: update them
        if you change this.
      </FieldHint>
    </form>
  );
}

const whole = (v: string, min: number, max: number) =>
  /^\d{1,3}$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;

/**
 * Abuse controls on ordering: how many servers an organization may run before its first
 * successful payment, and how many any organization may create per rolling 24 hours. Staff can
 * override both for one organization (Organizations → Cloud VPS limits). Test servers are exempt.
 */
function CreateCapsPolicy({ caps, canWrite }: { caps: Data["createCaps"]; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [newOrg, setNewOrg] = React.useState(String(caps.newOrgServerCap));
  const [daily, setDaily] = React.useState(String(caps.dailyCreateCap));
  const valid =
    whole(newOrg, VPS_MIN_NEW_ORG_SERVER_CAP, VPS_MAX_NEW_ORG_SERVER_CAP) &&
    whole(daily, VPS_MIN_DAILY_CREATE_CAP, VPS_MAX_DAILY_CREATE_CAP);
  const dirty = Number(newOrg) !== caps.newOrgServerCap || Number(daily) !== caps.dailyCreateCap;
  return (
    <form
      className="panel mb-4 grid gap-3 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(
          () =>
            setVpsCreateCapsAction({ newOrgServerCap: Number(newOrg), dailyCreateCap: Number(daily) }),
          { success: "Ordering limits saved" },
        );
      }}
    >
      <div className="text-[13px] font-medium text-fg">Ordering limits</div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className="grid gap-1.5">
          <Label htmlFor="cap-new-org">Servers before the first payment</Label>
          <Input
            id="cap-new-org"
            value={newOrg}
            onChange={(e) => setNewOrg(e.target.value)}
            inputMode="numeric"
            className="h-9 w-20 font-mono"
            disabled={!canWrite}
            aria-invalid={!whole(newOrg, VPS_MIN_NEW_ORG_SERVER_CAP, VPS_MAX_NEW_ORG_SERVER_CAP)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="cap-daily">Servers created per 24 hours</Label>
          <Input
            id="cap-daily"
            value={daily}
            onChange={(e) => setDaily(e.target.value)}
            inputMode="numeric"
            className="h-9 w-20 font-mono"
            disabled={!canWrite}
            aria-invalid={!whole(daily, VPS_MIN_DAILY_CREATE_CAP, VPS_MAX_DAILY_CREATE_CAP)}
          />
        </div>
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !valid || !dirty}>
            Save
          </Button>
        ) : null}
      </div>
      <FieldHint>
        An organization with no successful payment can run up to the first number of servers
        ({VPS_MIN_NEW_ORG_SERVER_CAP} to {VPS_MAX_NEW_ORG_SERVER_CAP}); after its first payment, up to{" "}
        {caps.maxPerOrg} (VPS_MAX_PER_ORG). Every organization can create up to the second number in
        any rolling 24 hours, deleted servers included ({VPS_MIN_DAILY_CREATE_CAP} to{" "}
        {VPS_MAX_DAILY_CREATE_CAP}). Staff test servers are exempt. Raise or lower them for one
        organization from Organizations → Cloud VPS limits. The customer docs state 2, 10 and 10:
        update them if you change these.
      </FieldHint>
    </form>
  );
}

const LANE_VARIANT: Record<JobRow["lane"], "iris" | "neutral" | "outline"> = {
  interactive: "iris",
  requested: "neutral",
  background: "outline",
};

const WINDOW = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

/**
 * When automatic daily backups run, and how many backup jobs may run at once on one node. Each
 * server gets its own minute in the window (a hash of its id), so backups do not all start at once.
 */
function BackupPolicy({ policy, canWrite }: { policy: Data["backupPolicy"]; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [window, setWindow] = React.useState(policy.window);
  const [perNode, setPerNode] = React.useState(String(policy.concurrencyPerNode));
  const text = window.replace(/\s+/g, "");
  const windowOk = WINDOW.test(text) && text.slice(0, 5) !== text.slice(6);
  const perNodeOk = whole(perNode, VPS_MIN_BACKUP_CONCURRENCY, VPS_MAX_BACKUP_CONCURRENCY);
  const dirty = text !== policy.window || Number(perNode) !== policy.concurrencyPerNode;
  return (
    <form
      className="panel mb-4 grid gap-3 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => setVpsBackupPolicyAction({ window: text, concurrencyPerNode: Number(perNode) }), {
          success: "Backup schedule saved",
        });
      }}
    >
      <div className="text-[13px] font-medium text-fg">Automatic backups</div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className="grid gap-1.5">
          <Label htmlFor="backup-window">Daily window (IST)</Label>
          <Input
            id="backup-window"
            value={window}
            onChange={(e) => setWindow(e.target.value)}
            placeholder="01:00-05:00"
            className="h-9 w-36 font-mono"
            disabled={!canWrite}
            aria-invalid={!windowOk}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="backup-per-node">Backups at once per node</Label>
          <Input
            id="backup-per-node"
            value={perNode}
            onChange={(e) => setPerNode(e.target.value)}
            inputMode="numeric"
            className="h-9 w-20 font-mono"
            disabled={!canWrite}
            aria-invalid={!perNodeOk}
          />
        </div>
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !windowOk || !perNodeOk || !dirty}>
            Save
          </Button>
        ) : null}
      </div>
      <FieldHint>
        Start and end in 24-hour India time; a window may cross midnight (22:00-02:00). Each server
        with backups on is backed up once a day at its own minute in the window; a server with
        backups just turned on, or one that missed its minute, is backed up within a few minutes.
        Backup jobs beyond the per-node limit ({VPS_MIN_BACKUP_CONCURRENCY} to{" "}
        {VPS_MAX_BACKUP_CONCURRENCY}) wait in the queue, behind customer actions.
      </FieldHint>
    </form>
  );
}

function PlanRow({ plan, canWrite }: { plan: Data["plans"][number]; canWrite: boolean }) {
  const { pending, run } = useAction();
  const toText = (paise: number | null) => (paise === null ? "" : (paise / 100).toFixed(2));
  const toPaise = (text: string) => (text.trim() === "" ? null : Math.round(Number(text) * 100));
  const [price, setPrice] = React.useState(toText(plan.priceMonthlyCents));
  const cents = toPaise(price);
  const valid = cents === null || Number.isFinite(cents);
  const dirty = valid && cents !== plan.priceMonthlyCents;
  const [limitsOpen, setLimitsOpen] = React.useState(false);
  return (
    <TR>
      <TD>
        <div className="font-medium text-fg">{plan.name}</div>
        <div className="font-mono text-[12px] text-fg-subtle">
          {plan.slug} · {plan.category.toLowerCase()}
        </div>
      </TD>
      <TD className="text-fg-muted">
        {plan.vcpu} vCPU · {formatRam(plan.ramMb)} · {plan.diskGb} GB
      </TD>
      <TD>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-fg-subtle">₹</span>
          <Input
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="not priced"
            inputMode="decimal"
            className="h-8 w-28"
            disabled={!canWrite}
            aria-label={`${plan.name} monthly price in rupees`}
          />
          <span className="text-[12px] text-fg-subtle">/mo</span>
          {canWrite && dirty ? (
            <Button
              size="sm"
              disabled={pending}
              onClick={() =>
                run(() => updatePlanAction(plan.id, { priceMonthlyCents: cents }), {
                  success: "Price saved",
                })
              }
            >
              Save
            </Button>
          ) : null}
        </div>
      </TD>
      <TD>
        <div className="flex items-center gap-2">
          <span className="whitespace-nowrap text-[12.5px] text-fg-muted">{formatPlanLimits(plan.limits)}</span>
          {canWrite ? (
            <Button size="sm" variant="ghost" onClick={() => setLimitsOpen(true)} aria-label={`Edit limits of ${plan.name}`}>
              Edit
            </Button>
          ) : null}
        </div>
        <PlanLimitsDialog plan={plan} open={limitsOpen} onOpenChange={setLimitsOpen} />
      </TD>
      <TD>{plan.servers}</TD>
      <TD>
        <Switch
          checked={plan.active}
          disabled={!canWrite || pending}
          onCheckedChange={(v) => run(() => updatePlanAction(plan.id, { active: v }))}
          aria-label={`${plan.name} on sale`}
        />
      </TD>
    </TR>
  );
}

/** Staff: a plan's disk IOPS, disk MB/s and network rate limits (empty = unlimited). */
function PlanLimitsDialog({
  plan,
  open,
  onOpenChange,
}: {
  plan: Data["plans"][number];
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { pending, run } = useAction();
  const initial = () =>
    Object.fromEntries(
      VPS_PLAN_LIMIT_FIELDS.map((k) => [k, plan.limits[k] === null ? "" : String(plan.limits[k])]),
    ) as Record<keyof VpsPlanLimits, string>;
  const [values, setValues] = React.useState(initial);
  // Back to the saved values each time the dialog opens.
  useResetOnChange(open, () => {
    if (open) setValues(initial());
  });
  const parsed = Object.fromEntries(
    VPS_PLAN_LIMIT_FIELDS.map((k) => {
      const t = values[k].trim().replace(/[,_\s]/g, "");
      return [k, t === "" ? null : /^\d+$/.test(t) ? Number(t) : Number.NaN];
    }),
  ) as unknown as VpsPlanLimits;
  const problem = planLimitsProblem(parsed);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Limits of {plan.name}</DialogTitle>
          <DialogDescription>
            Enforced by the hypervisor on each server of this plan. They apply when a server is
            built, reinstalled or resized; servers running now keep theirs until then. Leave a field
            empty for no limit.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (problem) return;
            const ok = await run(() => updatePlanAction(plan.id, { limits: parsed }), {
              success: "Limits saved",
            });
            if (ok !== undefined) onOpenChange(false);
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {VPS_PLAN_LIMIT_FIELDS.map((k) => {
              const b = VPS_PLAN_LIMIT_BOUNDS[k];
              const id = `limit-${plan.id}-${k}`;
              return (
                <div key={k} className={k === "netRateMbps" ? "grid gap-1.5 sm:col-span-2" : "grid gap-1.5"}>
                  <Label htmlFor={id}>
                    {b.label} ({b.unit})
                  </Label>
                  <Input
                    id={id}
                    value={values[k]}
                    onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
                    inputMode="numeric"
                    placeholder="Unlimited"
                    className="font-mono"
                  />
                </div>
              );
            })}
          </div>
          {problem ? <p className="text-[12.5px] text-danger">{problem}</p> : null}
          <FieldHint>
            Disk limits are per direction (read, write). The network rate applies to each direction of
            the server&apos;s public interface; with none set, the node&apos;s own rate (if configured)
            applies.
          </FieldHint>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || Boolean(problem)}>
              Save limits
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NodeDialog({
  open,
  onOpenChange,
  regions,
  simulatorAllowed,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  regions: Data["regions"];
  simulatorAllowed: boolean;
}) {
  const { pending, run } = useAction();
  const blank = {
    name: "",
    regionId: regions[0]?.id ?? "",
    driver: "PROXMOX" as "PROXMOX" | "SIMULATOR",
    apiUrl: "https://",
    token: "",
    pveNode: "pve",
    storage: "local-lvm",
    backupStorage: "",
    bridge: "vmbr0",
    tlsFingerprint: "",
    notes: "",
  };
  const [f, setF] = React.useState(blank);
  const set =
    (k: keyof typeof blank) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Add node</DialogTitle>
          <DialogDescription>
            For Proxmox, the connection is tested and the hardware is read from the machine. The
            token is stored encrypted and never shown again.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="n-name">Name</Label>
            <Input
              id="n-name"
              value={f.name}
              onChange={set("name")}
              placeholder="bom-pve-01"
              className="font-mono"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="n-region">Region</Label>
            <NativeSelect id="n-region" value={f.regionId} onChange={set("regionId")}>
              {regions.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="n-driver">Driver</Label>
            <NativeSelect id="n-driver" value={f.driver} onChange={set("driver")}>
              <option value="PROXMOX">Proxmox VE (real machine)</option>
              {simulatorAllowed ? (
                <option value="SIMULATOR">Simulator (development only)</option>
              ) : null}
            </NativeSelect>
          </div>
          {f.driver === "PROXMOX" ? (
            <>
              <div className="grid gap-1.5 sm:col-span-2">
                <Label htmlFor="n-url">API URL</Label>
                <Input
                  id="n-url"
                  value={f.apiUrl}
                  onChange={set("apiUrl")}
                  placeholder="https://10.0.0.5:8006"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5 sm:col-span-2">
                <Label htmlFor="n-token">API token</Label>
                <Input
                  id="n-token"
                  value={f.token}
                  onChange={set("token")}
                  placeholder="inrent@pve!control=xxxxxxxx-…"
                  className="font-mono"
                  autoComplete="off"
                />
                <FieldHint>
                  A dedicated token with PVEVMAdmin, PVEDatastoreUser and PVESDNUser — not root. See
                  docs/cloud-vps.md.
                </FieldHint>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="n-pve">Proxmox node name</Label>
                <Input
                  id="n-pve"
                  value={f.pveNode}
                  onChange={set("pveNode")}
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="n-storage">VM disk storage</Label>
                <Input
                  id="n-storage"
                  value={f.storage}
                  onChange={set("storage")}
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="n-backup">Backup storage</Label>
                <Input
                  id="n-backup"
                  value={f.backupStorage}
                  onChange={set("backupStorage")}
                  placeholder="pbs"
                  className="font-mono"
                />
                <FieldHint>Not the VM disk storage: ideally a Proxmox Backup Server.</FieldHint>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="n-bridge">Bridge</Label>
                <Input
                  id="n-bridge"
                  value={f.bridge}
                  onChange={set("bridge")}
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="n-fp">TLS fingerprint (SHA-256)</Label>
                <Input
                  id="n-fp"
                  value={f.tlsFingerprint}
                  onChange={set("tlsFingerprint")}
                  placeholder="AB:CD:…"
                  className="font-mono"
                />
              </div>
            </>
          ) : null}
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="n-notes">Notes</Label>
            <Textarea id="n-notes" value={f.notes} onChange={set("notes")} rows={2} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={pending || !f.name}
            onClick={async () => {
              const created = await run(() => createNodeAction({ ...f, driver: f.driver }), {
                success: "Node added",
              });
              // The node starts without accepting orders; say what must be fixed before it can.
              created?.warnings?.forEach((w) => toast.warning(w, { duration: 15_000 }));
              if (created) {
                onOpenChange(false);
                setF(blank);
              }
            }}
          >
            {pending ? "Connecting…" : "Add node"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Windows Server licensing on the Images tab: who may use Windows templates, the customer switch,
 * and a warning while any template is an evaluation build.
 */
function WindowsLicensing({ data, canWrite }: { data: Data; canWrite: boolean }) {
  const { pending, run } = useAction();
  const w = data.windows;
  if (!data.images.some((i) => i.windows)) return null;
  return (
    <div className="panel mb-4 grid gap-3 rounded-xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <h3 className="text-[14px] font-semibold text-fg">Windows Server</h3>
          <p className="mt-1 text-[12.5px] text-fg-muted">
            Staff-only until INRENT holds a Microsoft SPLA licence. Evaluation templates (built from Microsoft&apos;s evaluation media,
            internal testing only, 180 days) only ever build staff test servers. Customers see Windows only through a template marked
            Licensed (SPLA), only while the switch is on. A separate Windows licence charge is optional; when unset, it is included in the plan price.
          </p>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-fg">
          <Switch
            checked={w.customerEnabled}
            disabled={!canWrite || pending || (!w.customerEnabled && w.licensedTemplates === 0)}
            onCheckedChange={(v) => run(() => setWindowsCustomerEnabledAction(v), { success: v ? "Windows opened to customers" : "Windows closed to customers" })}
            aria-label="Offer licensed Windows templates to customers"
          />
          Offer to customers
        </label>
      </div>
      {w.evaluationTemplates > 0 ? (
        <p role="note" className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          {w.evaluationTemplates === 1 ? "1 Windows template is" : `${w.evaluationTemplates} Windows templates are`} an evaluation build:
          staff test servers only. It can never be offered to customers, whatever the switch says.
          {w.licensedTemplates === 0 ? " The switch stays off until a template built from SPLA-licensed media is mapped and marked Licensed." : ""}
        </p>
      ) : null}
    </div>
  );
}

function TemplatesDialog({
  node,
  images,
  onClose,
}: {
  node: NodeRow | null;
  images: Data["images"];
  onClose: () => void;
}) {
  const { pending, run } = useAction();
  // Keyed by node in the parent, so this initial state is per node.
  const [refs, setRefs] = React.useState<Record<string, string>>(() =>
    Object.fromEntries((node?.templates ?? []).map((t) => [t.imageId, t.templateRef])),
  );
  const [licenses, setLicenses] = React.useState<Record<string, "EVALUATION" | "LICENSED">>(() =>
    Object.fromEntries(
      (node?.templates ?? [])
        .filter((t) => t.license === "EVALUATION" || t.license === "LICENSED")
        .map((t) => [t.imageId, t.license as "EVALUATION" | "LICENSED"]),
    ),
  );
  return (
    <Dialog open={Boolean(node)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Templates on {node?.name}</DialogTitle>
          <DialogDescription>
            {node?.driver === "PROXMOX"
              ? "For each image, the VMID of a cloud-init template on this node (e.g. 9000). Leave empty to not offer the image here."
              : "Simulator nodes accept any value."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {images.map((i) => {
            const mapping = node?.templates.find((t) => t.imageId === i.id);
            const current = mapping?.templateRef ?? "";
            const value = refs[i.id] ?? "";
            const license = licenses[i.id] ?? "EVALUATION";
            const currentLicense = mapping?.license === "LICENSED" ? "LICENSED" : "EVALUATION";
            const changed = value !== current || (i.windows && Boolean(value) && license !== currentLicense);
            return (
              <div key={i.id} className="grid gap-1">
                <div className="flex items-center gap-2">
                  <span className="w-44 shrink-0 text-[13px] text-fg">{i.name}</span>
                  <Input
                    value={value}
                    onChange={(e) => setRefs((r) => ({ ...r, [i.id]: e.target.value }))}
                    placeholder="—"
                    className="h-8 font-mono"
                  />
                  {i.windows ? (
                    <NativeSelect
                      aria-label={`Licence of the ${i.name} template`}
                      value={license}
                      onChange={(e) => setLicenses((l) => ({ ...l, [i.id]: e.target.value as "EVALUATION" | "LICENSED" }))}
                      className="h-8 w-36"
                    >
                      <option value="EVALUATION">Evaluation</option>
                      <option value="LICENSED">Licensed (SPLA)</option>
                    </NativeSelect>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={pending || !changed || !node}
                    onClick={() =>
                      node &&
                      run(() => setTemplateAction(node.id, i.id, value || null, i.windows ? license : undefined), { success: "Saved" })
                    }
                  >
                    Save
                  </Button>
                </div>
                {i.windows && value ? (
                  <p className={license === "LICENSED" ? "pl-[11.5rem] text-[11.5px] text-fg-subtle" : "pl-[11.5rem] text-[11.5px] text-amber"}>
                    {license === "LICENSED"
                      ? "Only for a template built from SPLA-licensed media. Customers can use it once Windows is offered to them."
                      : "Evaluation build (e.g. tpl-windows-2022-eval, VMID 9010): staff test servers only, never customers."}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** MB → GB with at most one decimal, for display. */
const gb = (mb: number) => Math.round((mb / 1024) * 10) / 10;

/**
 * How much of a node can be sold: shared vCPUs per core, RAM overcommit and the RAM and disk kept
 * out of sale. The preview uses the same maths as placement (vpsNodeCapacityFigures); the server
 * checks again and refuses settings that leave less to sell than is already sold.
 */
function CapacityDialog({ node, onClose }: { node: NodeRow | null; onClose: () => void }) {
  const { pending, run } = useAction();
  // Keyed by node in the parent, so this initial state is per node.
  const [initial] = React.useState(() => ({
    cpu: String(node?.cpuOvercommit ?? ""),
    ram: String(node?.ramOvercommit ?? ""),
    resRam: String(node ? gb(node.reservedRamMb) : ""),
    resDisk: String(node?.reservedDiskGb ?? ""),
  }));
  const [v, setV] = React.useState(initial);
  if (!node) return null;
  const num = (t: string) => (t.trim() === "" ? Number.NaN : Number(t));
  // An unchanged field keeps its exact saved value (reserved RAM is stored in MB).
  const next: VpsNodeSizing = {
    cpuCores: node.cpuCores,
    ramMb: node.ramMb,
    diskGb: node.diskGb,
    cpuOvercommit: v.cpu === initial.cpu ? node.cpuOvercommit : num(v.cpu),
    ramOvercommit: v.ram === initial.ram ? node.ramOvercommit : num(v.ram),
    reservedRamMb:
      v.resRam === initial.resRam ? node.reservedRamMb : Math.round(num(v.resRam) * 1024),
    reservedDiskGb: v.resDisk === initial.resDisk ? node.reservedDiskGb : num(v.resDisk),
  };
  const current: VpsNodeSizing = {
    ...next,
    cpuOvercommit: node.cpuOvercommit,
    ramOvercommit: node.ramOvercommit,
    reservedRamMb: node.reservedRamMb,
    reservedDiskGb: node.reservedDiskGb,
  };
  const sold = node.capacity.sold;
  // Like the server, the reserves are checked only when one of them is changed (a stored value outside
  // today's range must not block an overcommit-only change), and the RAM message is in GB like the
  // field.
  const reservesChanged = v.resRam !== initial.resRam || v.resDisk !== initial.resDisk;
  const maxResRamMb = node.ramMb - VPS_MIN_UNRESERVED_RAM_MB;
  const maxResDiskGb = node.diskGb - 1;
  const reserveProblem =
    reservesChanged &&
    (!Number.isFinite(next.reservedRamMb) ||
      next.reservedRamMb < 0 ||
      next.reservedRamMb > maxResRamMb)
      ? maxResRamMb < 0
        ? "This node has too little RAM to sell from. Run Test to read its hardware again."
        : `Reserved RAM must be from 0 to ${Math.floor((maxResRamMb / 1024) * 10) / 10} GB.`
      : reservesChanged &&
          (!Number.isInteger(next.reservedDiskGb) ||
            next.reservedDiskGb < 0 ||
            next.reservedDiskGb > maxResDiskGb)
        ? maxResDiskGb < 0
          ? "This node reports no disk. Run Test to read its hardware again."
          : `Reserved disk must be a whole number of GB from 0 to ${maxResDiskGb}.`
        : null;
  const problem =
    !Number.isFinite(next.cpuOvercommit) ||
    next.cpuOvercommit < VPS_MIN_CPU_OVERCOMMIT ||
    next.cpuOvercommit > VPS_MAX_CPU_OVERCOMMIT
      ? `Shared vCPUs per core must be from ${VPS_MIN_CPU_OVERCOMMIT} to ${VPS_MAX_CPU_OVERCOMMIT}.`
      : !Number.isFinite(next.ramOvercommit) ||
          next.ramOvercommit < VPS_MIN_RAM_OVERCOMMIT ||
          next.ramOvercommit > VPS_MAX_RAM_OVERCOMMIT
        ? `RAM overcommit must be from ${VPS_MIN_RAM_OVERCOMMIT} to ${VPS_MAX_RAM_OVERCOMMIT}.`
        : (reserveProblem ?? vpsCapacityShrinkProblem(current, next, sold));
  const after = vpsNodeCapacityFigures(next, sold);
  // While a field is empty or not a number, the preview shows dashes instead of NaN.
  const ready = [
    next.cpuOvercommit,
    next.ramOvercommit,
    next.reservedRamMb,
    next.reservedDiskGb,
  ].every(Number.isFinite);
  const changed = (Object.keys(initial) as (keyof typeof initial)[]).some(
    (k) => v[k] !== initial[k],
  );
  const field = (
    k: keyof typeof initial,
    label: string,
    props: { min: number; max?: number; unit?: string },
  ) => {
    const id = `capacity-${node.id}-${k}`;
    return (
      <div className="grid gap-1.5">
        <Label htmlFor={id}>{label}</Label>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type="number"
            inputMode="decimal"
            // "any": a saved value off a step grid (set through the API) must not block Save; the
            // checks above validate every field.
            step="any"
            min={props.min}
            max={props.max}
            value={v[k]}
            onChange={(e) => setV((p) => ({ ...p, [k]: e.target.value }))}
            className="h-9 w-28 font-mono"
          />
          {props.unit ? <span className="text-[13px] text-fg-subtle">{props.unit}</span> : null}
        </div>
      </div>
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Capacity of {node.name}</DialogTitle>
          <DialogDescription>
            {node.cpuCores} cores · {gb(node.ramMb)} GB RAM · {node.diskGb} GB disk. These settings
            decide how much of it can be sold.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (problem || !changed) return;
            const input = {
              ...(v.cpu !== initial.cpu ? { cpuOvercommit: next.cpuOvercommit } : {}),
              ...(v.ram !== initial.ram ? { ramOvercommit: next.ramOvercommit } : {}),
              ...(v.resRam !== initial.resRam ? { reservedRamMb: next.reservedRamMb } : {}),
              ...(v.resDisk !== initial.resDisk ? { reservedDiskGb: next.reservedDiskGb } : {}),
            };
            // The action returns no data: map success to true so a failure keeps the dialog open.
            const ok = await run(
              async () => {
                const r = await updateNodeAction(node.id, input);
                return r.ok ? { ok: true as const, data: true } : r;
              },
              { success: "Capacity saved" },
            );
            if (ok) onClose();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {field("cpu", "Shared vCPUs per physical core", {
              min: VPS_MIN_CPU_OVERCOMMIT,
              max: VPS_MAX_CPU_OVERCOMMIT,
              unit: "×",
            })}
            {field("ram", "RAM overcommit", {
              min: VPS_MIN_RAM_OVERCOMMIT,
              max: VPS_MAX_RAM_OVERCOMMIT,
              unit: "×",
            })}
            {field("resRam", "Reserved RAM", { min: 0, unit: "GB" })}
            {field("resDisk", "Reserved disk", { min: 0, unit: "GB" })}
          </div>
          <FieldHint>
            Reserved RAM is for the host, the INRENT app VM and each VM&apos;s own overhead.
            Reserved disk is for the app VM, the templates and free space in the thin pool.
          </FieldHint>
          {next.ramOvercommit > 1 ? (
            <p className="text-[12.5px] text-amber">
              RAM overcommit sells more memory than the host has. If customers use it, Proxmox can
              kill their VMs to free memory.
            </p>
          ) : null}
          <div className="rounded-lg bg-surface-2 px-3 py-2 text-[12.5px] text-fg-muted">
            <div>
              Sellable:{" "}
              <span className="font-medium text-fg">
                {ready
                  ? `${after.cpu.total} vCPU · ${gb(after.ramMb.total)} GB RAM · ${after.diskGb.total} GB disk`
                  : "—"}
              </span>
            </div>
            <div>
              Sold now:{" "}
              {ready
                ? `${after.cpu.used} vCPU · ${gb(after.ramMb.used)} GB RAM · ${after.diskGb.used} GB disk`
                : "—"}
            </div>
          </div>
          {problem ? <p className="text-[12.5px] text-danger">{problem}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !changed || Boolean(problem)}>
              Save capacity
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RegionDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { pending, run } = useAction();
  const [f, setF] = React.useState({ slug: "", name: "", city: "", country: "IN" });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add region</DialogTitle>
          <DialogDescription>A data centre location customers choose from.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              ["slug", "Slug", "in-bbi-1"],
              ["name", "Name", "India · Bhubaneswar"],
              ["city", "City", "Bhubaneswar"],
              ["country", "Country code", "IN"],
            ] as const
          ).map(([k, label, ph]) => (
            <div key={k} className="grid gap-1.5">
              <Label htmlFor={`r-${k}`}>{label}</Label>
              <Input
                id={`r-${k}`}
                value={f[k]}
                onChange={(e) => setF((x) => ({ ...x, [k]: e.target.value }))}
                placeholder={ph}
              />
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={pending}
            onClick={async () => {
              const ok = await run(() => createRegionAction(f), { success: "Region added" });
              if (ok) onOpenChange(false);
            }}
          >
            Add region
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function IpDialog({
  regionId,
  regionName,
  onClose,
}: {
  regionId: string | null;
  regionName: string;
  onClose: () => void;
}) {
  const { pending, run } = useAction();
  const [f, setF] = React.useState({ range: "", gateway: "", prefixLen: "24" });
  return (
    <Dialog open={Boolean(regionId)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>IP addresses · {regionName}</DialogTitle>
          <DialogDescription>
            Add the public IPv4 block your data centre routes to the node&apos;s bridge. Network,
            broadcast and gateway are skipped automatically.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="ip-range">Range or CIDR</Label>
            <Input
              id="ip-range"
              value={f.range}
              onChange={(e) => setF((x) => ({ ...x, range: e.target.value }))}
              placeholder="203.0.113.0/27 or 203.0.113.10-203.0.113.40"
              className="font-mono"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="ip-gw">Gateway</Label>
              <Input
                id="ip-gw"
                value={f.gateway}
                onChange={(e) => setF((x) => ({ ...x, gateway: e.target.value }))}
                placeholder="203.0.113.1"
                className="font-mono"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="ip-prefix">Prefix length</Label>
              <Input
                id="ip-prefix"
                value={f.prefixLen}
                onChange={(e) => setF((x) => ({ ...x, prefixLen: e.target.value }))}
                inputMode="numeric"
              />
            </div>
          </div>
        </div>
        <DialogFooter className="sm:justify-between">
          <Button
            variant="ghost"
            className="text-danger"
            disabled={pending || !regionId || !f.range}
            onClick={() =>
              regionId &&
              run(() => removeIpsAction({ regionId, range: f.range }), {
                success: "Free addresses removed",
              })
            }
          >
            Remove free addresses in range
          </Button>
          <Button
            disabled={pending || !regionId || !f.range}
            onClick={async () => {
              if (!regionId) return;
              const r = await run(() =>
                addIpRangeAction({
                  regionId,
                  range: f.range,
                  gateway: f.gateway,
                  prefixLen: Number(f.prefixLen),
                }),
              );
              if (r) {
                const { toast } = await import("sonner");
                toast.success(
                  `Added ${r.added} address${r.added === 1 ? "" : "es"}${r.skipped ? ` (${r.skipped} already existed)` : ""}`,
                );
                onClose();
              }
            }}
          >
            Add addresses
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The Size select's value for a custom size. */
const CUSTOM_SIZE = "__custom";

function TestServerDialog({
  open,
  onOpenChange,
  data,
  customLimits,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  data: Data;
  /** Custom sizes a test server may use (the custom pricing limits; on sale or not). */
  customLimits: VpsCustomLimits;
}) {
  const { pending, run } = useAction();
  const [f, setF] = React.useState({
    name: "test-1",
    region: data.regions[0]?.slug ?? "",
    image: data.images[0]?.slug ?? "",
    plan: data.plans[0]?.slug ?? "",
  });
  const [spec, setSpec] = React.useState({
    vcpu: customLimits.vcpuMin,
    ramGb: customLimits.ramGbMin,
    diskGb: customLimits.diskGbMin,
  });
  const customSize = f.plan === CUSTOM_SIZE;
  const [created, setCreated] = React.useState<{ name: string; rootPassword: string | null; user: string } | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const image = data.images.find((i) => i.slug === f.image);
  // "iso:<id>": a blank test server installed from a library ISO.
  const isoId = f.image.startsWith("iso:") ? f.image.slice(4) : null;
  const readyIsos = data.isos.filter((i) => !i.organization && i.status === "READY");
  // Sizes too small for the image (Windows Server: 40 GB disk, 2 GB memory) cannot be picked.
  const unfit = (p: Data["plans"][number]) => (image ? planImageProblem(p, image) : null);
  const chosenPlan = data.plans.find((p) => p.slug === f.plan);
  const planProblem = customSize
    ? (customSpecProblem(spec, customLimits) ??
      customImageProblem(spec, image ?? null))
    : chosenPlan
      ? unfit(chosenPlan)
      : null;
  const close = () => {
    onOpenChange(false);
    setCreated(null);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {created ? created.name + " is being created" : "Create test server"}
          </DialogTitle>
          <DialogDescription>
            {created
              ? created.rootPassword
                ? `Save the ${created.user} password now: it is shown only once. The server is in your own console under Cloud VPS.`
                : "It boots the ISO with an empty disk: run the installer in the Screen console of the server in your own console under Cloud VPS. There is no INRENT password."
              : "Free, in your own organization. Any region, including ones hidden from customers."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          created.rootPassword ? (
            <SecretReveal secret={created.rootPassword} label={`${created.user} password`} hashedOnly={false} />
          ) : null
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="t-name">Name</Label>
              <Input id="t-name" value={f.name} onChange={set("name")} className="font-mono" />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="t-region">Region</Label>
              <NativeSelect id="t-region" value={f.region} onChange={set("region")}>
                {data.regions.map((r) => (
                  <option key={r.slug} value={r.slug}>
                    {r.name + (r.enabled ? "" : " (hidden)")}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="t-image">Image</Label>
              <NativeSelect
                id="t-image"
                value={f.image}
                onChange={(e) => {
                  const img = data.images.find((i) => i.slug === e.target.value);
                  setF((x) => {
                    if (x.plan === CUSTOM_SIZE) return { ...x, image: e.target.value };
                    const plan = data.plans.find((p) => p.slug === x.plan);
                    const fits = (p: Data["plans"][number]) => !img || !planImageProblem(p, img);
                    return { ...x, image: e.target.value, plan: plan && fits(plan) ? x.plan : (data.plans.find(fits)?.slug ?? x.plan) };
                  });
                }}
              >
                {data.images.map((i) => (
                  <option key={i.slug} value={i.slug}>
                    {i.name}
                  </option>
                ))}
                {readyIsos.length ? (
                  <optgroup label="Install from ISO (empty disk)">
                    {readyIsos.map((i) => (
                      <option key={i.id} value={`iso:${i.id}`}>
                        {i.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </NativeSelect>
            </div>
            {image?.windows ? (
              <p className="flex items-start gap-1.5 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber sm:col-span-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                Windows Server evaluation: for INRENT&apos;s own testing only (Microsoft evaluation licence, 180 days). Log in as Administrator over
                Remote Desktop or the Screen console; first boot takes about 5–10 minutes.
              </p>
            ) : null}
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="t-plan">Size</Label>
              <NativeSelect id="t-plan" value={f.plan} onChange={set("plan")}>
                {data.plans.map((p) => (
                  <option key={p.slug} value={p.slug} disabled={Boolean(unfit(p))}>
                    {p.name +
                      " · " +
                      p.vcpu +
                      " vCPU · " +
                      formatRam(p.ramMb) +
                      " · " +
                      p.diskGb +
                      " GB" +
                      (unfit(p) ? " (too small for " + (image?.name ?? "this image") + ")" : "")}
                  </option>
                ))}
                <option value={CUSTOM_SIZE}>Custom size (vCPU, memory, SSD)</option>
              </NativeSelect>
              {planProblem ? <FieldHint className="text-danger">{planProblem}</FieldHint> : null}
            </div>
            {customSize ? (
              <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3" data-testid="test-custom-size">
                {(
                  [
                    ["vcpu", "vCPU", customLimits.vcpuMin, customLimits.vcpuMax, 1],
                    ["ramGb", "Memory (GB)", customLimits.ramGbMin, customLimits.ramGbMax, 1],
                    ["diskGb", "SSD (GB)", customLimits.diskGbMin, customLimits.diskGbMax, customLimits.diskGbStep],
                  ] as const
                ).map(([key, label, min, max, step]) => (
                  <div key={key} className="grid gap-1.5">
                    <Label htmlFor={`t-${key}`}>{label}</Label>
                    <Input
                      id={`t-${key}`}
                      type="number"
                      min={min}
                      max={max}
                      step={step}
                      value={spec[key]}
                      onChange={(e) => setSpec((x) => ({ ...x, [key]: Number(e.target.value) }))}
                      className="font-mono"
                    />
                  </div>
                ))}
                <FieldHint className="sm:col-span-3">
                  Shared CPU, any image, free. Takes its transfer and disk/network limits from a shared plan on
                  sale, like a customer&apos;s custom server.
                </FieldHint>
              </div>
            ) : null}
          </div>
        )}
        <DialogFooter>
          {created ? (
            <Button onClick={close}>Done</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button
                disabled={pending || Boolean(planProblem)}
                onClick={async () => {
                  const size = customSize ? { custom: spec } : { plan: f.plan };
                  const base = { name: f.name, region: f.region, ...size };
                  const r = await run(() =>
                    createTestServerAction(isoId ? { ...base, image: "", iso: isoId } : { ...base, image: f.image }),
                  );
                  if (r) setCreated({ name: r.name, rootPassword: r.rootPassword, user: image?.defaultUser ?? "root" });
                }}
              >
                {pending ? "Creating..." : "Create test server"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Where a Proxmox node writes backups, with a warning (and a fix) when that is the VM storage. */
function BackupStorage({ node, canWrite }: { node: NodeRow; canWrite: boolean }) {
  const { pending, run } = useAction();
  const cfg = node.driverConfig as {
    storage?: string;
    backupStorage?: string;
    /** What the last Test read about the backup storage from Proxmox. */
    backupStorageInfo?: { type?: string; shared?: boolean } | null;
  };
  const current = cfg.backupStorage ?? "";
  const unsafe = !current || current === cfg.storage;
  // A different ID is not a different disk: "local" and "local-lvm" share the boot disk by default.
  const info = cfg.backupStorageInfo;
  const onHost =
    !unsafe &&
    (info?.type
      ? ["dir", "lvm", "lvmthin", "zfspool", "btrfs"].includes(info.type) && !info.shared
      : current === "local" && (cfg.storage ?? "").startsWith("local-"));
  const [value, setValue] = React.useState(current);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px]">
      <span className="text-fg-subtle">
        Backups → <span className="font-mono text-fg-muted">{current || cfg.storage || "unset"}</span>
      </span>
      {unsafe ? (
        <Badge variant="amber" title="A backup on the pool that holds the disks is lost with it.">
          Backups on VM storage
        </Badge>
      ) : null}
      {onHost ? (
        <Badge
          variant="amber"
          title="This storage is on the host's own disks: a disk or host failure loses servers and backups together. Use a Proxmox Backup Server or network storage."
        >
          Backups on this host
        </Badge>
      ) : null}
      {canWrite && (unsafe || onHost) ? (
        <>
          <Input
            aria-label="Backup storage"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="pbs"
            className="h-7 w-36 font-mono text-[12.5px]"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={pending || !value.trim()}
            onClick={() =>
              run(() => updateNodeAction(node.id, { backupStorage: value }), {
                success: "Backup storage saved",
              })
            }
          >
            Save
          </Button>
        </>
      ) : null}
    </div>
  );
}

/**
 * How many snapshots one server may keep ("vps.max_snapshots"). Snapshots live in the node's thin
 * pool and are not counted as sold disk, so the default is 1; 0 turns them off. Lowering it keeps
 * the snapshots servers already have.
 */
function SnapshotPolicy({ max, canWrite }: { max: number; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [value, setValue] = React.useState(String(max));
  const valid = whole(value, VPS_MIN_MAX_SNAPSHOTS, VPS_MAX_MAX_SNAPSHOTS);
  return (
    <form
      className="panel mb-4 grid gap-3 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => setVpsMaxSnapshotsAction(Number(value)), { success: "Snapshot limit saved" });
      }}
    >
      <div className="text-[13px] font-medium text-fg">Snapshots</div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className="grid gap-1.5">
          <Label htmlFor="max-snapshots">Snapshots per server</Label>
          <Input
            id="max-snapshots"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            inputMode="numeric"
            className="h-9 w-20 font-mono"
            disabled={!canWrite}
            aria-invalid={!valid}
          />
        </div>
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !valid || Number(value) === max}>
            Save
          </Button>
        ) : null}
      </div>
      <FieldHint>
        Snapshots use thin-pool space that is not counted as sold disk, so keep this low (
        {VPS_MIN_MAX_SNAPSHOTS} to {VPS_MAX_MAX_SNAPSHOTS}; 0 turns snapshots off). Lowering it keeps
        the snapshots servers already have; only new ones are refused.
      </FieldHint>
    </form>
  );
}

/**
 * Where a Proxmox node puts customer VM disks. It changes only while the node is not accepting
 * orders and has no servers; the service reads the storage from the node before saving it, and the
 * node's disk size becomes that storage's size.
 */
function VmDiskStorage({ node, canWrite }: { node: NodeRow; canWrite: boolean }) {
  const { pending, run } = useAction();
  const current = String((node.driverConfig as { storage?: string }).storage ?? "");
  const [value, setValue] = React.useState(current);
  const servers = node.capacity.instances;
  const blocked = node.accepting
    ? "Turn off Accepting first: the VM disk storage changes only while the node takes no orders."
    : servers
      ? `This node has ${servers} server${servers === 1 ? "" : "s"}: their disks stay where they are, so the storage cannot change. Delete them first.`
      : null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px]">
      <span className="text-fg-subtle">
        VM disks → <span className="font-mono text-fg-muted">{current || "unset"}</span>
      </span>
      {canWrite ? (
        <>
          <Input
            aria-label="VM disk storage"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="ssd-data"
            className="h-7 w-36 font-mono text-[12.5px]"
            disabled={!!blocked}
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={pending || !!blocked || !value.trim() || value.trim() === current}
            title={blocked ?? undefined}
            onClick={() =>
              run(() => updateNodeAction(node.id, { storage: value }), {
                success: "VM disk storage saved; the node's disk size was read from it",
              })
            }
          >
            Change
          </Button>
          {blocked ? <span className="text-fg-subtle">{blocked}</span> : null}
        </>
      ) : null}
    </div>
  );
}

type StorageReading = NodeRow["storage"]["vm"];

const LEVEL_BAR: Record<NonNullable<StorageReading>["level"], string> = {
  OK: "h-full bg-accent",
  WARNING: "h-full bg-amber",
  CRITICAL: "h-full bg-danger",
};
const LEVEL_BADGE: Record<NonNullable<StorageReading>["level"], "success" | "amber" | "danger"> = {
  OK: "success",
  WARNING: "amber",
  CRITICAL: "danger",
};

function StorageMeter({ label, id, reading }: { label: string; id: string; reading: StorageReading }) {
  return (
    <div className="min-w-28">
      <div className="mb-1 flex items-center justify-between gap-2 text-[11.5px] text-fg-subtle">
        <span className="truncate">
          {label} <span className="font-mono">{id}</span>
          {reading ? (
            <>
              {" "}
              · {reading.usedGb}/{reading.totalGb} GB
            </>
          ) : null}
        </span>
        {reading ? (
          <Badge variant={LEVEL_BADGE[reading.level]}>
            {reading.level === "OK" ? `${reading.pct}%` : `${reading.pct}% ${reading.level.toLowerCase()}`}
          </Badge>
        ) : (
          <span>no recent reading</span>
        )}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
        {reading ? (
          <div className={LEVEL_BAR[reading.level]} style={{ width: `${Math.min(100, reading.pct)}%` }} />
        ) : null}
      </div>
    </div>
  );
}

/** Measured fill of the VM disk storage and the backup storage, coloured by level. */
function StorageMeters({ node }: { node: NodeRow }) {
  const cfg = node.driverConfig as { storage?: string; backupStorage?: string };
  const sim = node.driver === "SIMULATOR";
  const { vm, backup } = node.storage;
  const critical = vm?.level === "CRITICAL" || backup?.level === "CRITICAL";
  return (
    <div className="mt-3 grid gap-2">
      <div className="grid gap-4 sm:grid-cols-2">
        <StorageMeter label="VM storage" id={sim ? "simulated" : cfg.storage || "unset"} reading={vm} />
        <StorageMeter
          label="Backup storage"
          id={sim ? "simulated" : cfg.backupStorage || cfg.storage || "unset"}
          reading={backup}
        />
      </div>
      <div className={critical ? "text-[11.5px] text-danger" : "text-[11.5px] text-fg-subtle"}>
        {vm?.level === "CRITICAL"
          ? "VM storage is critical: no new servers are placed here, disks do not grow and new snapshots are refused. "
          : null}
        {backup?.level === "CRITICAL"
          ? "Backup storage is critical: manual and scheduled backups are stopped here; existing backups are kept. "
          : null}
        Used as measured on the node, snapshots and templates included. Warning at{" "}
        {VPS_STORAGE_WARNING_PCT}%, critical at {VPS_STORAGE_CRITICAL_PCT}%; staff are emailed when a
        level changes.
      </div>
    </div>
  );
}
