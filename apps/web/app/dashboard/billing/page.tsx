import { ArrowRight, CheckCircle2, FileText, Receipt, Server, Sparkles, XCircle, type LucideIcon } from "lucide-react";
import type { Metadata } from "next";
import { formatMoney } from "@inrent/core";
import { prisma } from "@inrent/db";
import { creditTaxContext, currentPeriod, getBillingProfile, getGstSettings, listOrgInvoices } from "@inrent/services";
import { configuredPaymentProviders, CREDIT_PRESETS_INR, formatPaymentAmount } from "@inrent/services/payments";
import { vpsSpendSummary } from "@inrent/services/vps";
import { ExportMenu } from "@/components/dashboard/export-menu";
import { EmptyState, PageHeader, Section, StatusPill } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import Link from "@/components/ui/link";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatCents } from "@/components/vps/format";
import { ACTIVITY_FILTERS, monthLabelUtc, monthStartUtc, PRODUCT_BADGE, PRODUCT_LABEL, rupees, rupeesPlain, walletActivitySql, type ActivityFilter, type LedgerProduct } from "@/lib/dashboard";
import { formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { requireOrgPermission } from "@/lib/session";
import { cn } from "@/lib/utils";
import { BillingProfileForm, BuyCredits, SpendControlsForm } from "./billing-client";

export const metadata: Metadata = { title: "Billing" };

const TX_LABEL: Record<string, string> = { PURCHASE: "Purchase", USAGE: "Usage", REFUND: "Refund", ADJUSTMENT: "Adjustment", PROMO: "Promotional", AUTO_RECHARGE: "Auto-recharge" };

const ACTIVITY_DAYS = 90;
const PAGE = 25;
/** The page shows at most this many entries; the credit ledger export has the rest. */
const MAX_ROWS = 500;

interface ActivityRow {
  id: string;
  at: Date;
  type: string;
  description: string | null;
  amount: bigint;
  count: number;
  product: string;
  instanceId: string | null;
}

/**
 * The wallet ledger for the last 90 days, labelled by product. AI API usage is written per request,
 * so it is rolled up into one row per UTC day (per-request detail lives in Logs); Cloud VPS charges
 * (a few hours each) and wallet entries are listed one by one.
 */
function walletActivity(organizationId: string, filter: ActivityFilter, limit: number): Promise<ActivityRow[]> {
  return prisma.$queryRaw<ActivityRow[]>(walletActivitySql(organizationId, filter, new Date(Date.now() - ACTIVITY_DAYS * 86_400_000), limit + 1));
}

function signedRupees(nano: bigint) {
  return `${nano >= 0n ? "+" : "−"}${formatMoney(nano < 0n ? -nano : nano)}`;
}

export default async function BillingPage({ searchParams }: { searchParams: Promise<{ payment?: string; activity?: string; n?: string }> }) {
  const sp = await searchParams;
  const { payment } = sp;
  const filter: ActivityFilter = ACTIVITY_FILTERS.some((f) => f.id === sp.activity) ? (sp.activity as ActivityFilter) : "all";
  const limit = Math.min(Math.max(Number(sp.n) || PAGE, PAGE), MAX_ROWS);
  const ws = await requireOrgPermission("billing:read");
  const org = ws.org;
  const monthStart = monthStartUtc();
  const [activity, payments, invoices, aiMonth, aiRequests, vps, usageToday, billingProfile, tax, gstSettings] = await Promise.all([
    walletActivity(org.id, filter, limit),
    prisma.payment.findMany({ where: { organizationId: org.id, NOT: { providerPaymentId: { startsWith: "pending:" } } }, orderBy: { createdAt: "desc" }, take: 20 }),
    listOrgInvoices(org.id, 24),
    // AI API spend this month: the organization's spend counter, the same number the monthly cap uses.
    prisma.spendCounter.findFirst({ where: { scope: "org", scopeId: org.id, period: currentPeriod() } }),
    prisma.request.count({ where: { organizationId: org.id, createdAt: { gte: monthStart } } }),
    vpsSpendSummary(org.id),
    prisma.creditTransaction.aggregate({ where: { organizationId: org.id, type: "USAGE", createdAt: { gte: new Date(new Date().setUTCHours(0, 0, 0, 0)) } }, _sum: { amountNano: true } }),
    getBillingProfile(org.id),
    creditTaxContext(org.id),
    getGstSettings(),
  ]);
  // Invoices are issued only once the owner has switched them on (Admin → Billing).
  const issuingInvoices = gstSettings.invoicesEnabled;
  const hasMore = activity.length > limit;
  const rows = activity.slice(0, limit);
  const liveServers = new Set(
    (
      await prisma.vpsInstance.findMany({
        where: { organizationId: org.id, deletedAt: null, id: { in: [...new Set(rows.map((r) => r.instanceId).filter((x): x is string => !!x && /^[0-9a-f-]{36}$/i.test(x)))] } },
        select: { id: true },
      })
    ).map((s) => s.id),
  );

  const balance = org.creditBalance?.balanceNano ?? 0n;
  const providers = configuredPaymentProviders();
  const canManage = ws.can("billing:manage");
  const aiNano = aiMonth?.spentNano ?? 0n;
  const vpsNano = vps.monthToDateNano;
  const totalNano = aiNano + vpsNano;
  const share = (n: bigint) => (totalNano > 0n ? Number((n * 10000n) / totalNano) / 100 : 0);
  const shareLabel = (n: bigint) => (n > 0n && share(n) < 1 ? "<1%" : `${Math.round(share(n))}%`);
  const activityHref = (f: ActivityFilter, n?: number) => {
    const q = new URLSearchParams();
    if (f !== "all") q.set("activity", f);
    if (n) q.set("n", String(n));
    const s = q.toString();
    return `/dashboard/billing${s ? `?${s}` : ""}#activity`;
  };

  return (
    <>
      <PageHeader
        title="Billing"
        description="One prepaid wallet in Indian rupees for every INRENT product. AI API usage is charged per request at the listed model price; Cloud VPS servers are charged by the hour, never more than their monthly price."
        actions={<ExportMenu kinds={[{ kind: "billing", label: "Credit ledger" }, { kind: "invoices", label: "Invoices" }]} />}
      />

      {payment === "success" ? (
        <div role="status" className="mb-6 flex items-start gap-3 rounded-xl border border-success/30 bg-success-soft p-4 text-sm">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
          <div>
            <div className="font-medium text-fg">Payment received</div>
            <p className="text-fg-muted">Credits are added as soon as the payment provider confirms the charge — usually within a few seconds. Refresh if the balance hasn&apos;t updated yet.</p>
          </div>
        </div>
      ) : payment === "cancelled" ? (
        <div role="status" className="mb-6 flex items-start gap-3 rounded-xl border border-border-strong bg-surface p-4 text-sm">
          <XCircle className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
          <p className="text-fg-muted">Checkout was cancelled. You were not charged.</p>
        </div>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-3">
        <section className="panel hairline-top relative overflow-hidden rounded-xl p-6">
          <div className="pointer-events-none absolute -right-10 -top-16 size-48 rounded-full bg-accent/10 blur-3xl" aria-hidden />
          <div className="text-[13px] text-fg-subtle">Credit balance</div>
          <div className={`mt-2 font-display text-4xl font-semibold tabular-nums tracking-tight ${balance <= 0n ? "text-danger" : "text-fg"}`}>₹{rupees(balance)}</div>
          <dl className="mt-5 grid grid-cols-2 gap-4 text-[13px]">
            <div>
              <dt className="text-fg-subtle">This month</dt>
              <dd className="mt-0.5 font-mono text-fg" title="AI API and Cloud VPS together">
                ₹{rupees(totalNano)}
              </dd>
            </div>
            <div>
              <dt className="text-fg-subtle">Today</dt>
              <dd className="mt-0.5 font-mono text-fg">₹{rupees(-(usageToday._sum.amountNano ?? 0n))}</dd>
            </div>
            <div>
              <dt className="text-fg-subtle">Plan</dt>
              <dd className="mt-0.5 text-fg">{org.plan?.name ?? "Free"}</dd>
            </div>
            <div>
              <dt className="text-fg-subtle">Auto-recharge</dt>
              <dd className="mt-0.5 text-fg">{org.autoRechargeEnabled ? <Badge variant="accent">On</Badge> : <Badge>Off</Badge>}</dd>
            </div>
          </dl>
          {org.isDemo ? <p className="mt-4 text-xs text-amber">Demo workspace: the starting balance is promotional demo credit.</p> : null}
        </section>

        <Section title="Add credits" description="Choose an amount. You'll be redirected to a secure checkout." className="xl:col-span-2">
          {canManage ? <BuyCredits presets={[...CREDIT_PRESETS_INR]} providers={providers} tax={tax} /> : <p className="text-sm text-fg-muted">Only owners, admins and billing members can add credits.</p>}
        </Section>
      </div>

      <Section title="Spending by product" description={`${monthLabelUtc()} so far (UTC), paid from this wallet.`} className="mt-6">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <div>
            <span className="font-display text-2xl font-semibold tabular-nums tracking-tight text-fg">{formatMoney(totalNano)}</span>
            <span className="ml-2 text-[13px] text-fg-subtle">spent this month</span>
          </div>
          {totalNano > 0n ? (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-fg-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-iris" aria-hidden /> AI API {shareLabel(aiNano)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-accent" aria-hidden /> Cloud VPS {shareLabel(vpsNano)}
              </span>
            </div>
          ) : null}
        </div>
        <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-surface-3" role="img" aria-label={`AI API ${formatMoney(aiNano)}, Cloud VPS ${formatMoney(vpsNano)}`}>
          {aiNano > 0n ? <div className="h-full bg-iris" style={{ width: `${Math.max(share(aiNano), 1)}%` }} /> : null}
          {vpsNano > 0n ? <div className="h-full bg-accent" style={{ width: `${Math.max(share(vpsNano), 1)}%` }} /> : null}
        </div>

        <div className="mt-5 grid gap-3 md:grid-cols-2">
          <ProductTile
            icon={Sparkles}
            tone="iris"
            name="AI API"
            amount={formatMoney(aiNano)}
            detail={aiRequests ? `${formatNumber(aiRequests)} ${aiRequests === 1 ? "request" : "requests"} this month · charged per request` : "No requests this month"}
            href="/dashboard/usage"
            cta="View usage"
          />
          <ProductTile
            icon={Server}
            tone="accent"
            name="Cloud VPS"
            amount={formatMoney(vpsNano)}
            detail={
              vps.servers
                ? `${vps.servers} ${vps.servers === 1 ? "server" : "servers"} · run-rate ${formatCents(vps.monthlyRunRateCents)}/mo · charged hourly`
                : "No servers · charged hourly, capped at the monthly price"
            }
            href="/dashboard/vps"
            cta={vps.servers ? "Manage servers" : "Open Cloud VPS"}
          />
        </div>
      </Section>

      <div id="activity" className="scroll-mt-4" aria-hidden />
      <Section
        title="Wallet activity"
        description={`Every charge and credit in the last ${ACTIVITY_DAYS} days, by product. AI API usage is grouped by day; per-request detail is in Logs.`}
        className="mt-6"
        contentClassName="p-0"
        actions={
          <nav aria-label="Filter wallet activity" className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5 text-[12px]">
            {ACTIVITY_FILTERS.map((f) => (
              <Link
                key={f.id}
                href={activityHref(f.id)}
                aria-current={filter === f.id ? "true" : undefined}
                className={cn("whitespace-nowrap rounded px-2.5 py-1", filter === f.id ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted")}
              >
                {f.label}
              </Link>
            ))}
          </nav>
        }
      >
        {rows.length ? (
          <>
            <Table>
              <THead>
                <TR>
                  <TH>Date</TH>
                  <TH>Product</TH>
                  <TH className="hidden sm:table-cell">Type</TH>
                  <TH className="hidden sm:table-cell">Description</TH>
                  <TH className="text-right">Amount</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((r) => {
                  const product = (r.product in PRODUCT_LABEL ? r.product : null) as LedgerProduct | null;
                  // Cloud VPS charges read "Cloud VPS · <server> · <hours>"; the product badge already says which product.
                  const text = product === "vps" ? r.description?.replace(/^Cloud VPS · /, "") : r.description;
                  const description = r.id.startsWith("ai-") ? (
                    <>
                      {formatNumber(r.count)} {r.count === 1 ? "request" : "requests"} ·{" "}
                      <Link href="/dashboard/logs" className="text-accent hover:underline">
                        Logs
                      </Link>
                    </>
                  ) : r.instanceId && liveServers.has(r.instanceId) ? (
                    <Link href={`/dashboard/vps/${r.instanceId}`} className="hover:text-fg hover:underline" title={r.description ?? undefined}>
                      {text}
                    </Link>
                  ) : (
                    <span title={r.description ?? undefined}>{text}</span>
                  );
                  return (
                    <TR key={r.id}>
                      <TD className="whitespace-nowrap text-[12.5px]" title={r.id.startsWith("ai-") ? "UTC day" : formatDateTime(r.at)}>
                        {r.id.startsWith("ai-") ? formatDate(`${r.id.slice(3)}T12:00:00Z`, { dateStyle: "medium", timeZone: "UTC" }) : formatDate(r.at)}
                      </TD>
                      <TD>
                        <Badge variant={product ? PRODUCT_BADGE[product] : "outline"}>{product ? PRODUCT_LABEL[product] : r.product}</Badge>
                        {/* On phones the description column is hidden; show it under the product instead. */}
                        <div className="mt-1 max-w-28 truncate text-[12px] sm:hidden">{description}</div>
                      </TD>
                      <TD className="hidden whitespace-nowrap text-[12.5px] sm:table-cell">{TX_LABEL[r.type] ?? r.type}</TD>
                      <TD className="hidden max-w-72 truncate text-[12.5px] sm:table-cell">{description}</TD>
                      <TD className={cn("whitespace-nowrap text-right font-mono tabular-nums", r.amount >= 0n ? "text-accent" : "text-fg")}>{signedRupees(r.amount)}</TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
            {hasMore ? (
              <div className="border-t border-border px-5 py-3 text-center">
                {limit < MAX_ROWS ? (
                  <Link href={activityHref(filter, Math.min(limit + 50, MAX_ROWS))} scroll={false} className="text-[13px] text-accent hover:underline">
                    Show more
                  </Link>
                ) : (
                  <p className="text-[12.5px] text-fg-subtle">
                    Showing the latest {formatNumber(MAX_ROWS)} entries. For older ones, use Export → Credit ledger at the top of this page.
                  </p>
                )}
              </div>
            ) : null}
          </>
        ) : (
          <p className="px-5 py-8 text-center text-sm text-fg-subtle">
            {filter === "all"
              ? `No wallet activity in the last ${ACTIVITY_DAYS} days.`
              : filter === "payments"
                ? `No purchases, refunds or credits in the last ${ACTIVITY_DAYS} days.`
                : `No ${filter === "ai" ? "AI API" : "Cloud VPS"} charges in the last ${ACTIVITY_DAYS} days.`}
          </p>
        )}
      </Section>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Section title="Spend controls" description="Caps, alerts and automatic top-ups.">
          <SpendControlsForm
            disabled={!canManage}
            autoRechargeAvailable={providers.includes("STRIPE")}
            initial={{
              monthlyCapInr: org.monthlySpendCapNano !== null ? rupeesPlain(org.monthlySpendCapNano) : "",
              lowBalanceInr: org.lowBalanceThresholdNano !== null ? rupeesPlain(org.lowBalanceThresholdNano) : "",
              autoRecharge: org.autoRechargeEnabled,
              thresholdInr: org.autoRechargeThresholdNano !== null ? rupeesPlain(org.autoRechargeThresholdNano) : "500.00",
              amountInr: org.autoRechargeAmountNano !== null ? rupeesPlain(org.autoRechargeAmountNano) : "2000.00",
            }}
          />
        </Section>
        <div className="grid content-start gap-6">
          <Section title="Payments" contentClassName="p-0">
            {payments.length ? (
              <Table>
                <THead>
                  <TR>
                    <TH>Date</TH>
                    <TH>Provider</TH>
                    <TH className="text-right">Charged</TH>
                    <TH className="text-right">Credits</TH>
                    <TH>Status</TH>
                  </TR>
                </THead>
                <TBody>
                  {payments.map((p) => (
                    <TR key={p.id}>
                      <TD className="whitespace-nowrap text-[12.5px]">{formatDate(p.createdAt)}</TD>
                      <TD className="text-[12.5px]">
                        {p.provider === "STRIPE" ? "Stripe" : "Razorpay"}
                        {p.isAutoRecharge ? <Badge variant="outline" className="ml-1.5">auto</Badge> : null}
                      </TD>
                      <TD className="text-right font-mono tabular-nums">
                        {formatPaymentAmount(p.amountCents, p.currency)}
                      </TD>
                      <TD className="text-right font-mono tabular-nums text-fg">₹{rupees(p.creditsNano)}</TD>
                      <TD title={p.failureReason ?? undefined}>
                        <StatusPill status={p.status} />
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            ) : (
              <p className="px-5 py-8 text-center text-sm text-fg-subtle">No payments yet.</p>
            )}
          </Section>
          <Section title="Invoices" description={issuingInvoices ? "One for every payment. Open one to print it or save it as a PDF." : "Open one to print it or save it as a PDF."} contentClassName={invoices.length ? "p-0" : undefined}>
            {invoices.length ? (
              <Table>
                <THead>
                  <TR>
                    <TH>Number</TH>
                    <TH className="hidden sm:table-cell">Date</TH>
                    <TH className="text-right">Amount</TH>
                    <TH>Status</TH>
                  </TR>
                </THead>
                <TBody>
                  {invoices.map((i) => {
                    const refunded = i.payment?.status === "REFUNDED";
                    return (
                      <TR key={i.id}>
                        <TD className="whitespace-nowrap font-mono text-[12.5px] text-fg">
                          {i.paymentId || !i.externalUrl ? (
                            <Link href={`/dashboard/billing/invoices/${i.id}`} className="inline-flex items-center gap-1.5 text-accent hover:underline">
                              <FileText className="size-3.5 shrink-0" aria-hidden />
                              {i.number}
                            </Link>
                          ) : (
                            <a href={i.externalUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">
                              {i.number}
                            </a>
                          )}
                          {/* On phones the date column is hidden; show it under the number instead. */}
                          <div className="mt-0.5 pl-5 font-sans text-[11.5px] text-fg-subtle sm:hidden">{formatDate(i.issuedAt)}</div>
                        </TD>
                        <TD className="hidden whitespace-nowrap text-[12.5px] sm:table-cell">{formatDate(i.issuedAt)}</TD>
                        <TD className="whitespace-nowrap text-right font-mono tabular-nums">
                          {formatPaymentAmount(i.amountCents, i.currency)}
                          {i.taxCharged ? <div className="text-[11px] text-fg-subtle">incl. GST {formatPaymentAmount(i.cgstCents + i.sgstCents + i.igstCents, i.currency)}</div> : null}
                        </TD>
                        <TD>{refunded ? <Badge variant="outline">refunded</Badge> : <StatusPill status={i.status} />}</TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            ) : (
              <EmptyState
                icon={Receipt}
                title="No invoices yet"
                description={
                  issuingInvoices
                    ? "An invoice is issued for every payment and appears here, ready to print or save as a PDF."
                    : "INRENT isn't issuing invoices yet. Your payments are listed under Payments, and a receipt is emailed when a payment succeeds."
                }
                className="border-0 py-6"
              />
            )}
          </Section>
        </div>
      </div>

      <Section
        title="Billing details"
        description="Who invoices are made out to. Invoices are generated from the details provided; for the tax treatment of your purchases, check with your chartered accountant."
        className="mt-6"
      >
        <BillingProfileForm
          disabled={!canManage}
          initial={{
            legalName: billingProfile?.legalName ?? "",
            gstin: billingProfile?.gstin ?? "",
            addressLine1: billingProfile?.addressLine1 ?? "",
            addressLine2: billingProfile?.addressLine2 ?? "",
            city: billingProfile?.city ?? "",
            postalCode: billingProfile?.postalCode ?? "",
            stateCode: billingProfile?.stateCode ?? "",
            email: org.billingEmail ?? "",
          }}
        />
        {!canManage ? <p className="mt-3 text-[12.5px] text-fg-muted">Only owners, admins and billing members can change billing details.</p> : null}
      </Section>
    </>
  );
}

function ProductTile({ icon: Icon, tone, name, amount, detail, href, cta }: { icon: LucideIcon; tone: "iris" | "accent"; name: string; amount: string; detail: string; href: string; cta: string }) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
      <div className="flex items-center gap-2.5">
        <span className={cn("flex size-8 items-center justify-center rounded-md border", tone === "iris" ? "border-iris/30 bg-iris-soft text-iris" : "border-accent/30 bg-accent-soft text-accent")}>
          <Icon className="size-4" />
        </span>
        <span className="text-[13.5px] font-medium text-fg">{name}</span>
        <span className="ml-auto font-mono text-[15px] tabular-nums text-fg">{amount}</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="text-[12.5px] text-fg-muted">{detail}</p>
        <Link href={href} className="inline-flex items-center gap-1 text-[12.5px] text-accent hover:underline">
          {cta} <ArrowRight className="size-3.5" />
        </Link>
      </div>
    </div>
  );
}
