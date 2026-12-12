"use client";

import { AlertTriangle, Check, Cpu, Disc3, FlaskConical, Gift, Globe2, HardDrive, KeyRound, Loader2, Lock, MapPin, MemoryStick, Monitor, Plus, Server, SlidersHorizontal, Tag, Wallet, X } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { customDiskAtLeast, customImageProblem, deletionDelayText, formatLifecycleDate, normalizeCouponCode, planImageProblem, type VpsCustomSpec } from "@inrent/core";
import type { CreateInstanceInput, OrderCatalog, PublicVpsOffer, VpsOrderPriceInput, VpsOrderPricePreview } from "@inrent/services/vps";
import type { PaymentOptions } from "@/components/billing/checkout";
import { PayShortfall, useTopUp, type FundsCheck } from "@/components/billing/pay-shortfall";
import { SecretReveal, useAction } from "@/components/dashboard/client-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label, NativeSelect } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { discountTerms, discountUntil, offerConditions } from "@/components/vps/discount";
import { formatCents, formatRam, formatTransfer, osIcon } from "@/components/vps/format";
import { IpStepper } from "@/components/vps/ip-stepper";
import { hrefFor } from "@/lib/hosts";
import { savePendingPurchase, takePendingPurchase } from "@/lib/pending-purchase";
import { cn } from "@/lib/utils";
import { createServerAction, previewServerPriceAction } from "../actions";

type Plan = OrderCatalog["plans"][number];

