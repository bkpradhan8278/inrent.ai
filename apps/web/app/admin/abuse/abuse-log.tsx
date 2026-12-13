"use client";

import type { abuseEventLog } from "@inrent/services/vps";
import { EmptyState } from "@/components/dashboard/ui";
import { Button } from "@/components/ui/button";
import { Input, Label, NativeSelect } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { hrefFor } from "@/lib/hosts";
import { EVENT_KINDS, KIND_LABEL, LevelDot, ServerLink, istTime, type EventKind, type Level } from "./abuse-shared";

export interface LogFilterValues {
  kind: EventKind | null;
  level: Level | null;
  instanceId: string | null;
  ip: string | null;
  /** datetime-local values, India time. */
  from: string;
  to: string;
  paged: boolean;
}

/** The abuse log, newest first. Filters are a plain GET form, so a filtered view is a shareable URL. */
export function AbuseLog({
  log,
  filter,
  servers,
}: {
  log: Awaited<ReturnType<typeof abuseEventLog>>;
  filter: LogFilterValues;
  servers: { id: string; name: string }[];
}) {
  const params = new URLSearchParams({ tab: "log" });
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.level) params.set("level", filter.level);
  if (filter.instanceId) params.set("server", filter.instanceId);
  if (filter.ip) params.set("ip", filter.ip);
  if (filter.from) params.set("from", filter.from);
  if (filter.to) params.set("to", filter.to);
  const newest = `/admin/abuse?${params.toString()}`;
  if (log.nextBefore) params.set("before", log.nextBefore);
  return (
    <div className="grid gap-3">
      <form method="get" action={hrefFor("/admin/abuse")} className="flex flex-wrap items-end gap-3">
        <input type="hidden" name="tab" value="log" />
        <div className="grid gap-1">
          <Label htmlFor="log-kind">Kind</Label>
          <NativeSelect id="log-kind" name="kind" defaultValue={filter.kind ?? ""}>
            <option value="">All</option>
            {EVENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="log-level">Level</Label>
          <NativeSelect id="log-level" name="level" defaultValue={filter.level ?? ""}>
            <option value="">All</option>
            <option value="RED">Red</option>
            <option value="YELLOW">Yellow</option>
            <option value="GREEN">Green</option>
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="log-server">Server</Label>
          <NativeSelect id="log-server" name="server" defaultValue={filter.instanceId ?? ""}>
            <option value="">All</option>
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="log-ip">IP</Label>
          <Input id="log-ip" name="ip" defaultValue={filter.ip ?? ""} placeholder="203.0.113.10" className="w-40" />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="log-from">From (IST)</Label>
          <Input id="log-from" name="from" type="datetime-local" defaultValue={filter.from} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="log-to">To (IST)</Label>
          <Input id="log-to" name="to" type="datetime-local" defaultValue={filter.to} />
        </div>
        <Button type="submit" variant="secondary">
          Filter
        </Button>
        <Link href="/admin/abuse?tab=log" className="pb-2 text-sm text-fg-muted hover:text-fg">
          Clear
        </Link>
      </form>
      {log.events.length === 0 ? (
        <EmptyState title="Nothing in the log" description="No event matches these filters." />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Time</TH>
              <TH>Level</TH>
              <TH>Kind</TH>
              <TH>Server</TH>
              <TH>IP</TH>
              <TH>Message</TH>
            </TR>
          </THead>
          <TBody>
            {log.events.map((e) => (
              <TR key={e.id}>
                <TD className="whitespace-nowrap">{istTime(e.at)}</TD>
                <TD>
                  <LevelDot level={e.level} />
                </TD>
                <TD className="whitespace-nowrap">{KIND_LABEL[e.kind as EventKind] ?? e.kind}</TD>
                <TD>{e.instanceId ? <ServerLink id={e.instanceId} name={e.serverName} /> : "—"}</TD>
                <TD className="font-mono text-xs">{e.ip ?? "—"}</TD>
                <TD className="text-sm">{e.message}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      <div className="flex gap-3">
        {filter.paged ? (
          <Button asChild variant="outline" size="sm">
            <Link href={newest}>Newest</Link>
          </Button>
        ) : null}
        {log.nextBefore ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`/admin/abuse?${params.toString()}`}>Older</Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
