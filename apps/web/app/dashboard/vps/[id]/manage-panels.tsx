"use client";

import {
  AlertTriangle,
  Archive,
  Camera,
  Check,
  Cpu,
  DatabaseBackup,
  HardDrive,
  Mail,
  MemoryStick,
  Pencil,
  Plus,
  RotateCcw,
  Shield,
  ShieldOff,
  SlidersHorizontal,
  Tag,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { formatLifecycleDate } from "@inrent/core";
import { useRouter } from "next/navigation";
import type { CustomResizeOption, ResizeTarget } from "@inrent/services/vps";
import type { PaymentOptions } from "@/components/billing/checkout";
import { PayShortfall, useTopUp } from "@/components/billing/pay-shortfall";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { EmptyState, Section } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label, NativeSelect } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatCents, formatRam } from "@/components/vps/format";
import { formatDateTime } from "@/lib/format";
import { TimeAgo } from "@/components/ui/time-ago";
import { cn } from "@/lib/utils";
import {
  backupNowAction,
  createSnapshotAction,
  deleteSnapshotAction,
  previewBackupsAction,
  renameServerAction,
  resizePreviewAction,
  resizeServerAction,
  restoreSnapshotAction,
  setBackupsAction,
  setFirewallAction,
} from "../actions";

type BackupsPreview = Extract<Awaited<ReturnType<typeof previewBackupsAction>>, { ok: true }>["data"];

const PRICE_CHANGED = "The price changed while you were paying. Your payment stays in your wallet.";

// ── Firewall ─────────────────────────────────────────────────────────────────

/** INRENT's outbound port 25 policy: blocked unless staff opened it after a support request. */
function OutboundSmtpNote({ allowed, serverName }: { allowed: boolean; serverName: string }) {
  const ticket = `/dashboard/support?subject=${encodeURIComponent(`Open outbound port 25 (SMTP) for ${serverName}`)}`;
  return (
    <div
      className="mt-4 flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[13px] text-fg-muted"
      data-testid="outbound-smtp"
    >
      <Mail className="mt-0.5 size-4 shrink-0 text-fg-subtle" aria-hidden />
      {allowed ? (
        <p>
          <span className="font-medium text-fg">Outbound port 25 (SMTP) is open</span> for this
          workspace&apos;s servers. INRENT opened it on request; it is not affected by the rules
          above or by turning the firewall off.
        </p>
      ) : (
        <p>
          <span className="font-medium text-fg">Outbound port 25 (SMTP) is blocked</span> on every
          server, whatever the rules above say, so a compromised server cannot send spam. Mail sent
          through a mail provider on port 587 or 465 is not affected. To send mail directly on port
          25,{" "}
          <Link href={ticket} className="font-medium text-fg underline underline-offset-2">
            open a support ticket
          </Link>{" "}
          and tell us what the server sends.
        </p>
      )}
    </div>
  );
}

type Rule = {
  protocol: "tcp" | "udp" | "icmp" | "any";
  portRange: string;
  sourceCidr: string;
  note: string;
};

const PRESETS: Array<{ label: string } & Rule> = [
  { label: "SSH", protocol: "tcp", portRange: "22", sourceCidr: "0.0.0.0/0", note: "SSH" },
  { label: "HTTP", protocol: "tcp", portRange: "80", sourceCidr: "0.0.0.0/0", note: "HTTP" },
  { label: "HTTPS", protocol: "tcp", portRange: "443", sourceCidr: "0.0.0.0/0", note: "HTTPS" },
  {
    label: "PostgreSQL",
    protocol: "tcp",
    portRange: "5432",
    sourceCidr: "0.0.0.0/0",
    note: "PostgreSQL",
  },
  { label: "MySQL", protocol: "tcp", portRange: "3306", sourceCidr: "0.0.0.0/0", note: "MySQL" },
  { label: "Ping", protocol: "icmp", portRange: "", sourceCidr: "0.0.0.0/0", note: "Ping" },
];

