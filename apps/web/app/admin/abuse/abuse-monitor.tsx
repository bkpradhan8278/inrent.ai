"use client";

import * as React from "react";
import { formatTrafficBytes } from "@inrent/core";
import type { abuseComplaintList, abuseEventLog, abuseOverview, abuseTopUsers, blocklistOverview } from "@inrent/services/vps";
import { useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { AbuseLog, type LogFilterValues } from "./abuse-log";
import { LevelDot, REASON_LABEL, ServerLink, formatPct, istTime, type Level } from "./abuse-shared";
import { addNoteAction, quarantineAction, releaseAction, setAutoQuarantineAction, suspendForAbuseAction } from "./actions";
import { BlocklistTable } from "./blocklist-table";
import { Complaints } from "./complaints";

export type AbuseTab = "servers" | "top" | "blocklists" | "complaints" | "log" | "settings";
type Overview = Awaited<ReturnType<typeof abuseOverview>>;
type ServerRow = Overview["servers"][number];
type Top = Awaited<ReturnType<typeof abuseTopUsers>>;

export function AbuseMonitor(props: {
  tab: AbuseTab;
  overview: Overview;
  top: Top;
  blocklists: Awaited<ReturnType<typeof blocklistOverview>>;
  blocklistColumns: { key: string; label: string }[];
  extraIps: string[];
  openComplaints: Awaited<ReturnType<typeof abuseComplaintList>>;
  allComplaints: Awaited<ReturnType<typeof abuseComplaintList>>;
  log: Awaited<ReturnType<typeof abuseEventLog>>;
  logFilter: LogFilterValues;
  canWrite: boolean;
}) {
  const { overview, canWrite } = props;
  const servers = overview.servers.map((s) => ({ id: s.id, name: s.name }));
  return (
    <Tabs defaultValue={props.tab}>
      <TabsList>
        <TabsTrigger value="servers">Servers</TabsTrigger>
        <TabsTrigger value="top">Top 10</TabsTrigger>
        <TabsTrigger value="blocklists">IP blocklists</TabsTrigger>
        <TabsTrigger value="complaints">Complaints</TabsTrigger>
        <TabsTrigger value="log">Log</TabsTrigger>
        <TabsTrigger value="settings">Settings</TabsTrigger>
      </TabsList>
      <TabsContent value="servers">
        <ServersTab servers={overview.servers} canWrite={canWrite} />
      </TabsContent>
      <TabsContent value="top">
        <TopTab top={props.top} />
      </TabsContent>
      <TabsContent value="blocklists">
        <BlocklistTable data={props.blocklists} columns={props.blocklistColumns} extraIps={props.extraIps} canWrite={canWrite} />
      </TabsContent>
      <TabsContent value="complaints">
        <Complaints open={props.openComplaints} all={props.allComplaints} canWrite={canWrite} />
      </TabsContent>
      <TabsContent value="log">
        <AbuseLog log={props.log} filter={props.logFilter} servers={servers} />
      </TabsContent>
      <TabsContent value="settings">
        <SettingsTab autoQuarantine={overview.autoQuarantine} canWrite={canWrite} />
      </TabsContent>
    </Tabs>
  );
}

// ---------------------------------------------------------------------------------------------
// Servers

type SortKey = "score" | "cpu" | "out";

function ServersTab({ servers, canWrite }: { servers: ServerRow[]; canWrite: boolean }) {
  const [level, setLevel] = React.useState<"" | Level>("");
  const [sort, setSort] = React.useState<SortKey>("score");
  const [dialog, setDialog] = React.useState<{ kind: ServerActionKind; server: ServerRow } | null>(null);
  const rows = React.useMemo(() => {
    const list = level ? servers.filter((s) => s.level === level) : [...servers];
    if (sort === "cpu") list.sort((a, b) => b.cpuAvg1h - a.cpuAvg1h);
    if (sort === "out") list.sort((a, b) => b.outBytes1h - a.outBytes1h);
    // "score" keeps the service's order: red first, then by score.
    return list;
  }, [servers, level, sort]);

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-1">
          <Label htmlFor="abuse-level">Level</Label>
          <NativeSelect id="abuse-level" value={level} onChange={(e) => setLevel(e.target.value as "" | Level)}>
            <option value="">All</option>
            <option value="RED">Red</option>
            <option value="YELLOW">Yellow</option>
            <option value="GREEN">Green</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="abuse-sort">Sort by</Label>
          <NativeSelect id="abuse-sort" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            <option value="score">Score</option>
            <option value="cpu">CPU</option>
            <option value="out">Outbound</option>
          </NativeSelect>
        </div>
        <p className="pb-2 text-sm text-fg-muted">
          {rows.length} server{rows.length === 1 ? "" : "s"} · figures for the last hour
        </p>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="No servers" description="No live server matches this filter." />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Level</TH>
              <TH>Reasons</TH>
              <TH>Server</TH>
              <TH>Customer</TH>
              <TH>IPs</TH>
              <TH>Status</TH>
              <TH className="text-right">CPU</TH>
              <TH className="text-right">Out / in</TH>
              <TH className="text-right" title="New outbound connections in the last hour">New conn.</TH>
              <TH className="text-right" title="Most destinations on scan ports in one minute">Scan ports</TH>
              <TH className="text-right">Month</TH>
              <TH>Quarantine</TH>
              {canWrite ? <TH /> : null}
            </TR>
          </THead>
          <TBody>
            {rows.map((s) => (
              <TR key={s.id}>
                <TD>
                  <span className="flex items-center gap-2 tabular-nums">
                    <LevelDot level={s.level} />
                    {s.score}
                  </span>
                </TD>
                <TD className="max-w-72">
                  <Reasons reasons={s.reasons} />
                </TD>
                <TD>
                  <ServerLink id={s.id} name={s.name} />
                  {s.staffTest ? (
                    <Badge variant="iris" className="ml-1.5">
                      Staff test
                    </Badge>
                  ) : null}
                </TD>
                <TD>{s.organization.name}</TD>
                <TD className="font-mono text-xs">{s.ips.join(", ") || "—"}</TD>
                <TD>
                  <span className="flex items-center gap-1.5">
                    <Badge variant={STATUS_VARIANT[s.status] ?? "neutral"}>
                      {STATUS_LABEL[s.status] ?? s.status}
                    </Badge>
                    <span className="text-xs text-fg-muted">{s.windows ? "Windows" : "Linux"}</span>
                  </span>
                </TD>
                <TD className="text-right tabular-nums">{formatPct(s.cpuAvg1h)}</TD>
                <TD className="text-right tabular-nums whitespace-nowrap">
                  {formatTrafficBytes(s.outBytes1h)} / {formatTrafficBytes(s.inBytes1h)}
                </TD>
                <TD className="text-right tabular-nums">{s.newConnections1h.toLocaleString("en-IN")}</TD>
                <TD className="text-right tabular-nums">{s.scanMax1h.toLocaleString("en-IN")}</TD>
                <TD className="text-right tabular-nums">{formatTrafficBytes(s.monthTransferBytes)}</TD>
                <TD>
                  {s.quarantinedAt ? (
                    <Badge variant="danger" title={`Since ${istTime(s.quarantinedAt)}${s.quarantineReason ? `: ${s.quarantineReason}` : ""}`}>
                      Quarantined
                    </Badge>
                  ) : (
                    <span className="text-fg-subtle">—</span>
                  )}
                  {s.quarantineReason ? <p className="mt-1 max-w-56 text-xs text-fg-muted">{s.quarantineReason}</p> : null}
                </TD>
                {canWrite ? (
                  <TD>
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {s.quarantinedAt ? (
                        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "release", server: s })}>
                          Release
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "quarantine", server: s })}>
                          Quarantine
                        </Button>
                      )}
                      {s.status !== "SUSPENDED" ? (
                        <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "suspend", server: s })}>
                          Suspend
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: "note", server: s })}>
                        Add note
                      </Button>
                    </div>
                  </TD>
                ) : null}
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      {canWrite ? <ServerActionDialog state={dialog} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function Reasons({ reasons }: { reasons: ServerRow["reasons"] }) {
  if (!reasons.length) return <span className="text-fg-subtle">—</span>;
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none flex-wrap gap-1">
        {reasons.map((r, i) =>
          r.code === "WATCH" ? (
            <span key={i} title={r.text} className="rounded border border-border px-1 text-[11px] text-fg-subtle">
              {REASON_LABEL.WATCH}
            </span>
          ) : (
            <Badge key={i} variant={r.level === "RED" ? "danger" : r.level === "YELLOW" ? "amber" : "neutral"} title={r.text}>
              {REASON_LABEL[r.code] ?? r.code}
            </Badge>
          ),
        )}
      </summary>
      <ul className="mt-1.5 grid gap-1 text-xs text-fg-muted">
        {reasons.map((r, i) => (
          <li key={i} className="flex gap-1.5">
            <LevelDot level={r.level} className="mt-1 size-2" />
            <span>{r.text}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

type ServerActionKind = "quarantine" | "release" | "suspend" | "note";

const ACTION_COPY: Record<ServerActionKind, { title: string; label: string; field: string; required: boolean; confirm: string; done: string }> = {
  quarantine: {
    title: "Quarantine",
    label: "Reason",
    field: "What did the server do?",
    required: true,
    confirm: "Quarantine",
    done: "Quarantined: new outbound connections are blocked.",
  },
  release: { title: "Release", label: "Note (optional)", field: "", required: false, confirm: "Release", done: "Released." },
  suspend: {
    title: "Suspend for abuse",
    label: "Reason",
    field: "Shown to the customer.",
    required: true,
    confirm: "Suspend",
    done: "Suspended.",
  },
  note: { title: "Add note", label: "Note", field: "Saved in the abuse log.", required: true, confirm: "Save note", done: "Note saved." },
};

function ServerActionDialog({ state, onClose }: { state: { kind: ServerActionKind; server: ServerRow } | null; onClose: () => void }) {
  const { pending, run } = useAction();
  const [text, setText] = React.useState("");
  const [shown, setShown] = React.useState(state);
  // Keep the last server on screen while the dialog closes; start empty for each new one.
  if (state && state !== shown) {
    setShown(state);
    setText("");
  }
  const kind = shown?.kind ?? "note";
  const copy = ACTION_COPY[kind];
  const submit = async () => {
    if (!shown) return;
    const id = shown.server.id;
    const msg = text.trim();
    const fn =
      kind === "quarantine"
        ? () => quarantineAction(id, msg)
        : kind === "release"
          ? () => releaseAction(id, msg)
          : kind === "suspend"
            ? () => suspendForAbuseAction(id, msg)
            : () => addNoteAction({ instanceId: id, message: msg });
    const r = await run(fn, { success: copy.done });
    if (r !== undefined) onClose();
  };
  return (
    <Dialog open={!!state} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {copy.title}: {shown?.server.name}
          </DialogTitle>
          <DialogDescription>
            {kind === "quarantine"
              ? "New outbound connections are blocked at once. Inbound access keeps working so the customer can log in."
              : kind === "release"
                ? "Outbound connections work again."
                : kind === "suspend"
                  ? "The server is powered off and kept; no refund."
                  : `${shown?.server.organization.name ?? ""}`}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="abuse-action-text">{copy.label}</Label>
          <Textarea id="abuse-action-text" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
          {copy.field ? <FieldHint>{copy.field}</FieldHint> : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={kind === "suspend" ? "danger" : "primary"}
            disabled={pending || (copy.required && !text.trim())}
            onClick={submit}
          >
            {copy.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Top 10

const TOP_LISTS: { key: keyof Top; title: string; unit: "bytes" | "pct" | "count"; note?: boolean }[] = [
  { key: "outbound24h", title: "Outbound 24 h", unit: "bytes", note: true },
  { key: "inbound24h", title: "Inbound 24 h", unit: "bytes", note: true },
  { key: "cpu24h", title: "CPU average 24 h", unit: "pct" },
  { key: "connections24h", title: "New connections 24 h", unit: "count" },
  { key: "transferMonth", title: "Transfer this month", unit: "bytes", note: true },
  { key: "activeNow", title: "Active now (CPU)", unit: "pct" },
];

function TopTab({ top }: { top: Top }) {
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {TOP_LISTS.map((l) => {
        const rows = top[l.key];
        return (
          <section key={l.key} className="rounded-lg border border-border p-4">
            <h3 className="mb-2 text-sm font-medium">{l.title}</h3>
            {rows.length === 0 ? (
              <p className="text-sm text-fg-subtle">Nothing yet.</p>
            ) : (
              <ol className="grid gap-1.5 text-sm">
                {rows.map((r, i) => (
                  <li key={r.instanceId} className="flex items-baseline gap-2">
                    <span className="w-5 text-right text-xs text-fg-subtle tabular-nums">{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate">
                      <ServerLink id={r.instanceId} name={r.name} />
                      <span className="text-xs text-fg-muted"> · {r.organizationName}</span>
                    </span>
                    <span className="tabular-nums">
                      {l.unit === "bytes" ? formatTrafficBytes(r.value) : l.unit === "pct" ? formatPct(r.value) : r.value.toLocaleString("en-IN")}
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {l.note ? <p className="mt-3 text-xs text-fg-subtle">From the 30-second usage samples; approximate.</p> : null}
          </section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Settings

function SettingsTab({ autoQuarantine, canWrite }: { autoQuarantine: boolean; canWrite: boolean }) {
  const { pending, run } = useAction();
  return (
    <section className="max-w-2xl rounded-lg border border-border p-4">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-sm font-medium">Automatic quarantine</h3>
        {canWrite ? (
          <Switch
            checked={autoQuarantine}
            disabled={pending}
            aria-label="Automatic quarantine"
            onCheckedChange={(on) =>
              run(() => setAutoQuarantineAction(on), { success: on ? "Automatic quarantine is on." : "Automatic quarantine is off." })
            }
          />
        ) : (
          <Badge variant={autoQuarantine ? "success" : "neutral"}>{autoQuarantine ? "On" : "Off"}</Badge>
        )}
      </div>
      <p className="mt-2 text-sm text-fg-muted">
        A server that scans other servers, connects to thousands of addresses a minute or floods the network has new
        outbound connections blocked at once. Inbound access keeps working so the customer can log in. Staff release it
        here.
      </p>
    </section>
  );
}