const rupees = (nano: bigint) => `₹${(Number(nano) / 1e9).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function Step({ n, title, description, children }: { n: number; title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="panel rounded-xl p-5">
      <div className="mb-4 flex items-start gap-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-accent/40 bg-accent-soft font-mono text-[12px] font-semibold text-accent">{n}</span>
        <div>
          <h2 className="text-[15px] font-semibold text-fg">{title}</h2>
          {description ? <p className="mt-0.5 text-[13px] text-fg-muted">{description}</p> : null}
        </div>
      </div>
      {children}
    </section>
  );
}

function Choice({ selected, disabled, onClick, children, className }: { selected: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode; className?: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "relative rounded-lg border p-3 text-left transition-[border-color,background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
        selected ? "border-accent/70 bg-accent-soft/60 shadow-[0_0_0_1px_color-mix(in_oklab,var(--color-accent)_45%,transparent)]" : "border-border bg-surface hover:border-border-strong hover:bg-surface-2",
        disabled && "cursor-not-allowed opacity-45 hover:border-border hover:bg-surface",
        className,
      )}
    >
      {selected ? (
        <span className="absolute right-2 top-2 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
          <Check className="size-3" strokeWidth={3} />
        </span>
      ) : null}
      {children}
    </button>
  );
}

/** One dimension of a custom size: a slider with its value, inside the limits staff set. */
function SpecSlider({ id, label, value, min, max, step, unit, onChange }: { id: string; label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (v: number) => void }) {
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <span className="font-mono text-[13px] tabular-nums text-fg">
          {value} {unit}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-valuetext={`${value} ${unit}`}
        className="h-2 w-full cursor-pointer accent-[var(--color-accent)]"
      />
      <div className="flex justify-between text-[11px] text-fg-subtle">
        <span>
          {min} {unit}
        </span>
        <span>
          {max} {unit}
        </span>
      </div>
    </div>
  );
}

/** "Install from ISO (advanced)": a blank server booting an installer. Paid organizations only. */
export interface IsoInstall {
  allowed: boolean;
  /** Customers may add their own ISO links (once paid). */
  customerUrls: boolean;
  isos: Array<{ id: string; name: string; own: boolean; size: string; regions: string[] }>;
}

/** An order as it was when the customer went to pay for it. */
interface PendingOrder {
  orgId: string;
  order: CreateInstanceInput;
  price: VpsOrderPriceInput;
  /** What the page said is charged now: never order for more without asking again. */
  agreedCents: number;
}

type Network = { address: string; prefixLen: number; gateway: string | null; nameservers: string[] } | null;

export function CreateServer({
  catalog,
  sshKeys,
  balanceNano,
  isoInstall,
  offers,
  orgId,
  payment,
  returned,
  deleteDays,
}: {
  catalog: OrderCatalog;
  sshKeys: Array<{ id: string; name: string; fingerprint: string }>;
  balanceNano: string;
  isoInstall: IsoInstall;
  /** Automatic offers open now (no codes): shown as a banner and applied by the price preview. */
  offers: PublicVpsOffer[];
  orgId: string;
  payment: PaymentOptions;
  /** Back from a redirect checkout: "success" or "cancelled". */
  returned: string | null;
  /** Days until a server suspended for billing is deleted (0 = never). */
  deleteDays: number;
}) {
  const router = useRouter();
  const { pending, run } = useAction();
  const topUp = useTopUp(payment);
  // A region can be ordered in when some plan, or the smallest custom size, fits there now.
  const regionOpen = (r: OrderCatalog["regions"][number]) => r.availablePlans.length > 0 || r.customAvailable;
  const sellable = catalog.regions.filter(regionOpen);
  const [region, setRegion] = React.useState(sellable[0]?.slug ?? catalog.regions[0]?.slug ?? "");
  const regionInfo = catalog.regions.find((r) => r.slug === region);
  const imagesHere = catalog.images.filter((i) => regionInfo?.images.includes(i.slug));
  const [image, setImage] = React.useState(imagesHere[0]?.slug ?? "");
  // A blank server installed from an ISO instead of an image.
  const [fromIso, setFromIso] = React.useState(false);
  const isosHere = isoInstall.isos.filter((i) => i.regions.includes(region));
  // Only offered (or promised after the first payment) where INRENT has an ISO to install from.
  const isoOffered = isoInstall.isos.length > 0 || isoInstall.customerUrls;
  const [iso, setIso] = React.useState(isoInstall.isos[0]?.id ?? "");
  const isoInfo = isosHere.find((i) => i.id === iso);
  const [category, setCategory] = React.useState<"SHARED" | "DEDICATED">("SHARED");
  const plansShown = catalog.plans.filter((p) => p.category === category);
  // Only offer a CPU type that has sizes on sale.
  const categories = (["SHARED", "DEDICATED"] as const).filter((c) => catalog.plans.some((p) => p.category === c));
  // A blank server has no image, and so no image minimums.
  const imageInfo = fromIso ? undefined : catalog.images.find((i) => i.slug === image);
  // Why the chosen image cannot run on a plan (Windows Server: 40 GB disk and 2 GB memory), or null.
  const unfitFor = (p: Plan, img = imageInfo) => (img ? planImageProblem(p, img) : null);
  const canOrder = (p: Plan, img = imageInfo) => p.priceMonthlyCents !== null && Boolean(regionInfo?.availablePlans.includes(p.slug)) && !unfitFor(p, img);
  const [plan, setPlan] = React.useState(catalog.plans.find((p) => p.category === "SHARED" && canOrder(p))?.slug ?? "");
  // A custom size (shared CPU): vCPU, memory and SSD inside the limits staff set, priced on the server.
  const customSale = catalog.custom;
  const lim = customSale.limits;
  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
  const [customOn, setCustomOn] = React.useState(false);
  const [spec, setSpec] = React.useState<VpsCustomSpec>(() => ({
    vcpu: clamp(2, lim.vcpuMin, lim.vcpuMax),
    ramGb: clamp(4, lim.ramGbMin, lim.ramGbMax),
    diskGb: customDiskAtLeast(50, lim) ?? lim.diskGbMax,
  }));
  // Coupon: what is typed, and the code applied to the price (checked by the preview).
  const [couponOpen, setCouponOpen] = React.useState(false);
  const [couponText, setCouponText] = React.useState("");
  const [coupon, setCoupon] = React.useState("");
  const [extraWanted, setExtraIps] = React.useState(0);
  // Extra addresses: up to 9, and one free address must be left for the server itself.
  const ipPrice = catalog.ipv4.monthlyCents;
  const maxExtra = ipPrice === null ? 0 : Math.max(0, Math.min(catalog.ipv4.maxPerServer - 1, (regionInfo?.freeIps ?? 0) - 1));
  const extraIps = Math.min(extraWanted, maxExtra);
  const [keys, setKeys] = React.useState<string[]>(sshKeys.length ? [sshKeys[0]!.id] : []);
  const [name, setName] = React.useState(() => `server-${Math.random().toString(36).slice(2, 6)}`);
  const [created, setCreated] = React.useState<{ id: string; name: string; rootPassword: string | null; network: Network; discount: string | null } | null>(null);

  // Changing region keeps the image and size when the new region offers them.
  function chooseRegion(slug: string) {
    const r = catalog.regions.find((x) => x.slug === slug);
    setRegion(slug);
    if (!r) return;
    if (!r.images.includes(image)) setImage(r.images[0] ?? "");
    const isos = isoInstall.isos.filter((i) => i.regions.includes(slug));
    if (!isos.some((i) => i.id === iso)) setIso(isos[0]?.id ?? "");
    const fitsHere = (p: Plan) => p.priceMonthlyCents !== null && r.availablePlans.includes(p.slug);
    const current = catalog.plans.find((p) => p.slug === plan);
    if (!current || !fitsHere(current)) setPlan(catalog.plans.find((p) => p.category === category && fitsHere(p))?.slug ?? "");
    if (customOn && !r.customAvailable) setCustomOn(false);
  }

  // Choosing an image keeps the size when it fits; otherwise the first size that does.
  function chooseImage(slug: string) {
    setFromIso(false);
    setImage(slug);
    const img = catalog.images.find((i) => i.slug === slug);
    const current = catalog.plans.find((p) => p.slug === plan);
    if (!current || !canOrder(current, img)) setPlan(catalog.plans.find((p) => p.category === category && canOrder(p, img))?.slug ?? "");
    // A custom size grows to the image's smallest one (Windows: 2 vCPU, 2 GB).
    const min = img?.customMin;
    if (min) setSpec((s) => ({ vcpu: Math.max(s.vcpu, min.vcpu), ramGb: Math.max(s.ramGb, min.ramGb), diskGb: Math.max(s.diskGb, min.diskGb) }));
    else setCustomOn(false);
  }

  const selectedPlan = catalog.plans.find((p) => p.slug === plan);
  const selectedImage = imageInfo;
  const windows = !fromIso && selectedImage?.os === "windows";
  const loginUser = selectedImage?.defaultUser ?? "root";
  // Custom sizes: on sale, shared CPU only, from the image's smallest size (a blank server has no minimums).
  const customShown = customSale.enabled && category === "SHARED";
  const customMin = imageInfo
    ? imageInfo.customMin
    : { vcpu: lim.vcpuMin, ramGb: lim.ramGbMin, diskGb: lim.diskGbMin, monthlyCents: customSale.fromMonthlyCents };
  const sliderMin = customMin ?? { vcpu: lim.vcpuMin, ramGb: lim.ramGbMin, diskGb: lim.diskGbMin };
  const customUnfit = customImageProblem(spec, imageInfo ?? null);

  // The live price, worked out on the server (createInstance works it out again): list price, the
  // coupon or best automatic offer, the final price and what is due now.
  const previewInput = customOn ? { custom: spec } : plan ? { plan } : null;
  const previewKey = previewInput ? JSON.stringify({ ...previewInput, image: fromIso ? null : image || null, coupon: coupon || null, region, extraIps }) : "";
  // Asks for the price again (the wallet changed).
  const [priceTick, setPriceTick] = React.useState(0);
  const [preview, setPreview] = React.useState<{ key: string; data?: VpsOrderPricePreview; error?: string } | null>(null);
  React.useEffect(() => {
    if (!previewKey) return;
    let live = true;
    const t = setTimeout(async () => {
      const r = await previewServerPriceAction(JSON.parse(previewKey) as VpsOrderPriceInput);
      if (live) setPreview(r.ok ? { key: previewKey, data: r.data } : { key: previewKey, error: r.error });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [previewKey, priceTick]);
  const current = previewKey && preview?.key === previewKey ? preview : null;
  const quote = current?.data ?? null;
  const priceLoading = Boolean(previewKey) && !current;

  const balance = BigInt(quote?.walletNano ?? balanceNano);
  const enough = (quote?.shortfallCents ?? 0) === 0;
  const nameOk = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
  const sizeOk = customOn
    ? Boolean(customShown && regionInfo?.customAvailable && !customUnfit && quote && quote.fitsRegion !== false)
    : Boolean(selectedPlan && canOrder(selectedPlan));
  // A typed code must have been checked and be usable (the order would be refused otherwise).
  const couponOk = !coupon || Boolean(quote && !quote.couponError);
  // The customer has to accept the Acceptable Use Policy before every order.
  const [agreed, setAgreed] = React.useState(false);
  const ready = Boolean(
    regionInfo && (fromIso ? isoInstall.allowed && isoInfo : selectedImage) && sizeOk && couponOk && !current?.error && nameOk && quote && agreed,
  );
  const planNames = new Map(catalog.plans.map((p) => [p.slug, p.name]));

  // Credits may arrive without a payment on this page (a UPI payment INRENT adds by hand): keep
  // looking while the wallet is short.
  const waitingForCredits = ready && !enough && topUp.status === "idle" && !pending;
  React.useEffect(() => {
    if (!waitingForCredits) return;
    const again = () => {
      if (document.visibilityState === "visible") setPriceTick((n) => n + 1);
    };
    const timer = setInterval(again, 20_000);
    window.addEventListener("focus", again);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", again);
    };
  }, [waitingForCredits]);

  function applyCoupon() {
    const code = normalizeCouponCode(couponText);
    if (code) setCoupon(code);
  }

  async function place(order: CreateInstanceInput) {
    const r = await run(() => createServerAction(order), { refresh: false });
    // The price, the wallet or the free addresses may have changed: price it again.
    if (!r) {
      setPreview(null);
      return setPriceTick((n) => n + 1);
    }
    // What the order was actually written with: the discount is chosen again under the coupon locks,
    // so it can differ from the last preview (an offer used up or ended meanwhile).
    setCreated({
      id: r.id,
      name: r.name,
      rootPassword: r.rootPassword,
      network: r.network,
      discount: r.discount ? `${r.discount.name}: ${formatCents(r.priceMonthlyCents)}/mo ${discountUntil(r.discount.endsAt)}` : null,
    });
  }

  /** After a payment: is the credit there, and does the order still cost what the customer agreed to? */
  const continueWith = (p: PendingOrder) => ({
    check: async (): Promise<FundsCheck> => {
      const r = await previewServerPriceAction(p.price);
      if (!r.ok) return null;
      if (r.data.couponError || r.data.dueNowCents > p.agreedCents)
        return { stop: "The price changed while you were paying. Your payment stays in your wallet. Check the new price and create the server." };
      return { shortfallCents: r.data.shortfallCents };
    },
    onFunded: () => place(p.order),
  });

  function submit() {
    if (!ready || !quote || topUp.busy) return;
    // SSH keys do not apply to Windows (Administrator logs in with the password, over RDP), nor to
    // a server installed from an ISO (the login is set up in the installer).
    const order: CreateInstanceInput = {
      name,
      region,
      image,
      ...(customOn ? { custom: spec } : { plan }),
      ...(coupon ? { coupon } : {}),
      sshKeyIds: windows || fromIso ? [] : keys,
      ...(fromIso ? { iso } : {}),
      extraIps,
      maxChargeCents: quote.dueNowCents,
    };
    if (enough) return void place(order);
    const p: PendingOrder = { orgId, order, price: JSON.parse(previewKey) as VpsOrderPriceInput, agreedCents: quote.dueNowCents };
    void topUp.pay(quote.shortfallCents, continueWith(p), { returnTo: "/dashboard/vps/new", beforeRedirect: () => savePendingPurchase("server", p) });
  }

  // Back from a redirect checkout: put the choices back and, if it was paid, carry on with the order.
  React.useEffect(() => {
    if (!returned) return;
    const t = setTimeout(() => {
      window.history.replaceState(null, "", window.location.pathname);
      const p = takePendingPurchase<PendingOrder>("server");
      if (!p || p.orgId !== orgId) return;
      const o = p.order;
      setRegion(o.region);
      setImage(o.image);
      setFromIso(Boolean(o.iso));
      if (o.iso) setIso(o.iso);
      setCustomOn(Boolean(o.custom));
      if (o.custom) setSpec(o.custom);
      if (o.plan) {
        setPlan(o.plan);
        setCategory(catalog.plans.find((x) => x.slug === o.plan)?.category ?? "SHARED");
      }
      setCoupon(o.coupon ?? "");
      setKeys(o.sshKeyIds ?? []);
      setExtraIps(o.extraIps ?? 0);
      setName(o.name);
      if (returned === "success") void topUp.waitForCredit(continueWith(p));
    }, 0);
    return () => clearTimeout(t);
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!catalog.regions.length || !sellable.length) {
    return (
      <div className="panel flex flex-col items-center rounded-xl px-6 py-14 text-center">
        <div className="mb-3 flex size-11 items-center justify-center rounded-lg border border-amber/30 bg-amber-soft">
          <Server className="size-5 text-amber" />
        </div>
        <h2 className="text-[16px] font-semibold text-fg">No capacity to order from yet</h2>
        <p className="mt-1 max-w-md text-sm text-fg-muted">Cloud VPS is being set up on our hardware. As soon as a region has room, you can create servers here — paid from the same wallet as your AI usage.</p>
        <Button asChild variant="secondary" className="mt-5">
          <Link href="/dashboard/vps">Back to servers</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      {/* The choices stay as they were paid for while a payment is on its way. */}
      <div className={cn("grid content-start gap-4", topUp.status !== "idle" && "opacity-60")} inert={topUp.status !== "idle" || pending}>
        {offers.length ? (
          <section aria-label="Offers" className="flex items-start gap-3 rounded-lg border border-accent/30 bg-accent-soft px-4 py-3 text-[13px]" data-testid="vps-offers">
            <Gift className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
            <ul className="grid gap-1.5">
              {offers.map((o) => {
                const conditions = offerConditions(o, planNames);
                return (
                  <li key={o.id} className="text-fg-muted">
                    <span className="font-medium text-fg">{o.name}:</span> {discountTerms(o)}, applied automatically
                    {conditions.length ? ` (${conditions.join(", ")})` : ""}.{o.description ? <span className="block text-[12.5px] text-fg-subtle">{o.description}</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        <Step n={1} title="Region" description="Where the server runs. Pick the one closest to your users.">
          <div role="radiogroup" aria-label="Region" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {catalog.regions.map((r) => (
              <Choice key={r.slug} selected={r.slug === region} disabled={!regionOpen(r)} onClick={() => chooseRegion(r.slug)}>
                <div className="flex items-center gap-2 pr-5">
                  <MapPin className="size-4 text-fg-subtle" />
                  <span className="text-[14px] font-medium text-fg">{r.name}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-fg-subtle">
                  {r.city}
                  {r.simulated ? (
                    <Badge variant="outline">
                      <FlaskConical /> Simulated
                    </Badge>
                  ) : null}
                  {!regionOpen(r) ? <Badge variant="neutral">Full</Badge> : null}
                </div>
              </Choice>
            ))}
          </div>
          {regionInfo?.simulated ? (
            <p className="mt-3 flex items-start gap-1.5 text-[12.5px] text-amber">
              <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
              This region runs on a simulator for development: the server is not a real machine, but billing and every action behave as in production.
            </p>
          ) : null}
        </Step>

        <Step n={2} title="Image" description="The operating system installed on the server. You log in as root on Linux, as Administrator on Windows.">
          <div role="radiogroup" aria-label="Image" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {catalog.images.map((i) => {
              const here = imagesHere.some((x) => x.slug === i.slug);
              return (
                <Choice key={i.slug} selected={!fromIso && i.slug === image} disabled={!here} onClick={() => chooseImage(i.slug)}>
                  <div className="flex items-center gap-2.5 pr-5">
                    <span className="flex size-8 items-center justify-center rounded-md border border-border-strong bg-surface-2 font-display text-[14px] font-semibold text-fg">{osIcon(i.family)}</span>
                    <div>
                      <div className="text-[14px] font-medium text-fg">{i.name}</div>
                      <div className="text-[12px] text-fg-subtle">{here ? `min ${i.minDiskGb} GB disk${i.minRamMb ? `, ${formatRam(i.minRamMb)} RAM` : ""}` : "Not in this region"}</div>
                    </div>
                  </div>
                </Choice>
              );
            })}
            {isoOffered ? (
              <Choice
                selected={fromIso}
                disabled={!isoInstall.allowed || !isosHere.length}
                onClick={() => {
                  setFromIso(true);
                  if (!isosHere.some((i) => i.id === iso)) setIso(isosHere[0]?.id ?? "");
                }}
              >
                <div className="flex items-center gap-2.5 pr-5">
                  <span className="flex size-8 items-center justify-center rounded-md border border-dashed border-border-strong bg-surface-2 text-fg-muted">
                    {isoInstall.allowed ? <Disc3 className="size-4" /> : <Lock className="size-4" />}
                  </span>
                  <div>
                    <div className="text-[14px] font-medium text-fg">Install from ISO</div>
                    <div className="text-[12px] text-fg-subtle">
                      {!isoInstall.allowed ? "After your first payment" : isosHere.length ? "Advanced: empty disk" : "Not in this region"}
                    </div>
                  </div>
                </div>
              </Choice>
            ) : null}
          </div>
          {!isoInstall.allowed && isoOffered ? (
            <p className="mt-3 flex items-start gap-1.5 text-[12.5px] text-fg-subtle" data-testid="iso-install-locked">
              <Lock className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Installing your own operating system from an ISO is available once your organization has made its first payment.{" "}
                <Link href="/dashboard/billing" className="font-medium text-fg underline underline-offset-2">
                  Add credits
                </Link>
              </span>
            </p>
          ) : null}
          {fromIso ? (
            <div className="mt-4 grid gap-3 rounded-lg border border-border bg-surface-2 p-4" data-testid="iso-install">
              <div className="grid max-w-md gap-1.5">
                <Label htmlFor="install-iso">ISO</Label>
                <NativeSelect id="install-iso" value={iso} onChange={(e) => setIso(e.target.value)}>
                  {isosHere.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                      {i.own ? " (yours)" : ""} · {i.size}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <ul className="grid list-disc gap-1.5 pl-4 text-[12.5px] text-fg-muted">
                <li>The server gets an empty disk of the size you choose and starts the ISO&apos;s installer. You run it in the browser Screen console.</li>
                <li>INRENT sets no password and adds no SSH keys: you create your login in the installer.</li>
                <li>There is no DHCP: enter the address, gateway and name servers shown after you create the server.</li>
                <li>You can reinstall it with one of the images above at any time.</li>
              </ul>
            </div>
          ) : null}
        </Step>

        <Step n={3} title="Size" description="Paid monthly in advance from your wallet. One public IPv4 address is included in every price.">
          {categories.length > 1 ? (
          <div role="tablist" aria-label="CPU type" className="mb-3 inline-flex h-9 items-center rounded-md border border-border bg-surface p-0.5">
            {categories.map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={category === c}
                onClick={() => {
                  setCategory(c);
                  setPlan(catalog.plans.find((p) => p.category === c && canOrder(p))?.slug ?? "");
                  if (c !== "SHARED") setCustomOn(false);
                }}
                className={cn("rounded px-3 py-1.5 text-[13px] font-medium transition-colors", category === c ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted")}
              >
                {c === "SHARED" ? "Shared CPU" : "Dedicated CPU"}
              </button>
            ))}
          </div>
          ) : null}
          <p className="mb-3 text-[12.5px] text-fg-subtle">{category === "SHARED" ? "Great value for websites, APIs and dev boxes. vCPUs share physical cores fairly." : "Whole CPU cores reserved for you: steady performance for databases and heavy builds."}</p>
          <div role="radiogroup" aria-label="Size" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {plansShown.map((p) => {
              const ok = canOrder(p);
              return (
                <Choice
                  key={p.slug}
                  selected={!customOn && p.slug === plan}
                  disabled={!ok}
                  onClick={() => {
                    setPlan(p.slug);
                    setCustomOn(false);
                  }}
                  className="p-4"
                >
                  <div className="flex items-baseline justify-between gap-2 pr-5">
                    <span className="text-[14px] font-semibold text-fg">{p.name}</span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-1">
                    <span className="font-display text-[1.4rem] font-semibold tabular-nums text-fg">{formatCents(p.priceMonthlyCents)}</span>
                    <span className="text-[12px] text-fg-subtle">/mo</span>
                  </div>
                  <div className="text-[11.5px] text-fg-subtle">{p.priceMonthlyCents === null ? "Not on sale yet" : "1 public IPv4 included"}</div>
                  <ul className="mt-3 grid gap-1 text-[12.5px] text-fg-muted">
                    <li className="flex items-center gap-1.5">
                      <Cpu className="size-3.5 text-fg-subtle" /> {p.vcpu} {p.category === "DEDICATED" ? "dedicated" : "shared"} vCPU
                    </li>
                    <li className="flex items-center gap-1.5">
                      <MemoryStick className="size-3.5 text-fg-subtle" /> {formatRam(p.ramMb)} RAM
                    </li>
                    <li className="flex items-center gap-1.5">
                      <HardDrive className="size-3.5 text-fg-subtle" /> {p.diskGb} GB SSD
                    </li>
                    <li className="flex items-center gap-1.5">
                      <Globe2 className="size-3.5 text-fg-subtle" /> {formatTransfer(p.bandwidthGb)} transfer/month
                    </li>
                  </ul>
                  {unfitFor(p) ? (
                    <div className="mt-2 text-[11.5px] text-amber">{unfitFor(p)}</div>
                  ) : !ok && p.priceMonthlyCents !== null ? (
                    <div className="mt-2 text-[11.5px] text-amber">No room in this region</div>
                  ) : windows && p.windowsLicenseMonthlyCents ? (
                    <div className="mt-2 text-[11.5px] text-fg-subtle">+ {formatCents(p.windowsLicenseMonthlyCents)}/mo Windows licence</div>
                  ) : windows ? (
                    <div className="mt-2 text-[11.5px] text-fg-subtle">Windows licence included in plan price</div>
                  ) : null}
                </Choice>
              );
            })}
            {customShown ? (
              <Choice
                selected={customOn}
                disabled={!customMin || !regionInfo?.customAvailable}
                onClick={() => setCustomOn(true)}
                className="border-dashed p-4"
              >
                <div className="flex items-center gap-1.5 pr-5 text-[14px] font-semibold text-fg">
                  <SlidersHorizontal className="size-3.5 text-fg-subtle" /> Custom size
                </div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="text-[12px] text-fg-subtle">from</span>
                  <span className="font-display text-[1.4rem] font-semibold tabular-nums text-fg">{formatCents(customMin?.monthlyCents ?? customSale.fromMonthlyCents)}</span>
                  <span className="text-[12px] text-fg-subtle">/mo</span>
                </div>
                <p className="mt-3 text-[12.5px] text-fg-muted">
                  Choose your own vCPU ({sliderMin.vcpu}–{lim.vcpuMax}), memory ({sliderMin.ramGb}–{lim.ramGbMax} GB) and SSD ({sliderMin.diskGb}–{lim.diskGbMax} GB).
                </p>
                {!customMin ? (
                  <div className="mt-2 text-[11.5px] text-amber">No custom size is big enough for {imageInfo?.name}</div>
                ) : !regionInfo?.customAvailable ? (
                  <div className="mt-2 text-[11.5px] text-amber">No room in this region</div>
                ) : null}
              </Choice>
            ) : null}
          </div>
          {customOn ? (
            <div className="mt-4 grid gap-4 rounded-lg border border-border bg-surface-2 p-4" data-testid="custom-size">
              <div className="grid gap-4 sm:grid-cols-3">
                <SpecSlider id="custom-vcpu" label="vCPU" unit="vCPU" value={spec.vcpu} min={sliderMin.vcpu} max={lim.vcpuMax} step={1} onChange={(v) => setSpec((x) => ({ ...x, vcpu: v }))} />
                <SpecSlider id="custom-ram" label="Memory" unit="GB" value={spec.ramGb} min={sliderMin.ramGb} max={lim.ramGbMax} step={1} onChange={(v) => setSpec((x) => ({ ...x, ramGb: v }))} />
                <SpecSlider id="custom-disk" label="SSD" unit="GB" value={spec.diskGb} min={sliderMin.diskGb} max={lim.diskGbMax} step={lim.diskGbStep} onChange={(v) => setSpec((x) => ({ ...x, diskGb: v }))} />
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-3" aria-live="polite">
                <span className="text-[12.5px] text-fg-muted">
                  {spec.vcpu} shared vCPU · {spec.ramGb} GB memory · {spec.diskGb} GB SSD{quote ? ` · ${formatTransfer(quote.bandwidthGb)} transfer/month` : ""}
                </span>
                <span className="flex items-baseline gap-1">
                  {priceLoading ? <Loader2 className="size-3.5 animate-spin self-center text-fg-subtle" aria-label="Updating price" /> : null}
                  <span className="font-display text-[1.3rem] font-semibold tabular-nums text-fg">{quote ? formatCents(quote.monthlyCents) : "—"}</span>
                  <span className="text-[12px] text-fg-subtle">/mo</span>
                </span>
              </div>
              {customUnfit || current?.error || quote?.fitsRegion === false ? (
                <p className="flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  {customUnfit ?? current?.error ?? `No room for this size in ${regionInfo?.name ?? "this region"} right now. Try a smaller size or another region.`}
                </p>
              ) : null}
            </div>
          ) : !customOn && current?.error ? (
            <p className="mt-3 flex items-start gap-2 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-[12.5px] text-amber">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {current.error}
            </p>
          ) : null}
        </Step>

        <Step n={4} title="Public IPv4 addresses" description="Every server comes with one. Add more to host several sites or services on their own address.">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3" data-testid="extra-ips">
            <span className="inline-flex items-center gap-1.5 text-[13.5px] text-fg">
              <Check className="size-4 text-accent" aria-hidden /> 1 included
            </span>
            {ipPrice === null ? (
              <span className="text-[13px] text-fg-muted">Extra addresses are not on sale right now.</span>
            ) : (
              <span className="inline-flex flex-wrap items-center gap-3">
                <span className="text-[13.5px] text-fg">Extra</span>
                <IpStepper label="Extra IPv4 addresses" value={extraIps} max={maxExtra} onChange={setExtraIps} />
                <span className="text-[13px] text-fg-muted">+{formatCents(ipPrice)}/month each</span>
              </span>
            )}
          </div>
          {ipPrice !== null ? (
            <p className="mt-3 text-[12.5px] text-fg-subtle">
              {maxExtra === 0
                ? "No extra addresses are free in this region right now."
                : maxExtra < catalog.ipv4.maxPerServer - 1
                  ? `Up to ${maxExtra} extra ${maxExtra === 1 ? "address is" : "addresses are"} free in this region right now.`
                  : `Up to ${maxExtra} extra addresses per server.`}{" "}
              You can add or remove addresses later. Coupons and offers do not apply to extra addresses.
            </p>
          ) : null}
        </Step>

        <Step
          n={5}
          title="Authentication"
          description={
            fromIso
              ? "You set up your login in the installer."
              : windows
                ? "You log in as Administrator with a strong password that is generated and shown to you once."
                : "SSH keys are the safest way in. A root password is also generated and shown to you once."
          }
        >
          {fromIso ? (
            <p className="text-[13px] text-fg-muted">INRENT does not set a password or add SSH keys on a server you install from an ISO: the installer asks you for them.</p>
          ) : windows ? (
            <p className="text-[13px] text-fg-muted">SSH keys do not apply to Windows. Connect with Remote Desktop (or the browser Screen console) as Administrator; the server page has a ready-made .rdp file.</p>
          ) : sshKeys.length ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {sshKeys.map((k) => {
                const on = keys.includes(k.id);
                return (
                  <label key={k.id} className={cn("flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors", on ? "border-accent/60 bg-accent-soft/50" : "border-border hover:bg-surface-2")}>
                    <input type="checkbox" className="mt-0.5 accent-[var(--color-accent)]" checked={on} onChange={() => setKeys((ks) => (on ? ks.filter((x) => x !== k.id) : [...ks, k.id]))} />
                    <span className="min-w-0">
                      <span className="block text-[13.5px] font-medium text-fg">{k.name}</span>
                      <span className="block truncate font-mono text-[11.5px] text-fg-subtle">{k.fingerprint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="text-[13px] text-fg-muted">No SSH keys yet. You can sign in with the root password, or add a key first.</p>
          )}
          {windows || fromIso ? null : (
            <Button asChild variant="ghost" size="sm" className="mt-3">
              <Link href="/dashboard/vps/ssh-keys">
                <Plus /> Add an SSH key
              </Link>
            </Button>
          )}
        </Step>

        <Step n={6} title="Hostname" description="Lowercase letters, digits and hyphens. Also used as the server's name in the console.">
          <div className="max-w-sm">
            <Label htmlFor="hostname">Hostname</Label>
            <Input id="hostname" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} className="mt-1.5 font-mono" maxLength={63} autoComplete="off" spellCheck={false} />
            {!nameOk ? <FieldHint className="text-danger">Use a–z, 0–9 and hyphens; start and end with a letter or digit.</FieldHint> : null}
          </div>
        </Step>
      </div>

      <aside className="lg:sticky lg:top-20 lg:self-start">
        <div className="panel hairline-top overflow-hidden rounded-xl">
          <div className="border-b border-border px-5 py-4">
            <h2 className="text-[15px] font-semibold text-fg">Summary</h2>
          </div>
          <dl className="grid gap-2.5 px-5 py-4 text-[13px]">
            {[
              ["Region", regionInfo?.name ?? "—"],
              fromIso ? ["Install from", isoInfo?.name ?? "—"] : ["Image", selectedImage?.name ?? "—"],
              ["Size", customOn ? `Custom · ${spec.vcpu} vCPU · ${spec.ramGb} GB · ${spec.diskGb} GB` : selectedPlan ? `${selectedPlan.vcpu} vCPU · ${formatRam(selectedPlan.ramMb)} · ${selectedPlan.diskGb} GB` : "—"],
              ["Public IPv4", extraIps ? `1 included + ${extraIps} extra` : "1 included"],
              fromIso
                ? ["Login", "Set in the installer"]
                : windows
                  ? ["Login", "Administrator (password)"]
                  : ["SSH keys", keys.length ? `${keys.length} selected` : "Password only"],
            ].map(([k, v]) => (
              <div key={k} className="flex items-start justify-between gap-3">
                <dt className="text-fg-subtle">{k}</dt>
                <dd className="text-right text-fg">{v}</dd>
              </div>
            ))}
          </dl>
          <div className="border-t border-border px-5 py-4">
            <div className="mb-3" inert={topUp.status !== "idle" || pending}>
              {coupon ? (
                <div className="grid gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[12.5px] text-fg-muted">
                      <Tag className="size-3.5 text-fg-subtle" /> Coupon <span className="font-mono text-fg">{coupon}</span>
                      {quote && !quote.couponError ? <Badge variant="success">Applied</Badge> : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Remove coupon"
                      onClick={() => {
                        setCoupon("");
                        setCouponText("");
                      }}
                    >
                      <X />
                    </Button>
                  </div>
                  {quote?.couponError ? (
                    <p className="text-[12px] text-danger" role="alert">
                      {quote.couponError} Remove it to order without it.
                    </p>
                  ) : null}
                </div>
              ) : couponOpen ? (
                <form
                  className="grid gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    applyCoupon();
                  }}
                >
                  <Label htmlFor="coupon">Coupon code</Label>
                  <div className="flex gap-2">
                    <Input
                      id="coupon"
                      value={couponText}
                      onChange={(e) => setCouponText(e.target.value.toUpperCase())}
                      className="h-9 font-mono uppercase"
                      maxLength={32}
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus
                    />
                    <Button type="submit" variant="secondary" size="sm" className="h-9" disabled={!couponText.trim()}>
                      Apply
                    </Button>
                  </div>
                  {offers.length ? <FieldHint>A code replaces any automatic offer. One discount per server.</FieldHint> : null}
                </form>
              ) : (
                <button type="button" className="text-[12.5px] font-medium text-fg-muted underline underline-offset-2 hover:text-fg" onClick={() => setCouponOpen(true)}>
                  Have a coupon code?
                </button>
              )}
            </div>
            {quote ? (
              <dl className="mb-3 grid gap-1.5 text-[13px]" data-testid="price-breakdown">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-fg-subtle">Server with 1 IPv4</dt>
                  <dd className="tabular-nums text-fg">{formatCents(quote.listMonthlyCents)}</dd>
                </div>
                {quote.discount ? (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="min-w-0 break-words text-fg-subtle">{quote.discount.source === "code" ? `Coupon ${quote.discount.code ?? ""}` : quote.discount.name}</dt>
                    <dd className="shrink-0 tabular-nums text-accent">−{formatCents(quote.discount.savingMonthlyCents)}</dd>
                  </div>
                ) : null}
                {quote.extraIps ? (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-fg-subtle">
                      {quote.extraIps} extra IPv4 × {formatCents(quote.extraIpUnitCents)}
                    </dt>
                    <dd className="tabular-nums text-fg">{formatCents(quote.extraIpsCents)}</dd>
                  </div>
                ) : null}
              </dl>
            ) : null}
            <div className="flex items-baseline justify-between border-t border-border pt-3">
              <span className="text-[13px] font-medium text-fg">Due now</span>
              <span className="flex items-baseline gap-1.5">
                {priceLoading ? <Loader2 className="size-3.5 animate-spin self-center text-fg-subtle" aria-label="Updating price" /> : null}
                <span className="font-display text-[1.6rem] font-semibold tabular-nums text-fg" data-testid="due-now">
                  {formatCents(quote?.dueNowCents)}
                </span>
              </span>
            </div>
            {quote ? (
              <p className="mt-1 text-[12.5px] text-fg-muted" data-testid="renewal">
                Then {formatCents(quote.renewalMonthlyCents)} every month, next on {formatLifecycleDate(quote.renewsAt)}.
              </p>
            ) : null}
            {quote?.discount ? (
              <p className="mt-2 text-[12px] text-fg-muted" data-testid="discount-note">
                {discountTerms(quote.discount)}
                {quote.discount.endsAt ? `, ${discountUntil(quote.discount.endsAt)}. Then ${formatCents(quote.listMonthlyCents + quote.extraIpsCents)}/mo` : ""}.
                {quote.discount.source === "offer" ? " Applied automatically; a coupon code replaces it." : ""}
              </p>
            ) : null}
            {windows && quote ? (
              <p className="mt-1 text-[12px] text-fg-subtle">
                {quote.licenseMonthlyCents > 0
                  ? `Includes the Windows licence, ${formatCents(quote.licenseMonthlyCents)}/mo${quote.discount ? ", which is never discounted" : ""}.`
                  : "Windows licence included in the price."}
              </p>
            ) : null}
            <div className="mt-4 flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[12.5px] text-fg-muted">
              <Wallet className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Wallet balance <strong className="font-semibold">{rupees(balance)}</strong>. Paid from the same wallet as your AI usage.
              </span>
            </div>
            <label className="mt-4 flex cursor-pointer items-start gap-2 text-[12.5px] text-fg-muted" data-testid="accept-aup">
              <input
                type="checkbox"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                disabled={pending || topUp.status !== "idle"}
              />
              <span>
                I agree to the{" "}
                <a href={hrefFor("/terms")} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-fg">
                  Terms
                </a>{" "}
                and the{" "}
                <a href={hrefFor("/acceptable-use")} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-fg">
                  Acceptable Use Policy
                </a>
                . A server used for spam, attacks, scanning or other abuse is suspended without a refund.
              </span>
            </label>
            <div className="mt-4">
              {(enough && topUp.status === "idle") || pending ? (
                <Button className="w-full" size="lg" disabled={!ready || pending} onClick={submit}>
                  <Server /> {pending ? "Creating…" : "Create server"}
                </Button>
              ) : (
                <PayShortfall topUp={topUp} payment={payment} shortfallCents={quote?.shortfallCents ?? 0} verb="create" size="lg" disabled={!ready} onPay={submit} />
              )}
            </div>
            <p className="mt-3 text-[11.5px] text-fg-subtle">
              Paid monthly in advance. If your wallet does not cover the next month, the server is powered off when the paid month ends
              {deleteDays ? ` and deleted with all its data ${deletionDelayText(deleteDays)} later` : ""}. Delete it any time: there is no refund for a part month.
            </p>
          </div>
        </div>
      </aside>

      <Dialog open={Boolean(created)} onOpenChange={(o) => (!o && created ? router.push(hrefFor(`/dashboard/vps/${created.id}`)) : undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{created?.name} is being created</DialogTitle>
            <DialogDescription>
              {created && !created.rootPassword
                ? `It starts ${isoInfo?.name ?? "the ISO"} with an empty disk, usually within a minute. There is no root password: you set your login in the installer, which runs in the Screen console.`
                : windows
                  ? "Windows needs about 5–10 minutes to finish its first-boot setup. Save the Administrator password now — it is shown only once and INRENT does not keep a readable copy."
                  : "It is usually running within a minute. Save the root password now — it is shown only once and INRENT does not keep a readable copy."}
            </DialogDescription>
          </DialogHeader>
          {created?.discount ? (
            <p className="flex items-start gap-2 rounded-md border border-accent/30 bg-accent-soft px-3 py-2 text-[12.5px] text-fg-muted">
              <Tag className="mt-0.5 size-3.5 shrink-0 text-accent" /> {created.discount}
            </p>
          ) : null}
          {created?.rootPassword ? (
            <SecretReveal secret={created.rootPassword} label={windows ? `${loginUser} password` : "Root password"} hashedOnly={false} />
          ) : null}
          {created && !created.rootPassword ? (
            <div className="grid gap-2 text-[12.5px] text-fg-muted" data-testid="blank-created">
              {created.network ? (
                <>
                  <p>Enter these network settings in the installer (there is no DHCP):</p>
                  <dl className="grid gap-1 rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-[12px] text-fg">
                    <div>
                      <dt className="inline text-fg-subtle">Address </dt>
                      <dd className="inline">
                        {created.network.address}/{created.network.prefixLen}
                      </dd>
                    </div>
                    {created.network.gateway ? (
                      <div>
                        <dt className="inline text-fg-subtle">Gateway </dt>
                        <dd className="inline">{created.network.gateway}</dd>
                      </div>
                    ) : null}
                    <div>
                      <dt className="inline text-fg-subtle">Name servers </dt>
                      <dd className="inline">{created.network.nameservers.join(", ")}</dd>
                    </div>
                  </dl>
                </>
              ) : null}
              <p>When the installation has finished, eject the ISO from the server page so it boots only from its disk.</p>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-[12.5px] text-fg-muted">
              <KeyRound className="mt-0.5 size-3.5 shrink-0" />
              {windows
                ? "Connect with Remote Desktop as Administrator once the server page shows it as ready."
                : keys.length
                  ? "Your SSH key is installed too: ssh root@<ip> works as soon as it is running."
                  : "Tip: add an SSH key next time and you will not need a password."}
            </div>
          )}
          <DialogFooter>
            {created && !created.rootPassword ? (
              <Button variant="secondary" onClick={() => router.push(hrefFor(`/dashboard/vps/${created.id}/console?view=screen`))}>
                <Monitor /> Open the Screen console
              </Button>
            ) : null}
            <Button onClick={() => created && router.push(hrefFor(`/dashboard/vps/${created.id}`))}>Go to server</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
