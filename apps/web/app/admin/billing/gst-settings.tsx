"use client";

import * as React from "react";
import { GST_STATES, gstStateName, isValidInvoicePrefix, isValidSacCode, parseGstRatePct, validateGstin } from "@inrent/core";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldError, FieldHint, Input, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { setGstSettingsAction } from "../actions";

export interface GstFormValues {
  enabled: boolean;
  invoicesEnabled: boolean;
  ratePct: string;
  sellerLegalName: string;
  sellerGstin: string;
  sellerStateCode: string;
  sellerAddress: string;
  invoicePrefix: string;
  sacCode: string;
}

/**
 * Staff control for invoices and GST on credit purchases. Both are off by default. Invoices
 * ("invoices.enabled") can be switched on only once the seller's legal name, address and an invoice
 * prefix are entered; GST ("gst.enabled") only while invoices are on, and only once a chartered
 * accountant has confirmed the registration, rate, SAC code and place-of-supply rules.
 */
export function GstSettingsForm({ initial, canWrite }: { initial: GstFormValues; canWrite: boolean }) {
  const [v, setV] = React.useState(initial);
  const [confirming, setConfirming] = React.useState(false);
  const { pending, run } = useAction();
  const set = (k: keyof GstFormValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });

  const rateOk = parseGstRatePct(v.ratePct) !== null;
  const gstin = v.sellerGstin.trim() ? validateGstin(v.sellerGstin) : null;
  const gstinError =
    gstin && !gstin.ok
      ? gstin.error
      : gstin?.ok && v.sellerStateCode && gstin.stateCode !== v.sellerStateCode
        ? `This GSTIN is registered in ${gstStateName(gstin.stateCode)}.`
        : null;
  const prefix = v.invoicePrefix.trim().toUpperCase();
  // Empty means no prefix chosen yet: allowed while invoices stay off.
  const prefixOk = !prefix || isValidInvoicePrefix(prefix);
  const sacOk = isValidSacCode(v.sacCode.trim());
  const readyToInvoice = Boolean(v.sellerLegalName.trim() && v.sellerAddress.trim() && prefix && prefixOk);
  const readyToCharge = Boolean(v.sellerLegalName.trim() && gstin?.ok && v.sellerStateCode && v.sellerAddress.trim());
  const valid = rateOk && !gstinError && prefixOk && sacOk && (!v.invoicesEnabled || readyToInvoice) && (!v.enabled || (v.invoicesEnabled && readyToCharge));
  const changed = JSON.stringify(v) !== JSON.stringify(initial);
  const turningOn = (v.enabled && !initial.enabled) || (v.invoicesEnabled && !initial.invoicesEnabled);

  const save = () =>
    void run(() => setGstSettingsAction(v), {
      success: v.enabled ? "Settings saved. GST is charged on new purchases." : v.invoicesEnabled ? "Settings saved. Invoices are issued for payments." : "Settings saved",
    }).then(() => setConfirming(false));

  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (turningOn) setConfirming(true);
        else save();
      }}
    >
      <fieldset disabled={!canWrite} className="grid gap-5 disabled:opacity-70">
        <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-surface p-4">
          <div>
            <div className="flex items-center gap-2">
              <Label htmlFor="invoices-enabled">Issue invoices for payments</Label>
              {initial.invoicesEnabled ? <Badge variant="accent">On</Badge> : <Badge>Off</Badge>}
            </div>
            <p className="mt-1 text-[12.5px] text-fg-muted">
              When on, every successful rupee payment gets a numbered invoice from the details below, linked from its receipt email. Payments made while this was off get theirs, oldest first, within about half an hour of turning it on. Needs the seller&apos;s legal name, address and an invoice prefix. Whether these documents are needed, and what they must show, is for the owner and a chartered accountant to decide.
            </p>
          </div>
          <Switch id="invoices-enabled" checked={v.invoicesEnabled} onCheckedChange={(c) => setV({ ...v, invoicesEnabled: c, enabled: c ? v.enabled : false })} />
        </div>

        <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-surface p-4">
          <div>
            <div className="flex items-center gap-2">
              <Label htmlFor="gst-enabled">Charge GST on credit purchases</Label>
              {initial.enabled ? <Badge variant="accent">On</Badge> : <Badge>Off</Badge>}
            </div>
            <p className="mt-1 text-[12.5px] text-fg-muted">
              When on, customers pay the credit amount plus GST and receive the credit amount in credits: CGST + SGST when their billing state is the seller&apos;s state, IGST otherwise (and when the state is unknown). Payments already started keep the total they were shown. Turn this on only after a chartered accountant has confirmed the treatment.
            </p>
          </div>
          <Switch id="gst-enabled" checked={v.enabled} onCheckedChange={(c) => setV({ ...v, enabled: c, invoicesEnabled: c ? true : v.invoicesEnabled })} />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-rate">GST rate (%)</Label>
            <Input id="gst-rate" inputMode="decimal" value={v.ratePct} onChange={set("ratePct")} className="font-mono" aria-invalid={!rateOk} />
            {!rateOk ? <FieldError>0 to 28, up to two decimals.</FieldError> : <FieldHint>Applied to the credit amount. Default 18.</FieldHint>}
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-sac">SAC code</Label>
            <Input id="gst-sac" inputMode="numeric" value={v.sacCode} onChange={set("sacCode")} maxLength={6} className="font-mono" aria-invalid={!sacOk} />
            {!sacOk ? <FieldError>Six digits.</FieldError> : <FieldHint>998315 is only a starting default. Confirm the right code with a chartered accountant.</FieldHint>}
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-name">Seller legal name</Label>
            <Input id="gst-name" value={v.sellerLegalName} onChange={set("sellerLegalName")} maxLength={200} placeholder="As on the GST registration" />
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-gstin">Seller GSTIN</Label>
            <Input
              id="gst-gstin"
              value={v.sellerGstin}
              onChange={(e) => {
                const value = e.target.value.toUpperCase();
                const check = validateGstin(value);
                setV({ ...v, sellerGstin: value, sellerStateCode: check.ok && !v.sellerStateCode ? check.stateCode : v.sellerStateCode });
              }}
              maxLength={20}
              className="font-mono uppercase"
              aria-invalid={Boolean(gstinError)}
            />
            {gstinError ? <FieldError>{gstinError}</FieldError> : null}
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-state">Seller state</Label>
            <NativeSelect id="gst-state" value={v.sellerStateCode} onChange={set("sellerStateCode")}>
              <option value="">Not set</option>
              {GST_STATES.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.code} · {s.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="grid content-start gap-1.5">
            <Label htmlFor="gst-prefix">Invoice number prefix</Label>
            <Input id="gst-prefix" value={v.invoicePrefix} onChange={(e) => setV({ ...v, invoicePrefix: e.target.value.toUpperCase() })} maxLength={4} className="font-mono uppercase placeholder:font-sans placeholder:normal-case" aria-invalid={!prefixOk} placeholder="Not chosen" />
            {!prefixOk ? (
              <FieldError>1 to 4 letters or digits.</FieldError>
            ) : prefix ? (
              <FieldHint>
                Numbers look like <span className="font-mono">{prefix}/26-27/00001</span> and restart each financial year. A change applies to the next invoice.
              </FieldHint>
            ) : (
              <FieldHint>1 to 4 letters or digits. Choose one before switching invoices on.</FieldHint>
            )}
          </div>
          <div className="grid content-start gap-1.5 sm:col-span-2">
            <Label htmlFor="gst-address">Seller address</Label>
            <Textarea id="gst-address" rows={3} value={v.sellerAddress} onChange={set("sellerAddress")} maxLength={500} placeholder={"Principal place of business, one line per row"} />
          </div>
        </div>

        {v.invoicesEnabled && !readyToInvoice ? <p className="text-[12.5px] text-amber">To issue invoices, enter the seller&apos;s legal name, the address and an invoice prefix.</p> : null}
        {v.enabled && !readyToCharge ? <p className="text-[12.5px] text-amber">To charge GST, enter the seller&apos;s legal name, a valid GSTIN, its state and the address.</p> : null}
        <p className="text-[12px] text-fg-subtle">Seller details are printed on every invoice issued after you save, whether or not GST is charged. Issued invoices never change.</p>
        {canWrite ? (
          <div className="flex justify-end">
            <Button type="submit" disabled={pending || !changed || !valid}>
              Save settings
            </Button>
          </div>
        ) : null}
      </fieldset>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={v.enabled && !initial.enabled ? "Start charging GST?" : "Start issuing invoices?"}
        description={
          <div className="grid gap-2">
            {v.invoicesEnabled && !initial.invoicesEnabled ? (
              <p>
                Every successful rupee payment will get a numbered invoice from {v.sellerLegalName.trim() || "the seller"} with prefix <span className="font-mono">{prefix}</span>, including payments made while invoices were off. Issued invoices and their numbers never change.
              </p>
            ) : null}
            {v.enabled && !initial.enabled ? (
              <p>
                Every new credit purchase and auto-recharge will charge {v.ratePct.trim()}% GST on top of the credit amount, and invoices will show the tax as{" "}
                {v.sellerLegalName.trim() || "the seller"} ({v.sellerGstin.trim()}).
              </p>
            ) : null}
            <p>Only do this once a chartered accountant has confirmed {v.enabled && !initial.enabled ? "the registration, rate, SAC code and place-of-supply treatment" : "what the invoices must show"}.</p>
          </div>
        }
        confirmLabel={v.enabled && !initial.enabled ? "Charge GST" : "Issue invoices"}
        pending={pending}
        onConfirm={save}
      />
    </form>
  );
}
