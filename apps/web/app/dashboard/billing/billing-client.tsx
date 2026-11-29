"use client";

import { CreditCard, Loader2 } from "lucide-react";
import { computeGst, formatGstRate, GST_STATES, gstStateName, validateGstin } from "@inrent/core";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { useAction } from "@/components/dashboard/client-kit";
import { Button } from "@/components/ui/button";
import { FieldError, FieldHint, Input, Label, NativeSelect } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { startCheckoutAction, updateBillingProfileAction, updateSpendControlsAction } from "../actions";
import { navigate } from "@/lib/navigate";

type Provider = "STRIPE" | "RAZORPAY";

/** GST for the checkout screen; mirrors services/gst.ts creditTaxContext. */
export type TaxContext = { enabled: false } | { enabled: true; rateBp: number; sellerStateCode: string; buyerStateCode: string | null };

const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

declare global {
  interface Window {
    Razorpay?: new (opts: Record<string, unknown>) => { open: () => void };
  }
}

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load Razorpay checkout."));
    document.head.appendChild(s);
  });
}

export function BuyCredits({ presets, providers, tax = { enabled: false } }: { presets: number[]; providers: Provider[]; tax?: TaxContext }) {
  const [amount, setAmount] = React.useState<number>(presets[1] ?? 1000);
  const [custom, setCustom] = React.useState("");
  const [provider, setProvider] = React.useState<Provider>(providers.includes("RAZORPAY") ? "RAZORPAY" : (providers[0] ?? "RAZORPAY"));
  const [busy, setBusy] = React.useState(false);
  const router = useRouter();
  const value = custom ? Number(custom) : amount;
  const valid = Number.isFinite(value) && value >= 100 && value <= 500000 && Math.round(value * 100) === value * 100;
  const creditsPaise = valid ? Math.round(value * 100) : 0;
  const gst = valid && tax.enabled ? computeGst({ taxablePaise: creditsPaise, rateBp: tax.rateBp, sellerStateCode: tax.sellerStateCode, buyerStateCode: tax.buyerStateCode }) : null;
  const totalPaise = gst ? gst.totalPaise : creditsPaise;

  if (!providers.length) {
    return (
      <div className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
        <div className="font-medium text-fg">Online payments aren&apos;t switched on yet.</div>
        <p className="mt-1">You can&apos;t add credits from this page right now, and nothing can be charged. Contact support if you need credits added.</p>
      </div>
    );
  }

  const checkout = async () => {
    setBusy(true);
    try {
      const r = await startCheckoutAction(value, provider, totalPaise);
      if (!r.ok) {
        toast.error(r.error);
        // The tax settings or billing state may have changed: show the current total.
        router.refresh();
        return;
      }
      if (r.data.kind === "redirect") {
        window.location.assign(r.data.url);
        return;
      }
      await loadRazorpay();
      const rz = new window.Razorpay!({
        ...r.data.clientParams,
        theme: { color: "#5cebc0" },
        handler: () => {
          navigate(router, "/dashboard/billing?payment=success");
          router.refresh();
        },
        modal: { ondismiss: () => toast("Checkout closed — you were not charged.") },
      });
      rz.open();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Checkout failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5">
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {presets.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => {
              setAmount(p);
              setCustom("");
            }}
            aria-pressed={!custom && amount === p}
            className={cn("h-11 rounded-lg border font-mono text-sm transition-colors", !custom && amount === p ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface text-fg hover:border-border-strong")}
          >
            ₹{p.toLocaleString("en-IN")}
          </button>
        ))}
        <Input aria-label="Custom amount in rupees" inputMode="decimal" placeholder="Custom" value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^\d.]/g, ""))} className={cn("h-11 text-center font-mono", custom && "border-accent")} />
      </div>
      {providers.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="text-fg-subtle">Pay with</span>
          {providers.map((p) => (
            <button key={p} type="button" onClick={() => setProvider(p)} aria-pressed={provider === p} className={cn("rounded-md border px-3 py-1.5", provider === p ? "border-accent text-fg" : "border-border text-fg-muted")}>
              {p === "STRIPE" ? "International card (Stripe)" : "UPI, cards, netbanking (Razorpay)"}
            </button>
          ))}
        </div>
      ) : null}
      {gst && tax.enabled ? (
        <div className="rounded-lg border border-border bg-surface p-4 text-[13px]">
          <dl className="grid gap-1.5" aria-label="Amount to pay">
            <div className="flex justify-between gap-4">
              <dt className="text-fg-muted">Credits</dt>
              <dd className="font-mono tabular-nums text-fg">{inr(gst.taxablePaise)}</dd>
            </div>
            {gst.supply === "intra" ? (
              <>
                <div className="flex justify-between gap-4">
                  <dt className="text-fg-muted">CGST {formatGstRate(gst.rateBp / 2)}%</dt>
                  <dd className="font-mono tabular-nums text-fg">{inr(gst.cgstPaise)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-fg-muted">SGST {formatGstRate(gst.rateBp / 2)}%</dt>
                  <dd className="font-mono tabular-nums text-fg">{inr(gst.sgstPaise)}</dd>
                </div>
              </>
            ) : (
              <div className="flex justify-between gap-4">
                <dt className="text-fg-muted">IGST {formatGstRate(gst.rateBp)}%</dt>
                <dd className="font-mono tabular-nums text-fg">{inr(gst.igstPaise)}</dd>
              </div>
            )}
            <div className="mt-1 flex justify-between gap-4 border-t border-border pt-2 font-medium">
              <dt className="text-fg">Total to pay</dt>
              <dd className="font-mono tabular-nums text-fg">{inr(gst.totalPaise)}</dd>
            </div>
          </dl>
          <p className="mt-2 text-[12px] text-fg-subtle">
            {tax.buyerStateCode
              ? `Billing state: ${gstStateName(tax.buyerStateCode) ?? tax.buyerStateCode}. `
              : "No billing state on file, so IGST applies. Add your billing details below to change this. "}
            Credits are added before tax; the GST appears on your invoice.
          </p>
        </div>
      ) : null}
      <div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[13px] text-fg-muted">
          {gst ? (
            <>
              You&apos;ll pay <span className="font-mono text-fg">{inr(gst.totalPaise)}</span> and receive <span className="font-mono text-fg">{inr(gst.taxablePaise)}</span> in credits.
            </>
          ) : valid ? (
            <>
              You&apos;ll pay <span className="font-mono text-fg">{inr(creditsPaise)}</span> and receive <span className="font-mono text-fg">{inr(creditsPaise)}</span> in credits.
            </>
          ) : (
            <span className="text-danger">Enter an amount between ₹100 and ₹5,00,000.</span>
          )}
        </p>
        <Button onClick={checkout} disabled={!valid || busy}>
          {busy ? <Loader2 className="animate-spin" /> : <CreditCard />} Continue to checkout
        </Button>
      </div>
    </div>
  );
}

