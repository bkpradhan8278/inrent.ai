import { deletionDelayText, isWindowsImage, VPS_RENEWAL_REMINDER_DAYS, VPS_TRAFFIC_INCLUDED_GB, VPS_TRAFFIC_SLOW_MBPS, VPS_TRAFFIC_WARN_PCT } from "@inrent/core";
import { Activity, ArrowRight, Camera, DatabaseBackup, Gift, Globe, Maximize2, Power, Shield, SlidersHorizontal, SquareTerminal, Terminal, Wallet } from "lucide-react";
import type { Metadata } from "next";
import { cache } from "react";
import { BACKUP_SURCHARGE_PCT, BACKUPS_KEPT, MAX_FIREWALL_RULES } from "@inrent/services/vps";
import { JsonLd } from "@/components/json-ld";
import Link from "@/components/ui/link";
import { PageHero } from "@/components/marketing/page-hero";
import { cheapestPricedPlan, safeSuspendedDeleteDays, safeVpsCatalog, safeVpsOffers, type PublicVpsCatalog } from "@/components/marketing/vps-catalog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SectionHeading } from "@/components/ui/misc";
import { discountTerms, offerConditions } from "@/components/vps/discount";
import { formatCents, formatRam, formatTransfer } from "@/components/vps/format";
import { vpsOffersJsonLd } from "@/lib/json-ld";
import { pageMeta } from "@/lib/seo";
import { site } from "@/lib/site";

export const revalidate = 300;

// One catalog read per render, shared by the metadata and the page.
const loadCatalog = cache(safeVpsCatalog);

/** "Linux and Windows" only while a Windows image is in the catalog customers order from. */
function osWords(catalog: PublicVpsCatalog | null, and = "and"): string {
  return catalog?.images.some(isWindowsImage) ? `Linux ${and} Windows` : "Linux";
}

export async function generateMetadata(): Promise<Metadata> {
  const catalog = await loadCatalog();
  // A starting price only when a plan has one; never a made-up figure.
  const from = cheapestPricedPlan(catalog);
  return pageMeta({
    title: `Cloud VPS in India (Noida) — ${osWords(catalog, "&")} servers${from ? ` from ${formatCents(from.priceMonthlyCents)}/month` : ""}`,
    description: `Cloud VPS in ${site.vpsRegion}: ${osWords(catalog)} KVM servers with root access, public IPv4, firewall, snapshots and backups, paid monthly in INR.`,
    path: "/vps",
  });
}

const FACTS = [
  { n: "Monthly", label: "price", body: "One price a month for each size, with a public IPv4 address included. Paid in advance from your wallet, and renewed every month until you delete the server." },
  { n: "1", label: "wallet", body: "Paid from the same prepaid credits as your AI usage. Every charge appears in your wallet's transactions." },
  { n: "Root", label: "access", body: "A real KVM machine with its own kernel. Log in with your SSH key, or open the console in your browser." },
];

const FEATURES = [
  { icon: Terminal, title: "Full root access", body: "A KVM virtual machine, not a container. Log in as root with your SSH key or the password shown once at creation." },
  { icon: SquareTerminal, title: "Browser console", body: "A serial console in the browser for when SSH is not an option. Every session is recorded in the audit log." },
  { icon: Shield, title: "Cloud firewall", body: `An inbound allow-list of up to ${MAX_FIREWALL_RULES} rules per server. SSH, HTTP, HTTPS and ping are open by default; everything else is dropped.` },
  { icon: Camera, title: "Snapshots", body: "Take a snapshot before a risky change and roll back if it goes wrong. How many a server can keep is shown on its Backups tab." },
  { icon: DatabaseBackup, title: "Daily backups", body: `Automatic daily backups with the last ${BACKUPS_KEPT} kept, plus a manual backup when you need one. Adds ${BACKUP_SURCHARGE_PCT}% to the server price while on.` },
  { icon: Maximize2, title: "Resize", body: "Move to another size while the server is off. CPU and memory change; the disk only grows." },
  { icon: Power, title: "Power & reinstall", body: "Power on, shut down, restart or force off. Reinstall any image to start fresh with a new password." },
  { icon: Activity, title: "Usage charts", body: "CPU, memory and network for every server, next to its activity history. Disk usage too, on images that run the QEMU guest agent." },
  { icon: Globe, title: "Public IPv4", body: "Every server comes with its own public IPv4 address, included in the price." },
  { icon: Wallet, title: "One account", body: "The same login, team, roles and wallet as the AI API. No second signup, no second bill." },
];

function imageList(catalog: PublicVpsCatalog | null): string {
  const names = catalog?.images.map((i) => i.name) ?? [];
  return names.length ? `${names.join(", ")}.` : "Ubuntu and Debian.";
}

