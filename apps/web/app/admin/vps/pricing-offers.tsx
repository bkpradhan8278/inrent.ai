"use client";

import { AlertTriangle, Gift, Plus, SlidersHorizontal, Tag } from "lucide-react";
import * as React from "react";
import {
  couponTermsProblem,
  customBenchmarkRupees,
  customLimitsProblem,
  customPriceCents,
  customPricingProblem,
  customPricingReady,
  formatLifecycleDate,
  normalizeCouponCode,
  VPS_CUSTOM_BENCHMARK,
  VPS_CUSTOM_LIMIT_BOUNDS,
  type VpsCustomLimits,
  type VpsCustomPricing,
  type VpsDiscountKind,
} from "@inrent/core";
import type {
  AdminVpsCoupon,
  AdminVpsCouponRedemption,
  VpsAdminOverview,
  VpsCouponStatus,
  VpsCustomPricingAdminView,
} from "@inrent/services/vps";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { EmptyState } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldHint, Input, Label, NativeSelect, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { TimeAgo } from "@/components/ui/time-ago";
import { discountTerms } from "@/components/vps/discount";
import { formatCents, formatRam } from "@/components/vps/format";
import { useResetOnChange } from "@/lib/hooks";
import {
  createCouponAction,
  deactivateCouponAction,
  listCouponRedemptionsAction,
  setCustomPricingAction,
  updateCouponAction,
} from "./actions";

type Plan = VpsAdminOverview["plans"][number];

/** "" → null; otherwise the number (NaN when unreadable). Commas and spaces are ignored. */
const numberOf = (text: string): number | null => {
  const t = text.trim().replace(/[,_\s]/g, "");
  return t === "" ? null : /^-?\d*\.?\d+$/.test(t) ? Number(t) : Number.NaN;
};
/** A number as an input shows it, without float noise (0.03 × 100 = 3, not 3.0000000000000004). */
const textOf = (v: number | null) => (v === null ? "" : String(Number(v.toFixed(6))));

// ── Custom pricing ───────────────────────────────────────────────────────────

const LIMIT_KEYS = Object.keys(VPS_CUSTOM_LIMIT_BOUNDS) as Array<keyof VpsCustomLimits>;

const PARAMS = [
  {
    key: "L",
    label: "L · monthly fixed cost",
    unit: "₹/month",
    hint: "Colocation, power and bandwidth for the machine",
  },
  { key: "I", label: "I · investment", unit: "₹", hint: "What the machine cost" },
  { key: "r", label: "r · target return", unit: "% / month", hint: "Default 3%" },
  { key: "A", label: "A · written off over", unit: "months", hint: "Default 36" },
  { key: "m", label: "m · maintenance", unit: "% / month", hint: "Default 1%" },
  { key: "N", label: "N · servers per machine", unit: "servers", hint: "Default 14" },
] as const;

type ParamKey = (typeof PARAMS)[number]["key"];
/** r and m are typed as percentages and stored as shares. */
const PERCENT: ParamKey[] = ["r", "m"];

function pricingTexts(p: VpsCustomPricing) {
  return {
    params: Object.fromEntries(
      PARAMS.map(({ key }) => [
        key,
        textOf(PERCENT.includes(key) && p[key] !== null ? p[key]! * 100 : p[key]),
      ]),
    ) as Record<ParamKey, string>,
    limits: Object.fromEntries(LIMIT_KEYS.map((k) => [k, String(p.limits[k])])) as Record<
      keyof VpsCustomLimits,
      string
    >,
  };
}

/**
 * Plans tab: custom sizes. Customers choose vCPU, memory and SSD and pay the owner's formula
 * P = [(L + I/A + I·(m + r)) / N] × [(C/2 + R/4 + S/50) / 3], rounded up to a whole rupee. The
 * parameters are the owner's costs and never reach customers; only prices do.
 */
