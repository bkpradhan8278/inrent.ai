"use client";

import { ChevronDown, ListChecks, Plus, RefreshCw, Send, Trash2, Webhook } from "lucide-react";
import * as React from "react";
import { ConfirmDialog, SecretDialog, useAction } from "@/components/dashboard/client-kit";
import { EmptyState, StatusPill } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatMs } from "@/lib/format";
import { TimeAgo } from "@/components/ui/time-ago";
import { cn } from "@/lib/utils";
import { createWebhookAction, deleteWebhookAction, rotateWebhookSecretAction, testWebhookAction, updateWebhookAction } from "../actions";

interface Hook {
  id: string;
  url: string;
  description: string;
  events: string[];
  enabled: boolean;
  secretHint: string;
  failureCount: number;
  disabledReason: string | null;
  createdAt: string;
}

interface Delivery {
  id: string;
  webhookId: string;
  eventType: string;
  status: string;
  attempts: number;
  responseStatus: number | null;
  durationMs: number | null;
  lastError: string | null;
  createdAt: string;
}

interface EventGroup {
  label: string;
  events: Array<{ type: string; description: string }>;
}

/** The event catalog as checkboxes, one fieldset per group, with a toggle for the whole group. */
function EventPicker({ groups, value, onChange }: { groups: EventGroup[]; value: string[]; onChange: (events: string[]) => void }) {
  return (
    <div className="grid gap-4">
      {groups.map((g) => {
        const types = g.events.map((e) => e.type);
        const all = types.every((t) => value.includes(t));
        return (
          <fieldset key={g.label} className="grid gap-1.5">
            {/* The legend must be the fieldset's first child to name the group for screen readers. */}
            <legend className="sr-only">{g.label}</legend>
            <div className="flex items-center justify-between gap-2">
              <span aria-hidden="true" className="text-[12px] font-medium uppercase tracking-[0.08em] text-fg-subtle">{g.label}</span>
              <button type="button" aria-label={`${all ? "Clear" : "Select all"} ${g.label} events`} className="rounded text-[12px] text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" onClick={() => onChange(all ? value.filter((t) => !types.includes(t)) : [...new Set([...value, ...types])])}>
                {all ? "Clear" : "Select all"}
              </button>
            </div>
            {g.events.map((ev) => (
              <label key={ev.type} className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-accent" checked={value.includes(ev.type)} onChange={(e) => onChange(e.target.checked ? [...value, ev.type] : value.filter((x) => x !== ev.type))} />
                <span className="min-w-0">
                  <span className="font-mono text-fg">{ev.type}</span> <span className="text-fg-subtle">— {ev.description}</span>
                </span>
              </label>
            ))}
          </fieldset>
        );
      })}
    </div>
  );
}

