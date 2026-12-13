"use client";

import { ArrowLeft } from "lucide-react";
import * as React from "react";
import { formatTrafficBytes, nanoToDecimalString } from "@inrent/core";
import type { abuseServerDetail } from "@inrent/services/vps";
import { useAction } from "@/components/dashboard/client-kit";
import { PageHeader, StatCard } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label, Textarea } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { LiveRefresh } from "@/components/vps/live-refresh";
import { formatRam, STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { formatDate, formatRupees } from "@/lib/format";
import { addNoteAction, quarantineAction, releaseAction, setComplaintStatusAction, suspendForAbuseAction } from "../actions";
import { MiniChart, type ChartPoint } from "./mini-chart";

type Raw = Awaited<ReturnType<typeof abuseServerDetail>>;
type Member = Omit<Raw["customer"]["members"][number], "email"> & { email: string | null };
export type ServerAbuseDetail = Omit<Raw, "customer"> & { customer: Omit<Raw["customer"], "members"> & { members: Member[] } };
export interface IpLists {
  ip: string;
  mxtoolbox: string;
  lists: Array<{ key: string; label: string; href: string; status: string | null; detail: string | null; checkedAt: string | null; listedSince: string | null }>;
}
type Level = "GREEN" | "YELLOW" | "RED";

const LEVEL_VARIANT: Record<Level, "success" | "amber" | "danger"> = { GREEN: "success", YELLOW: "amber", RED: "danger" };
const LEVEL_DOT: Record<Level, string> = { GREEN: "bg-success", YELLOW: "bg-amber", RED: "bg-danger" };
const PORT_NAME: Record<number, string> = { 22: "SSH", 23: "Telnet", 25: "SMTP", 445: "SMB", 1433: "MS SQL", 3306: "MySQL", 3389: "RDP", 5900: "VNC" };
const EVENT_LABEL: Record<string, string> = {
  SIGNAL: "Signal",
  ALERT: "Alert",
  QUARANTINE: "Quarantined",
  RELEASE: "Released",
  SUSPEND: "Suspended",
  UNSUSPEND: "Unsuspended",
  BLOCKLIST_LISTED: "Blocklist: listed",
  BLOCKLIST_CLEARED: "Blocklist: cleared",
  COMPLAINT: "Complaint",
  NOTE: "Note",
  COLLECTOR: "Collector",
};
const COMPLAINT_VARIANT: Record<string, "amber" | "success" | "neutral"> = { OPEN: "amber", ACTIONED: "success", DISMISSED: "neutral" };

const when = (d: string) => formatDate(d, { dateStyle: "medium", timeStyle: "short" });
const day = (d: string) => formatDate(d, { dateStyle: "medium" });
const num = (n: number) => n.toLocaleString("en-IN");
const rupees = (nano: string) => formatRupees(nanoToDecimalString(BigInt(nano), 2));
const signedRupees = (nano: string) => (BigInt(nano) > 0n ? `+${rupees(nano)}` : rupees(nano));
const kbps = (n: number) => `${num(n)} kbit/s`;

function Dot({ level }: { level: string | null }) {
  return <span aria-label={level?.toLowerCase() ?? "none"} className={`inline-block size-2 shrink-0 rounded-full ${(level && LEVEL_DOT[level as Level]) || "bg-fg-muted"}`} />;
}

function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section className="mb-6">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="panel rounded-xl p-4 text-sm text-fg-muted">{children}</p>;
}

/** A dialog that asks for one text (a reason, a note) and runs an action with it. */
function TextDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  required,
  confirmLabel,
  destructive,
  pending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description?: React.ReactNode;
  label: string;
  required?: boolean;
  confirmLabel: string;
  destructive?: boolean;
  pending: boolean;
  onSubmit: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = React.useState("");
  const id = React.useId();
  const blank = !text.trim();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setText("");
        onOpenChange(o);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (required && blank) return;
            if (await onSubmit(text.trim())) {
              setText("");
              onOpenChange(false);
            }
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor={id}>
              {label}
              {required ? "" : " (optional)"}
            </Label>
            <Textarea id={id} value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={2000} required={required} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant={destructive ? "danger" : "primary"} disabled={pending || (required && blank)}>
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Open = null | "quarantine" | "release" | "suspend" | "note";

