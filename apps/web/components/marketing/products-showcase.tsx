import { ArrowRight, Cpu, CreditCard, LayoutDashboard, type LucideIcon, ScrollText, Server, ShieldCheck, Sparkles, Users } from "lucide-react";
import Link from "@/components/ui/link";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface Product {
  name: string;
  href: string;
  icon: LucideIcon;
  live: boolean;
  title: string;
  body: string;
  points: string[];
  cta: string;
}

const PRODUCTS: Product[] = [
  {
    name: "AI API",
    href: "/solutions/unified-ai-api",
    icon: Sparkles,
    live: true,
    title: "Every model, one API",
    body: "OpenAI-compatible access to leading models with routing, fallbacks and cost on every response.",
    points: ["Chat, tools, embeddings, images", "Bring your own provider keys", "Usage by model, key and project"],
    cta: "Start building",
  },
  {
    name: "Cloud VPS",
    href: "/vps",
    icon: Server,
    live: true,
    title: "Linux servers with root",
    body: "KVM servers with a public IPv4, firewall, snapshots, backups and a browser console — next to your AI workloads.",
    points: ["Ubuntu, Debian, AlmaLinux, Rocky Linux", "Hourly billing, capped at the monthly price", "Resize, snapshots and daily backups"],
    cta: "Explore Cloud VPS",
  },
  {
    name: "GPU Cloud",
    href: "/gpu",
    icon: Cpu,
    live: false,
    title: "GPUs for training and serving",
    body: "Rent GPUs and deploy open models behind an endpoint your app already knows how to call.",
    points: ["From RTX to data-centre GPUs", "One-click model deploys", "GPU metrics with your API usage"],
    cta: "Join the waitlist",
  },
];

const SHARED: Array<{ icon: LucideIcon; label: string }> = [
  { icon: Users, label: "One login & team" },
  { icon: CreditCard, label: "One wallet & bill" },
  { icon: LayoutDashboard, label: "One console" },
  { icon: ShieldCheck, label: "One set of roles" },
  { icon: ScrollText, label: "One audit log" },
];

/** The homepage's product overview: what INRENT sells, what's live, and what every product shares. */
export function ProductsShowcase() {
  return (
    <div>
      <div className="grid gap-4 lg:grid-cols-3">
        {PRODUCTS.map((p) => (
          <Link
            key={p.name}
            href={p.href}
            className="lift group relative flex flex-col overflow-hidden rounded-2xl border border-ink/[.08] bg-card-gradient p-6 light:shadow-[var(--shadow-panel)] light:hover:shadow-[var(--shadow-lift)]"
          >
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute -right-16 -top-16 size-48 rounded-full opacity-60 transition-opacity group-hover:opacity-100",
                p.live ? "bg-[radial-gradient(closest-side,color-mix(in_oklab,var(--color-accent)_16%,transparent),transparent)]" : "bg-[radial-gradient(closest-side,color-mix(in_oklab,var(--color-amber)_14%,transparent),transparent)]",
              )}
            />
            <div className="relative flex items-center justify-between gap-3">
              <span className="flex items-center gap-2.5">
                <span className={cn("inline-flex size-9 items-center justify-center rounded-lg border", p.live ? "border-accent/30 bg-accent-soft text-accent" : "border-amber/30 bg-amber-soft text-amber")}>
                  <p.icon className="size-4" />
                </span>
                <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-fg-subtle">{p.name}</span>
              </span>
              {p.live ? <Badge variant="success">Live</Badge> : <Badge variant="amber">Coming soon</Badge>}
            </div>
            <h3 className="relative mt-5 font-display text-[1.45rem] font-semibold tracking-tight text-fg">{p.title}</h3>
            <p className="relative mt-2 text-[14px] leading-relaxed text-fg-muted">{p.body}</p>
            <ul className="relative mt-5 flex flex-col gap-2 text-[13px] text-fg-muted">
              {p.points.map((pt) => (
                <li key={pt} className="flex items-center gap-2.5">
                  <span className={cn("size-1.5 shrink-0 rounded-full", p.live ? "bg-accent" : "bg-amber")} />
                  {pt}
                </li>
              ))}
            </ul>
            <span className={cn("relative mt-6 inline-flex items-center gap-1.5 pt-1 text-[13.5px] font-medium", p.live ? "text-accent" : "text-amber")}>
              {p.cta}
              <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
            </span>
          </Link>
        ))}
      </div>

      <div className="mt-4 flex flex-col gap-4 rounded-2xl border border-ink/[.08] bg-bg-elevated/70 px-5 py-4 md:flex-row md:items-center md:justify-between">
        <span className="text-[13.5px] font-medium text-fg">Everything shares one account</span>
        <ul className="flex flex-wrap gap-x-5 gap-y-2">
          {SHARED.map((s) => (
            <li key={s.label} className="inline-flex items-center gap-2 text-[13px] text-fg-muted">
              <s.icon className="size-3.5 text-accent" />
              {s.label}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
