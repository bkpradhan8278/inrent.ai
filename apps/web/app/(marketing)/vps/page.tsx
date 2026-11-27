import { ArrowRight, Camera, DatabaseBackup, Globe, KeyRound, Shield, Terminal } from "lucide-react";
import type { Metadata } from "next";
import Link from "@/components/ui/link";
import { PageHero } from "@/components/marketing/page-hero";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SectionHeading } from "@/components/ui/misc";

export const metadata: Metadata = {
  title: "Cloud VPS — coming soon",
  description: "KVM virtual servers with root access, a public IPv4 address, firewall, snapshots and backups — on the same account and wallet as the INRENT AI API. Coming soon.",
  alternates: { canonical: "/vps" },
};

const PROMISES = [
  { n: "0", label: "months of lock-in", body: "Pay for the time you use from your wallet. Delete a server and the unused time comes back to your balance." },
  { n: "1×", label: "the price at renewal", body: "Month 13 costs what month 1 did. No introductory rate that jumps later." },
  { n: "3", label: "ways to automate", body: "REST API, command line and an MCP server for AI agents. The console runs on the same API." },
];

const INCLUDED: Array<[string, string]> = [
  ["Virtualisation", "KVM. A real kernel, real root and your own firewall rules, not a container sharing the host kernel."],
  ["Storage", "NVMe disks on a mirrored pool. Snapshots are copy-on-write and take seconds."],
  ["Network", "One public IPv4 address per server. Inbound traffic is denied until a firewall rule allows it."],
  ["Images", "Ubuntu, Debian, AlmaLinux and Rocky Linux, with your SSH key injected at first boot."],
  ["Backups", "Optional scheduled backups, kept off the server and restorable at any time."],
  ["Billing", "From the same wallet as your AI usage, with an invoice for every charge."],
];

const FEATURES = [
  { icon: Terminal, title: "Full root access", body: "SSH in with your key and install anything." },
  { icon: Shield, title: "Cloud firewall", body: "Open only the ports you need, changed in seconds." },
  { icon: Camera, title: "Snapshots", body: "Save state before a risky change; roll back in one click." },
  { icon: DatabaseBackup, title: "Backups", body: "Scheduled, off-server, restorable." },
  { icon: Globe, title: "Public IPv4", body: "Every server gets its own address with reverse DNS." },
  { icon: KeyRound, title: "One account", body: "Same login, team, API keys and wallet as the AI API." },
];

export default function VpsMarketingPage() {
  return (
    <>
      <PageHero
        tone="amber"
        eyebrow="Cloud VPS · coming soon"
        title={
          <>
            Linux servers, <span className="text-gradient-amber">next to your AI.</span>
          </>
        }
        description="KVM virtual servers with root access and a public IPv4 address, managed from the same console, API and wallet as the INRENT AI API. Cloud VPS is not live yet; nothing on this page can be ordered today."
      >
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild>
            <Link href="/sign-up">
              Create your account <ArrowRight />
            </Link>
          </Button>
          <Button asChild variant="secondary">
            <Link href="/contact">Talk to us</Link>
          </Button>
          <Badge variant="amber">In development</Badge>
          <Badge variant="outline">Pricing published at launch</Badge>
        </div>
      </PageHero>

      <section className="border-b border-border bg-bg-elevated/40">
        <div className="container-page grid divide-y divide-border md:grid-cols-3 md:divide-x md:divide-y-0">
          {PROMISES.map((p) => (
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

      <section className="container-page grid gap-12 py-20 lg:grid-cols-[0.8fr_1.2fr]">
        <SectionHeading eyebrow="Included" title="Everything a server needs, none of it an upsell." description="The same list on every size, from the smallest server to the largest." />
        <dl className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface">
          {INCLUDED.map(([k, v]) => (
            <div key={k} className="grid gap-1 px-5 py-4 sm:grid-cols-[150px_1fr] sm:gap-6">
              <dt className="font-mono text-[11px] uppercase tracking-wider text-fg-subtle sm:pt-0.5">{k}</dt>
              <dd className="text-[14.5px] leading-relaxed text-fg-muted">{v}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="border-t border-border bg-bg-elevated/40">
        <div className="container-page py-20">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f) => (
              <div key={f.title} className="panel rounded-xl p-6">
                <f.icon className="size-5 text-amber" />
                <h3 className="mt-4 text-[15px] font-semibold text-fg">{f.title}</h3>
                <p className="mt-2 text-[13.5px] leading-relaxed text-fg-muted">{f.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