export function CustomPricingCard({
  pricing,
  plans,
  canWrite,
}: {
  pricing: VpsCustomPricingAdminView;
  plans: Plan[];
  canWrite: boolean;
}) {
  const { pending, run } = useAction();
  const [texts, setTexts] = React.useState(() => pricingTexts(pricing));
  // Back to the saved values after a save (the server's view comes back through a refresh).
  useResetOnChange(
    JSON.stringify([
      pricing.L,
      pricing.I,
      pricing.r,
      pricing.A,
      pricing.m,
      pricing.N,
      pricing.limits,
    ]),
    () => setTexts(pricingTexts(pricing)),
  );
  const num = (k: ParamKey) => {
    const v = numberOf(texts.params[k]);
    return v === null ? null : PERCENT.includes(k) ? v / 100 : v;
  };
  const limits = Object.fromEntries(
    LIMIT_KEYS.map((k) => [k, numberOf(texts.limits[k]) ?? Number.NaN]),
  ) as unknown as VpsCustomLimits;
  const draft: VpsCustomPricing = {
    enabled: pricing.enabled,
    L: num("L"),
    I: num("I"),
    r: num("r") ?? Number.NaN,
    A: num("A") ?? Number.NaN,
    m: num("m") ?? Number.NaN,
    N: num("N") ?? Number.NaN,
    limits,
  };
  const problem = customPricingProblem(draft) ?? customLimitsProblem(limits);
  const ready = !problem && customPricingReady(draft);
  const saved = pricingTexts(pricing);
  const dirty = JSON.stringify(texts) !== JSON.stringify(saved);
  const price = (spec: { vcpu: number; ramGb: number; diskGb: number }) =>
    ready ? customPriceCents(draft, spec) : null;
  const benchmark = ready ? customBenchmarkRupees(draft) : null;
  const shared = plans.filter((p) => p.category === "SHARED" && p.priceMonthlyCents !== null);
  const missingLI = pricing.L === null || pricing.I === null;

  // Save sends the form; the switch sends the saved values with the new on/off.
  const save = (enabled: boolean, from: VpsCustomPricing = draft) =>
    run(
      () =>
        setCustomPricingAction({
          enabled,
          L: from.L,
          I: from.I,
          r: from.r,
          A: from.A,
          m: from.m,
          N: from.N,
          limits: from.limits,
        }),
      {
        success:
          enabled === pricing.enabled
            ? "Custom pricing saved"
            : enabled
              ? "Custom sizes are on sale"
              : "Custom sizes are off",
      },
    );

  return (
    <form
      className="panel mt-6 grid gap-4 rounded-xl p-4"
      data-testid="custom-pricing"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) void save(pricing.enabled);
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <div className="flex items-center gap-2 text-[13px] font-medium text-fg">
            <SlidersHorizontal className="size-4 text-fg-subtle" /> Custom sizes
            <Badge variant={pricing.enabled ? "success" : "neutral"}>
              {pricing.enabled ? "On sale" : "Off"}
            </Badge>
          </div>
          <p className="mt-1 text-[12.5px] text-fg-muted">
            Customers choose vCPU, memory and SSD (shared CPU; Windows from 2 vCPU and 2 GB) and pay this formula,
            rounded up to a whole rupee. Transfer and disk and network limits come from the dearest
            shared plan that costs no more than the custom size. Existing servers keep the price
            they were ordered at. Customers only ever see prices, never these numbers.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="custom-enabled" className="text-[12.5px]">
            Offer custom sizes
          </Label>
          <Switch
            id="custom-enabled"
            checked={pricing.enabled}
            disabled={!canWrite || pending || (!pricing.enabled && (missingLI || dirty))}
            onCheckedChange={(v) => void save(v, pricing)}
          />
        </div>
      </div>
      {!pricing.enabled && missingLI ? (
        <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          Enter L and I and save before custom sizes can be put on sale.
        </p>
      ) : !pricing.enabled && dirty ? (
        <FieldHint>Save your changes first, then turn custom sizes on.</FieldHint>
      ) : null}

      <div className="rounded-lg border border-border bg-surface-2 px-3 py-2.5 font-mono text-[12.5px] text-fg">
        P = [ (L + I/A + I × (m + r)) / N ] × [ (C/2 + R/4 + S/50) / 3 ]
        <div className="mt-1 font-sans text-[12px] text-fg-subtle">
          C = vCPU, R = memory in GB, S = SSD in GB. The second bracket is 1 for{" "}
          {VPS_CUSTOM_BENCHMARK.vcpu} vCPU / {VPS_CUSTOM_BENCHMARK.ramGb} GB /{" "}
          {VPS_CUSTOM_BENCHMARK.diskGb} GB, so the first bracket is the benchmark price.
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {PARAMS.map(({ key, label, unit, hint }) => {
          const v = num(key);
          // L and I may be empty (not entered yet); the others are required.
          const bad = v !== null ? !Number.isFinite(v) || v < 0 : key !== "L" && key !== "I";
          return (
            <div key={key} className="grid gap-1.5">
              <Label htmlFor={`custom-${key}`}>{label}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id={`custom-${key}`}
                  value={texts.params[key]}
                  onChange={(e) =>
                    setTexts((t) => ({ ...t, params: { ...t.params, [key]: e.target.value } }))
                  }
                  inputMode="decimal"
                  placeholder={key === "L" || key === "I" ? "Required" : undefined}
                  className="h-9 w-36 font-mono"
                  disabled={!canWrite}
                  aria-invalid={bad}
                  aria-describedby={`custom-${key}-hint`}
                />
                <span className="text-[12px] text-fg-subtle">{unit}</span>
              </div>
              <FieldHint id={`custom-${key}-hint`}>{hint}</FieldHint>
            </div>
          );
        })}
      </div>

      <div>
        <div className="mb-2 text-[12.5px] font-medium text-fg">Sizes customers may choose</div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {LIMIT_KEYS.map((k) => (
            <div key={k} className="grid gap-1.5">
              <Label htmlFor={`custom-limit-${k}`}>{VPS_CUSTOM_LIMIT_BOUNDS[k].label}</Label>
              <Input
                id={`custom-limit-${k}`}
                value={texts.limits[k]}
                onChange={(e) =>
                  setTexts((t) => ({ ...t, limits: { ...t.limits, [k]: e.target.value } }))
                }
                inputMode="numeric"
                className="h-9 w-24 font-mono"
                disabled={!canWrite}
                aria-invalid={Number.isNaN(limits[k])}
              />
            </div>
          ))}
        </div>
      </div>

      {problem ? (
        <p className="text-[12.5px] text-danger" role="alert">
          {problem}
        </p>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-[260px_minmax(0,1fr)]">
        <div className="rounded-lg border border-border bg-surface-2 px-3 py-3">
          <div className="text-[12px] text-fg-subtle">
            Benchmark {VPS_CUSTOM_BENCHMARK.vcpu} vCPU / {VPS_CUSTOM_BENCHMARK.ramGb} GB /{" "}
            {VPS_CUSTOM_BENCHMARK.diskGb} GB
          </div>
          <div
            className="mt-1 font-display text-[1.5rem] font-semibold tabular-nums text-fg"
            data-testid="custom-benchmark"
          >
            {formatCents(price(VPS_CUSTOM_BENCHMARK))}
            <span className="text-[12px] font-normal text-fg-subtle">/mo</span>
          </div>
          <div className="text-[11.5px] text-fg-subtle">
            {benchmark !== null
              ? `₹${benchmark.toLocaleString("en-IN", { maximumFractionDigits: 2 })} before rounding up`
              : "Enter L and I to see prices"}
          </div>
          <ul className="mt-3 grid gap-1 text-[12px] text-fg-muted">
            {[
              { vcpu: 1, ramGb: 1, diskGb: 25 },
              { vcpu: 4, ramGb: 8, diskGb: 160 },
              { vcpu: 8, ramGb: 32, diskGb: 400 },
            ].map((spec) => (
              <li
                key={`${spec.vcpu}-${spec.ramGb}-${spec.diskGb}`}
                className="flex justify-between gap-2"
              >
                <span>
                  {spec.vcpu} vCPU / {spec.ramGb} GB / {spec.diskGb} GB
                </span>
                <span className="tabular-nums text-fg">{formatCents(price(spec))}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table>
            <THead>
              <TR>
                <TH>Shared plan</TH>
                <TH>Size</TH>
                <TH className="text-right">Plan price</TH>
                <TH className="text-right">Formula price</TH>
                <TH className="text-right">Difference</TH>
              </TR>
            </THead>
            <TBody>
              {shared.length === 0 ? (
                <TR>
                  <TD colSpan={5} className="text-center text-fg-subtle">
                    No shared plan is on sale. Custom sizes need one to take their limits from.
                  </TD>
                </TR>
              ) : (
                shared.map((p) => {
                  const formula = price({ vcpu: p.vcpu, ramGb: p.ramMb / 1024, diskGb: p.diskGb });
                  const diff = formula === null ? null : formula - p.priceMonthlyCents!;
                  const pct =
                    diff === null || !p.priceMonthlyCents
                      ? null
                      : Math.round((diff / p.priceMonthlyCents) * 1000) / 10;
                  return (
                    <TR key={p.id}>
                      <TD className="font-medium text-fg">{p.name}</TD>
                      <TD className="whitespace-nowrap text-fg-muted">
                        {p.vcpu} vCPU · {formatRam(p.ramMb)} · {p.diskGb} GB
                      </TD>
                      <TD className="text-right tabular-nums">
                        {formatCents(p.priceMonthlyCents)}
                      </TD>
                      <TD className="text-right tabular-nums">{formatCents(formula)}</TD>
                      <TD
                        className={
                          diff === null
                            ? "text-right"
                            : diff > 0
                              ? "text-right tabular-nums text-amber"
                              : "text-right tabular-nums text-fg-muted"
                        }
                      >
                        {diff === null
                          ? "—"
                          : `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${formatCents(Math.abs(diff))}${pct !== null ? ` (${pct > 0 ? "+" : ""}${pct}%)` : ""}`}
                      </TD>
                    </TR>
                  );
                })
              )}
            </TBody>
          </Table>
        </div>
      </div>

      {canWrite ? (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {dirty ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setTexts(saved)}>
              Discard changes
            </Button>
          ) : null}
          <Button type="submit" size="sm" disabled={pending || Boolean(problem) || !dirty}>
            Save
          </Button>
        </div>
      ) : null}
      <FieldHint>
        A positive difference means a custom size priced like the plan costs more than the plan.
        Dedicated plans are not compared: custom sizes are shared CPU only. Changes apply to new
        orders and resizes.
      </FieldHint>
    </form>
  );
}

// ── Coupons and offers ───────────────────────────────────────────────────────

const STATUS_VARIANT: Record<
  VpsCouponStatus,
  "success" | "iris" | "neutral" | "amber" | "outline"
> = {
  active: "success",
  scheduled: "iris",
  expired: "neutral",
  used_up: "amber",
  inactive: "outline",
};
const STATUS_TEXT: Record<VpsCouponStatus, string> = {
  active: "Active",
  scheduled: "Scheduled",
  expired: "Expired",
  used_up: "Used up",
  inactive: "Off",
};

/** ISO → the value a datetime-local input shows (the browser's time zone). */
function localInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
/** A datetime-local value → ISO (null when empty or unreadable). */
function isoOf(local: string): string | null {
  if (!local) return null;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function appliesTo(c: AdminVpsCoupon, planNames: Map<string, string>): string {
  const plans = c.planSlugs.length
    ? c.planSlugs.map((s) => planNames.get(s) ?? s).join(", ")
    : "All plans";
  return c.allowCustom ? `${plans} + custom` : plans;
}

/**
 * Coupons & offers tab. A coupon has a code customers type at checkout; an offer has no code and
 * applies by itself (the best one wins). One discount per server, never on a separate Windows licence charge.
 */
export function CouponsSection({
  coupons,
  plans,
  canWrite,
}: {
  coupons: AdminVpsCoupon[];
  plans: Plan[];
  canWrite: boolean;
}) {
  const { pending, run } = useAction();
  const [editing, setEditing] = React.useState<{
    coupon: AdminVpsCoupon | null;
    autoApply: boolean;
  } | null>(null);
  const [redemptionsOf, setRedemptionsOf] = React.useState<AdminVpsCoupon | null>(null);
  const [deactivate, setDeactivate] = React.useState<AdminVpsCoupon | null>(null);
  const planNames = new Map(plans.map((p) => [p.slug, p.name]));
  const label = (c: AdminVpsCoupon) => (c.code ? `coupon ${c.code}` : `the offer "${c.name}"`);

  return (
    <div className="grid gap-4" data-testid="vps-coupons">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-fg">
            <Tag className="size-4 text-fg-subtle" /> Coupons &amp; offers
          </h3>
          <p className="mt-1 text-[12.5px] text-fg-muted">
            A coupon has a code customers type when they order. An offer has no code: it applies by
            itself to every order it fits, and when several fit, the one that saves the most wins. A
            code replaces any offer. One discount per server; it never applies to the Windows
            licence, and when it ends the server is billed at its list price. Once a coupon has been
            used, its discount and code are fixed: create a new one to change them.
          </p>
        </div>
        {canWrite ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setEditing({ coupon: null, autoApply: false })}
            >
              <Plus /> New coupon
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setEditing({ coupon: null, autoApply: true })}
            >
              <Gift /> New offer
            </Button>
          </div>
        ) : null}
      </div>

      {coupons.length === 0 ? (
        <EmptyState
          icon={Tag}
          title="No coupons or offers yet"
          description="Create a coupon code to share, or an offer that applies automatically."
        />
      ) : (
        <div className="panel overflow-x-auto rounded-xl">
          <Table>
            <THead>
              <TR>
                <TH>Coupon / offer</TH>
                <TH>Discount</TH>
                <TH>Valid</TH>
                <TH>Applies to</TH>
                <TH>Used</TH>
                <TH>Status</TH>
                <TH>Active</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {coupons.map((c) => (
                <TR key={c.id}>
                  <TD>
                    <div className="font-medium text-fg">{c.name}</div>
                    <div className="mt-0.5">
                      {c.code ? (
                        <span className="font-mono text-[12px] text-fg-muted">{c.code}</span>
                      ) : (
                        <Badge variant="accent">Automatic</Badge>
                      )}
                    </div>
                  </TD>
                  <TD className="text-fg-muted">{discountTerms(c)}</TD>
                  <TD className="whitespace-nowrap text-[12.5px] text-fg-muted">
                    {c.startsAt ? formatLifecycleDate(c.startsAt) : "Now"} –{" "}
                    {c.endsAt ? formatLifecycleDate(c.endsAt) : "no end"}
                  </TD>
                  <TD className="text-[12.5px] text-fg-muted">
                    {appliesTo(c, planNames)}
                    {c.newCustomersOnly ? (
                      <div>
                        <Badge variant="outline">New customers</Badge>
                      </div>
                    ) : null}
                  </TD>
                  <TD className="whitespace-nowrap tabular-nums">
                    {c.redemptions}
                    {c.maxRedemptions !== null ? ` / ${c.maxRedemptions}` : ""}
                    <div className="text-[11.5px] text-fg-subtle">
                      {c.perOrgLimit} per organization
                    </div>
                  </TD>
                  <TD>
                    <Badge variant={STATUS_VARIANT[c.status]}>{STATUS_TEXT[c.status]}</Badge>
                  </TD>
                  <TD>
                    <Switch
                      checked={c.active}
                      disabled={!canWrite || pending}
                      onCheckedChange={(v) =>
                        v
                          ? void run(() => updateCouponAction(c.id, { active: true }), {
                              success: "Turned on",
                            })
                          : setDeactivate(c)
                      }
                      aria-label={`${c.name} active`}
                    />
                  </TD>
                  <TD>
                    <div className="flex justify-end gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setRedemptionsOf(c)}
                        aria-label={`Servers that used ${label(c)}`}
                      >
                        Servers
                      </Button>
                      {canWrite ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditing({ coupon: c, autoApply: c.autoApply })}
                          aria-label={`Edit ${label(c)}`}
                        >
                          Edit
                        </Button>
                      ) : null}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      <CouponDialog
        open={editing !== null}
        onOpenChange={(o) => (!o ? setEditing(null) : undefined)}
        coupon={editing?.coupon ?? null}
        autoApply={editing?.autoApply ?? false}
        plans={plans}
      />
      <RedemptionsDialog
        coupon={redemptionsOf}
        onOpenChange={(o) => (!o ? setRedemptionsOf(null) : undefined)}
      />
      <ConfirmDialog
        open={deactivate !== null}
        onOpenChange={(o) => (!o ? setDeactivate(null) : undefined)}
        title={`Turn off ${deactivate ? label(deactivate) : ""}?`}
        description="New orders can no longer use it. Servers that already have the discount keep it until it ends. You can turn it on again later."
        confirmLabel="Turn off"
        pending={pending}
        onConfirm={async () => {
          if (!deactivate) return;
          const ok = await run(() => deactivateCouponAction(deactivate.id), {
            success: "Turned off",
          });
          if (ok !== undefined) setDeactivate(null);
        }}
      />
    </div>
  );
}

interface CouponForm {
  autoApply: boolean;
  code: string;
  name: string;
  description: string;
  kind: VpsDiscountKind;
  percent: string;
  amount: string;
  months: string;
  startsAt: string;
  endsAt: string;
  maxRedemptions: string;
  perOrgLimit: string;
  newCustomersOnly: boolean;
  allowCustom: boolean;
  active: boolean;
  planSlugs: string[];
}

function formOf(c: AdminVpsCoupon | null, autoApply: boolean): CouponForm {
  return {
    autoApply: c?.autoApply ?? autoApply,
    code: c?.code ?? "",
    name: c?.name ?? "",
    description: c?.description ?? "",
    kind: c?.kind ?? "PERCENT",
    percent: c?.percentOff ? String(c.percentOff) : "",
    amount: c?.amountOffCents ? textOf(c.amountOffCents / 100) : "",
    months: c?.durationMonths ? String(c.durationMonths) : "",
    startsAt: localInput(c?.startsAt ?? null),
    endsAt: localInput(c?.endsAt ?? null),
    maxRedemptions: c?.maxRedemptions ? String(c.maxRedemptions) : "",
    perOrgLimit: String(c?.perOrgLimit ?? 1),
    newCustomersOnly: c?.newCustomersOnly ?? false,
    allowCustom: c?.allowCustom ?? true,
    active: c?.active ?? true,
    planSlugs: c?.planSlugs ?? [],
  };
}

/** Create or edit a coupon (code) or offer (automatic). */
function CouponDialog({
  open,
  onOpenChange,
  coupon,
  autoApply,
  plans,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  coupon: AdminVpsCoupon | null;
  autoApply: boolean;
  plans: Plan[];
}) {
  const { pending, run } = useAction();
  const [f, setF] = React.useState(() => formOf(coupon, autoApply));
  useResetOnChange(open, () => {
    if (open) setF(formOf(coupon, autoApply));
  });
  const set =
    <K extends keyof CouponForm>(k: K) =>
    (v: CouponForm[K]) =>
      setF((x) => ({ ...x, [k]: v }));
  const locked = coupon?.termsLocked ?? false;
  const whole = (t: string) =>
    t.trim() === "" ? null : /^\d+$/.test(t.trim()) ? Number(t.trim()) : Number.NaN;
  const amount = numberOf(f.amount);
  const input = {
    code: f.autoApply ? null : normalizeCouponCode(f.code) || null,
    name: f.name.trim(),
    description: f.description.trim(),
    kind: f.kind,
    percentOff: f.kind === "PERCENT" ? whole(f.percent) : null,
    amountOffCents: f.kind === "FIXED" ? (amount === null ? null : Math.round(amount * 100)) : null,
    durationMonths: whole(f.months),
    autoApply: f.autoApply,
    startsAt: isoOf(f.startsAt),
    endsAt: isoOf(f.endsAt),
    maxRedemptions: whole(f.maxRedemptions),
    perOrgLimit: whole(f.perOrgLimit) ?? Number.NaN,
    newCustomersOnly: f.newCustomersOnly,
    planSlugs: f.planSlugs,
    allowCustom: f.allowCustom,
    active: f.active,
  };
  const problem = couponTermsProblem({
    ...input,
    startsAt: input.startsAt ? new Date(input.startsAt) : null,
    endsAt: input.endsAt ? new Date(input.endsAt) : null,
  });
  const what = f.autoApply ? "offer" : "coupon";

  async function submit() {
    if (problem) return;
    let ok: unknown;
    if (coupon) {
      // Once used, the discount terms and the code cannot change: they are not sent at all.
      const {
        code,
        autoApply: auto,
        kind,
        percentOff,
        amountOffCents,
        durationMonths,
        ...rest
      } = input;
      const patch = locked
        ? rest
        : { ...rest, code, autoApply: auto, kind, percentOff, amountOffCents, durationMonths };
      ok = await run(() => updateCouponAction(coupon.id, patch), {
        success: `${f.autoApply ? "Offer" : "Coupon"} saved`,
      });
    } else {
      ok = await run(() => createCouponAction(input), {
        success: `${f.autoApply ? "Offer" : "Coupon"} created`,
      });
    }
    if (ok !== undefined) onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{coupon ? `Edit ${what}` : `New ${what}`}</DialogTitle>
          <DialogDescription>
            {f.autoApply
              ? "An offer has no code: it applies by itself to every order it fits. Customers see its name and description on the order page and the Cloud VPS page."
              : "Customers type the code when they order. They see the name in their price breakdown."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {locked ? (
            <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              Used on {coupon!.redemptions} server{coupon!.redemptions === 1 ? "" : "s"}: the
              discount terms and code are fixed. Create a new {what} to change them.
            </p>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 sm:col-span-2">
              <Label htmlFor="coupon-auto">Automatic offer (no code)</Label>
              <Switch
                id="coupon-auto"
                checked={f.autoApply}
                disabled={locked}
                onCheckedChange={set("autoApply")}
              />
            </div>
            {f.autoApply ? null : (
              <div className="grid gap-1.5">
                <Label htmlFor="coupon-code">Code</Label>
                <Input
                  id="coupon-code"
                  value={f.code}
                  onChange={(e) => set("code")(e.target.value.toUpperCase())}
                  className="font-mono uppercase"
                  maxLength={32}
                  disabled={locked}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="WELCOME20"
                />
              </div>
            )}
            <div className={f.autoApply ? "grid gap-1.5 sm:col-span-2" : "grid gap-1.5"}>
              <Label htmlFor="coupon-name">Name (customers see it)</Label>
              <Input
                id="coupon-name"
                value={f.name}
                onChange={(e) => set("name")(e.target.value)}
                maxLength={80}
                placeholder="Launch offer"
              />
            </div>
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="coupon-description">Description (optional)</Label>
              <Textarea
                id="coupon-description"
                value={f.description}
                onChange={(e) => set("description")(e.target.value)}
                maxLength={500}
                rows={2}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-kind">Discount</Label>
              <NativeSelect
                id="coupon-kind"
                value={f.kind}
                disabled={locked}
                onChange={(e) => set("kind")(e.target.value as VpsDiscountKind)}
              >
                <option value="PERCENT">Percentage off</option>
                <option value="FIXED">Fixed amount off a month</option>
              </NativeSelect>
            </div>
            {f.kind === "PERCENT" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="coupon-percent">Percent off</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="coupon-percent"
                    value={f.percent}
                    onChange={(e) => set("percent")(e.target.value)}
                    inputMode="numeric"
                    className="w-24 font-mono"
                    disabled={locked}
                  />
                  <span className="text-[12px] text-fg-subtle">% (1–100)</span>
                </div>
              </div>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor="coupon-amount">Amount off</Label>
                <div className="flex items-center gap-2">
                  <span className="text-fg-subtle">₹</span>
                  <Input
                    id="coupon-amount"
                    value={f.amount}
                    onChange={(e) => set("amount")(e.target.value)}
                    inputMode="decimal"
                    className="w-28 font-mono"
                    disabled={locked}
                  />
                  <span className="text-[12px] text-fg-subtle">a month</span>
                </div>
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-months">Lasts (months)</Label>
              <Input
                id="coupon-months"
                value={f.months}
                onChange={(e) => set("months")(e.target.value)}
                inputMode="numeric"
                className="w-24 font-mono"
                placeholder="Forever"
                disabled={locked}
                aria-describedby="coupon-months-hint"
              />
              <FieldHint id="coupon-months-hint">
                Paid months from the order, 1–36. Empty: the life of the server. A discount covers the server and its included
                IPv4, never extra IPv4 addresses.
              </FieldHint>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-max">Total uses</Label>
              <Input
                id="coupon-max"
                value={f.maxRedemptions}
                onChange={(e) => set("maxRedemptions")(e.target.value)}
                inputMode="numeric"
                className="w-28 font-mono"
                placeholder="No limit"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-starts">Starts (your local time)</Label>
              <Input
                id="coupon-starts"
                type="datetime-local"
                value={f.startsAt}
                onChange={(e) => set("startsAt")(e.target.value)}
              />
              <FieldHint>Empty: from now.</FieldHint>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-ends">Ends (your local time)</Label>
              <Input
                id="coupon-ends"
                type="datetime-local"
                value={f.endsAt}
                onChange={(e) => set("endsAt")(e.target.value)}
              />
              <FieldHint>Last moment to order with it. Empty: no end.</FieldHint>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="coupon-per-org">Uses per organization</Label>
              <Input
                id="coupon-per-org"
                value={f.perOrgLimit}
                onChange={(e) => set("perOrgLimit")(e.target.value)}
                inputMode="numeric"
                className="w-24 font-mono"
              />
            </div>
            <div className="grid content-start gap-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="coupon-new">New customers only</Label>
                <Switch
                  id="coupon-new"
                  checked={f.newCustomersOnly}
                  onCheckedChange={set("newCustomersOnly")}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="coupon-custom">Custom sizes too</Label>
                <Switch
                  id="coupon-custom"
                  checked={f.allowCustom}
                  onCheckedChange={set("allowCustom")}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="coupon-active">Active</Label>
                <Switch id="coupon-active" checked={f.active} onCheckedChange={set("active")} />
              </div>
            </div>
            <fieldset className="grid gap-1.5 sm:col-span-2">
              <legend className="mb-1.5 text-[13px] font-medium text-fg">
                Plans (none ticked: every plan)
              </legend>
              <div className="flex flex-wrap gap-2">
                {plans.map((p) => {
                  const on = f.planSlugs.includes(p.slug);
                  return (
                    <label
                      key={p.slug}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-[12.5px] text-fg-muted hover:bg-surface-2"
                    >
                      <input
                        type="checkbox"
                        className="accent-[var(--color-accent)]"
                        checked={on}
                        onChange={() =>
                          set("planSlugs")(
                            on ? f.planSlugs.filter((s) => s !== p.slug) : [...f.planSlugs, p.slug],
                          )
                        }
                      />
                      {p.name}
                    </label>
                  );
                })}
              </div>
              <FieldHint>
                New customers are organizations that never had a server (staff tests and failed
                builds do not count).
              </FieldHint>
            </fieldset>
          </div>
          {problem ? (
            <p className="text-[12.5px] text-danger" role="alert">
              {problem}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || Boolean(problem)}>
              {coupon ? "Save" : `Create ${what}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The servers ordered with a coupon or offer, loaded when opened. */
function RedemptionsDialog({
  coupon,
  onOpenChange,
}: {
  coupon: AdminVpsCoupon | null;
  onOpenChange: (o: boolean) => void;
}) {
  const { run } = useAction();
  const [rows, setRows] = React.useState<AdminVpsCouponRedemption[] | null>(null);
  const id = coupon?.id ?? null;
  useResetOnChange(id, () => setRows(null));
  React.useEffect(() => {
    if (!id) return;
    let live = true;
    void run(() => listCouponRedemptionsAction(id), { refresh: false }).then((r) => {
      if (live) setRows(r ?? []);
    });
    return () => {
      live = false;
    };
  }, [id, run]);
  return (
    <Dialog open={coupon !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Servers with {coupon?.code ?? coupon?.name}</DialogTitle>
          <DialogDescription>
            Newest first. Servers whose build failed are not counted.
          </DialogDescription>
        </DialogHeader>
        {rows === null ? (
          <p className="py-6 text-center text-[13px] text-fg-subtle">Loading…</p>
        ) : rows.length === 0 ? (
          <EmptyState title="Not used yet" />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <Table>
              <THead>
                <TR>
                  <TH>Organization</TH>
                  <TH>Server</TH>
                  <TH>Discount</TH>
                  <TH>Ends</TH>
                  <TH>Ordered</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-fg">{r.organization.name}</TD>
                    <TD>
                      <span className="font-mono text-[12.5px] text-fg">{r.server.name}</span>
                      {r.server.deleted ? (
                        <Badge variant="neutral" className="ml-1.5">
                          deleted
                        </Badge>
                      ) : null}
                    </TD>
                    <TD className="whitespace-nowrap text-[12.5px] text-fg-muted">
                      −{formatCents(r.discountCents)}/mo of {formatCents(r.listMonthlyCents)}
                    </TD>
                    <TD className="whitespace-nowrap text-[12.5px] text-fg-muted">
                      {!r.discountActive
                        ? "Ended"
                        : r.discountEndsAt
                          ? formatLifecycleDate(r.discountEndsAt)
                          : "Never"}
                    </TD>
                    <TD className="whitespace-nowrap text-[12.5px] text-fg-muted">
                      <TimeAgo date={r.createdAt} />
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
