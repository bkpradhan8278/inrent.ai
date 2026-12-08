"use client";

import { AlertTriangle, Loader2, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { formatLifecycleDate } from "@inrent/core";
import type { SerializedInstance } from "@inrent/services/vps";
import type { PaymentOptions } from "@/components/billing/checkout";
import { PayShortfall, useTopUp, type FundsCheck } from "@/components/billing/pay-shortfall";
import { ConfirmDialog, PlainCode, useAction } from "@/components/dashboard/client-kit";
import { Section } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { formatCents, manualIpCommand } from "@/components/vps/format";
import { IpStepper } from "@/components/vps/ip-stepper";
import { savePendingPurchase, takePendingPurchase } from "@/lib/pending-purchase";
import { addIpsAction, previewIpsAction, removeIpAction } from "../actions";

type Ip = SerializedInstance["ips"][number];
type Quote = Extract<Awaited<ReturnType<typeof previewIpsAction>>, { ok: true }>["data"];

/** One purchase: the request id makes a double click, a retry or a slow payment buy only once. */
interface Purchase {
  count: number;
  requestId: string;
  agreedCents: number;
}

function problemOf(q: Quote): string | null {
  if (q.unitCents === null) return "Extra IP addresses are not on sale right now.";
  if (q.maxCount > 0) return null;
  return q.freeIps === 0 ? "No extra addresses are free in this region right now." : "This server already has the most addresses a server can have.";
}

/** Every public address of a server, with buying and removing extra ones. */
export function IpPanel({
  server: s,
  canWrite,
  busy,
  payment,
  returned = null,
  onChanged,
}: {
  server: SerializedInstance;
  canWrite: boolean;
  busy: boolean;
  payment: PaymentOptions;
  /** Back from a redirect checkout: "success" or "cancelled". */
  returned?: string | null;
  onChanged: () => void;
}) {
  const { pending, run } = useAction();
  const topUp = useTopUp(payment);
  // The open "Add" form; null while closed.
  const [form, setForm] = React.useState<{ count: number; requestId: string } | null>(null);
  const [quote, setQuote] = React.useState<{ count: number; data?: Quote; error?: string } | null>(null);
  const [tick, setTick] = React.useState(0);
  const [removing, setRemoving] = React.useState<Ip | null>(null);
  const count = form?.count ?? 0;
  const usable = ["RUNNING", "STOPPED"].includes(s.status);
  // Removing an address makes the renewal cheaper, so it also works while suspended for billing.
  const removable = usable || (s.status === "SUSPENDED" && s.suspendedReason === "billing");

  React.useEffect(() => {
    if (!count) return;
    let live = true;
    const t = setTimeout(async () => {
      const r = await previewIpsAction(s.id, count);
      if (live) setQuote(r.ok ? { count, data: r.data } : { count, error: r.error });
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [s.id, count, tick]);
  const current = quote?.count === count ? quote : null;
  const q = current?.data ?? null;
  const problem = current?.error ?? (q ? problemOf(q) : null);

  async function buy(p: Purchase) {
    const r = await run(() => addIpsAction(s.id, { count: p.count, requestId: p.requestId, maxChargeCents: p.agreedCents }), {
      success: p.count === 1 ? "IP address added" : `${p.count} IP addresses added`,
    });
    setQuote(null);
    // Refused: the wallet or the free addresses may have changed, so price it again.
    if (!r) return setTick((n) => n + 1);
    setForm(null);
    onChanged();
  }

  const continueWith = (p: Purchase) => ({
    check: async (): Promise<FundsCheck> => {
      const r = await previewIpsAction(s.id, p.count);
      if (!r.ok) return null;
      if (r.data.unitCents === null || r.data.dueNowCents > p.agreedCents || r.data.maxCount < p.count)
        return { stop: "The price or the free addresses changed while you were paying. Your payment stays in your wallet." };
      return { shortfallCents: r.data.shortfallCents };
    },
    onFunded: () => buy(p),
  });

  function submit() {
    if (!form || !q || problem || topUp.busy) return;
    const p: Purchase = { ...form, agreedCents: q.dueNowCents };
    if (q.shortfallCents === 0) return void buy(p);
    void topUp.pay(q.shortfallCents, continueWith(p), {
      returnTo: `/dashboard/vps/${s.id}`,
      beforeRedirect: () => savePendingPurchase(`ips:${s.id}`, p),
    });
  }

  // Back from a redirect checkout: carry on with the purchase it was for.
  React.useEffect(() => {
    if (!returned) return;
    const t = setTimeout(() => {
      window.history.replaceState(null, "", window.location.pathname);
      const p = takePendingPurchase<Purchase>(`ips:${s.id}`);
      if (!p) return;
      setForm({ count: p.count, requestId: p.requestId });
      if (returned === "success") void topUp.waitForCredit(continueWith(p));
    }, 0);
    return () => clearTimeout(t);
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Section
      title="IP addresses"
      description="The public IPv4 addresses of this server. One is included in the server price."
      actions={
        canWrite && !form ? (
          <Button size="sm" variant="secondary" disabled={busy || pending || !usable} onClick={() => setForm({ count: 1, requestId: crypto.randomUUID() })}>
            <Plus /> Add IP addresses
          </Button>
        ) : null
      }
    >
      {s.ips.length === 0 ? (
        <p className="text-sm text-fg-muted">The address appears once the server is created.</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border" data-testid="ip-list">
          {s.ips.map((ip) => (
            <li key={ip.id} className="grid min-w-0 gap-2 px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {/* At least 10rem wide, so on a phone the labels wrap under the address. */}
                <span className="inline-flex min-w-[10rem] flex-1 items-center gap-1 font-mono text-[13.5px] text-fg">
                  {ip.address} <CopyButton value={ip.address} label={`Copy ${ip.address}`} />
                </span>
                <Badge variant={ip.primary ? "success" : "outline"}>{ip.primary ? "Primary" : "Extra"}</Badge>
                {ip.primary ? (
                  <span className="text-[12px] text-fg-subtle">Included</span>
                ) : (
                  <>
                    {ip.configured ? (
                      <Badge variant="success">Ready</Badge>
                    ) : (
                      <Badge variant="amber">{ip.note ? "Set up by hand" : s.status === "RUNNING" ? "Setting up…" : "Set up at next start"}</Badge>
                    )}
                    <span className="text-[12px] text-fg-subtle">{formatCents(ip.priceMonthlyCents)}/mo</span>
                    {canWrite ? (
                      <Button size="icon-sm" variant="ghost" aria-label={`Remove ${ip.address}`} disabled={busy || pending || topUp.busy || !removable} onClick={() => setRemoving(ip)}>
                        <Trash2 />
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
              {!ip.primary && !ip.configured && ip.note ? (
                <div className="grid min-w-0 gap-2 text-[12.5px] text-fg-muted">
                  <p>
                    {ip.note} To add it yourself, use address {ip.address} with prefix /32 (mask 255.255.255.255) and no gateway, next to the primary address.{" "}
                    {s.image.os === "windows" ? "In PowerShell as Administrator:" : "On Linux, as root (lasts until a restart; add it to your network settings to keep it):"}
                  </p>
                  <PlainCode code={manualIpCommand(ip.address, s.image.os)} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {form ? (
        <div className="mt-4 grid gap-3 rounded-lg border border-border bg-surface-2 p-4" data-testid="add-ips">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[13.5px] font-medium text-fg">Extra IPv4 addresses</span>
            <IpStepper
              label="Extra IPv4 addresses to add"
              min={1}
              // The last known limit while a new price loads; the server checks it again.
              max={quote?.data?.maxCount ?? count}
              value={count}
              disabled={pending || topUp.status !== "idle"}
              onChange={(n) => setForm({ ...form, count: n })}
            />
            {q?.unitCents ? <span className="text-[13px] text-fg-muted">+{formatCents(q.unitCents)}/month each</span> : null}
          </div>
          {problem ? (
            <p className="flex items-start gap-2 text-[12.5px] text-amber" role="alert">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {problem}
            </p>
          ) : q ? (
            <dl className="grid gap-1.5 text-[13px]">
              <div className="flex justify-between gap-3">
                <dt className="font-medium text-fg">Due now</dt>
                <dd className="font-medium tabular-nums text-fg">{formatCents(q.dueNowCents)}</dd>
              </div>
              {q.renewal ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-fg-subtle">Next renewal, server and addresses</dt>
                  <dd className="text-right tabular-nums text-fg">
                    {formatCents(q.renewal.amountCents)} on {formatLifecycleDate(q.renewal.at)}
                  </dd>
                </div>
              ) : null}
            </dl>
          ) : (
            <p className="flex items-center gap-2 text-[12.5px] text-fg-subtle">
              <Loader2 className="size-3.5 animate-spin" /> Pricing…
            </p>
          )}
          <p className="text-[12px] text-fg-subtle">
            You pay a full month for each address now. After that it renews together with the server, and the first renewal charges only the days not paid yet. No
            discounts, and no refund when you remove one.
          </p>
          <div className="flex flex-wrap items-start justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={pending || topUp.busy}
              onClick={() => {
                setForm(null);
                setQuote(null);
                topUp.reset();
              }}
            >
              Cancel
            </Button>
            {!pending && ((q && q.shortfallCents > 0 && !problem) || topUp.status !== "idle") ? (
              <div className="w-full sm:w-80">
                <PayShortfall topUp={topUp} payment={payment} shortfallCents={q?.shortfallCents ?? 0} verb="add IPs" disabled={busy} onPay={submit} />
              </div>
            ) : (
              <Button size="sm" disabled={pending || busy || !q || Boolean(problem) || count > q.maxCount} onClick={submit}>
                {pending ? "Adding…" : `Add ${count} IP address${count === 1 ? "" : "es"}`}
              </Button>
            )}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing?.address ?? ""}?`}
        description="The address stops working on this server and can go to another customer, so you may not get it back. There is no refund for the rest of its paid month. Change DNS records that point to it first."
        confirmLabel="Remove address"
        pending={pending}
        onConfirm={async () => {
          if (!removing) return;
          const ok = await run(() => removeIpAction(s.id, removing.id), { success: `${removing.address} removed` });
          if (ok === undefined) return;
          setRemoving(null);
          onChanged();
        }}
      />
    </Section>
  );
}
