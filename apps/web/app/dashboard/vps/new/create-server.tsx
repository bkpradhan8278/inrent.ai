"use client";

import { AlertTriangle, Check, Cpu, FlaskConical, Globe2, HardDrive, KeyRound, MapPin, MemoryStick, Plus, Server, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { planImageProblem } from "@inrent/core";
import type { OrderCatalog } from "@inrent/services/vps";
import { SecretReveal, useAction } from "@/components/dashboard/client-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldHint, Input, Label } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { formatCents, formatHourly, formatRam, formatTransfer, osIcon } from "@/components/vps/format";
import { hrefFor } from "@/lib/hosts";
import { cn } from "@/lib/utils";
import { createServerAction } from "../actions";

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

export function CreateServer({ catalog, sshKeys, balanceNano }: { catalog: OrderCatalog; sshKeys: Array<{ id: string; name: string; fingerprint: string }>; balanceNano: string }) {
  const router = useRouter();
  const { pending, run } = useAction();
  const sellable = catalog.regions.filter((r) => r.availablePlans.length > 0);
  const [region, setRegion] = React.useState(sellable[0]?.slug ?? catalog.regions[0]?.slug ?? "");
  const regionInfo = catalog.regions.find((r) => r.slug === region);
  const imagesHere = catalog.images.filter((i) => regionInfo?.images.includes(i.slug));
  const [image, setImage] = React.useState(imagesHere[0]?.slug ?? "");
  const [category, setCategory] = React.useState<"SHARED" | "DEDICATED">("SHARED");
  const plansShown = catalog.plans.filter((p) => p.category === category);
  // Only offer a CPU type that has sizes on sale.
  const categories = (["SHARED", "DEDICATED"] as const).filter((c) => catalog.plans.some((p) => p.category === c));
  const imageInfo = catalog.images.find((i) => i.slug === image);
  // Why the chosen image cannot run on a plan (Windows Server: 40 GB disk, 2 GB memory, and a plan
  // its licence is sold on), or null.
  const unfitFor = (p: Plan, img = imageInfo) => (img ? planImageProblem(p, img, { customer: true }) : null);
  const canOrder = (p: Plan, img = imageInfo) => p.priceMonthlyCents !== null && Boolean(regionInfo?.availablePlans.includes(p.slug)) && !unfitFor(p, img);
  const [plan, setPlan] = React.useState(catalog.plans.find((p) => p.category === "SHARED" && canOrder(p))?.slug ?? "");
  const [keys, setKeys] = React.useState<string[]>(sshKeys.length ? [sshKeys[0]!.id] : []);
  const [name, setName] = React.useState(() => `server-${Math.random().toString(36).slice(2, 6)}`);
  const [created, setCreated] = React.useState<{ id: string; name: string; rootPassword: string } | null>(null);

  // Changing region keeps the image and size when the new region offers them.
  function chooseRegion(slug: string) {
    const r = catalog.regions.find((x) => x.slug === slug);
    setRegion(slug);
    if (!r) return;
    if (!r.images.includes(image)) setImage(r.images[0] ?? "");
    const fitsHere = (p: Plan) => p.priceMonthlyCents !== null && r.availablePlans.includes(p.slug);
    const current = catalog.plans.find((p) => p.slug === plan);
    if (!current || !fitsHere(current)) setPlan(catalog.plans.find((p) => p.category === category && fitsHere(p))?.slug ?? "");
  }

  // Choosing an image keeps the size when it fits; otherwise the first size that does.
  function chooseImage(slug: string) {
    setImage(slug);
    const img = catalog.images.find((i) => i.slug === slug);
    const current = catalog.plans.find((p) => p.slug === plan);
    if (!current || !canOrder(current, img)) setPlan(catalog.plans.find((p) => p.category === category && canOrder(p, img))?.slug ?? "");
  }

  const selectedPlan = catalog.plans.find((p) => p.slug === plan);
  const selectedImage = imageInfo;
  const windows = selectedImage?.os === "windows";
  const loginUser = selectedImage?.defaultUser ?? "root";
  const licenseCents = windows ? (selectedPlan?.windowsLicenseMonthlyCents ?? 0) : 0;
  const balance = BigInt(balanceNano);
  const deposit = selectedPlan?.hourlyNano ? BigInt(selectedPlan.hourlyNano) * 24n : 0n;
  const enough = balance >= deposit;
  const nameOk = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
  const ready = Boolean(regionInfo && selectedImage && selectedPlan && canOrder(selectedPlan) && nameOk && enough);

  async function submit() {
    if (!ready) return;
    // SSH keys do not apply to Windows (Administrator logs in with the password, over RDP).
    const r = await run(() => createServerAction({ name, region, image, plan, sshKeyIds: windows ? [] : keys }), { refresh: false });
    if (r) setCreated(r);
  }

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
      <div className="grid gap-4">
        <Step n={1} title="Region" description="Where the server runs. Pick the one closest to your users.">
          <div role="radiogroup" aria-label="Region" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {catalog.regions.map((r) => (
              <Choice key={r.slug} selected={r.slug === region} disabled={!r.availablePlans.length} onClick={() => chooseRegion(r.slug)}>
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
                  {!r.availablePlans.length ? <Badge variant="neutral">Full</Badge> : null}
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
                <Choice key={i.slug} selected={i.slug === image} disabled={!here} onClick={() => chooseImage(i.slug)}>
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
          </div>
        </Step>

        <Step n={3} title="Size" description="Charged by the hour while the server exists (running or off), never more than the monthly price.">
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
                <Choice key={p.slug} selected={p.slug === plan} disabled={!ok} onClick={() => setPlan(p.slug)} className="p-4">
                  <div className="flex items-baseline justify-between gap-2 pr-5">
                    <span className="text-[14px] font-semibold text-fg">{p.name}</span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-1">
                    <span className="font-display text-[1.4rem] font-semibold tabular-nums text-fg">{formatCents(p.priceMonthlyCents)}</span>
                    <span className="text-[12px] text-fg-subtle">/mo</span>
                  </div>
                  <div className="text-[11.5px] text-fg-subtle">{p.hourlyNano ? `${formatHourly(p.hourlyNano)}/hour` : "Not on sale yet"}</div>
                  <ul className="mt-3 grid gap-1 text-[12.5px] text-fg-muted">
                    <li className="flex items-center gap-1.5">
                      <Cpu className="size-3.5 text-fg-subtle" /> {p.vcpu} {p.category === "DEDICATED" ? "dedicated" : "shared"} vCPU
                    </li>
                    <li className="flex items-center gap-1.5">
                      <MemoryStick className="size-3.5 text-fg-subtle" /> {formatRam(p.ramMb)} RAM
                    </li>
                    <li className="flex items-center gap-1.5">
                      <HardDrive className="size-3.5 text-fg-subtle" /> {p.diskGb} GB NVMe
                    </li>
                    <li className="flex items-center gap-1.5">
                      <Globe2 className="size-3.5 text-fg-subtle" /> {formatTransfer(p.bandwidthGb)} transfer
                    </li>
                  </ul>
                  {unfitFor(p) ? (
                    <div className="mt-2 text-[11.5px] text-amber">{unfitFor(p)}</div>
                  ) : !ok && p.priceMonthlyCents !== null ? (
                    <div className="mt-2 text-[11.5px] text-amber">No room in this region</div>
                  ) : windows && p.windowsLicenseMonthlyCents ? (
                    <div className="mt-2 text-[11.5px] text-fg-subtle">+ {formatCents(p.windowsLicenseMonthlyCents)}/mo Windows licence</div>
                  ) : null}
                </Choice>
              );
            })}
          </div>
        </Step>

        <Step n={4} title="Authentication" description={windows ? "You log in as Administrator with a strong password that is generated and shown to you once." : "SSH keys are the safest way in. A root password is also generated and shown to you once."}>
          {windows ? (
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
          {windows ? null : (
            <Button asChild variant="ghost" size="sm" className="mt-3">
              <Link href="/dashboard/vps/ssh-keys">
                <Plus /> Add an SSH key
              </Link>
            </Button>
          )}
        </Step>

        <Step n={5} title="Hostname" description="Lowercase letters, digits and hyphens. Also used as the server's name in the console.">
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
              ["Image", selectedImage?.name ?? "—"],
              ["Size", selectedPlan ? `${selectedPlan.vcpu} vCPU · ${formatRam(selectedPlan.ramMb)} · ${selectedPlan.diskGb} GB` : "—"],
              ["Network", "1 public IPv4"],
              windows ? ["Login", "Administrator (password)"] : ["SSH keys", keys.length ? `${keys.length} selected` : "Password only"],
            ].map(([k, v]) => (
              <div key={k} className="flex items-start justify-between gap-3">
                <dt className="text-fg-subtle">{k}</dt>
                <dd className="text-right text-fg">{v}</dd>
              </div>
            ))}
          </dl>
          <div className="border-t border-border px-5 py-4">
            <div className="flex items-baseline justify-between">
              <span className="text-[13px] text-fg-subtle">Monthly</span>
              <span className="font-display text-[1.6rem] font-semibold tabular-nums text-fg">{formatCents(selectedPlan && selectedPlan.priceMonthlyCents !== null ? selectedPlan.priceMonthlyCents + licenseCents : null)}</span>
            </div>
            <div className="text-right text-[12px] text-fg-subtle">{selectedPlan?.hourlyNano ? `${formatHourly(selectedPlan.hourlyNano)} per hour, capped at the monthly price` : null}</div>
            <div className={cn("mt-4 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-[12.5px]", enough ? "border-border bg-surface-2 text-fg-muted" : "border-amber/30 bg-amber-soft text-amber")}>
              {enough ? <Wallet className="mt-0.5 size-3.5 shrink-0" /> : <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />}
              <span>
                Wallet balance <strong className="font-semibold">{rupees(balance)}</strong>.{" "}
                {enough ? "Paid from the same wallet as your AI usage." : <>You need at least {rupees(deposit)} (one day of this server). <Link href="/dashboard/billing" className="underline underline-offset-2">Add credits</Link></>}
              </span>
            </div>
            <Button className="mt-4 w-full" size="lg" disabled={!ready || pending} onClick={submit}>
              <Server /> {pending ? "Creating…" : "Create server"}
            </Button>
            <p className="mt-2 text-center text-[11.5px] text-fg-subtle">Delete any time. You pay only for the hours it existed.</p>
          </div>
        </div>
      </aside>

      <Dialog open={Boolean(created)} onOpenChange={(o) => (!o && created ? router.push(hrefFor(`/dashboard/vps/${created.id}`)) : undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{created?.name} is being created</DialogTitle>
            <DialogDescription>
              {windows
                ? "Windows needs about 5–10 minutes to finish its first-boot setup. Save the Administrator password now — it is shown only once and INRENT does not keep a readable copy."
                : "It is usually running within a minute. Save the root password now — it is shown only once and INRENT does not keep a readable copy."}
            </DialogDescription>
          </DialogHeader>
          {created ? <SecretReveal secret={created.rootPassword} label={windows ? `${loginUser} password` : "Root password"} hashedOnly={false} /> : null}
          <div className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-[12.5px] text-fg-muted">
            <KeyRound className="mt-0.5 size-3.5 shrink-0" />
            {windows
              ? "Connect with Remote Desktop as Administrator once the server page shows it as ready."
              : keys.length
                ? "Your SSH key is installed too: ssh root@<ip> works as soon as it is running."
                : "Tip: add an SSH key next time and you will not need a password."}
          </div>
          <DialogFooter>
            <Button onClick={() => created && router.push(hrefFor(`/dashboard/vps/${created.id}`))}>Go to server</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
