"use client";

import { FlaskConical, Plus, RefreshCw, Server } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  formatLifecycleDate,
  VPS_MAX_DAILY_CREATE_CAP,
  VPS_MAX_NEW_ORG_SERVER_CAP,
  VPS_MIN_DAILY_CREATE_CAP,
  VPS_MIN_NEW_ORG_SERVER_CAP,
} from "@inrent/core";
import type { VpsAdminOverview } from "@inrent/services/vps";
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
import { formatCents, formatRam, STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { formatRelative } from "@/lib/format";
import {
  addIpRangeAction,
  createNodeAction,
  createTestServerAction,
  createRegionAction,
  removeIpsAction,
  serverAction,
  setImageEnabledAction,
  setSuspendedDeleteDaysAction,
  setVpsCreateCapsAction,
  setRegionEnabledAction,
  setTemplateAction,
  testNodeAction,
  updateNodeAction,
  updatePlanAction,
} from "./actions";

type Data = VpsAdminOverview;
type NodeRow = Data["nodes"][number];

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

export function VpsAdmin({ data, canWrite }: { data: Data; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [nodeOpen, setNodeOpen] = React.useState(false);
  const [templatesFor, setTemplatesFor] = React.useState<NodeRow | null>(null);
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

  return (
    <Tabs defaultValue="servers">
      <TabsList className="mb-4">
        <TabsTrigger value="servers">Servers</TabsTrigger>
        <TabsTrigger value="nodes">Nodes</TabsTrigger>
        <TabsTrigger value="regions">Regions &amp; IPs</TabsTrigger>
        <TabsTrigger value="plans">Plans</TabsTrigger>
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
                      </div>
                      {i.scheduledDeletionAt ? (
                        <div className="mt-1 text-[11.5px] text-amber">
                          Deleted {formatLifecycleDate(i.scheduledDeletionAt)} unless the wallet covers it
                        </div>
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
                    <TD className="font-mono text-[12.5px]">{i.ipv4 ?? "—"}</TD>
                    <TD className="text-[12.5px] text-fg-muted">
                      {i.node}{" "}
                      {i.driverRef ? (
                        <span className="font-mono text-fg-subtle">#{i.driverRef}</span>
                      ) : null}
                    </TD>
                    <TD className="text-right tabular-nums" title={i.backupsEnabled ? "Includes the backup surcharge" : undefined}>
                      {formatCents(i.effectiveMonthlyCents)}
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
                      {n.lastSeenAt ? <> · seen {formatRelative(n.lastSeenAt)}</> : null}
                    </div>
                    {n.lastError ? (
                      <div className="mt-1 text-[12px] text-danger">{n.lastError}</div>
                    ) : null}
                    {n.driver === "PROXMOX" ? (
                      <BackupStorage node={n} canWrite={canWrite} />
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
                <div className="mt-2 text-[11.5px] text-fg-subtle">
                  {n.capacity.instances} server{n.capacity.instances === 1 ? "" : "s"} · CPU
                  overcommit {n.cpuOvercommit}× (shared vCPUs per core)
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
          Released addresses rest in quarantine for 24 hours before reuse, so a new customer never
          inherits someone else&apos;s traffic.
        </p>
      </TabsContent>

      {/* ── Plans ── */}
      <TabsContent value="plans">
        <p className="mb-4 text-[13px] text-fg-muted">
          Prices are in rupees and charged hourly from the customer&apos;s wallet at the hourly price
          (or monthly ÷ 730 when no hourly price is set), never more than the monthly price in a
          calendar month. Existing servers keep the price they were ordered at.
        </p>
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Plan</TH>
                <TH>Size</TH>
                <TH>Price (₹)</TH>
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
      </TabsContent>

      {/* ── Images ── */}
      <TabsContent value="images">
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Image</TH>
                <TH>Slug</TH>
                <TH>Nodes with a template</TH>
                <TH>Offered</TH>
              </TR>
            </THead>
            <TBody>
              {data.images.map((i) => (
                <TR key={i.id}>
                  <TD className="font-medium text-fg">{i.name}</TD>
                  <TD className="font-mono text-[12.5px] text-fg-subtle">{i.slug}</TD>
                  <TD>
                    {data.nodes.filter((n) => n.templates.some((t) => t.imageId === i.id)).length}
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
      </TabsContent>

      {/* ── Jobs ── */}
      <TabsContent value="jobs">
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Job</TH>
                <TH>Server</TH>
                <TH>Status</TH>
                <TH>Attempts</TH>
                <TH>When</TH>
              </TR>
            </THead>
            <TBody>
              {data.jobs.map((j) => (
                <TR key={j.id}>
                  <TD className="font-mono text-[12.5px]">{j.kind}</TD>
                  <TD>{j.server ?? "—"}</TD>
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
                  <TD>{j.attempts}</TD>
                  <TD className="text-fg-subtle">{formatRelative(j.createdAt)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      </TabsContent>

      <TestServerDialog open={testOpen} onOpenChange={setTestOpen} data={data} />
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
            ? "Destroys the customer's VM and disk. The customer is charged for hours used up to now. This cannot be undone."
            : confirm?.hold
              ? "The server stays off, now as a staff suspension: adding credits no longer starts it, and it is not deleted automatically. Resume it yourself when it should run again."
              : confirm?.action === "suspend"
              ? "Powers the VM off and stops billing. The disk is kept."
              : "Powers the VM on and restarts billing."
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
            { success: confirm.hold ? "Held by staff" : "Queued" },
          );
          if (ok) setConfirm(null);
        }}
      />
    </Tabs>
  );
}

const SHORTER_WARNING =
  "Changes apply to servers already suspended: lowering it can bring a server's deletion forward to one day after a final reminder, even if an earlier email gave a later date.";

/** How long servers suspended for an empty wallet are kept before they are deleted. */
function SuspendedPolicy({ days, canWrite, parked }: { days: number; canWrite: boolean; parked: number }) {
  const { pending, run } = useAction();
  const [value, setValue] = React.useState(String(days));
  const n = Number(value);
  const valid = /^\d{1,2}$/.test(value.trim()) && (n === 0 || (n >= 3 && n <= 90));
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
          success: n ? `Suspended servers are deleted after ${n} days` : "Suspended servers are kept",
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
        <Badge variant={days ? "amber" : "neutral"}>{days ? `On · ${days} days` : "Off"}</Badge>
      </div>
      <FieldHint id="suspended-days-hint">
        3 to 90 days, or 0 to keep them until staff act. Billing contacts are emailed 1, 3 and 7 days
        into the suspension (those that fall before the deletion day) and the day before deletion; a
        server is never deleted less than a day after that last reminder. {SHORTER_WARNING} Servers
        suspended for a workspace suspension or by staff (Hold) are never deleted this way. The
        customer docs state 14 days: update them if you change this.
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

function PlanRow({ plan, canWrite }: { plan: Data["plans"][number]; canWrite: boolean }) {
  const { pending, run } = useAction();
  const toText = (paise: number | null) => (paise === null ? "" : (paise / 100).toFixed(2));
  const toPaise = (text: string) => (text.trim() === "" ? null : Math.round(Number(text) * 100));
  const [price, setPrice] = React.useState(toText(plan.priceMonthlyCents));
  const [hourly, setHourly] = React.useState(toText(plan.priceHourlyCents));
  const cents = toPaise(price);
  const hourlyCents = toPaise(hourly);
  const valid = (cents === null || Number.isFinite(cents)) && (hourlyCents === null || Number.isFinite(hourlyCents));
  const dirty = valid && (cents !== plan.priceMonthlyCents || hourlyCents !== plan.priceHourlyCents);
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
          <span className="text-[12px] text-fg-subtle">/mo · ₹</span>
          <Input
            value={hourly}
            onChange={(e) => setHourly(e.target.value)}
            placeholder="÷ 730"
            inputMode="decimal"
            className="h-8 w-20"
            disabled={!canWrite}
            aria-label={`${plan.name} hourly price in rupees`}
          />
          <span className="text-[12px] text-fg-subtle">/h</span>
          {canWrite && dirty ? (
            <Button
              size="sm"
              disabled={pending}
              onClick={() =>
                run(() => updatePlanAction(plan.id, { priceMonthlyCents: cents, priceHourlyCents: hourlyCents }), {
                  success: "Price saved",
                })
              }
            >
              Save
            </Button>
          ) : null}
        </div>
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
            const current = node?.templates.find((t) => t.imageId === i.id)?.templateRef ?? "";
            const value = refs[i.id] ?? "";
            return (
              <div key={i.id} className="flex items-center gap-2">
                <span className="w-44 shrink-0 text-[13px] text-fg">{i.name}</span>
                <Input
                  value={value}
                  onChange={(e) => setRefs((r) => ({ ...r, [i.id]: e.target.value }))}
                  placeholder="—"
                  className="h-8 font-mono"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pending || value === current || !node}
                  onClick={() =>
                    node &&
                    run(() => setTemplateAction(node.id, i.id, value || null), { success: "Saved" })
                  }
                >
                  Save
                </Button>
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

function TestServerDialog({
  open,
  onOpenChange,
  data,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  data: Data;
}) {
  const { pending, run } = useAction();
  const [f, setF] = React.useState({
    name: "test-1",
    region: data.regions[0]?.slug ?? "",
    image: data.images[0]?.slug ?? "",
    plan: data.plans[0]?.slug ?? "",
  });
  const [created, setCreated] = React.useState<{ name: string; rootPassword: string } | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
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
              ? "Save the root password now: it is shown only once. The server is in your own console under Cloud VPS."
              : "Free, in your own organization. Any region, including ones hidden from customers."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <SecretReveal secret={created.rootPassword} label="Root password" hashedOnly={false} />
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
              <NativeSelect id="t-image" value={f.image} onChange={set("image")}>
                {data.images.map((i) => (
                  <option key={i.slug} value={i.slug}>
                    {i.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="t-plan">Size</Label>
              <NativeSelect id="t-plan" value={f.plan} onChange={set("plan")}>
                {data.plans.map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.name +
                      " · " +
                      p.vcpu +
                      " vCPU · " +
                      formatRam(p.ramMb) +
                      " · " +
                      p.diskGb +
                      " GB"}
                  </option>
                ))}
              </NativeSelect>
            </div>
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
                disabled={pending}
                onClick={async () => {
                  const r = await run(() => createTestServerAction(f));
                  if (r) setCreated({ name: r.name, rootPassword: r.rootPassword });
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
