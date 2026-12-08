"use client";

import * as React from "react";
import { useAction } from "@/components/dashboard/client-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { formatCents } from "@/components/vps/format";
import { setIpv4MonthlyCentsAction } from "./actions";

/** The monthly price of a public IPv4: part of every server price, and what an extra address costs. */
export function Ipv4Price({ cents, canWrite }: { cents: number | null; canWrite: boolean }) {
  const { pending, run } = useAction();
  const [value, setValue] = React.useState(cents === null ? "" : String(cents / 100));
  const text = value.trim();
  const next = text === "" ? null : Math.round(Number(text) * 100);
  const valid = text === "" || (/^\d{1,5}(\.\d{1,2})?$/.test(text) && next !== null && next <= 1_000_000);
  return (
    <form
      className="panel mb-4 grid gap-2 rounded-xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(
          async () => {
            const r = await setIpv4MonthlyCentsAction(next);
            return r.ok ? { ok: true as const, data: true } : r;
          },
          { success: next === null ? "Extra IP addresses are off sale" : `A public IPv4 costs ${formatCents(next)} a month` },
        );
      }}
    >
      <Label htmlFor="ipv4-price">Public IPv4 address, price a month</Label>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-fg-subtle">₹</span>
        <Input
          id="ipv4-price"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          inputMode="decimal"
          placeholder="not set"
          className="h-9 w-28 font-mono"
          disabled={!canWrite}
          aria-invalid={!valid}
          aria-describedby="ipv4-price-hint"
        />
        {canWrite ? (
          <Button type="submit" size="sm" disabled={pending || !valid || next === cents}>
            Save
          </Button>
        ) : null}
        <Badge variant={cents === null ? "neutral" : "success"}>{cents === null ? "Extra addresses not for sale" : `${formatCents(cents)}/mo each`}</Badge>
      </div>
      <FieldHint id="ipv4-price-hint">
        Added once to every plan and custom size (customers see one price with 1 IPv4 included), and charged for each extra address. Coupons and offers cover the
        server and its included address, never extra ones. Empty: the included address adds nothing and extra addresses are not sold. Applies to new orders, resizes
        and new extra addresses; what customers already bought keeps its price.
      </FieldHint>
    </form>
  );
}