export function WebhooksManager({ canWrite, groups, hooks, deliveries }: { canWrite: boolean; groups: EventGroup[]; hooks: Hook[]; deliveries: Delivery[] }) {
  const { pending, run } = useAction();
  const [creating, setCreating] = React.useState(false);
  const [editing, setEditing] = React.useState<{ hook: Hook; events: string[] } | null>(null);
  const [form, setForm] = React.useState({ url: "", description: "", events: ["request.failed", "credit.low", "payment.success"] as string[] });
  const [secret, setSecret] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState<Hook | null>(null);
  const [rotating, setRotating] = React.useState<Hook | null>(null);
  const [open, setOpen] = React.useState<string | null>(null);

  return (
    <>
      <div className="mb-4 flex justify-end">
        {canWrite ? (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus /> Add endpoint
          </Button>
        ) : null}
      </div>
      {hooks.length === 0 ? (
        <EmptyState icon={Webhook} title="No webhook endpoints" description="Add an HTTPS endpoint to get notified about failed requests, low balance, payments, provider incidents and changes to your servers and backups." />
      ) : (
        <ul className="grid gap-3">
          {hooks.map((h) => {
            const recent = deliveries.filter((d) => d.webhookId === h.id);
            const isOpen = open === h.id;
            return (
              <li key={h.id} className="panel overflow-hidden rounded-xl">
                <div className="flex flex-wrap items-start gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 truncate font-mono text-[13px] text-fg">{h.url}</span>
                      {!h.enabled ? <Badge variant={h.disabledReason ? "danger" : "neutral"}>{h.disabledReason ? "Auto-disabled" : "Disabled"}</Badge> : null}
                      {h.failureCount > 0 && h.enabled ? <Badge variant="amber">{h.failureCount} recent failures</Badge> : null}
                    </div>
                    {h.description ? <p className="mt-1 text-[12.5px] text-fg-muted">{h.description}</p> : null}
                    <div className="mt-2 flex flex-wrap gap-1">
                      {h.events.map((e) => (
                        <Badge key={e} variant="outline" className="font-mono">
                          {e}
                        </Badge>
                      ))}
                    </div>
                    {h.disabledReason ? <p className="mt-2 text-[12px] text-danger">{h.disabledReason}</p> : null}
                  </div>
                  {canWrite ? <Switch aria-label={h.enabled ? "Disable endpoint" : "Enable endpoint"} checked={h.enabled} disabled={pending} onCheckedChange={(v) => run(() => updateWebhookAction(h.id, { enabled: v }), { success: v ? "Endpoint enabled" : "Endpoint disabled" })} /> : null}
                </div>
                <div className="flex flex-wrap items-center gap-1 border-t border-border px-2 py-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setOpen(isOpen ? null : h.id)} aria-expanded={isOpen}>
                    <ChevronDown className={cn("transition-transform", isOpen && "rotate-180")} /> Deliveries ({recent.length})
                  </Button>
                  {canWrite ? (
                    <>
                      <Button size="sm" variant="ghost" disabled={pending || !h.enabled} onClick={() => run(() => testWebhookAction(h.id), { success: "Test event queued" })}>
                        <Send /> Send test
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ hook: h, events: h.events })}>
                        <ListChecks /> Edit events
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setRotating(h)}>
                        <RefreshCw /> Rotate secret
                      </Button>
                      <Button size="sm" variant="ghost" className="ml-auto text-fg-subtle" onClick={() => setDeleting(h)}>
                        <Trash2 /> Delete
                      </Button>
                    </>
                  ) : null}
                  <span className="px-2 font-mono text-[11px] text-fg-subtle">secret {h.secretHint}</span>
                </div>
                {isOpen ? (
                  <div className="border-t border-border bg-bg-elevated">
                    {recent.length ? (
                      <ul className="divide-y divide-border">
                        {recent.slice(0, 20).map((d) => (
                          <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[12.5px]">
                            <StatusPill status={d.status} />
                            <span className="font-mono text-fg">{d.eventType}</span>
                            <span className="text-fg-subtle">{d.responseStatus ? `HTTP ${d.responseStatus}` : "no response"}</span>
                            <span className="text-fg-subtle">{formatMs(d.durationMs)}</span>
                            <span className="text-fg-subtle">attempt {d.attempts}</span>
                            {d.lastError ? <span className="max-w-full truncate text-danger">{d.lastError}</span> : null}
                            <span className="ml-auto text-fg-subtle"><TimeAgo date={d.createdAt} /></span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="px-4 py-4 text-[13px] text-fg-subtle">No deliveries yet. Send a test event to check your endpoint.</p>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Add webhook endpoint</DialogTitle>
            <DialogDescription>Public HTTPS URLs only. Private and internal network addresses are rejected.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              const data = await run(() => createWebhookAction(form));
              if (data) {
                setCreating(false);
                setSecret(data.secret);
                setForm({ url: "", description: "", events: ["request.failed", "credit.low", "payment.success"] });
              }
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="wh-url">Endpoint URL</Label>
              <Input id="wh-url" type="url" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/webhooks/inrent" required autoFocus />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="wh-desc">Description</Label>
              <Input id="wh-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} maxLength={200} placeholder="Optional" />
            </div>
            <div className="grid gap-2">
              <div className="text-[13px] font-medium text-fg">Events</div>
              <EventPicker groups={groups} value={form.events} onChange={(events) => setForm({ ...form, events })} />
              <FieldHint>request.completed fires on every successful request — use it only if you need per-request callbacks.</FieldHint>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={pending || form.events.length === 0}>
                Add endpoint
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editing)} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Edit events</DialogTitle>
            <DialogDescription className="break-all">{editing?.hook.url}</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!editing) return;
              // The action returns no data: map success to true so a failure keeps the dialog open.
              const saved = await run(async () => {
                const r = await updateWebhookAction(editing.hook.id, { events: editing.events });
                return r.ok ? { ok: true as const, data: true } : r;
              }, { success: "Events updated" });
              if (saved) setEditing(null);
            }}
          >
            {editing ? <EventPicker groups={groups} value={editing.events} onChange={(events) => setEditing({ ...editing, events })} /> : null}
            <DialogFooter>
              <Button type="submit" disabled={pending || !editing?.events.length}>
                Save events
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <SecretDialog open={Boolean(secret)} onOpenChange={(o) => !o && setSecret(null)} title="Signing secret" description="Use this secret to verify the Inrent-Signature header on each delivery." secret={secret} hashedOnly={false} />

      <ConfirmDialog
        open={Boolean(rotating)}
        onOpenChange={(o) => !o && setRotating(null)}
        title="Rotate signing secret?"
        description="Deliveries are signed with the new secret immediately. Update your endpoint's verification secret right away."
        confirmLabel="Rotate"
        pending={pending}
        onConfirm={async () => {
          const data = await run(() => rotateWebhookSecretAction(rotating!.id));
          setRotating(null);
          if (data) setSecret(data.secret);
        }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(o) => !o && setDeleting(null)}
        title="Delete this endpoint?"
        description={<span className="break-all">{deleting?.url}</span>}
        confirmLabel="Delete endpoint"
        pending={pending}
        onConfirm={async () => {
          await run(() => deleteWebhookAction(deleting!.id), { success: "Endpoint deleted" });
          setDeleting(null);
        }}
      />
    </>
  );
}
