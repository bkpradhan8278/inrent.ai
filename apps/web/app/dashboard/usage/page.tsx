import { Activity, AlertTriangle, ArrowRight, Coins, FlaskConical, Gauge, Hash, Plus, Server, Sparkles, Timer, type LucideIcon } from "lucide-react";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { formatMoney } from "@inrent/core";
import { prisma } from "@inrent/db";
import { getUsageOverview } from "@inrent/services";
import { listInstances, vpsSpendSummary } from "@inrent/services/vps";
import { MetricAreaChart, StackedErrorsChart } from "@/components/dashboard/charts";
import { ExportMenu } from "@/components/dashboard/export-menu";
import { RangeTabs } from "@/components/dashboard/range-tabs";
import { DemoDataBadge, EmptyState, PageHeader, Section, StatCard } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatCents, formatRam, STATUS_LABEL, STATUS_VARIANT } from "@/components/vps/format";
import { monthLabelUtc, parseDays, pct, toChartPoints, rupees } from "@/lib/dashboard";
import { formatCompact, formatDateTime, formatMs, formatNumber, formatRelative } from "@/lib/format";
import { requireOrgPermission } from "@/lib/session";
import { cn } from "@/lib/utils";
import { vendorName } from "@/lib/vendors";

export const metadata: Metadata = { title: "Usage" };