export function FirewallPanel({
  id,
  serverName,
  initial,
  canWrite,
  busy,
}: {
  id: string;
  serverName: string;
  /** outboundSmtpAllowed: INRENT's port 25 policy for the workspace (set by staff, not here). */
  initial: { enabled: boolean; outboundSmtpAllowed: boolean; rules: Rule[] };
  canWrite: boolean;
  busy: boolean;
}) {
  const { pending, run } = useAction();
  const [enabled, setEnabled] = React.useState(initial.enabled);
  const [rules, setRules] = React.useState<Rule[]>(initial.rules);
  const dirty =
    enabled !== initial.enabled || JSON.stringify(rules) !== JSON.stringify(initial.rules);
  const sshOpen = rules.some(
    (r) => r.protocol === "any" || (r.protocol === "tcp" && portIncludes(r.portRange, 22)),
  );
  const set = (i: number, patch: Partial<Rule>) =>
    setRules((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <Section
      title="Firewall"
      description={
        initial.outboundSmtpAllowed
          ? "Inbound traffic is dropped unless a rule below allows it. Outbound traffic is allowed on every port, including 25."
          : "Inbound traffic is dropped unless a rule below allows it. Outbound traffic is allowed, except port 25."
      }
      actions={
        <label className="flex items-center gap-2 text-[13px] text-fg-muted">
          <Switch
            checked={enabled}
            disabled={!canWrite}
            onCheckedChange={setEnabled}
            aria-label="Firewall on"
          />
          {enabled ? "On" : "Off"}
        </label>
      }
    >
      {!enabled ? (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber/30 bg-amber-soft px-3 py-2.5 text-[13px] text-amber">
          <ShieldOff className="mt-0.5 size-4 shrink-0" /> With the firewall off, every port on the
          server is reachable from the internet.
        </div>
      ) : !sshOpen ? (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber/30 bg-amber-soft px-3 py-2.5 text-[13px] text-amber">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" /> No rule allows SSH (port 22). You
          will only reach the server through the browser console.
        </div>
      ) : null}

      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-[12px] text-fg-subtle">
              <th className="pb-2 pr-3 font-medium">Protocol</th>
              <th className="pb-2 pr-3 font-medium">Ports</th>
              <th className="pb-2 pr-3 font-medium">Source</th>
              <th className="pb-2 pr-3 font-medium">Note</th>
              <th className="pb-2" />
            </tr>
          </thead>
          <tbody>
            {rules.map((r, i) => (
              <tr key={i} className="border-t border-border">
                <td className="py-2 pr-3">
                  <NativeSelect
                    value={r.protocol}
                    disabled={!canWrite}
                    onChange={(e) =>
                      set(i, {
                        protocol: e.target.value as Rule["protocol"],
                        portRange:
                          e.target.value === "icmp" || e.target.value === "any" ? "" : r.portRange,
                      })
                    }
                    className="h-8 w-24"
                    aria-label={`Rule ${i + 1} protocol`}
                  >
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                    <option value="icmp">ICMP</option>
                    <option value="any">All</option>
                  </NativeSelect>
                </td>
                <td className="py-2 pr-3">
                  <Input
                    value={r.portRange}
                    disabled={!canWrite || r.protocol === "icmp" || r.protocol === "any"}
                    onChange={(e) => set(i, { portRange: e.target.value })}
                    placeholder={
                      r.protocol === "icmp" || r.protocol === "any" ? "all" : "22 or 8000-8100"
                    }
                    className="h-8 w-36 font-mono"
                    aria-label={`Rule ${i + 1} ports`}
                  />
                </td>
                <td className="py-2 pr-3">
                  <Input
                    value={r.sourceCidr}
                    disabled={!canWrite}
                    onChange={(e) => set(i, { sourceCidr: e.target.value })}
                    placeholder="0.0.0.0/0 (anywhere)"
                    className="h-8 w-44 font-mono"
                    aria-label={`Rule ${i + 1} source`}
                  />
                </td>
                <td className="py-2 pr-3">
                  <Input
                    value={r.note}
                    disabled={!canWrite}
                    onChange={(e) => set(i, { note: e.target.value })}
                    placeholder="Optional"
                    className="h-8 w-36"
                    maxLength={60}
                    aria-label={`Rule ${i + 1} note`}
                  />
                </td>
                <td className="py-2 text-right">
                  {canWrite ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove rule ${i + 1}`}
                      onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))}
                    >
                      <Trash2 />
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rules.length === 0 ? (
        <p className="py-4 text-center text-[13px] text-fg-muted">
          No rules: with the firewall on, nothing can reach the server from outside.
        </p>
      ) : null}

      <OutboundSmtpNote allowed={initial.outboundSmtpAllowed} serverName={serverName} />

      {canWrite ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[12px] text-fg-subtle">Add:</span>
            {PRESETS.map((p) => (
              <Button
                key={p.label}
                size="sm"
                variant="secondary"
                onClick={() =>
                  setRules((rs) => [
                    ...rs,
                    {
                      protocol: p.protocol,
                      portRange: p.portRange,
                      sourceCidr: p.sourceCidr,
                      note: p.note,
                    },
                  ])
                }
              >
                {p.label}
              </Button>
            ))}
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setRules((rs) => [
                  ...rs,
                  { protocol: "tcp", portRange: "", sourceCidr: "0.0.0.0/0", note: "" },
                ])
              }
            >
              <Plus /> Custom
            </Button>
          </div>
          <div className="flex items-center gap-2">
            {dirty ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => (setRules(initial.rules), setEnabled(initial.enabled))}
              >
                Discard
              </Button>
            ) : null}
            <Button
              size="sm"
              disabled={!dirty || pending || busy}
              onClick={() =>
                run(() => setFirewallAction(id, { enabled, rules }), {
                  success: "Firewall saved — applying to the server",
                })
              }
            >
              <Shield /> Save firewall
            </Button>
          </div>
        </div>
      ) : null}
    </Section>
  );
}

function portIncludes(range: string, port: number) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!m) return false;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return port >= a && port <= b;
}

// ── Snapshots and backups ────────────────────────────────────────────────────

interface Copy {
  id: string;
  kind: "SNAPSHOT" | "BACKUP";
  name: string;
  status: string;
  sizeGb: number;
  automatic: boolean;
  createdAt: string;
}

export function BackupsPanel({
  id,
  copies,
  backupsEnabled,
  purgeAt,
  priceMonthlyCents,
  payment,
  surchargePct,
  maxSnapshots,
  canWrite,
  busy,
  usable,
}: {
  id: string;
  copies: Copy[];
  backupsEnabled: boolean;
  /** Backups are off: when the automatic backups still kept are deleted (ISO), or null. */
  purgeAt: string | null;
  priceMonthlyCents: number;
  payment: PaymentOptions;
  surchargePct: number;
  /** Snapshots one server may keep (a platform setting; 0 = snapshots are off). */
  maxSnapshots: number;
  canWrite: boolean;
  busy: boolean;
  usable: boolean;
}) {
  const { pending, run } = useAction();
  const [name, setName] = React.useState("");
  const [confirm, setConfirm] = React.useState<{ copy: Copy; action: "restore" | "delete" } | null>(
    null,
  );
  const [confirmOff, setConfirmOff] = React.useState(false);
  // Turning backups on: what it costs now, shown before anything is charged.
  const topUp = useTopUp(payment);
  const [turnOn, setTurnOn] = React.useState<BackupsPreview | null>(null);
  const priceBackups = async () => {
    const p = await run(() => previewBackupsAction(id), { refresh: false });
    setTurnOn(p && !p.enabled ? p : null);
  };
  const snapshots = copies.filter((c) => c.kind === "SNAPSHOT");
  /** Snapshots that count towards the cap (failed ones do not, as on the server). */
  const kept = snapshots.filter((c) => c.status !== "ERROR").length;
  const backups = copies.filter((c) => c.kind === "BACKUP");
  /** Automatic backups that are deleted once backups have been off for a week. */
  const expiring = backups.filter(
    (c) => c.automatic && (c.status === "READY" || c.status === "ERROR"),
  );
  const several = expiring.length === 1 ? "automatic backup" : `${expiring.length} automatic backups`;
  const toggleBackups = async (v: boolean, agreedCents?: number) => {
    const r = await run(() => setBackupsAction(id, v, agreedCents), {
      success: v ? "Daily backups on" : "Daily backups off",
    });
    setTurnOn(null);
    return r;
  };
  const payForBackups = (p: BackupsPreview) =>
    void topUp.pay(
      p.shortfallCents,
      {
        check: async () => {
          const r = await previewBackupsAction(id);
          if (!r.ok) return null;
          return r.data.dueNowCents > p.dueNowCents ? { stop: PRICE_CHANGED } : { shortfallCents: r.data.shortfallCents };
        },
        onFunded: async () => void (await toggleBackups(true, p.dueNowCents)),
      },
      { returnTo: `/dashboard/vps/${id}` },
    );
  const surcharge = Math.round((priceMonthlyCents * surchargePct) / 100);

  const list = (items: Copy[], empty: string) =>
    items.length === 0 ? (
      <p className="py-3 text-[13px] text-fg-muted">{empty}</p>
    ) : (
      <ul className="divide-y divide-border rounded-lg border border-border">
        {items.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            {c.kind === "BACKUP" ? (
              <Archive className="size-4 text-fg-subtle" />
            ) : (
              <Camera className="size-4 text-fg-subtle" />
            )}
            {/* At least 11rem wide, so on a phone the status and buttons wrap under the name. */}
            <div className="min-w-[11rem] flex-1">
              <div className="truncate text-[13.5px] font-medium text-fg">{c.name}</div>
              <div className="text-[12px] text-fg-subtle" title={formatDateTime(c.createdAt)}>
                <TimeAgo date={c.createdAt} />
                {c.sizeGb ? ` · ${c.sizeGb} GB` : ""}
                {c.automatic ? " · automatic" : ""}
                {purgeAt && c.automatic && c.status !== "DELETING" ? (
                  <span className="text-amber"> · deleted {formatLifecycleDate(purgeAt)}</span>
                ) : null}
              </div>
            </div>
            <Badge
              variant={c.status === "READY" ? "success" : c.status === "ERROR" ? "danger" : "amber"}
            >
              {c.status === "READY"
                ? "Ready"
                : c.status === "ERROR"
                  ? "Failed"
                  : `${c.status.charAt(0)}${c.status.slice(1).toLowerCase()}…`}
            </Badge>
            {canWrite ? (
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={c.status !== "READY" || busy || pending || !usable}
                  onClick={() => setConfirm({ copy: c, action: "restore" })}
                >
                  <RotateCcw /> Restore
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Delete ${c.name}`}
                  disabled={["CREATING", "RESTORING", "DELETING"].includes(c.status) || pending}
                  onClick={() => setConfirm({ copy: c, action: "delete" })}
                >
                  <Trash2 />
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    );

  return (
    <div className="grid gap-6">
      <Section
        title="Backups"
        description={`Full copies of the server kept on separate backup storage. Taken daily, the newest 7 are kept. +${surchargePct}% of the server price (${formatCents(surcharge)}/mo).`}
        actions={
          canWrite ? (
            <label className="flex items-center gap-2 text-[13px] text-fg-muted">
              <Switch
                checked={backupsEnabled}
                disabled={pending || topUp.busy}
                onCheckedChange={(v) => {
                  // Turning backups off starts the clock on the automatic backups kept now.
                  if (v) void priceBackups();
                  else if (expiring.length) setConfirmOff(true);
                  else void toggleBackups(v);
                }}
                aria-label="Daily backups"
              />
              {backupsEnabled ? "Daily backups on" : "Off"}
            </label>
          ) : null
        }
      >
        {turnOn && !backupsEnabled ? (
          <div className="mb-4 grid gap-3 rounded-lg border border-border bg-surface-2 p-4 text-[13px]" data-testid="backups-on">
            <p className="text-fg-muted">
              Due now:{" "}
              <strong className="font-semibold text-fg">{formatCents(turnOn.dueNowCents)}</strong> for
              backups until {formatLifecycleDate(turnOn.paidThrough)}. Then {formatCents(surcharge)} more
              with every monthly renewal. No refund when you turn them off.
            </p>
            <div className="flex flex-wrap items-start justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={pending || topUp.busy}
                onClick={() => {
                  setTurnOn(null);
                  topUp.reset();
                }}
              >
                Cancel
              </Button>
              {!pending && (turnOn.shortfallCents > 0 || topUp.status !== "idle") ? (
                <div className="w-full sm:w-80">
                  <PayShortfall
                    topUp={topUp}
                    payment={payment}
                    shortfallCents={turnOn.shortfallCents}
                    verb="turn on backups"
                    onPay={() => payForBackups(turnOn)}
                  />
                </div>
              ) : (
                <Button size="sm" disabled={pending} onClick={() => void toggleBackups(true, turnOn.dueNowCents)}>
                  {turnOn.dueNowCents ? `Pay ${formatCents(turnOn.dueNowCents)} and turn on` : "Turn on backups"}
                </Button>
              )}
            </div>
          </div>
        ) : null}
        {purgeAt && expiring.length ? (
          <div
            role="status"
            className="mb-3 flex items-start gap-2 rounded-lg border border-amber/30 bg-amber-soft px-3 py-2.5 text-[13px] text-amber"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>
              Backups are off. The {several} below {expiring.length === 1 ? "is" : "are"} deleted
              on <strong className="font-semibold" title="India time (IST)">{formatLifecycleDate(purgeAt)}</strong> unless you turn
              backups back on. Manual backups are kept until you delete them.
            </span>
          </div>
        ) : null}
        {list(
          backups,
          backupsEnabled
            ? "The first automatic backup runs within the hour."
            : "Turn on daily backups to protect against mistakes and disk failure.",
        )}
        {canWrite && backupsEnabled ? (
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            disabled={pending || busy || !usable}
            onClick={() => run(() => backupNowAction(id), { success: "Backup started" })}
          >
            <DatabaseBackup /> Back up now
          </Button>
        ) : null}
      </Section>

      <Section
        title="Snapshots"
        description={
          maxSnapshots > 0
            ? `Instant copies of the disk for rolling back a risky change. Up to ${maxSnapshots} per server, free. Stored on the same machine, so they are not a replacement for backups.`
            : "Snapshots are not available. Use backups to keep copies of this server."
        }
      >
        {list(snapshots, "No snapshots yet.")}
        {canWrite && maxSnapshots > 0 ? (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="grid gap-1.5">
              <Label htmlFor="snap-name">Name</Label>
              <Input
                id="snap-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="before-upgrade"
                className="h-8 w-56"
                maxLength={60}
              />
            </div>
            <Button
              size="sm"
              disabled={pending || busy || !usable || kept >= maxSnapshots}
              onClick={async () =>
                (await run(() => createSnapshotAction(id, name), { success: "Taking snapshot" })) &&
                setName("")
              }
            >
              <Camera /> Take snapshot
            </Button>
            {kept >= maxSnapshots ? (
              <FieldHint>
                {kept > maxSnapshots
                  ? `A server can now keep ${maxSnapshots}. Your snapshots are kept; delete ${kept - maxSnapshots + 1} to take another.`
                  : "Delete a snapshot to take another."}
              </FieldHint>
            ) : null}
          </div>
        ) : null}
      </Section>

      <ConfirmDialog
        open={confirmOff}
        onOpenChange={setConfirmOff}
        title="Turn off daily backups?"
        description={`No new backups are taken and the backup surcharge stops now. The ${several} kept now ${expiring.length === 1 ? "is" : "are"} deleted in 7 days unless you turn backups back on before then. Manual backups are kept.`}
        confirmLabel="Turn off backups"
        pending={pending}
        onConfirm={async () => {
          const ok = await toggleBackups(false);
          if (ok !== undefined) setConfirmOff(false);
        }}
      />
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={
          confirm?.action === "restore"
            ? `Restore ${confirm.copy.name}?`
            : `Delete ${confirm?.copy.name ?? ""}?`
        }
        description={
          confirm?.action === "restore"
            ? confirm.copy.kind === "BACKUP"
              ? "The server is powered off and its disk replaced with this backup. Everything written since the backup is lost, and its snapshots are removed."
              : "The disk rolls back to this snapshot and the server restarts. Everything written since is lost."
            : "This copy is deleted permanently."
        }
        confirmLabel={confirm?.action === "restore" ? "Restore" : "Delete"}
        pending={pending}
        onConfirm={async () => {
          if (!confirm) return;
          const ok = await run(
            () =>
              confirm.action === "restore"
                ? restoreSnapshotAction(id, confirm.copy.id)
                : deleteSnapshotAction(id, confirm.copy.id),
            { success: confirm.action === "restore" ? "Restoring" : "Deleting" },
          );
          if (ok !== undefined) setConfirm(null);
        }}
      />
    </div>
  );
}

// ── Resize ───────────────────────────────────────────────────────────────────

interface Option {
  slug: string;
  name: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  /** Price before any discount (Windows licence included), without the backup surcharge. */
  listMonthlyCents?: number;
  /** What the server is billed after resizing (running discount applied), without backups. */
  priceMonthlyCents: number;
  /** What the server costs after resizing: backup surcharge included when backups are on. */
  effectiveMonthlyCents: number;
  /** Charged when resizing, what the wallet is short of for it, and the next renewal (extra IPs included). */
  dueNowCents: number;
  shortfallCents: number;
  renewalCents: number;
  renewsAt: string;
  /** Monthly saving from the server's running discount (0 = none). */
  discountCents?: number;
  /** The server's running discount is not valid for this size: it ends with the resize. */
  discountLost?: boolean;
}

type ResizePreview = Extract<Awaited<ReturnType<typeof resizePreviewAction>>, { ok: true }>["data"];

const CUSTOM = "__custom";

export function ResizePanel({
  id,
  current,
  options,
  custom = null,
  discount = null,
  unavailable = null,
  payment,
  stopped,
  canWrite,
  busy,
}: {
  id: string;
  current: {
    vcpu: number;
    ramMb: number;
    diskGb: number;
    monthlyCents: number;
    plan: string | null;
  };
  options: Option[];
  /** Custom sizes this server can move to; null while they are not on sale. */
  custom?: CustomResizeOption | null;
  /** The server's running discount: it carries over to the new price until it ends. */
  discount?: { name: string; endsAt: string | null } | null;
  /** Why the server cannot be resized at all (a staff test server): shown instead of plans. */
  unavailable?: string | null;
  payment: PaymentOptions;
  stopped: boolean;
  canWrite: boolean;
  busy: boolean;
}) {
  const router = useRouter();
  const { pending, run } = useAction();
  const topUp = useTopUp(payment);
  const [pick, setPick] = React.useState<string | null>(null);
  const chosen = options.find((o) => o.slug === pick);
  const customUsable = Boolean(custom && !custom.unavailable);
  const lim = custom?.limits;
  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
  const [spec, setSpec] = React.useState(() => {
    if (!custom) return { vcpu: 1, ramGb: 1, diskGb: 25 };
    const l = custom.limits;
    const start = {
      vcpu: clamp(current.vcpu, custom.min.vcpu, l.vcpuMax),
      ramGb: clamp(Math.round(current.ramMb / 1024), custom.min.ramGb, l.ramGbMax),
      diskGb: custom.min.diskGb,
    };
    // A custom server starts one step above its current size (that size itself is no resize):
    // one more vCPU, else 1 GB more memory, else the next disk step (a disk only grows).
    if (current.plan === null && start.diskGb === current.diskGb) {
      if (start.vcpu < l.vcpuMax) start.vcpu += 1;
      else if (start.ramGb < l.ramGbMax) start.ramGb += 1;
      else if (start.diskGb + l.diskGbStep <= l.diskGbMax) start.diskGb += l.diskGbStep;
    }
    return start;
  });
  // The custom size's live price (list price, running discount, backups), worked out on the server.
  const customPicked = pick === CUSTOM && customUsable;
  const previewKey = customPicked ? JSON.stringify(spec) : "";
  const [tick, setTick] = React.useState(0);
  const [preview, setPreview] = React.useState<{
    key: string;
    data?: ResizePreview;
    error?: string;
  } | null>(null);
  React.useEffect(() => {
    if (!previewKey) return;
    let live = true;
    const t = setTimeout(async () => {
      const r = await resizePreviewAction(id, { custom: JSON.parse(previewKey) as typeof spec });
      if (live)
        setPreview(r.ok ? { key: previewKey, data: r.data } : { key: previewKey, error: r.error });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [id, previewKey, tick]);
  const quote = preview && preview.key === previewKey ? preview : null;
  const anything = options.length > 0 || customUsable;
  const discountNote = discount
    ? `Your discount (${discount.name}) carries over to the new price${discount.endsAt ? ` until ${formatLifecycleDate(discount.endsAt)}` : ""}.`
    : null;
  const due = customPicked ? (quote?.data ?? null) : (chosen ?? null);
  const target: ResizeTarget | null = customPicked ? { custom: spec } : (chosen?.slug ?? null);
  const targetName = customPicked ? `${spec.vcpu} vCPU · ${spec.ramGb} GB · ${spec.diskGb} GB` : (chosen?.name ?? "");
  const blocked = !stopped || pending || busy || !target || !due || (customPicked && !quote?.data?.fits);
  const resize = async (to: ResizeTarget, name: string, agreedCents: number) => {
    await run(() => resizeServerAction(id, to, agreedCents), { success: `Resizing to ${name}` });
    // If it was refused, the price may have changed: get it again.
    setTick((n) => n + 1);
    router.refresh();
  };
  const payAndResize = () => {
    if (!due || !target || blocked) return;
    const agreed = due.dueNowCents;
    void topUp.pay(
      due.shortfallCents,
      {
        check: async () => {
          const r = await resizePreviewAction(id, target);
          if (!r.ok) return null;
          return r.data.dueNowCents > agreed ? { stop: PRICE_CHANGED } : { shortfallCents: r.data.shortfallCents };
        },
        onFunded: () => resize(target, targetName, agreed),
      },
      { returnTo: `/dashboard/vps/${id}` },
    );
  };
  return (
    <Section
      title="Resize"
      description="Move to another size. CPU and memory change; the disk grows and can never shrink. Going up, you pay the difference for the rest of the paid month now. Going down, the lower price starts at the next renewal. If the resize fails, the server keeps its size and that payment is refunded."
    >
      {!stopped && !unavailable ? (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[13px] text-fg-muted">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber" /> Shut the server down first
          (Overview → Shut down). It stays off after resizing; power it on when ready.
        </div>
      ) : null}
      <div className="mb-3 text-[13px] text-fg-muted">
        Now: <span className="text-fg">{current.plan ?? "Custom"}</span> · {current.vcpu} vCPU ·{" "}
        {formatRam(current.ramMb)} · {current.diskGb} GB · {formatCents(current.monthlyCents)}/mo
      </div>
      {discountNote && !unavailable && anything ? (
        <p className="mb-3 flex items-start gap-1.5 text-[12.5px] text-fg-muted">
          <Tag className="mt-0.5 size-3.5 shrink-0 text-accent" /> {discountNote}
        </p>
      ) : null}
      {unavailable ? (
        <EmptyState title="Resizing is not available" description={unavailable} />
      ) : !anything ? (
        <EmptyState
          title="No other sizes available"
          description={
            custom?.unavailable
              ? `There is no larger plan on sale for this server's CPU type right now. ${custom.unavailable}`
              : "There is no larger plan on sale for this server's CPU type right now."
          }
        />
      ) : (
        <div
          role="radiogroup"
          aria-label="New size"
          className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3"
        >
          {options.map((o) => (
            <button
              key={o.slug}
              type="button"
              role="radio"
              aria-checked={pick === o.slug}
              disabled={!canWrite || topUp.status !== "idle"}
              onClick={() => setPick(o.slug)}
              className={cn(
                "relative rounded-lg border p-3 text-left transition-colors",
                pick === o.slug
                  ? "border-accent/70 bg-accent-soft/60"
                  : "border-border hover:border-border-strong hover:bg-surface-2",
              )}
            >
              {pick === o.slug ? (
                <span className="absolute right-2 top-2 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                  <Check className="size-3" strokeWidth={3} />
                </span>
              ) : null}
              <div className="text-[14px] font-semibold text-fg">{o.name}</div>
              <div className="mt-0.5 font-display text-[1.2rem] font-semibold tabular-nums text-fg">
                {formatCents(o.effectiveMonthlyCents)}
                <span className="text-[12px] font-normal text-fg-subtle">
                  /mo
                </span>
              </div>
              {o.effectiveMonthlyCents !== o.priceMonthlyCents || o.discountCents || o.discountLost ? (
                <div className="text-[11.5px] text-fg-subtle">
                  {[
                    o.effectiveMonthlyCents !== o.priceMonthlyCents ? "incl. backups" : null,
                    o.discountCents && o.listMonthlyCents !== undefined
                      ? `list ${formatCents(o.listMonthlyCents)} before discount`
                      : null,
                    o.discountLost ? "your discount does not apply to this plan and ends" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              ) : null}
              <ul className="mt-2 grid gap-0.5 text-[12.5px] text-fg-muted">
                <li className="flex items-center gap-1.5">
                  <Cpu className="size-3.5 text-fg-subtle" /> {o.vcpu} vCPU{" "}
                  {o.vcpu > current.vcpu ? (
                    <span className="text-accent">+{o.vcpu - current.vcpu}</span>
                  ) : null}
                </li>
                <li className="flex items-center gap-1.5">
                  <MemoryStick className="size-3.5 text-fg-subtle" /> {formatRam(o.ramMb)}
                </li>
                <li className="flex items-center gap-1.5">
                  <HardDrive className="size-3.5 text-fg-subtle" /> {o.diskGb} GB{" "}
                  {o.diskGb > current.diskGb ? (
                    <span className="text-amber">(disk grows permanently)</span>
                  ) : null}
                </li>
              </ul>
            </button>
          ))}
          {customUsable ? (
            <button
              type="button"
              role="radio"
              aria-checked={pick === CUSTOM}
              disabled={!canWrite || topUp.status !== "idle"}
              onClick={() => setPick(CUSTOM)}
              className={cn(
                "relative rounded-lg border border-dashed p-3 text-left transition-colors",
                pick === CUSTOM
                  ? "border-accent/70 bg-accent-soft/60"
                  : "border-border hover:border-border-strong hover:bg-surface-2",
              )}
            >
              {pick === CUSTOM ? (
                <span className="absolute right-2 top-2 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                  <Check className="size-3" strokeWidth={3} />
                </span>
              ) : null}
              <div className="flex items-center gap-1.5 text-[14px] font-semibold text-fg">
                <SlidersHorizontal className="size-3.5 text-fg-subtle" /> Custom size
              </div>
              <p className="mt-1 text-[12.5px] text-fg-muted">
                Choose vCPU, memory and SSD yourself. Priced as you choose.
              </p>
            </button>
          ) : null}
        </div>
      )}
      {anything && !unavailable && custom?.unavailable ? (
        // Custom sizes are on sale, but not for this server: say why instead of leaving them out.
        <FieldHint className="mt-2">Custom size: {custom.unavailable}</FieldHint>
      ) : null}
      {customPicked && lim && custom ? (
        <div
          className="mt-4 grid gap-4 rounded-lg border border-border bg-surface-2 p-4"
          data-testid="custom-resize"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            {(
              [
                ["vcpu", "vCPU", "vCPU", custom.min.vcpu, lim.vcpuMax, 1],
                ["ramGb", "Memory", "GB", custom.min.ramGb, lim.ramGbMax, 1],
                ["diskGb", "SSD", "GB", custom.min.diskGb, lim.diskGbMax, lim.diskGbStep],
              ] as const
            ).map(([key, label, unit, min, max, step]) => (
              <div key={key} className="grid gap-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor={`resize-${key}`}>{label}</Label>
                  <span className="font-mono text-[13px] tabular-nums text-fg">
                    {spec[key]} {unit}
                  </span>
                </div>
                <input
                  id={`resize-${key}`}
                  type="range"
                  disabled={topUp.status !== "idle"}
                  min={min}
                  max={max}
                  step={step}
                  value={spec[key]}
                  onChange={(e) => setSpec((x) => ({ ...x, [key]: Number(e.target.value) }))}
                  aria-valuetext={`${spec[key]} ${unit}`}
                  className="h-2 w-full cursor-pointer accent-[var(--color-accent)]"
                />
                <div className="flex justify-between text-[11px] text-fg-subtle">
                  <span>
                    {min} {unit}
                  </span>
                  <span>
                    {max} {unit}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <FieldHint>
            The SSD starts at this server&apos;s current disk ({current.diskGb} GB) and grows in steps
            of {lim.diskGbStep} GB. A bigger disk is permanent.
          </FieldHint>
          {quote?.error ? (
            <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {quote.error}
            </p>
          ) : quote?.data?.discountLost ? (
            <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> Your discount is not valid for
              custom sizes: it ends with this resize, and the price shown is without it.
            </p>
          ) : null}
          {!quote?.error && quote?.data && !quote.data.fits ? (
            <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> This server&apos;s machine
              has no room for that size right now. Try a smaller size.
            </p>
          ) : null}
        </div>
      ) : null}
      {canWrite && anything && !unavailable ? (
        <div className="mt-4 flex flex-wrap items-center justify-end gap-3 border-t border-border pt-4">
          {chosen ? (
            <span className="text-[13px] text-fg-muted">
              New price {formatCents(chosen.effectiveMonthlyCents)}/mo
              {chosen.effectiveMonthlyCents !== chosen.priceMonthlyCents ? " incl. backups" : ""}
            </span>
          ) : customPicked ? (
            <span className="text-[13px] text-fg-muted" aria-live="polite">
              {quote?.data ? (
                <>
                  New price {formatCents(quote.data.effectiveMonthlyCents)}/mo
                  {quote.data.effectiveMonthlyCents !== quote.data.priceMonthlyCents
                    ? " incl. backups"
                    : ""}
                  {quote.data.discountCents ? (
                    <span className="text-fg-subtle">
                      {" "}
                      (list {formatCents(quote.data.listMonthlyCents)})
                    </span>
                  ) : null}
                </>
              ) : quote ? null : (
                "Pricing…"
              )}
            </span>
          ) : null}
          {due ? (
            <span className="text-[13px] text-fg-muted" data-testid="resize-due">
              <strong className="font-semibold text-fg">Due now {formatCents(due.dueNowCents)}</strong>. Next
              renewal {formatCents(due.renewalCents)} on {formatLifecycleDate(due.renewsAt)}.
            </span>
          ) : null}
          {!pending && ((due && due.shortfallCents > 0) || topUp.status !== "idle") ? (
            <div className="w-full sm:w-80">
              <PayShortfall
                topUp={topUp}
                payment={payment}
                shortfallCents={due?.shortfallCents ?? 0}
                verb="resize"
                disabled={blocked}
                onPay={payAndResize}
              />
            </div>
          ) : (
            <Button size="sm" disabled={blocked} onClick={() => target && due && void resize(target, targetName, due.dueNowCents)}>
              {due?.dueNowCents ? `Pay ${formatCents(due.dueNowCents)} and resize` : "Resize server"}
            </Button>
          )}
        </div>
      ) : null}
    </Section>
  );
}

// ── Rename ───────────────────────────────────────────────────────────────────

export function RenameField({
  id,
  name,
  canWrite,
}: {
  id: string;
  name: string;
  canWrite: boolean;
}) {
  const { pending, run } = useAction();
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState(name);
  if (!editing) {
    return canWrite ? (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Rename server"
        onClick={() => (setValue(name), setEditing(true))}
      >
        <Pencil />
      </Button>
    ) : null;
  }
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const ok = await run(() => renameServerAction(id, value), { success: "Renamed" });
        if (ok !== undefined) setEditing(false);
      }}
    >
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value.toLowerCase())}
        className="h-8 w-56 font-mono"
        autoFocus
        maxLength={63}
        aria-label="New name"
      />
      <Button size="sm" type="submit" disabled={pending || !value}>
        Save
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}
