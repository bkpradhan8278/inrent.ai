"use client";

import * as React from "react";
import { toast } from "sonner";
import type { blocklistOverview } from "@inrent/services/vps";
import { useAction } from "@/components/dashboard/client-kit";
import { EmptyState, TextLink } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { ServerLink, istTime } from "./abuse-shared";
import { checkBlocklistsNowAction, setBlocklistExtraIpsAction } from "./actions";

type Data = Awaited<ReturnType<typeof blocklistOverview>>;
type ListCell = Data["ips"][number]["lists"][number];

function cellBadge(l: ListCell): { text: string; variant: "success" | "danger" | "amber" | "neutral" } {
  if (l.status === "CLEAN") return { text: "Clean", variant: "success" };
  if (l.status === "LISTED") return { text: "Listed", variant: l.major ? "danger" : "amber" };
  if (l.status === null) return { text: "Not checked", variant: "neutral" };
  return { text: "Could not check", variant: "neutral" };
}

function cellTitle(l: ListCell): string {
  return [
    l.detail,
    l.checkedAt ? `Checked ${istTime(l.checkedAt)}` : "Not checked yet",
    l.listedSince ? `Listed since ${istTime(l.listedSince)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function BlocklistTable({
  data,
  columns,
  extraIps,
  canWrite,
}: {
  data: Data;
  /** BLOCKLISTS in order, passed from the server page (the services package stays out of the browser). */
  columns: { key: string; label: string }[];
  extraIps: string[];
  canWrite: boolean;
}) {
  const { pending, run } = useAction();
  const [extra, setExtra] = React.useState(extraIps.join(", "));
  const checkNow = async () => {
    const r = await run(() => checkBlocklistsNowAction());
    if (!r) return;
    if (r.ran) toast.success("Every address was checked.");
    else toast.info("A check is already running.");
  };
  const saveExtra = () =>
    run(
      () =>
        setBlocklistExtraIpsAction(
          extra
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      { success: "Extra addresses saved." },
    );
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-fg-muted">
          {data.lastRun
            ? `Last run ${istTime(data.lastRun.at)} · next ${istTime(data.lastRun.next)} · ${data.listed} listed · ${data.couldNotCheck} could not check`
            : "Not run yet."}
        </p>
        {canWrite ? (
          <Button size="sm" variant="secondary" disabled={pending} onClick={checkNow}>
            Check now
          </Button>
        ) : null}
      </div>
      {data.ips.length === 0 ? (
        <EmptyState title="No addresses" description="No IPv4 address is in a pool yet." />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Address</TH>
              <TH>Holder</TH>
              {columns.map((b) => (
                <TH key={b.key}>{b.label}</TH>
              ))}
              <TH />
            </TR>
          </THead>
          <TBody>
            {data.ips.map((ip) => (
              <TR key={ip.ip}>
                <TD className="font-mono text-xs">{ip.ip}</TD>
                <TD>
                  {ip.holder.kind === "server" ? (
                    <>
                      <ServerLink id={ip.holder.instanceId} name={ip.holder.instanceName} />
                      <span className="block text-xs text-fg-muted">{ip.holder.organizationName}</span>
                    </>
                  ) : ip.holder.kind === "free" ? (
                    <span className="text-fg-muted">Free in the pool</span>
                  ) : (
                    <span className="text-fg-muted">INRENT host / extra</span>
                  )}
                </TD>
                {columns.map((b) => {
                  const l = ip.lists.find((x) => x.key === b.key);
                  if (!l) return <TD key={b.key}>—</TD>;
                  const c = cellBadge(l);
                  return (
                    <TD key={b.key}>
                      <a href={l.link} target="_blank" rel="noreferrer" title={cellTitle(l)}>
                        <Badge variant={c.variant}>{c.text}</Badge>
                      </a>
                    </TD>
                  );
                })}
                <TD>
                  <TextLink href={ip.mxtoolbox}>MXToolbox</TextLink>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      <section className="max-w-2xl rounded-lg border border-border p-4">
        <Label htmlFor="blocklist-extra">Extra addresses to check</Label>
        {canWrite ? (
          <div className="mt-1.5 flex gap-2">
            <Input id="blocklist-extra" value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="203.174.23.96" />
            <Button variant="secondary" disabled={pending} onClick={saveExtra}>
              Save
            </Button>
          </div>
        ) : (
          <p className="mt-1.5 font-mono text-sm">{extraIps.join(", ") || "None"}</p>
        )}
        <FieldHint className="mt-1.5">Comma-separated, e.g. 203.174.23.96 (the host). Checked with the pool.</FieldHint>
      </section>
    </div>
  );
}