export default async function VpsMarketingPage() {
  const [catalog, allOffers, deleteDays] = await Promise.all([loadCatalog(), safeVpsOffers(), safeSuspendedDeleteDays()]);
  // Offers are shown only while servers can actually be ordered.
  const offers = catalog?.orderable ? allOffers : [];
  const custom = catalog?.orderable ? (catalog.custom ?? null) : null;
  const planNames = new Map((catalog?.plans ?? []).map((p) => [p.slug, p.name]));
  // Only priced plans: an unpriced plan cannot be ordered, so it is never shown here.
  const plans = catalog?.plans ?? [];
  const orderable = catalog?.orderable ?? false;
  const windowsImage = catalog?.images.find(isWindowsImage);
  const groups = [
    { key: "SHARED", title: "Shared CPU", note: "vCPUs share physical cores. The best value for most workloads." },
    { key: "DEDICATED", title: "Dedicated CPU", note: "vCPUs are reserved for your server alone, for steady performance." },
  ]
    .map((g) => ({ ...g, plans: plans.filter((p) => p.category === g.key) }))
    .filter((g) => g.plans.length);

  // Staff set the price of an extra address; without one they are not on sale.
  const ipv4 = catalog?.ipv4;
  const extraIpText =
    ipv4 && ipv4.monthlyCents !== null
      ? `Add up to ${ipv4.maxPerServer - 1} extra addresses for ${formatCents(ipv4.monthlyCents)} a month each, when you order or later, as long as the location has free ones.`
      : null;

  const included: Array<[string, string]> = [
    ["Location", `${site.vpsRegion}. Every server runs in our Noida region and is billed in Indian rupees (INR).`],
    ["Virtualisation", "KVM on INRENT-operated hardware. Your own kernel, your own root, your own firewall rules."],
    ["Images", `${imageList(catalog)} Your SSH keys are added at first boot.`],
    ["Network", `One public IPv4 address is included with every server. ${extraIpText ? `${extraIpText} ` : ""}Inbound traffic is filtered by the server's firewall. Outbound is open except port 25 (SMTP), which is blocked to stop spam and opened on request through support.`],
    ["Transfer", `${formatTransfer(VPS_TRAFFIC_INCLUDED_GB)} transfer/month with every size, inbound and outbound together, at up to 200 Mbit/s. We email you at ${VPS_TRAFFIC_WARN_PCT}%. Past the allowance the server slows down to ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until the next month: no extra charge, and it stays online.`],
    ["Billing", "Paid a month in advance from your wallet. The first month is taken when you order, and the server renews every month until you delete it, also while it is powered off, because its disk and address stay reserved."],
    ["Refunds", "If we could not build your server, everything you paid for it goes back to your wallet. Once a server has been created there is no refund, also not for the rest of the month when you delete it."],
    ["Unpaid renewal", `We remind you every day from ${VPS_RENEWAL_REMINDER_DAYS} days before a renewal your wallet does not cover. If it is still short when the paid month ends, the server is powered off${deleteDays ? ` and deleted ${deletionDelayText(deleteDays)} later with its disk, snapshots and backups` : ""}. Add enough credits ${deleteDays ? "before then" : "at any time"} and it starts again by itself, usually within ten minutes.`],
    ["Management", "Create, power, reinstall, resize and delete from the INRENT console. Every action is in your organization's audit log."],
  ];

  return (
    <>
      <PageHero
        eyebrow="Cloud VPS"
        title={
          <>
            {windowsImage ? "Linux & Windows servers" : "Linux servers"}, <span className="text-gradient">next to your AI.</span>
          </>
        }
        description={`${windowsImage ? `Linux and ${windowsImage.name}` : "Linux"} KVM servers in ${site.vpsRegion}, with root access and a public IPv4 address, created and managed in the same console and paid from the same wallet as the INRENT AI API. One monthly price in rupees, with the address included.`}
      >
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild size="lg">
            <Link href="/sign-up">
              {orderable ? "Create a server" : "Create an account"} <ArrowRight />
            </Link>
          </Button>
          <Button asChild size="lg" variant="secondary">
            <Link href="/dashboard/vps">Open console</Link>
          </Button>
          {orderable ? <Badge variant="success">Available now</Badge> : <Badge variant="amber">Ordering opens as capacity comes online</Badge>}
        </div>
        {offers.length ? (
          <div className="flex max-w-2xl flex-col gap-2" data-testid="vps-offers">
            {offers.map((o) => {
              const conditions = offerConditions(o, planNames);
              return (
                <div key={o.id} className="flex items-start gap-2.5 rounded-lg border border-accent/30 bg-accent-soft px-4 py-3 text-[13.5px] text-fg-muted">
                  <Gift className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
                  <span>
                    <span className="font-medium text-fg">{o.name}:</span> {discountTerms(o)} on new servers, applied automatically when you order
                    {conditions.length ? ` (${conditions.join(", ")})` : ""}.{o.description ? ` ${o.description}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
        <p className="text-[13px] text-fg-subtle">
          {orderable
            ? "Sizes and regional availability are shown live in the console before you order."
            : "New servers can be ordered once capacity is online. You can create your account now; the console shows when ordering opens."}
        </p>
      </PageHero>

      <section className="border-b border-border bg-bg-elevated/40">
        <div className="container-page grid divide-y divide-border md:grid-cols-3 md:divide-x md:divide-y-0">
          {FACTS.map((p) => (
            <div key={p.label} className="py-10 md:px-8 md:first:pl-0 md:last:pr-0">
              <div className="flex items-baseline gap-3">
                <span className="font-display text-5xl font-semibold tracking-tight text-fg">{p.n}</span>
                <span className="font-mono text-[11px] uppercase tracking-wider text-fg-subtle">{p.label}</span>
              </div>
              <p className="mt-3 text-[14.5px] leading-relaxed text-fg-muted">{p.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section id="sizes" className="container-page scroll-mt-24 py-20">
        <SectionHeading eyebrow="Sizes" title="Pick a size. Change it later." description="Every size includes the same features below. Resize when your workload grows." />
        {groups.length ? (
          <div className="mt-10 flex flex-col gap-10">
            {groups.map((g) => (
              <div key={g.key}>
                <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-3">
                  <h3 className="text-[15px] font-semibold text-fg">{g.title}</h3>
                  <p className="text-[13px] text-fg-subtle">{g.note}</p>
                </div>
                <div className="overflow-hidden rounded-2xl border border-border bg-surface">
                  <div className="hidden grid-cols-[minmax(0,1.6fr)_repeat(4,minmax(0,0.7fr))_minmax(0,1.1fr)] gap-4 border-b border-border px-5 py-2.5 font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle md:grid">
                    <span>Size</span>
                    <span>vCPU</span>
                    <span>Memory</span>
                    <span>Disk</span>
                    <span>Transfer</span>
                    <span className="text-right">Price</span>
                  </div>
                  <ul className="divide-y divide-border">
                    {g.plans.map((p) => (
                      <li key={p.slug} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-5 py-4 md:grid-cols-[minmax(0,1.6fr)_repeat(4,minmax(0,0.7fr))_minmax(0,1.1fr)]">
                        <div className="min-w-0">
                          <div className="text-[14.5px] font-medium text-fg">{p.name}</div>
                          {p.tagline ? <div className="truncate text-[12.5px] text-fg-subtle">{p.tagline}</div> : null}
                        </div>
                        <div className="col-span-2 row-start-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12.5px] text-fg-muted md:contents md:text-[13px]">
                          <span>
                            {p.vcpu}
                            <span className="text-fg-subtle md:hidden"> vCPU</span>
                          </span>
                          <span>{formatRam(p.ramMb)}</span>
                          <span>
                            {p.diskGb} GB<span className="text-fg-subtle md:hidden"> disk</span>
                          </span>
                          <span>
                            {formatTransfer(p.bandwidthGb)} <span className="text-fg-subtle">transfer/month</span>
                          </span>
                        </div>
                        <div className="col-start-2 row-start-1 text-right md:col-start-auto md:row-start-auto">
                          <div className="tabular-nums text-fg">
                            <span className="font-display text-[1.15rem] font-semibold">{formatCents(p.priceMonthlyCents)}</span>
                            <span className="text-[12px] text-fg-subtle"> / mo</span>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
            {custom ? (
              <div className="flex flex-col gap-4 rounded-2xl border border-dashed border-border-strong bg-surface px-5 py-5 sm:flex-row sm:items-center sm:justify-between" data-testid="vps-custom-size">
                <div className="flex items-start gap-3">
                  <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-accent/30 bg-accent-soft text-accent">
                    <SlidersHorizontal className="size-4" />
                  </span>
                  <div>
                    <h3 className="text-[15px] font-semibold text-fg">Custom size</h3>
                    <p className="mt-1 text-[13.5px] leading-relaxed text-fg-muted">
                      None of these fit? Choose {custom.limits.vcpuMin}–{custom.limits.vcpuMax} shared vCPU, {custom.limits.ramGbMin}–{custom.limits.ramGbMax} GB of memory and {custom.limits.diskGbMin}–{custom.limits.diskGbMax} GB of SSD, with {formatTransfer(VPS_TRAFFIC_INCLUDED_GB)} transfer/month included. The console shows the exact price as you choose, and you can resize to a plan or another custom size later.
                    </p>
                  </div>
                </div>
                <div className="shrink-0 text-right tabular-nums text-fg">
                  <span className="text-[12px] text-fg-subtle">from </span>
                  <span className="font-display text-[1.15rem] font-semibold">{formatCents(custom.fromMonthlyCents)}</span>
                  <span className="text-[12px] text-fg-subtle"> / mo</span>
                </div>
              </div>
            ) : null}
            <p className="max-w-3xl text-xs leading-relaxed text-fg-subtle">
              Prices in Indian rupees per month, with one public IPv4 address included, paid in advance from your INRENT wallet. {extraIpText ? `${extraIpText} ` : ""}Daily backups add {BACKUP_SURCHARGE_PCT}% while they are on. There is no refund for the rest of a month when you delete a server. {offers.length ? "Offers and coupons take money off the server price with its included address, never off extra addresses or a separate Windows licence charge; one discount per server, and when it ends the server renews at its list price. " : ""}{orderable ? "Which sizes can be created depends on capacity in each region, shown in the console when you order." : "Ordering opens as capacity comes online; until then these sizes cannot be created."}
            </p>
          </div>
        ) : (
          <div className="mt-10 rounded-xl border border-dashed border-border p-10 text-center text-sm text-fg-subtle">Sizes and prices are published here when ordering opens.</div>
        )}
      </section>

      <section className="border-y border-border bg-bg-elevated/40">
        <div className="container-page py-20">
          <SectionHeading eyebrow="Features" title="Everything a server needs, from day one." description="Built into every size, managed from the same console as your API keys and usage." />
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
            {FEATURES.map((f) => (
              <div key={f.title} className="panel rounded-xl p-5">
                <span className="inline-flex size-9 items-center justify-center rounded-lg border border-accent/30 bg-accent-soft text-accent">
                  <f.icon className="size-4" />
                </span>
                <h3 className="mt-4 text-[15px] font-semibold text-fg">{f.title}</h3>
                <p className="mt-2 text-[13.5px] leading-relaxed text-fg-muted">{f.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="container-page grid gap-12 py-20 lg:grid-cols-[0.8fr_1.2fr]">
        <div className="flex flex-col gap-4">
          <SectionHeading eyebrow="The details" title="How Cloud VPS works." description="What you get, how it is paid and what happens when a renewal is not." />
          <p className="text-[13.5px] leading-relaxed text-fg-muted">
            Step-by-step guides are in the{" "}
            <Link href="/docs/cloud-vps" className="text-accent hover:underline">
              Cloud VPS docs
            </Link>
            . How the prepaid INR wallet works, with AI model prices, is on the{" "}
            <Link href="/pricing" className="text-accent hover:underline">
              pricing page
            </Link>
            .
          </p>
        </div>
        <dl className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface">
          {included.map(([k, v]) => (
            <div key={k} className="grid gap-1 px-5 py-4 sm:grid-cols-[150px_1fr] sm:gap-6">
              <dt className="font-mono text-[11px] uppercase tracking-wider text-fg-subtle sm:pt-0.5">{k}</dt>
              <dd className="text-[14.5px] leading-relaxed text-fg-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="relative overflow-hidden border-t border-border">
        <div className="bg-grid pointer-events-none absolute inset-0" aria-hidden />
        <div className="container-page relative flex flex-col items-center gap-6 py-20 text-center">
          <h2 className="text-display max-w-2xl text-4xl tracking-[-0.04em] text-fg sm:text-5xl">
            Your next server, <span className="text-gradient">on the wallet you already have.</span>
          </h2>
          <p className="max-w-lg text-fg-muted">
            {orderable
              ? "Create an account, add credits and start a Linux server from the console. Already have an account? Your servers are one click away."
              : "Create an account now and use the AI API today. Your servers will live in the same console and wallet once ordering opens."}
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            <Button asChild size="lg">
              <Link href="/sign-up">
                {orderable ? "Create a server" : "Create an account"} <ArrowRight />
              </Link>
            </Button>
            <Button asChild size="lg" variant="secondary">
              <Link href="/dashboard/vps">Open console</Link>
            </Button>
            <Button asChild size="lg" variant="ghost">
              <Link href="/support">Read the FAQ</Link>
            </Button>
          </div>
        </div>
      </section>
      {/* The size table above as Products with INR Offers; nothing while no plan has a price. */}
      <JsonLd data={vpsOffersJsonLd(plans, orderable)} />
    </>
  );
}