export interface BillingProfileValues {
  legalName: string;
  gstin: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postalCode: string;
  stateCode: string;
  email: string;
}

/** Who invoices are made out to. Billing managers edit it; everyone with billing access can read it. */
export function BillingProfileForm({ initial, disabled }: { initial: BillingProfileValues; disabled: boolean }) {
  const [v, setV] = React.useState(initial);
  const { pending, run } = useAction();
  const set = (k: keyof BillingProfileValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV({ ...v, [k]: e.target.value });
  const gstinCheck = v.gstin.trim() ? validateGstin(v.gstin) : null;
  const gstinError =
    gstinCheck && !gstinCheck.ok
      ? gstinCheck.error
      : gstinCheck?.ok && v.stateCode && gstinCheck.stateCode !== v.stateCode
        ? `This GSTIN is registered in ${gstStateName(gstinCheck.stateCode)}. Choose that state, or check the GSTIN.`
        : null;
  const pinError = v.postalCode.trim() && !/^[1-9]\d{5}$/.test(v.postalCode.replace(/\s+/g, "")) ? "Enter a 6-digit PIN code." : null;
  const changed = JSON.stringify(v) !== JSON.stringify(initial);
  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => updateBillingProfileAction(v), { success: "Billing details saved" });
      }}
    >
      <fieldset disabled={disabled} className="grid gap-4 disabled:opacity-70">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <Label htmlFor="bp-name">Legal name</Label>
            <Input id="bp-name" autoComplete="organization" value={v.legalName} onChange={set("legalName")} maxLength={200} placeholder="Business or full name" />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="bp-gstin">GSTIN (optional)</Label>
            <Input
              id="bp-gstin"
              value={v.gstin}
              onChange={(e) => {
                const gstin = e.target.value.toUpperCase();
                const check = validateGstin(gstin);
                // A valid GSTIN says which state it is registered in: fill that in when none is chosen.
                setV({ ...v, gstin, stateCode: check.ok && !v.stateCode ? check.stateCode : v.stateCode });
              }}
              maxLength={20}
              placeholder="29ABCDE1234F1Z5"
              className="font-mono uppercase"
              aria-invalid={Boolean(gstinError)}
              aria-describedby="bp-gstin-hint"
            />
            {gstinError ? <FieldError id="bp-gstin-hint">{gstinError}</FieldError> : <FieldHint id="bp-gstin-hint">For GST-registered businesses. We check the format, not the registration.</FieldHint>}
          </div>
        </div>
        <div className="grid content-start gap-1.5">
          <Label htmlFor="bp-line1">Address</Label>
          <Input id="bp-line1" autoComplete="address-line1" value={v.addressLine1} onChange={set("addressLine1")} maxLength={200} placeholder="Building, street" />
          <Input id="bp-line2" aria-label="Address line 2" autoComplete="address-line2" value={v.addressLine2} onChange={set("addressLine2")} maxLength={200} placeholder="Area, landmark (optional)" />
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="grid content-start gap-1.5">
            <Label htmlFor="bp-city">City</Label>
            <Input id="bp-city" autoComplete="address-level2" value={v.city} onChange={set("city")} maxLength={100} />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="bp-pin">PIN code</Label>
            <Input id="bp-pin" autoComplete="postal-code" inputMode="numeric" value={v.postalCode} onChange={set("postalCode")} maxLength={7} className="font-mono" aria-invalid={Boolean(pinError)} />
            {pinError ? <FieldError>{pinError}</FieldError> : null}
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="bp-state">State</Label>
            <NativeSelect id="bp-state" autoComplete="address-level1" value={v.stateCode} onChange={set("stateCode")}>
              <option value="">Choose a state</option>
              {GST_STATES.map((st) => (
                <option key={st.code} value={st.code}>
                  {st.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>
        <div className="grid content-start gap-1.5">
          <Label htmlFor="bp-email">Billing contact email</Label>
          <Input id="bp-email" type="email" autoComplete="email" value={v.email} onChange={set("email")} maxLength={254} aria-describedby="bp-email-hint" />
          <FieldHint id="bp-email-hint">Printed on invoices and given to the payment provider. Receipts for a top-up go to the person who paid; automatic recharge receipts go here.</FieldHint>
        </div>
        <p className="text-[12px] text-fg-subtle">
          Invoices are generated from the details entered here and use the details on file when a payment is made. To remove the billing details, clear the legal name, GSTIN, address, city, PIN code and state, and save. The contact email is kept.
        </p>
        {!disabled ? (
          <div className="flex justify-end">
            <Button type="submit" disabled={pending || !changed || Boolean(gstinError) || Boolean(pinError)}>
              {pending ? <Loader2 className="animate-spin" /> : null} Save billing details
            </Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}

interface Controls {
  monthlyCapInr: string;
  lowBalanceInr: string;
  autoRecharge: boolean;
  thresholdInr: string;
  amountInr: string;
}

export function SpendControlsForm({ initial, disabled, autoRechargeAvailable }: { initial: Controls; disabled: boolean; autoRechargeAvailable: boolean }) {
  const [v, setV] = React.useState(initial);
  const { pending, run } = useAction();
  const money = "^\\d+(\\.\\d{1,6})?$";
  // The recharge is charged in paise, so the amount takes at most two decimals.
  const paise = "^\\d+(\\.\\d{1,2})?$";
  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => updateSpendControlsAction(v), { success: "Spend controls saved" });
      }}
    >
      <fieldset disabled={disabled} className="grid gap-5 disabled:opacity-70">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="cap">Monthly spend cap (₹)</Label>
            <Input id="cap" inputMode="decimal" pattern={money} value={v.monthlyCapInr} onChange={(e) => setV({ ...v, monthlyCapInr: e.target.value })} placeholder="No cap" />
            <FieldHint>Hard stop for AI API usage. Cloud VPS servers are each capped at their monthly price.</FieldHint>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="low">Low-balance alert (₹)</Label>
            <Input id="low" inputMode="decimal" pattern={money} value={v.lowBalanceInr} onChange={(e) => setV({ ...v, lowBalanceInr: e.target.value })} placeholder="Off" />
            <FieldHint>Email + in-app notification.</FieldHint>
          </div>
        </div>
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Label htmlFor="auto">Auto-recharge</Label>
              <p className="mt-0.5 text-[12.5px] text-fg-muted">Charge your saved card when the balance drops below the threshold. Opt-in only; never more than one recharge in flight.</p>
            </div>
            <Switch id="auto" checked={v.autoRecharge} disabled={!autoRechargeAvailable} onCheckedChange={(c) => setV({ ...v, autoRecharge: c })} />
          </div>
          {!autoRechargeAvailable ? <p className="mt-2 text-[12px] text-fg-subtle">Auto-recharge isn&apos;t available on this account yet.</p> : null}
          {v.autoRecharge ? (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="thr">When balance falls below</Label>
                <Input id="thr" inputMode="decimal" pattern={money} value={v.thresholdInr} onChange={(e) => setV({ ...v, thresholdInr: e.target.value })} required />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="amt">Add this amount (₹100 to ₹5,00,000)</Label>
                <Input id="amt" inputMode="decimal" pattern={paise} title="Rupees, up to two decimals" value={v.amountInr} onChange={(e) => setV({ ...v, amountInr: e.target.value })} required />
              </div>
              <p className="text-[12px] text-fg-subtle sm:col-span-2">A card is saved the next time you buy credits by international card (Stripe) with auto-recharge on.</p>
            </div>
          ) : null}
        </div>
        <div className="flex justify-end">
          <Button type="submit" disabled={pending}>
            Save controls
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
