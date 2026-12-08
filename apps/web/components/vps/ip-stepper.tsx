"use client";

import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Chooses a number of extra IPv4 addresses. */
export function IpStepper({ value, min = 0, max, onChange, label, disabled }: { value: number; min?: number; max: number; onChange: (n: number) => void; label: string; disabled?: boolean }) {
  return (
    <div role="group" aria-label={label} className="inline-flex items-center rounded-md border border-border bg-surface">
      <Button type="button" variant="ghost" size="icon" aria-label="One less" disabled={disabled || value <= min} onClick={() => onChange(value - 1)}>
        <Minus />
      </Button>
      <output aria-live="polite" className="min-w-8 text-center font-mono text-[15px] font-semibold tabular-nums text-fg" data-testid="ip-count">
        {value}
      </output>
      <Button type="button" variant="ghost" size="icon" aria-label="One more" disabled={disabled || value >= max} onClick={() => onChange(value + 1)}>
        <Plus />
      </Button>
    </div>
  );
}
