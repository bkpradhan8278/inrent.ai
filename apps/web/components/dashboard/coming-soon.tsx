import { ArrowRight, Check, type LucideIcon } from "lucide-react";
import Link from "@/components/ui/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A console page for a product that is announced but not live yet. It says so plainly, shows
 * what the product will do and what the create flow will look like, and never takes an order.
 */
export function ComingSoonProduct({
  icon: Icon,
  eyebrow,
  title,
  description,
  features,
  steps,
  preview,
  cta,
}: {
  icon: LucideIcon;
  eyebrow: string;
  title: string;
  description: string;
  features: Array<{ icon: LucideIcon; title: string; body: string }>;
  /** The create flow the product will have, in order. */
  steps: string[];
  /** Short labelled rows for the preview card (no prices until they are real). */
  preview: Array<{ label: string; value: string }>;
  cta?: { label: string; href: string };
}) {
  return (
    <>
      <section className="panel hairline-top relative mb-6 overflow-hidden rounded-2xl">
        <div aria-hidden className="pointer-events-none absolute -right-24 -top-24 size-72 rounded-full bg-amber/10 blur-3xl" />
        <div aria-hidden className="pointer-events-none absolute -bottom-32 left-1/3 size-72 rounded-full bg-iris/10 blur-3xl" />
        <div className="relative grid gap-8 p-6 sm:p-8 lg:grid-cols-[1.2fr_1fr] lg:items-center">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex size-9 items-center justify-center rounded-lg border border-amber/30 bg-amber-soft text-amber">
                <Icon className="size-4.5" />
              </span>
              <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-fg-subtle">{eyebrow}</span>
              <Badge variant="amber">Coming soon</Badge>
            </div>
            <h1 className="mt-4 font-display text-[2rem] font-semibold leading-tight tracking-tight text-fg">{title}</h1>
            <p className="mt-2 max-w-xl text-[14.5px] text-fg-muted">{description}</p>
            <p className="mt-4 max-w-xl text-[13px] text-fg-subtle">
              It will use this same account, team and wallet. Nothing here can be ordered yet, and you won&apos;t be charged.
            </p>
            {cta ? (
              <Button asChild size="sm" className="mt-5">
                <Link href={cta.href}>
                  {cta.label} <ArrowRight />
                </Link>
              </Button>
            ) : null}
          </div>

          {/* What the create flow will look like: the same steps and summary, disabled. */}
          <div aria-label="Preview of the create flow" className="rounded-xl border border-border bg-bg-elevated/70 p-4 shadow-panel backdrop-blur">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[13px] font-medium text-fg">Create · preview</span>
              <span className="font-mono text-[10px] uppercase tracking-wider text-fg-subtle">not live</span>
            </div>
            <ol className="mb-4 grid gap-1.5">
              {steps.map((s, i) => (
                <li key={s} className="flex items-center gap-2.5 text-[12.5px] text-fg-muted">
                  <span className={cn("flex size-5 items-center justify-center rounded-full border font-mono text-[10px]", i === 0 ? "border-accent/40 bg-accent-soft text-accent" : "border-border-strong text-fg-subtle")}>{i + 1}</span>
                  {s}
                </li>
              ))}
            </ol>
            <dl className="divide-y divide-border rounded-lg border border-border bg-surface">
              {preview.map((row) => (
                <div key={row.label} className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]">
                  <dt className="text-fg-subtle">{row.label}</dt>
                  <dd className="truncate font-mono text-fg-muted">{row.value}</dd>
                </div>
              ))}
            </dl>
            <Button size="sm" variant="secondary" className="mt-3 w-full" disabled>
              Available soon
            </Button>
          </div>
        </div>
      </section>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {features.map((f) => (
          <div key={f.title} className="panel rounded-xl p-4">
            <f.icon className="size-4 text-amber" />
            <div className="mt-3 text-[14px] font-medium text-fg">{f.title}</div>
            <p className="mt-1 text-[13px] text-fg-muted">{f.body}</p>
          </div>
        ))}
      </div>

      <div className="mt-6 flex items-start gap-2 rounded-lg border border-border bg-surface px-4 py-3 text-[13px] text-fg-muted">
        <Check className="mt-0.5 size-4 shrink-0 text-accent" />
        <span>
          Until then, everything else works today: the <Link href="/dashboard/playground" className="text-accent hover:underline">AI API</Link>, your{" "}
          <Link href="/dashboard/billing" className="text-accent hover:underline">wallet</Link> and your <Link href="/dashboard/team" className="text-accent hover:underline">team</Link>.
        </span>
      </div>
    </>
  );
}
