"use client";

import * as React from "react";
import type { abuseComplaintList } from "@inrent/services/vps";
import { useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { CATEGORIES, CATEGORY_LABEL, ServerLink, dateToIstLocal, istLocalToDate, istTime, type Category } from "./abuse-shared";
import { complaintHolderAction, createComplaintAction, setComplaintStatusAction } from "./actions";

type Complaint = Awaited<ReturnType<typeof abuseComplaintList>>[number];
type Status = "OPEN" | "ACTIONED" | "DISMISSED";
const STATUS_BADGE: Record<Status, "amber" | "success" | "neutral"> = { OPEN: "amber", ACTIONED: "success", DISMISSED: "neutral" };
const STATUS_TEXT: Record<Status, string> = { OPEN: "Open", ACTIONED: "Actioned", DISMISSED: "Dismissed" };

export function Complaints({ open, all, canWrite }: { open: Complaint[]; all: Complaint[]; canWrite: boolean }) {
  const [show, setShow] = React.useState<"open" | "all">("open");
  const [change, setChange] = React.useState<{ c: Complaint; to: Status } | null>(null);
  const [creating, setCreating] = React.useState(false);
  const rows = show === "open" ? open : all;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={show === "open" ? "secondary" : "ghost"} onClick={() => setShow("open")}>
          Open ({open.length})
        </Button>
        <Button size="sm" variant={show === "all" ? "secondary" : "ghost"} onClick={() => setShow("all")}>
          All
        </Button>
        {canWrite ? (
          <Button size="sm" className="ml-auto" onClick={() => setCreating(true)}>
            New complaint
          </Button>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <EmptyState title="No complaints" description={show === "open" ? "Nothing is open." : "No complaint has been recorded."} />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Received</TH>
              <TH>Happened</TH>
              <TH>IP</TH>
              <TH>Server</TH>
              <TH>Reporter</TH>
              <TH>Category</TH>
              <TH>Description</TH>
              <TH>Status</TH>
              {canWrite ? <TH /> : null}
            </TR>
          </THead>
          <TBody>
            {rows.map((c) => (
              <TR key={c.id}>
                <TD className="whitespace-nowrap">{istTime(c.receivedAt)}</TD>
                <TD className="whitespace-nowrap">{c.occurredAt ? istTime(c.occurredAt) : "—"}</TD>
                <TD className="font-mono text-xs">{c.ip}</TD>
                <TD>
                  {c.instanceId ? <ServerLink id={c.instanceId} name={c.serverName} /> : <span className="text-fg-muted">Nobody</span>}
                  {c.organizationName ? <span className="block text-xs text-fg-muted">{c.organizationName}</span> : null}
                </TD>
                <TD>{c.reporter}</TD>
                <TD>{CATEGORY_LABEL[c.category as Category] ?? c.category}</TD>
                <TD className="max-w-80 text-sm">
                  {c.description}
                  {c.resolution ? <p className="mt-1 text-xs text-fg-muted">Resolution: {c.resolution}</p> : null}
                </TD>
                <TD>
                  <Badge variant={STATUS_BADGE[c.status as Status]}>{STATUS_TEXT[c.status as Status] ?? c.status}</Badge>
                </TD>
                {canWrite ? (
                  <TD>
                    <div className="flex justify-end gap-1.5">
                      {c.status === "OPEN" ? (
                        <>
                          <Button size="sm" variant="outline" onClick={() => setChange({ c, to: "ACTIONED" })}>
                            Actioned
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setChange({ c, to: "DISMISSED" })}>
                            Dismiss
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => setChange({ c, to: "OPEN" })}>
                          Reopen
                        </Button>
                      )}
                    </div>
                  </TD>
                ) : null}
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      {canWrite ? (
        <>
          <StatusDialog state={change} onClose={() => setChange(null)} />
          {creating ? <NewComplaintDialog onClose={() => setCreating(false)} /> : null}
        </>
      ) : null}
    </div>
  );
}

function StatusDialog({ state, onClose }: { state: { c: Complaint; to: Status } | null; onClose: () => void }) {
  const { pending, run } = useAction();
  const [note, setNote] = React.useState("");
  const [shown, setShown] = React.useState(state);
  if (state && state !== shown) {
    setShown(state);
    setNote("");
  }
  const to = shown?.to ?? "OPEN";
  const submit = async () => {
    if (!shown) return;
    const r = await run(() => setComplaintStatusAction(shown.c.id, to, note.trim(), shown.c.instanceId), {
      success: `Marked ${STATUS_TEXT[to].toLowerCase()}.`,
    });
    if (r !== undefined) onClose();
  };
  return (
    <Dialog open={!!state} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{to === "OPEN" ? "Reopen" : `Mark ${STATUS_TEXT[to].toLowerCase()}`}</DialogTitle>
          <DialogDescription>
            {shown ? `${shown.c.ip} · ${shown.c.reporter}` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="complaint-resolution">Resolution note</Label>
          <Textarea id="complaint-resolution" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={submit}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Holder = Awaited<ReturnType<typeof complaintHolderAction>> extends infer R ? (R extends { ok: true; data: infer D } ? D : never) : never;

function NewComplaintDialog({ onClose }: { onClose: () => void }) {
  const { pending, run } = useAction();
  const [ip, setIp] = React.useState("");
  const [occurred, setOccurred] = React.useState("");
  const [received, setReceived] = React.useState(() => dateToIstLocal(new Date()));
  const [reporter, setReporter] = React.useState("");
  const [category, setCategory] = React.useState<Category>("SPAM");
  const [description, setDescription] = React.useState("");
  const [evidence, setEvidence] = React.useState("");
  // The holder shown is for this exact address and moment; editing either asks again.
  const [holder, setHolder] = React.useState<{ key: string; value: Holder } | null>(null);
  const at = istLocalToDate(occurred) ?? istLocalToDate(received);
  const key = `${ip.trim()}@${at?.toISOString() ?? ""}`;
  const checked = holder?.key === key;

  const lookUp = async () => {
    if (!at) return;
    const r = await run(() => complaintHolderAction(ip.trim(), at.toISOString()), { refresh: false });
    if (r !== undefined) setHolder({ key, value: r });
  };
  const save = async () => {
    const receivedAt = istLocalToDate(received);
    if (!receivedAt) return;
    const r = await run(
      () =>
        createComplaintAction({
          ip: ip.trim(),
          receivedAt: receivedAt.toISOString(),
          occurredAt: istLocalToDate(occurred)?.toISOString() ?? null,
          reporter: reporter.trim(),
          category,
          description: description.trim(),
          evidence,
        }),
      { success: "Complaint saved." },
    );
    if (r !== undefined) onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>New complaint</DialogTitle>
          <DialogDescription>It is tied to whoever held the address when it happened. Times are India time.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="c-ip">IP address</Label>
              <Input id="c-ip" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.174.23.92" />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="c-category">Category</Label>
              <NativeSelect id="c-category" value={category} onChange={(e) => setCategory(e.target.value as Category)}>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {CATEGORY_LABEL[c]}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="c-occurred">When it happened</Label>
              <Input id="c-occurred" type="datetime-local" value={occurred} onChange={(e) => setOccurred(e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="c-received">Received</Label>
              <Input id="c-received" type="datetime-local" value={received} onChange={(e) => setReceived(e.target.value)} />
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="c-reporter">Reporter</Label>
            <Input id="c-reporter" value={reporter} onChange={(e) => setReporter(e.target.value)} placeholder="abuse@example.net" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="c-description">Description</Label>
            <Textarea id="c-description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="c-evidence">Evidence</Label>
            <Textarea id="c-evidence" rows={4} value={evidence} onChange={(e) => setEvidence(e.target.value)} className="font-mono text-xs" />
            <FieldHint>Paste the log lines or headers they sent.</FieldHint>
          </div>
          <div className="flex items-center gap-3 rounded-md border border-border p-3 text-sm">
            {checked ? (
              holder.value ? (
                <span>
                  Held by <ServerLink id={holder.value.instanceId} name={holder.value.serverName} /> of {holder.value.organizationName}
                </span>
              ) : (
                <span className="text-fg-muted">Nobody held this address then.</span>
              )
            ) : (
              <span className="text-fg-muted">Check who held the address before saving.</span>
            )}
            <Button size="sm" variant="outline" className="ml-auto" disabled={pending || !ip.trim() || !at} onClick={lookUp}>
              Check holder
            </Button>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending || !checked || !reporter.trim() || !description.trim()} onClick={save}>
            Save complaint
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
