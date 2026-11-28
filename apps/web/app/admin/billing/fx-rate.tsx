"use client";

import * as React from "react";
import { useAction } from "@/components/dashboard/client-kit";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { setFxRateAction } from "../actions";

/** Staff control for the USD→INR rate that turns provider list prices into customer rupee prices. */
export function FxRateForm({ rate, canWrite }: { rate: string; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [value, setValue] = React.useState(rate);
  const n = Number(value);
  const valid = /^\d+(\.\d{1,4})?$/.test(value.trim()) && n >= 10 && n <= 1000;
  return (
    <form
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => setFxRateAction(value.trim()), { success: `Rate set to ₹${value.trim()} per US dollar` });
      }}
    >
      <Label htmlFor="fx-rate">USD → INR rate</Label>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-fg-subtle">$1 =</span>
        <span className="text-[13px] text-fg-subtle">₹</span>
        <Input id="fx-rate" value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" className="h-9 w-28 font-mono" disabled={!canWrite} aria-invalid={!valid} aria-describedby="fx-rate-hint" />
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !valid || value.trim() === rate}>
            Save rate
          </Button>
        ) : null}
      </div>
      <FieldHint id="fx-rate-hint">
        AI model prices are entered in US dollars, as providers list them. Customers see and pay them in rupees at this rate (rounded up). A change applies to new requests within 15 seconds; past charges are not changed.
      </FieldHint>
    </form>
  );
}