function Actions({ detail }: { detail: ServerAbuseDetail }) {
  const { pending, run } = useAction();
  const [open, setOpen] = React.useState<Open>(null);
  const id = detail.server.id;
  const quarantined = !!detail.risk.quarantinedAt;
  const suspended = detail.server.status === "SUSPENDED";
  const close = (o: boolean) => !o && setOpen(null);
  const ok = async (p: Promise<unknown>) => (await p) !== undefined;
  return (
    <div className="flex flex-wrap gap-2">
      {quarantined ? (
        <Button variant="secondary" onClick={() => setOpen("release")}>
          Release
        </Button>
      ) : (
        <Button variant="secondary" onClick={() => setOpen("quarantine")}>
          Quarantine
        </Button>
      )}
      {!suspended && !detail.server.deletedAt && (
        <Button variant="danger" onClick={() => setOpen("suspend")}>
          Suspend for abuse
        </Button>
      )}
      <Button variant="ghost" onClick={() => setOpen("note")}>
        Add note
      </Button>
      <TextDialog
        open={open === "quarantine"}
        onOpenChange={close}
        title={`Quarantine ${detail.server.name}`}
        description="The server keeps running but its network is cut off on the host until it is released."
        label="Reason"
        required
        confirmLabel="Quarantine"
        destructive
        pending={pending}
        onSubmit={(t) => ok(run(() => quarantineAction(id, t), { success: "Server quarantined." }))}
      />
      <TextDialog
        open={open === "release"}
        onOpenChange={close}
        title={`Release ${detail.server.name}`}
        description="Its network is opened again."
        label="Note"
        confirmLabel="Release"
        pending={pending}
        onSubmit={(t) => ok(run(() => releaseAction(id, t), { success: "Server released." }))}
      />
      <TextDialog
        open={open === "suspend"}
        onOpenChange={close}
        title={`Suspend ${detail.server.name} for abuse`}
        description="The server is powered off and kept. No refund."
        label="Reason"
        required
        confirmLabel="Suspend"
        destructive
        pending={pending}
        onSubmit={(t) => ok(run(() => suspendForAbuseAction(id, t), { success: "Server suspended." }))}
      />
      <TextDialog
        open={open === "note"}
        onOpenChange={close}
        title="Add a note"
        description="The note goes into this server's log."
        label="Note"
        required
        confirmLabel="Add note"
        pending={pending}
        onSubmit={(t) => ok(run(() => addNoteAction({ instanceId: id, message: t }), { success: "Note added." }))}
      />
    </div>
  );
}

function Risk({ detail }: { detail: ServerAbuseDetail }) {
  const r = detail.risk;
  return (
    <Section title="Risk now" aside={r.evaluatedAt ? <span className="text-xs text-fg-muted">checked {when(r.evaluatedAt)}</span> : undefined}>
      <div className="panel grid gap-2 rounded-xl p-4 text-sm">
        {r.reasons.length === 0 ? (
          <p className="text-fg-muted">Nothing unusual.</p>
        ) : (
          <ul className="grid gap-1.5">
            {r.reasons.map((x, i) =>
              x.code === "WATCH" ? (
                <li key={i} className="flex items-center gap-2 text-fg-muted">
                  <Badge variant="neutral">watch</Badge>
                  {x.text}
                </li>
              ) : (
                <li key={i} className="flex items-center gap-2">
                  <Dot level={x.level} />
                  <span className={x.level === "RED" ? "text-danger" : x.level === "YELLOW" ? "text-amber" : "text-fg"}>{x.text}</span>
                </li>
              ),
            )}
          </ul>
        )}
        {r.quarantinedAt && (
          <p className="mt-1 rounded-lg border border-danger/30 bg-danger-soft p-2 text-danger">
            Quarantined {when(r.quarantinedAt)}
            {r.quarantinedBy ? ` by ${r.quarantinedBy}` : ""}
            {r.quarantineReason ? `: ${r.quarantineReason}` : ""}
          </p>
        )}
      </div>
    </Section>
  );
}