export default async function UsagePage({ searchParams }: { searchParams: Promise<{ days?: string; scope?: string }> }) {
  const sp = await searchParams;
  const days = parseDays(sp.days);
  const ws = await requireOrgPermission("usage:read");
  const projectOnly = sp.scope === "project";
  const overview = await getUsageOverview(ws.org.id, { days, projectId: projectOnly ? ws.project.id : null });
  const t = overview.totals;
  const points = toChartPoints(overview);
  const scopeHref = (s: string) => `/dashboard/usage?days=${days}${s === "project" ? "&scope=project" : ""}`;
  const showVps = ws.can("compute:read");

  return (
    <>
      <PageHeader
        title="Usage"
        description={showVps ? "Monitoring for every product on your account: AI API traffic, spend and latency, and the status, health and cost of your Cloud VPS servers." : "Requests, tokens, spend and latency across your organization. Updated in real time."}
        badge={<DemoDataBadge show={overview.hasDemoData} />}
        actions={
          <>
            {showVps ? (
              <nav aria-label="Jump to product" className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5 text-[12px]">
                <a href="#ai" className="rounded px-2.5 py-1 text-fg-subtle hover:text-fg-muted">
                  AI API
                </a>
                <a href="#vps" className="rounded px-2.5 py-1 text-fg-subtle hover:text-fg-muted">
                  Cloud VPS
                </a>
              </nav>
            ) : null}
            <ExportMenu kinds={[{ kind: "usage", label: "Daily usage" }, { kind: "requests", label: "Request log" }]} />
          </>
        }
      />

      <ProductHeading
        id="ai"
        icon={Sparkles}
        tone="iris"
        title="AI API"
        description={`Requests, tokens, spend and latency · last ${days} days · updated in real time`}
        actions={
          <>
            <div className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5 text-[12px]">
              <Link href={scopeHref("org")} className={cn("rounded px-2.5 py-1", !projectOnly ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted")}>
                Organization
              </Link>
              <Link href={scopeHref("project")} className={cn("max-w-36 truncate rounded px-2.5 py-1", projectOnly ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted")}>
                {ws.project.name}
              </Link>
            </div>
            <RangeTabs days={days} basePath="/dashboard/usage" params={{ scope: projectOnly ? "project" : undefined }} />
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Spend" value={`₹${rupees(t.spendNano)}`} icon={Coins} tone="accent" hint={`last ${days} days`} />
        <StatCard label="Requests" value={formatNumber(t.requests)} icon={Activity} />
        <StatCard label="Input tokens" value={formatCompact(t.inputTokens)} icon={Hash} />
        <StatCard label="Output tokens" value={formatCompact(t.outputTokens)} icon={Hash} />
        <StatCard label="p95 latency" value={formatMs(t.p95LatencyMs)} icon={Timer} hint={`avg ${formatMs(t.avgLatencyMs)} · TTFT ${formatMs(t.avgTtftMs)}`} />
        <StatCard label="Errors" value={pct(t.errorRate)} icon={AlertTriangle} tone={t.errorRate > 0.05 ? "danger" : "default"} hint={`fallbacks ${pct(t.fallbackRate)}`} />
      </div>

      {t.requests === 0 ? (
        <EmptyState icon={Gauge} title="No usage in this period" description="Send a request with an API key or from the playground — it will show up here immediately." className="mt-6" />
      ) : (
        <>
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <Section title="Spend" description="Rupees per day">
              <MetricAreaChart data={points} metric="spendInr" />
            </Section>
            <Section title="Tokens" description="Input + output per day">
              <MetricAreaChart data={points} metric="tokens" />
            </Section>
            <Section title="Requests & errors" description="Successful vs failed per day">
              <StackedErrorsChart data={points} />
            </Section>
            <Section title="Latency" description="Average end-to-end latency per day">
              <MetricAreaChart data={points} metric="latencyMs" height={200} />
            </Section>
          </div>

          <div className="mt-6 grid gap-6 xl:grid-cols-2">
            <Section title="By model" contentClassName="p-0">
              <Table>
                <THead>
                  <TR>
                    <TH>Model</TH>
                    <TH className="text-right">Requests</TH>
                    <TH className="text-right">Tokens</TH>
                    <TH className="text-right">Spend</TH>
                  </TR>
                </THead>
                <TBody>
                  {overview.byModel.map((m) => (
                    <TR key={m.model}>
                      <TD className="max-w-56 truncate font-mono text-[12.5px] text-fg">{m.model}</TD>
                      <TD className="text-right tabular-nums">{formatNumber(m.requests)}</TD>
                      <TD className="text-right tabular-nums">{formatCompact(m.tokens)}</TD>
                      <TD className="text-right font-mono tabular-nums text-fg">₹{rupees(m.spendNano, 4)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Section>
            <Section title="By provider" contentClassName="p-0">
              <Table>
                <THead>
                  <TR>
                    <TH>Provider</TH>
                    <TH className="text-right">Requests</TH>
                    <TH className="text-right">Error rate</TH>
                    <TH className="text-right">Avg latency</TH>
                    <TH className="text-right">Spend</TH>
                  </TR>
                </THead>
                <TBody>
                  {overview.byProvider.map((p) => (
                    <TR key={p.provider}>
                      <TD className="text-fg">{vendorName(p.provider)}</TD>
                      <TD className="text-right tabular-nums">{formatNumber(p.requests)}</TD>
                      <TD className={cn("text-right tabular-nums", p.requests && p.errors / p.requests > 0.05 ? "text-danger" : undefined)}>{pct(p.requests ? p.errors / p.requests : 0)}</TD>
                      <TD className="text-right tabular-nums">{formatMs(p.avgLatencyMs)}</TD>
                      <TD className="text-right font-mono tabular-nums text-fg">₹{rupees(p.spendNano, 4)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Section>
          </div>
        </>
      )}

      {showVps ? <VpsMonitoring organizationId={ws.org.id} canCreate={ws.can("compute:write")} /> : null}
    </>
  );
}

function ProductHeading({ id, icon: Icon, tone, title, description, actions, className }: { id: string; icon: LucideIcon; tone: "iris" | "accent"; title: string; description: string; actions?: ReactNode; className?: string }) {
  return (
    <div id={id} className={cn("mb-4 flex scroll-mt-4 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between", className)}>
      <div className="flex min-w-0 items-center gap-3">
        <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg border", tone === "iris" ? "border-iris/30 bg-iris-soft text-iris" : "border-accent/30 bg-accent-soft text-accent")}>
          <Icon className="size-[18px]" />
        </span>
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold tracking-tight text-fg">{title}</h2>
          <p className="text-[13px] text-fg-muted">{description}</p>
        </div>
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

// ── Cloud VPS ────────────────────────────────────────────────────────────────

const STATUS_ORDER = ["RUNNING", "STOPPED", "PROVISIONING", "REINSTALLING", "DELETING", "SUSPENDED", "ERROR"];
const STATUS_BAR: Record<string, string> = { success: "bg-success", neutral: "bg-fg-subtle/50", amber: "bg-amber", danger: "bg-danger" };

/** A server's newest health sample. The worker samples running servers every 30 seconds; `stale` means older than 5 minutes. */
interface LatestSample {
  instanceId: string;
  ts: Date;
  cpuPct: number;
  ramPct: number;
  diskPct: number;
  simulated: boolean;
  stale: boolean;
}

async function VpsMonitoring({ organizationId, canCreate }: { organizationId: string; canCreate: boolean }) {
  const [servers, spend, latest] = await Promise.all([
    listInstances(organizationId),
    vpsSpendSummary(organizationId),
    prisma.$queryRaw<LatestSample[]>`
      SELECT i.id::text AS "instanceId", m.ts, m."cpuPct", m."ramPct", m."diskPct", m.simulated,
             (m.ts < now() - interval '5 minutes') AS stale
      FROM "VpsInstance" i
      CROSS JOIN LATERAL (
        SELECT ts, "cpuPct", "ramPct", "diskPct", simulated FROM "VpsInstanceMetric" x
        WHERE x."instanceId" = i.id ORDER BY ts DESC LIMIT 1
      ) m
      WHERE i."organizationId" = ${organizationId}::uuid AND i."deletedAt" IS NULL`,
  ]);
  const sample = new Map(latest.map((m) => [m.instanceId, m]));
  const counts = new Map<string, number>();
  for (const s of servers) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  const statuses = [...STATUS_ORDER.filter((st) => counts.has(st)), ...[...counts.keys()].filter((st) => !STATUS_ORDER.includes(st))].map((status) => ({ status, n: counts.get(status) ?? 0 }));
  const running = counts.get("RUNNING") ?? 0;
  const isStale = (id: string) => {
    const m = sample.get(id);
    return !m || m.stale;
  };
  const attention = servers.filter((s) => s.status === "ERROR" || s.status === "SUSPENDED" || (s.status === "RUNNING" && !s.pendingJob && isStale(s.id))).length;
  const diskUnknown = servers.some((s) => {
    const m = sample.get(s.id);
    return s.status === "RUNNING" && m && !m.simulated && !s.simulated && m.diskPct === 0;
  });

  const heading = (
    <ProductHeading
      id="vps"
      icon={Server}
      tone="accent"
      title="Cloud VPS"
      description={`Servers, spend and health · ${monthLabelUtc()} (UTC) · health sampled every 30 seconds`}
      className="mt-10 border-t border-border pt-8"
      actions={
        <Button asChild variant="secondary" size="sm">
          <Link href="/dashboard/vps">
            Open Cloud VPS <ArrowRight />
          </Link>
        </Button>
      }
    />
  );

  if (servers.length === 0 && spend.monthToDateNano === 0n) {
    return (
      <>
        {heading}
        <EmptyState
          icon={Server}
          title="No Cloud VPS servers"
          description="Linux servers with root access, paid by the hour from the same wallet as your AI usage. Once you have one, its status, spend and health show up here."
          action={
            canCreate ? (
              <Button asChild>
                <Link href="/dashboard/vps/new">
                  <Plus /> Create a server
                </Link>
              </Button>
            ) : null
          }
        />
      </>
    );
  }

  return (
    <>
      {heading}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="panel hairline-top relative overflow-hidden rounded-xl p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-fg-subtle">Servers</span>
            <Server className="size-4 text-fg-subtle" />
          </div>
          <div className="mt-2 font-display text-[1.55rem] font-semibold tabular-nums tracking-tight text-fg">{servers.length}</div>
          {servers.length ? (
            <>
              <div className="mt-2 flex h-1.5 gap-px overflow-hidden rounded-full bg-surface-3" role="img" aria-label={statuses.map((x) => `${x.n} ${STATUS_LABEL[x.status] ?? x.status}`).join(", ")}>
                {statuses.map((x) => (
                  <div key={x.status} className={cn("h-full", STATUS_BAR[STATUS_VARIANT[x.status] ?? "neutral"])} style={{ width: `${(x.n / servers.length) * 100}%` }} />
                ))}
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-fg-subtle">
                {statuses.map((x) => (
                  <span key={x.status} className="inline-flex items-center gap-1.5">
                    <span className={cn("size-1.5 rounded-full", STATUS_BAR[STATUS_VARIANT[x.status] ?? "neutral"])} aria-hidden />
                    {x.n} {(STATUS_LABEL[x.status] ?? x.status).toLowerCase()}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <div className="mt-1 text-[12px] text-fg-subtle">None right now</div>
          )}
        </div>
        <StatCard label="Spent this month" value={formatMoney(spend.monthToDateNano)} icon={Coins} tone="accent" hint="From your wallet, alongside AI usage" />
        <StatCard label="Monthly run-rate" value={formatCents(spend.monthlyRunRateCents)} icon={Gauge} hint="If every billable server runs all month" />
        <StatCard
          label="Needs attention"
          value={attention}
          icon={AlertTriangle}
          tone={attention ? "danger" : "default"}
          hint={attention ? "Error, suspended or no recent health data" : running ? `All ${running} running ${running === 1 ? "server is" : "servers are"} reporting` : "Nothing to flag"}
        />
      </div>

      <Section title="Server health" description="Latest sample from each server. Select a server for its charts, console and settings." className="mt-6" contentClassName="p-0">
        {servers.length ? (
          <ul className="divide-y divide-border">
            {servers.map((s) => {
              const m = sample.get(s.id);
              const live = s.status === "RUNNING" ? m : undefined;
              const stale = s.status === "RUNNING" && isStale(s.id);
              const simulated = s.simulated || !!m?.simulated;
              const working = !!s.pendingJob && s.status !== "PROVISIONING" && s.status !== "DELETING";
              return (
                <li key={s.id} className="relative flex flex-col gap-3 px-5 py-3.5 transition-colors hover:bg-ink/[.015] md:flex-row md:items-center md:gap-6">
                  <div className="min-w-0 md:w-72 md:shrink-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link href={`/dashboard/vps/${s.id}`} className="mr-0.5 truncate font-medium text-fg after:absolute after:inset-0 hover:text-accent">
                        {s.name}
                      </Link>
                      <Badge variant={working ? "amber" : (STATUS_VARIANT[s.status] ?? "neutral")}>{working ? "Working…" : (STATUS_LABEL[s.status] ?? s.status)}</Badge>
                      {simulated ? (
                        <Badge variant="outline" title="Runs on a simulator node: no real machine, sample data only">
                          <FlaskConical /> Simulated
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-fg-subtle">
                      <span className="font-mono">{s.ipv4 ?? "no IP"}</span> · {s.vcpu} vCPU · {formatRam(s.ramMb)} · {s.diskGb} GB · {s.region.name}
                    </div>
                  </div>
                  <div className={cn("grid flex-1 grid-cols-3 gap-4", !live && "opacity-50")}>
                    <Meter label="CPU" value={live ? live.cpuPct : null} />
                    <Meter label="RAM" value={live ? live.ramPct : null} />
                    <Meter label="Disk" value={live && (live.diskPct > 0 || simulated) ? live.diskPct : null} />
                  </div>
                  <div className={cn("text-[12px] md:w-36 md:text-right", stale && s.status === "RUNNING" && !s.pendingJob ? "text-amber" : "text-fg-subtle")} title={m ? `Last sample ${formatDateTime(m.ts)}` : undefined}>
                    {s.status !== "RUNNING" ? (working ? "Task in progress" : "Not running") : !m ? "Waiting for first sample" : stale ? `Stale · ${formatRelative(m.ts)}` : `Updated ${formatRelative(m.ts)}`}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-5 py-8 text-center text-sm text-fg-subtle">No servers right now. This month&apos;s spend is from servers that were deleted.</p>
        )}
        {diskUnknown ? <p className="border-t border-border px-5 py-3 text-[12px] text-fg-subtle">Disk use is read through the QEMU guest agent inside the server; servers without it show —.</p> : null}
      </Section>
    </>
  );
}

function Meter({ label, value }: { label: string; value: number | null }) {
  const v = value === null ? null : Math.min(100, Math.max(0, value));
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
        <span className="text-fg-subtle">{label}</span>
        <span className="font-mono tabular-nums text-fg">{v === null ? "—" : `${Math.round(v)}%`}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-3">
        {v !== null ? <div className={cn("h-full rounded-full", v > 90 ? "bg-danger" : v > 75 ? "bg-amber" : "bg-accent")} style={{ width: `${Math.max(v, 1)}%` }} /> : null}
      </div>
    </div>
  );
}