function Customer({ detail }: { detail: ServerAbuseDetail }) {
  const c = detail.customer;
  return (
    <Section title="Customer">
      <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Organization" value={c.name} hint={`Account created ${day(c.createdAt)}`} />
        <StatCard label="Wallet balance" value={rupees(c.balanceNano)} tone={BigInt(c.balanceNano) < 0n ? "danger" : "default"} />
        <StatCard label="Online payments" value={num(c.successfulPayments)} hint="Successful" tone={c.successfulPayments ? "default" : "amber"} />
        <StatCard label="Outbound mail (port 25)" value={c.smtpAllowed ? "Allowed" : "Blocked"} tone={c.smtpAllowed ? "amber" : "default"} />
      </div>
      <div className="panel mb-3 overflow-x-auto rounded-xl">
        <Table>
          <THead>
            <TR>
              <TH>Member</TH>
              <TH>Email</TH>
              <TH>Phone</TH>
              <TH>Role</TH>
              <TH>Joined</TH>
            </TR>
          </THead>
          <TBody>
            {c.members.map((m) => (
              <TR key={m.userId}>
                <TD>{m.name}</TD>
                <TD>{m.email ?? <span className="text-fg-muted">—</span>}</TD>
                <TD>{m.phone ?? <span className="text-fg-muted">—</span>}</TD>
                <TD>{m.role.toLowerCase()}</TD>
                <TD title={`Signed up ${day(m.signedUpAt)}`}>{day(m.joinedAt)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </div>
      <h3 className="mb-2 text-xs font-semibold text-fg-muted">Last 20 wallet entries</h3>
      {c.ledger.length === 0 ? (
        <Empty>No wallet entries.</Empty>
      ) : (
        <div className="panel mb-3 overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Time</TH>
                <TH>Description</TH>
                <TH className="text-right">Amount</TH>
                <TH className="text-right">Balance after</TH>
              </TR>
            </THead>
            <TBody>
              {c.ledger.map((l, i) => (
                <TR key={i}>
                  <TD className="whitespace-nowrap">{when(l.at)}</TD>
                  <TD>
                    {l.description}
                    {l.staffCredit && (
                      <Badge variant="iris" className="ml-2">
                        staff credit
                      </Badge>
                    )}
                  </TD>
                  <TD className={`text-right tabular-nums ${BigInt(l.amountNano) > 0n ? "text-success" : ""}`}>{signedRupees(l.amountNano)}</TD>
                  <TD className="text-right tabular-nums">{rupees(l.balanceAfterNano)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      <h3 className="mb-2 text-xs font-semibold text-fg-muted">Other servers of this customer</h3>
      {c.otherServers.length === 0 ? (
        <Empty>No other servers.</Empty>
      ) : (
        <ul className="panel grid gap-1.5 rounded-xl p-4 text-sm">
          {c.otherServers.map((o) => (
            <li key={o.id} className="flex items-center gap-2">
              <Dot level={o.level} />
              <Link href={`/admin/abuse/${o.id}`} className="text-accent hover:underline">
                {o.name}
              </Link>
              <span className="text-xs text-fg-muted">{o.deleted ? "deleted" : (STATUS_LABEL[o.status] ?? o.status)}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Blocklist({ status }: { status: string | null }) {
  if (status === "LISTED") return <Badge variant="danger">Listed</Badge>;
  if (status === "CLEAN") return <Badge variant="success">Clean</Badge>;
  if (status === null) return <Badge variant="outline">Not checked yet</Badge>;
  return <Badge variant="neutral">Could not check</Badge>;
}

function ServerInfo({ detail, ipLists }: { detail: ServerAbuseDetail; ipLists: IpLists[] }) {
  const s = detail.server;
  const facts: Array<[string, React.ReactNode]> = [
    ["Plan", `${s.plan ?? "Custom"} · ${s.size.vcpu} vCPU · ${formatRam(s.size.ramMb)} RAM · ${s.size.diskGb} GB disk`],
    ["Image", `${s.image} (${s.windows ? "Windows" : "Linux"})`],
    ["Region", s.region],
    ["VMID", s.vmid ?? "—"],
    ["Created", when(s.createdAt)],
    ["Paid until", when(s.paidThrough)],
  ];
  if (s.deletedAt) facts.push(["Deleted", when(s.deletedAt)]);
  if (s.suspendedReason) facts.push(["Suspended because", s.suspendedReason]);
  return (
    <Section title="Server">
      <dl className="panel mb-3 grid gap-x-6 gap-y-2 rounded-xl p-4 text-sm sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k} className="flex gap-2">
            <dt className="w-32 shrink-0 text-fg-muted">{k}</dt>
            <dd className="text-fg">{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="mb-2 text-xs font-semibold text-fg-muted">IPs and blocklists</h3>
      {ipLists.length === 0 ? (
        <Empty>This server has no IPs.</Empty>
      ) : (
        <div className="panel mb-3 overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>IP</TH>
                {ipLists[0]!.lists.map((l) => (
                  <TH key={l.key}>{l.label}</TH>
                ))}
                <TH />
              </TR>
            </THead>
            <TBody>
              {ipLists.map((row) => (
                <TR key={row.ip}>
                  <TD className="font-mono">
                    {row.ip}
                    {s.ips.find((i) => i.address === row.ip)?.primary && <span className="ml-1 text-xs text-fg-muted">primary</span>}
                  </TD>
                  {row.lists.map((l) => (
                    <TD key={l.key}>
                      <a
                        href={l.href}
                        target="_blank"
                        rel="noreferrer"
                        title={[l.detail, l.listedSince ? `listed since ${when(l.listedSince)}` : null, l.checkedAt ? `checked ${when(l.checkedAt)}` : null].filter(Boolean).join(" · ")}
                      >
                        <Blocklist status={l.status} />
                      </a>
                    </TD>
                  ))}
                  <TD>
                    <a href={row.mxtoolbox} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                      MXToolbox
                    </a>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      <h3 className="mb-2 text-xs font-semibold text-fg-muted">IP history</h3>
      {detail.ipHistory.length === 0 ? (
        <Empty>No IP history.</Empty>
      ) : (
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Address</TH>
                <TH>From</TH>
                <TH>To</TH>
                <TH>Held by</TH>
              </TR>
            </THead>
            <TBody>
              {detail.ipHistory.map((h, i) => (
                <TR key={i}>
                  <TD className="font-mono">{h.address}</TD>
                  <TD className="whitespace-nowrap">{when(h.from)}</TD>
                  <TD className="whitespace-nowrap">{h.to ? when(h.to) : "now"}</TD>
                  <TD>
                    {h.thisServer ? (
                      "this server"
                    ) : h.instanceId ? (
                      <Link href={`/admin/abuse/${h.instanceId}`} className="text-accent hover:underline">
                        another server
                      </Link>
                    ) : (
                      "another server"
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </Section>
  );
}

function Usage({ detail }: { detail: ServerAbuseDetail }) {
  const [range, setRange] = React.useState<"day" | "week">("day");
  const series = range === "day" ? detail.usage.cpu24h : detail.usage.cpu7d;
  const pick = <T extends { t: string }>(rows: T[], f: (r: T) => number): ChartPoint[] => rows.map((r) => ({ t: r.t, v: f(r) }));
  const c = detail.connections;
  return (
    <Section
      title="Usage"
      aside={
        <div className="flex gap-1" role="group" aria-label="Period">
          {(["day", "week"] as const).map((r) => (
            <Button key={r} size="sm" variant={range === r ? "secondary" : "ghost"} aria-pressed={range === r} onClick={() => setRange(r)}>
              {r === "day" ? "24 h" : "7 d"}
            </Button>
          ))}
        </div>
      }
    >
      <div className="mb-3 grid gap-3 md:grid-cols-3">
        <MiniChart title="CPU %" data={pick(series, (r) => Number(r.cpu))} max={100} format={(n) => `${n}%`} span={range} />
        <MiniChart title="Network out" data={pick(series, (r) => Number(r.outKbps))} format={kbps} span={range} tone="iris" />
        <MiniChart title="Network in" data={pick(series, (r) => Number(r.inKbps))} format={kbps} span={range} tone="iris" />
      </div>
      <p className="mb-2 text-xs text-fg-muted">Connections and packets, last 24 h, per 10 minutes</p>
      {c.hasCollectorData ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <MiniChart title="New outbound connections" kind="bar" data={pick(c.per10Min, (r) => r.outNew)} />
          <MiniChart title="New inbound connections" kind="bar" data={pick(c.per10Min, (r) => r.inNew)} />
          <MiniChart title="Packets sent" kind="bar" data={pick(c.packetsPer10Min, (r) => r.txPackets)} tone="iris" />
          <MiniChart title="Blocked mail attempts" kind="bar" data={pick(c.packetsPer10Min, (r) => r.smtpDrops)} tone="amber" />
        </div>
      ) : (
        <Empty>No connection data yet: the collector on the host has not reported for this server.</Empty>
      )}
    </Section>
  );
}

function PortList({ title, rows }: { title: string; rows: Array<{ port: number; conns: number }> }) {
  return (
    <div className="panel rounded-xl p-4 text-sm">
      <h3 className="mb-2 text-xs font-semibold text-fg-muted">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-fg-muted">None.</p>
      ) : (
        <ul className="grid gap-1">
          {rows.map((r) => (
            <li key={r.port} className="flex justify-between gap-2 tabular-nums">
              <span>
                {r.port}
                {PORT_NAME[r.port] && <span className="ml-1 text-fg-muted">{PORT_NAME[r.port]}</span>}
              </span>
              <span>{num(r.conns)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Connections({ detail }: { detail: ServerAbuseDetail }) {
  const c = detail.connections;
  const ips = detail.server.ips.map((i) => i.address);
  return (
    <Section title="Connections (last 24 h)">
      <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="New outbound" value={num(c.newOutbound24h)} />
        <StatCard label="New inbound" value={num(c.newInbound24h)} />
        <StatCard label="Blocked mail attempts" value={num(c.smtpDrops24h)} tone={c.smtpDrops24h ? "amber" : "default"} />
        <StatCard label="Transfer this month" value={formatTrafficBytes(detail.server.monthTransferBytes)} hint={`of ${num(detail.server.size.bandwidthGb)} GB`} />
      </div>
      <div className="mb-3 grid gap-3 md:grid-cols-3">
        <PortList title="Top destination ports" rows={c.topOutPorts} />
        <PortList title="Top inbound ports" rows={c.topInPorts} />
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Watched port</TH>
                <TH className="text-right">Connections</TH>
                <TH className="text-right" title="Most distinct destinations in one minute">
                  Most destinations / min
                </TH>
              </TR>
            </THead>
            <TBody>
              {c.watchedPorts.length === 0 ? (
                <TR>
                  <TD colSpan={3} className="text-fg-muted">
                    None.
                  </TD>
                </TR>
              ) : (
                c.watchedPorts.map((w) => (
                  <TR key={w.port}>
                    <TD>
                      {w.port} {PORT_NAME[w.port] && <span className="text-fg-muted">{PORT_NAME[w.port]}</span>}
                    </TD>
                    <TD className="text-right tabular-nums">{num(w.conns)}</TD>
                    <TD className="text-right tabular-nums">{num(w.distinctMax)}</TD>
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </div>
      </div>
      <div className="panel rounded-xl p-4 text-sm text-fg-muted">
        <p className="mb-2">
          The full connection log (time, addresses and ports of every connection) is kept on the host for 180 days. Search it there with:
        </p>
        <pre className="overflow-x-auto rounded-lg bg-surface-2 p-2 font-mono text-xs text-fg">
          {(ips.length ? ips : ["<ip>"]).map((ip) => `inrent-connlog ${ip} --from … --to …`).join("\n")}
        </pre>
      </div>
    </Section>
  );
}

function Complaints({ detail, canWrite }: { detail: ServerAbuseDetail; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [target, setTarget] = React.useState<{ id: string; status: "OPEN" | "ACTIONED" | "DISMISSED" } | null>(null);
  const label = { OPEN: "Reopen", ACTIONED: "Mark actioned", DISMISSED: "Dismiss" } as const;
  return (
    <Section title="Complaints">
      {detail.complaints.length === 0 ? (
        <Empty>No complaints about this server or its IPs.</Empty>
      ) : (
        <ul className="grid gap-2">
          {detail.complaints.map((c) => (
            <li key={c.id} className="panel grid gap-1 rounded-xl p-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={COMPLAINT_VARIANT[c.status] ?? "neutral"}>{c.status.toLowerCase()}</Badge>
                <span className="font-medium text-fg">{c.category}</span>
                <span className="font-mono text-xs text-fg-muted">{c.ip}</span>
                <span className="text-xs text-fg-muted">
                  from {c.reporter} · received {when(c.receivedAt)}
                  {c.occurredAt ? ` · happened ${when(c.occurredAt)}` : ""}
                </span>
                {c.instanceId && c.instanceId !== detail.server.id && (
                  <Link href={`/admin/abuse/${c.instanceId}`} className="text-xs text-accent hover:underline">
                    held by another server then
                  </Link>
                )}
              </div>
              {c.description && <p className="whitespace-pre-wrap text-fg">{c.description}</p>}
              {c.evidence && <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-2 font-mono text-xs text-fg-muted">{c.evidence}</pre>}
              {c.resolution && (
                <p className="text-fg-muted">
                  Resolution{c.handledAt ? ` (${when(c.handledAt)})` : ""}: {c.resolution}
                </p>
              )}
              {canWrite && (
                <div className="mt-1 flex gap-2">
                  {c.status === "OPEN" ? (
                    <>
                      <Button size="sm" variant="secondary" onClick={() => setTarget({ id: c.id, status: "ACTIONED" })}>
                        Actioned
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setTarget({ id: c.id, status: "DISMISSED" })}>
                        Dismissed
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setTarget({ id: c.id, status: "OPEN" })}>
                      Reopen
                    </Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {canWrite && (
        <TextDialog
          open={!!target}
          onOpenChange={(o) => !o && setTarget(null)}
          title={target ? `${label[target.status]}: complaint` : ""}
          label="Resolution note"
          confirmLabel={target ? label[target.status] : "Save"}
          pending={pending}
          onSubmit={async (t) =>
            !!target && (await run(() => setComplaintStatusAction(target.id, target.status, t, detail.server.id), { success: "Complaint updated." })) !== undefined
          }
        />
      )}
    </Section>
  );
}

function Log({ detail }: { detail: ServerAbuseDetail }) {
  return (
    <Section title="Log">
      {detail.events.length === 0 ? (
        <Empty>Nothing logged for this server.</Empty>
      ) : (
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Time</TH>
                <TH>Kind</TH>
                <TH>Message</TH>
              </TR>
            </THead>
            <TBody>
              {detail.events.map((e) => (
                <TR key={e.id}>
                  <TD className="whitespace-nowrap">{when(e.at)}</TD>
                  <TD className="whitespace-nowrap">
                    <span className="flex items-center gap-2">
                      <Dot level={e.level} />
                      {EVENT_LABEL[e.kind] ?? e.kind}
                    </span>
                  </TD>
                  <TD>
                    {e.message}
                    {e.ip && <span className="ml-1 font-mono text-xs text-fg-muted">{e.ip}</span>}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </Section>
  );
}

/** Admin → Abuse monitor → one server: what it does, who owns it, and what staff can do about it. */
export function ServerAbuse({ detail, ipLists, canWrite }: { detail: ServerAbuseDetail; ipLists: IpLists[]; canWrite: boolean }) {
  const s = detail.server;
  const level = detail.risk.level as Level;
  return (
    <>
      <LiveRefresh active intervalMs={60_000} />
      <Link href="/admin/abuse" className="mb-3 inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg">
        <ArrowLeft className="size-3" /> Abuse monitor
      </Link>
      <PageHeader
        title={s.name ?? s.hostname ?? "Server"}
        badge={
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge variant={LEVEL_VARIANT[level] ?? "neutral"}>
              {level} · {detail.risk.score}
            </Badge>
            <Badge variant={STATUS_VARIANT[s.status] ?? "neutral"}>{s.deletedAt ? "Deleted" : (STATUS_LABEL[s.status] ?? s.status)}</Badge>
            {detail.risk.quarantinedAt && <Badge variant="danger">Quarantined</Badge>}
            {s.staffTest && <Badge variant="outline">Staff test</Badge>}
          </span>
        }
        description={s.hostname ? `${s.hostname} · ${s.region}` : s.region}
        actions={canWrite ? <Actions detail={detail} /> : undefined}
      />
      <Risk detail={detail} />
      <Customer detail={detail} />
      <ServerInfo detail={detail} ipLists={ipLists} />
      <Usage detail={detail} />
      <Connections detail={detail} />
      <Complaints detail={detail} canWrite={canWrite} />
      <Log detail={detail} />
    </>
  );
}
