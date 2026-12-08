"use client";

import {
  ArrowLeft,
  Cpu,
  FlaskConical,
  Globe2,
  CheckCircle2,
  HardDrive,
  KeyRound,
  Loader2,
  MapPin,
  MemoryStick,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Tag,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import {
  backupsPurgeAt,
  deletionDelayText,
  formatLifecycleDate,
  formatLifecycleMoment,
  formatTrafficBytes,
  scheduledDeletionAt,
  VPS_TRAFFIC_SLOW_MBPS,
  VPS_TRAFFIC_WARN_PCT,
} from "@inrent/core";
import type { MetricsRange, SerializedInstance } from "@inrent/services/vps";
import type { PaymentOptions } from "@/components/billing/checkout";
import {
  ConfirmDialog,
  PlainCode,
  SecretReveal,
  useAction,
} from "@/components/dashboard/client-kit";
import { Section } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label, NativeSelect } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import Link from "@/components/ui/link";
import {
  formatCents,
  formatRam,
  formatTransfer,
  JOB_LABEL,
  POWER_LABEL,
  showsProvision,
  STATUS_LABEL,
  STATUS_VARIANT,
} from "@/components/vps/format";
import { ProvisionProgress } from "@/components/vps/provision-progress";
import { SERIES, UsageChart, type UsagePoint } from "@/components/vps/usage-chart";
import { formatDateTime, formatRupees } from "@/lib/format";
import { TimeAgo } from "@/components/ui/time-ago";
import { hrefFor } from "@/lib/hosts";
import { cn } from "@/lib/utils";
import { BootBanner, IsoTab, NetworkSettings } from "./iso-panels";
import { IpPanel } from "./ip-panel";
import { BackupsPanel, FirewallPanel, RenameField, ResizePanel } from "./manage-panels";
import { WindowsConnect } from "./windows-connect";
import {
  deleteServerAction,
  jobStatusAction,
  powerServerAction,
  reinstallServerAction,
  resetPasswordAction,
  serverStateAction,
} from "../actions";

interface State {
  server: SerializedInstance;
  metrics: { range: MetricsRange; simulated: boolean; points: UsagePoint[] };
}

interface Activity {
  id: string;
  kind: string;
  action: string | null;
  status: string;
  attempts: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const RANGES: MetricsRange[] = ["1h", "6h", "24h", "7d"];

export function ServerDetail({
  initial,
  activity,
  canWrite,
  images,
  sshKeys,
  spentThisMonthNano,
  firewall,
  copies,
  resizeOptions,
  customResize,
  resizeUnavailable,
  surchargePct,
  maxSnapshots,
  suspendedDeleteDays,
  isoOptions,
  payment,
  resumeTopUp,
  returned,
}: {
  initial: State;
  activity: Activity[];
  canWrite: boolean;
  images: Array<{ slug: string; name: string; minDiskGb: number; minRamMb: number; os: "linux" | "windows" }>;
  sshKeys: Array<{ id: string; name: string }>;
  spentThisMonthNano: string;
  firewall: React.ComponentProps<typeof FirewallPanel>["initial"];
  copies: React.ComponentProps<typeof BackupsPanel>["copies"];
  resizeOptions: React.ComponentProps<typeof ResizePanel>["options"];
  /** Custom sizes this server can move to (null while they are not on sale). */
  customResize: React.ComponentProps<typeof ResizePanel>["custom"];
  /** Why this server cannot be resized at all (a staff test server), or null. */
  resizeUnavailable: string | null;
  surchargePct: number;
  /** Snapshots one server may keep ("vps.max_snapshots"; 0 = snapshots are off). */
  maxSnapshots: number;
  /** Days after which a server suspended for billing is deleted (0 = never). */
  suspendedDeleteDays: number;
  /** ISOs this organization can boot, rescue mode, and whether it may use them (paid). */
  isoOptions: React.ComponentProps<typeof IsoTab>["options"];
  /** How this member can top up the wallet from this page. */
  payment: PaymentOptions;
  /** Suspended for billing: what to add so it starts (servers suspended earlier, if `others`, start first). */
  resumeTopUp: { cents: number; others: boolean } | null;
  /** Back from a redirect checkout: "success" or "cancelled". */
  returned: string | null;
}) {
  const router = useRouter();
  const { pending, run } = useAction();
  const [state, setState] = React.useState(initial);
  const [range, setRange] = React.useState<MetricsRange>(initial.metrics.range);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [reinstallOpen, setReinstallOpen] = React.useState(false);
  const [reinstall, setReinstall] = React.useState({
    image: initial.server.image.slug,
    keys: [] as string[],
  });
  const [password, setPassword] = React.useState<{ value: string; user: string } | null>(null);
  const [confirmReset, setConfirmReset] = React.useState(false);
  const s = state.server;
  const trafficPct = s.bandwidthGb ? Math.min(100, s.traffic.usedBytes / (s.bandwidthGb * 1e7)) : 0;
  const windows = s.image.os === "windows";
  const loginUser = s.image.defaultUser;
  // Installed from an ISO by the customer: INRENT knows no login and set no password.
  const blank = s.blank;
  // Rescue or an ISO: the console to use is the screen, and the guest agent is not the server's own.
  const offDisk = s.boot.mode !== "DISK";
  const consoleHref = `/dashboard/vps/${s.id}/console${offDisk || blank ? "?view=screen" : ""}`;
  const settingUp = Boolean(s.setup);
  const building = showsProvision(s);
  // Reinstall: images that fit this server's size. A customer's server keeps its OS family (a
  // Windows licence is priced per server); staff test servers may switch.
  const reinstallImages = images.filter(
    (i) => i.minDiskGb <= s.diskGb && i.minRamMb <= s.ramMb && (s.staffTest || i.os === s.image.os),
  );
  // A blank server's "custom" image is not in the list: start from the first image offered.
  const reinstallImage = reinstallImages.some((i) => i.slug === reinstall.image)
    ? reinstall.image
    : (reinstallImages[0]?.slug ?? "");
  const reinstallWindows = images.find((i) => i.slug === reinstallImage)?.os === "windows";
  const deletionAt = scheduledDeletionAt(s, suspendedDeleteDays);
  const refundNote = s.staffTest
    ? "Nothing more is charged."
    : s.refunded
      ? "Its price was already refunded to your wallet."
      : s.status === "PROVISIONING"
        ? "It is not built yet, so its price is refunded to your wallet in full."
        : "There is no refund for the rest of the paid month, and nothing more is charged.";
  const busy =
    Boolean(s.pendingJob) ||
    s.status === "PROVISIONING" ||
    s.status === "REINSTALLING" ||
    s.status === "DELETING";

  // Take fresh server-rendered data when the page is re-rendered (after an action).
  const [seen, setSeen] = React.useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setState(initial);
  }

  const refresh = React.useCallback(
    async (r: MetricsRange = range) => {
      const res = await serverStateAction(s.id, r);
      if (res.ok)
        setState({ server: res.data.server, metrics: res.data.metrics as State["metrics"] });
      else if (/not found/i.test(res.error)) router.push(hrefFor("/dashboard/vps"));
    },
    [range, router, s.id],
  );

  // Poll quickly while a job runs, and slowly otherwise so the charts stay live.
  React.useEffect(() => {
    const t = setInterval(() => void refresh(), busy ? 2500 : settingUp ? 5000 : 30_000);
    return () => clearInterval(t);
  }, [busy, settingUp, refresh]);

  // Keep the finished progress bar on screen for a while after this page saw the build end.
  // The end is seen while rendering (not in an effect), so the bar never unmounts for a frame and
  // its live region announces the change; the 90-second timer depends only on `finished`, so
  // the 30-second refreshes after it do not cancel it.
  const [finished, setFinished] = React.useState<{ id: string; startedAt: string } | null>(null);
  const nowBuilding = building && !s.provision?.failed;
  const [prevBuilding, setPrevBuilding] = React.useState(nowBuilding);
  if (prevBuilding !== nowBuilding) {
    setPrevBuilding(nowBuilding);
    if (prevBuilding && !building && s.provision?.stage === "READY")
      setFinished({ id: s.id, startedAt: s.provision.startedAt });
  }
  React.useEffect(() => {
    if (!finished) return;
    const t = setTimeout(() => setFinished(null), 90_000);
    return () => clearTimeout(t);
  }, [finished]);
  const showFinished =
    !building &&
    finished !== null &&
    s.provision?.stage === "READY" &&
    s.provision.startedAt === finished.startedAt &&
    s.status === "RUNNING";

  // When a job finishes, pull the activity list again.
  const wasBusy = React.useRef(busy);
  React.useEffect(() => {
    if (wasBusy.current && !busy) router.refresh();
    wasBusy.current = busy;
  }, [busy, router]);

  async function power(action: "start" | "stop" | "reboot" | "force_stop") {
    const ok = await run(() => powerServerAction(s.id, action), {
      success: `${POWER_LABEL[action]} requested`,
    });
    if (ok !== undefined) void refresh();
  }

  const latest = state.metrics.points.at(-1);
  const long = range === "24h" || range === "7d";
  const sshCmd = s.ipv4 ? `ssh ${s.image.defaultUser}@${s.ipv4}` : null;

  return (
    <>
      <Link
        href="/dashboard/vps"
        className="mb-3 inline-flex items-center gap-1.5 text-[13px] text-fg-subtle hover:text-fg"
      >
        <ArrowLeft className="size-3.5" /> Servers
      </Link>

      <div className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-display text-[1.6rem] font-semibold tracking-tight text-fg">
              {s.name}
            </h1>
            <RenameField key={s.name} id={s.id} name={s.name} canWrite={canWrite} />
            <Badge variant={STATUS_VARIANT[s.status] ?? "neutral"}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              {s.pendingJob && !["PROVISIONING", "REINSTALLING", "DELETING"].includes(s.status)
                ? `${JOB_LABEL[s.pendingJob] ?? "Working"}…`
                : (STATUS_LABEL[s.status] ?? s.status)}
            </Badge>
            {s.simulated ? (
              <Badge variant="outline" title="Runs on a simulator node: no real machine">
                <FlaskConical /> Simulated
              </Badge>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-fg-muted">
            {s.ipv4 ? (
              <span className="inline-flex items-center gap-1 font-mono text-fg">
                {s.ipv4} <CopyButton value={s.ipv4} label="Copy IP address" />
                {s.ips.length > 1 ? <span className="text-[12px] text-fg-subtle">+{s.ips.length - 1} more</span> : null}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              <MapPin className="size-3.5" /> {s.region.name}
            </span>
            <span>{s.image.name}</span>
          </div>
        </div>
        {canWrite ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              asChild
              size="sm"
              variant="secondary"
              className={cn(s.status !== "RUNNING" && "pointer-events-none opacity-50")}
            >
              <Link
                href={consoleHref}
                aria-disabled={s.status !== "RUNNING"}
                tabIndex={s.status !== "RUNNING" ? -1 : undefined}
              >
                <Terminal /> Console
              </Link>
            </Button>
            {s.status === "STOPPED" ? (
              <Button size="sm" disabled={pending || busy} onClick={() => power("start")}>
                <Power /> Power on
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pending || busy || s.status !== "RUNNING"}
                  onClick={() => power("reboot")}
                >
                  <RefreshCw /> Restart
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pending || busy || s.status !== "RUNNING"}
                  onClick={() => power("stop")}
                >
                  <PowerOff /> Shut down
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending || busy || s.status !== "RUNNING"}
                  onClick={() => power("force_stop")}
                  title="Cut power immediately, like pulling the plug"
                >
                  <Zap /> Force off
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      {s.status === "SUSPENDED" ? (
        <div
          role="alert"
          className="mb-6 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger"
        >
          {s.suspendedReason === "billing" ? (
            <>
              Powered off because the wallet did not cover the next month
              {s.renewal ? ` (${formatCents(s.renewal.amountCents)})` : ""}.{" "}
              {deletionAt ? (
                <>
                  On <strong className="font-semibold">{formatLifecycleMoment(deletionAt)}</strong> the server
                  is deleted with its disk, snapshots and backups. This cannot be undone.{" "}
                </>
              ) : (
                "The disk is kept. "
              )}
              {resumeTopUp && !resumeTopUp.cents ? (
                "Your wallet covers it: it starts again by itself within ten minutes."
              ) : (
                <>
                  <Link href="/dashboard/billing" className="font-medium underline underline-offset-2">
                    Add {resumeTopUp ? `${formatCents(resumeTopUp.cents)} or more` : "credits"}
                  </Link>{" "}
                  and it starts again by itself within ten minutes.
                  {resumeTopUp?.others
                    ? " This amount includes your servers that were powered off before this one: they start first."
                    : ""}
                </>
              )}
            </>
          ) : s.suspendedReason === "org" ? (
            <>
              This server is off because INRENT suspended this workspace. The disk is kept.{" "}
              <Link href="/dashboard/support" className="font-medium underline underline-offset-2">
                Contact support
              </Link>
              .
            </>
          ) : (
            <>
              This server was suspended by INRENT staff.{" "}
              <Link href="/dashboard/support" className="font-medium underline underline-offset-2">
                Contact support
              </Link>
              .
            </>
          )}
        </div>
      ) : null}
      {s.status === "ERROR" && (s.lastError || s.refunded) ? (
        <div
          role="alert"
          className="mb-6 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger"
        >
          {s.refunded ? "This server could not be built. Its price was refunded to your wallet. Delete it and order again. " : ""}
          {s.lastError}
        </div>
      ) : null}
      {building || showFinished ? (
        <ProvisionProgress provision={s.provision!} os={s.image.os} justFinished={showFinished} installer={blank} className="mb-6" />
      ) : s.status === "PROVISIONING" ? (
        // A build that started before steps were recorded.
        <div className="mb-6 flex items-center gap-2 rounded-lg border border-amber/30 bg-amber-soft px-4 py-3 text-sm text-amber">
          <Loader2 className="size-4 animate-spin" />{" "}
          {windows
            ? "Creating the server. Windows then needs about 5–10 minutes to finish its first-boot setup."
            : "Creating the server. If it cannot be built, you get a full refund."}
        </div>
      ) : settingUp && s.status === "RUNNING" ? (
        <div role="status" className="mb-6 flex items-start gap-2 rounded-lg border border-amber/30 bg-amber-soft px-4 py-3 text-sm text-amber">
          <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" />
          <span>
            <strong className="font-semibold">The server is finishing its first-boot setup.</strong>{" "}
            {windows
              ? "Remote Desktop and password resets work once this is done; you can watch it in the Screen console."
              : "Logging in and password resets work once this is done; you can watch it in the console."}
          </span>
        </div>
      ) : null}
      {!settingUp && s.setupNote && s.status === "RUNNING" ? (
        <div role="status" className="mb-6 rounded-lg border border-amber/30 bg-amber-soft px-4 py-3 text-sm text-amber">
          {s.setupNote}
        </div>
      ) : null}
      <BootBanner server={s} canWrite={canWrite} busy={busy} />
      {windows && s.staffTest ? (
        <p role="status" className="mb-6 rounded-lg border border-amber/30 bg-amber-soft px-4 py-3 text-sm text-amber">
          If this server was built from the Windows Server evaluation template, it is for INRENT&apos;s internal testing only (Microsoft evaluation
          licence, 180 days from first boot; it shuts down about hourly after that). Delete this server when you are done.
        </p>
      ) : null}

      <Tabs defaultValue="overview">
        {/* Five tabs do not fit a phone: the list scrolls sideways instead of squeezing them. */}
        <TabsList className="mb-5 max-w-full overflow-x-auto [&>button]:shrink-0 [&>button]:whitespace-nowrap">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="networking">Networking</TabsTrigger>
          <TabsTrigger value="backups">Backups &amp; snapshots</TabsTrigger>
          <TabsTrigger value="resize">Resize</TabsTrigger>
          <TabsTrigger value="iso">ISO &amp; rescue</TabsTrigger>
        </TabsList>
        <TabsContent value="iso">
          <IsoTab server={s} options={isoOptions} canWrite={canWrite} busy={busy} />
        </TabsContent>
        <TabsContent value="networking">
          <div className="grid gap-6">
            <IpPanel server={s} canWrite={canWrite} busy={busy} payment={payment} onChanged={() => void refresh()} />
            <Section title="Transfer" description="The network traffic included with this server.">
              <dl className="grid gap-2 text-[13px] sm:grid-cols-2">
                <div>
                  <dt className="text-fg-subtle">Region</dt>
                  <dd className="mt-0.5 text-fg">{s.region.name}</dd>
                </div>
                <div>
                  <dt className="text-fg-subtle">Included</dt>
                  <dd className="mt-0.5 text-fg">{formatTransfer(s.bandwidthGb)} transfer/month</dd>
                </div>
              </dl>
              <div className="mt-4 grid gap-1.5 text-[13px]" data-testid="traffic">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-fg-subtle">Used this month</span>
                  <span className="tabular-nums text-fg">
                    {formatTrafficBytes(s.traffic.usedBytes)} of {formatTransfer(s.bandwidthGb)}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
                  <div
                    className={`h-full rounded-full ${trafficPct >= VPS_TRAFFIC_WARN_PCT ? "bg-amber" : "bg-accent"}`}
                    style={{ width: `${trafficPct}%` }}
                  />
                </div>
                <p className={s.traffic.slowed ? "text-amber" : "text-fg-subtle"}>
                  {s.traffic.slowed
                    ? `This server has used its transfer and runs at ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until ${formatLifecycleDate(new Date(s.traffic.resetsAt))}. It stays online and nothing extra is charged.`
                    : `Inbound and outbound together. Past ${formatTransfer(s.bandwidthGb)} the server slows down to ${VPS_TRAFFIC_SLOW_MBPS} Mbit/s until ${formatLifecycleDate(new Date(s.traffic.resetsAt))}; it stays online and nothing extra is charged.`}
                </p>
              </div>
            </Section>
            <FirewallPanel
              key={JSON.stringify(firewall)}
              id={s.id}
              serverName={s.name}
              initial={firewall}
              canWrite={canWrite}
              busy={busy}
            />
          </div>
        </TabsContent>
        <TabsContent value="backups">
          <BackupsPanel
            id={s.id}
            copies={copies}
            backupsEnabled={s.backupsEnabled}
            purgeAt={backupsPurgeAt(s)?.toISOString() ?? null}
            priceMonthlyCents={s.priceMonthlyCents}
            payment={payment}
            surchargePct={surchargePct}
            maxSnapshots={maxSnapshots}
            canWrite={canWrite}
            busy={busy}
            usable={["RUNNING", "STOPPED"].includes(s.status)}
          />
        </TabsContent>
        <TabsContent value="resize">
          <ResizePanel
            id={s.id}
            current={{
              vcpu: s.vcpu,
              ramMb: s.ramMb,
              diskGb: s.diskGb,
              monthlyCents: s.effectiveMonthlyCents,
              plan: s.plan?.name ?? null,
            }}
            payment={payment}
            options={resizeOptions}
            custom={customResize}
            discount={s.discount ? { name: s.discount.name, endsAt: s.discount.endsAt } : null}
            unavailable={resizeUnavailable}
            stopped={s.status === "STOPPED"}
            canWrite={canWrite}
            busy={busy}
          />
        </TabsContent>
        <TabsContent value="overview">
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
            <div className="grid gap-6">
              <Section
                title="Usage"
                description={
                  state.metrics.simulated
                    ? "Simulated metrics — this server is not a real machine."
                    : "Measured every 30 seconds from the hypervisor."
                }
                actions={
                  <div
                    role="tablist"
                    aria-label="Time range"
                    className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5"
                  >
                    {RANGES.map((r) => (
                      <button
                        key={r}
                        type="button"
                        role="tab"
                        aria-selected={r === range}
                        onClick={() => {
                          setRange(r);
                          void refresh(r);
                        }}
                        className={cn(
                          "rounded px-2.5 py-1 text-[12px] font-medium transition-colors",
                          r === range
                            ? "bg-surface-3 text-fg"
                            : "text-fg-subtle hover:text-fg-muted",
                        )}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                }
              >
                {state.metrics.points.length < 2 ? (
                  <p className="py-10 text-center text-sm text-fg-muted">
                    {s.status === "RUNNING"
                      ? "Collecting the first measurements…"
                      : "No measurements in this period. Metrics are recorded while the server is running."}
                  </p>
                ) : (
                  <div className="grid gap-6 lg:grid-cols-2">
                    {(
                      [
                        ["CPU", [SERIES.cpu], "pct", latest ? `${Math.round(latest.cpu)}%` : "—"],
                        [
                          "Memory",
                          [SERIES.ram],
                          "pct",
                          latest ? `${Math.round(latest.ram)}%` : "—",
                        ],
                        [
                          "Disk",
                          [SERIES.disk],
                          "pct",
                          latest ? `${Math.round(latest.disk)}%` : "—",
                        ],
                        [
                          "Network",
                          [SERIES.netIn, SERIES.netOut],
                          "kbps",
                          latest ? `${Math.round(latest.netIn + latest.netOut)} kb/s` : "—",
                        ],
                      ] as const
                    ).map(([title, series, unit, now]) => (
                      <div key={title}>
                        <div className="mb-2 flex items-baseline justify-between">
                          <span className="text-[13px] font-medium text-fg">{title}</span>
                          <span className="font-mono text-[12px] text-fg-subtle">now {now}</span>
                        </div>
                        <UsageChart
                          points={state.metrics.points}
                          series={[...series]}
                          unit={unit}
                          long={long}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </Section>

              <Section
                title="Connect"
                description={
                  blank
                    ? "You installed this server's operating system yourself: log in with the user you set up in the installer. INRENT keeps no password for it."
                    : windows
                      ? `Log in with Remote Desktop as ${loginUser} with the password shown when the server was created. Lost it? Reset it in the danger zone.`
                      : "Log in over SSH with your key or the root password. Lost the password? Reset it in the danger zone."
                }
                actions={
                  canWrite && s.status === "RUNNING" ? (
                    <Button asChild size="sm" variant="secondary">
                      <Link href={consoleHref}>
                        <Terminal /> Open console
                      </Link>
                    </Button>
                  ) : null
                }
              >
                {blank ? (
                  s.network ? (
                    <div className="grid gap-2">
                      <p className="text-[13px] text-fg-muted">The network settings for your system (INRENT networks have no DHCP):</p>
                      <NetworkSettings network={s.network} />
                    </div>
                  ) : (
                    <p className="text-sm text-fg-muted">The address appears once the server is created.</p>
                  )
                ) : windows ? (
                  <WindowsConnect name={s.name} address={s.ipv4} username={loginUser} settingUp={settingUp} />
                ) : sshCmd ? (
                  <PlainCode code={sshCmd} />
                ) : (
                  <p className="text-sm text-fg-muted">
                    The address appears once the server is created.
                  </p>
                )}
                {windows ? null : (
                  <p className="mt-3 flex items-start gap-1.5 text-[12.5px] text-fg-subtle">
                    <Terminal className="mt-0.5 size-3.5 shrink-0" />
                    No SSH? The browser console works even when the network inside the server is
                    broken. The default firewall allows SSH (22), HTTP (80), HTTPS (443) and ping.
                  </p>
                )}
              </Section>

              <IpPanel
                server={s}
                canWrite={canWrite}
                busy={busy}
                payment={payment}
                returned={returned}
                onChanged={() => void refresh()}
              />

              <Section
                title="Activity"
                description="Everything done to this server, newest first."
                contentClassName="p-0"
              >
                {activity.length === 0 ? (
                  <p className="px-5 py-6 text-sm text-fg-muted">Nothing yet.</p>
                ) : (
                  <ul className="divide-y divide-border">
                    {activity.map((a) => (
                      <li
                        key={a.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-[13px]"
                      >
                        <span className="min-w-36 font-medium text-fg">
                          {a.action
                            ? (POWER_LABEL[a.action] ?? a.action)
                            : (JOB_LABEL[a.kind] ?? a.kind)}
                        </span>
                        <Badge
                          variant={
                            a.status === "DONE"
                              ? "success"
                              : a.status === "FAILED"
                                ? "danger"
                                : "amber"
                          }
                        >
                          {a.status === "DONE"
                            ? "done"
                            : a.status === "FAILED"
                              ? "failed"
                              : a.status === "RUNNING"
                                ? "running"
                                : "queued"}
                        </Badge>
                        <span className="text-fg-subtle" title={formatDateTime(a.createdAt)}>
                          <TimeAgo date={a.createdAt} />
                        </span>
                        {a.error && a.status !== "DONE" ? (
                          <span className="w-full truncate text-[12px] text-danger">{a.error}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>

            <div className="grid content-start gap-6">
              <Section title="Details">
                <dl className="grid gap-2.5 text-[13px]">
                  {(
                    [
                      [
                        Cpu,
                        "CPU",
                        `${s.vcpu} ${s.category === "DEDICATED" ? "dedicated" : "shared"} vCPU`,
                      ],
                      [MemoryStick, "Memory", formatRam(s.ramMb)],
                      [HardDrive, "Disk", `${s.diskGb} GB SSD`],
                      [Globe2, "Transfer", `${formatTransfer(s.bandwidthGb)} transfer/month`],
                    ] as const
                  ).map(([Icon, k, v]) => (
                    <div key={k} className="flex items-center justify-between gap-3">
                      <dt className="inline-flex items-center gap-1.5 text-fg-subtle">
                        <Icon className="size-3.5" /> {k}
                      </dt>
                      <dd className="text-fg">{v}</dd>
                    </div>
                  ))}
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-fg-subtle">Plan</dt>
                    <dd className="text-fg">{s.plan?.name ?? "Custom"}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-fg-subtle">Created</dt>
                    <dd className="text-fg" title={formatDateTime(s.createdAt)}>
                      <TimeAgo date={s.createdAt} />
                    </dd>
                  </div>
                </dl>
              </Section>

              <Section
                title="Cost"
                description="Paid from your wallet, the same balance as AI usage."
              >
                <dl className="grid gap-2.5 text-[13px]">
                  {s.discount ? (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-fg-subtle">List price</dt>
                        <dd className="text-fg-subtle line-through">
                          {formatCents(s.listEffectiveMonthlyCents)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="inline-flex min-w-0 items-center gap-1.5 text-fg-subtle">
                          <Tag className="size-3.5 shrink-0" />
                          <span className="truncate">{s.discount.name}</span>
                        </dt>
                        <dd className="text-accent">
                          {s.discount.percentOff !== null ? `${s.discount.percentOff}% off · ` : ""}−
                          {formatCents(s.listEffectiveMonthlyCents - s.effectiveMonthlyCents)}
                        </dd>
                      </div>
                    </>
                  ) : null}
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-fg-subtle">
                      Server{s.backupsEnabled ? " with backups" : ""}, 1 IPv4
                    </dt>
                    <dd className="text-fg">{formatCents(s.effectiveMonthlyCents)}</dd>
                  </div>
                  {s.ips.length > 1 ? (
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-fg-subtle">{s.ips.length - 1} extra IPv4</dt>
                      <dd className="text-fg">{formatCents(s.extraIpsMonthlyCents)}</dd>
                    </div>
                  ) : null}
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-fg-subtle">Monthly price</dt>
                    <dd className="font-medium text-fg">{formatCents(s.totalMonthlyCents)}</dd>
                  </div>
                  {s.renewal && !s.staffTest ? (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-fg-subtle">Paid until</dt>
                        <dd className="text-right text-fg">{formatLifecycleMoment(s.billedThrough)}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <dt className="text-fg-subtle">Next renewal</dt>
                        <dd className="text-fg">{formatCents(s.renewal.amountCents)}</dd>
                      </div>
                    </>
                  ) : null}
                  {s.discount ? (
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-fg-subtle">Discount ends</dt>
                      <dd className="text-fg">
                        {s.discount.endsAt ? formatLifecycleDate(s.discount.endsAt) : "Never"}
                      </dd>
                    </div>
                  ) : null}
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-fg-subtle">Charged this month</dt>
                    <dd className="text-fg">
                      {formatRupees(Number(BigInt(spentThisMonthNano)) / 1e9)}
                    </dd>
                  </div>
                </dl>
                <p className="mt-3 text-[12px] text-fg-subtle">
                  {s.staffTest
                    ? "A free staff test server."
                    : `Paid monthly in advance and renewed from your wallet. If the wallet does not cover the renewal, the server is powered off when the paid month ends${suspendedDeleteDays ? ` and deleted with all its data ${deletionDelayText(suspendedDeleteDays)} later` : ""}.`}
                  {s.discount?.endsAt
                    ? ` After ${formatLifecycleDate(s.discount.endsAt)} it renews at the list price, ${formatCents(s.listEffectiveMonthlyCents + s.extraIpsMonthlyCents)}/mo.`
                    : s.discount
                      ? " The discount lasts for the life of the server."
                      : ""}
                </p>
              </Section>

              {canWrite ? (
                <Section title="Danger zone" className="border-danger/25">
                  <div className="grid gap-3">
                    {blank ? null : (
                      <div>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={pending || busy || settingUp || offDisk || s.status !== "RUNNING"}
                          onClick={() => setConfirmReset(true)}
                        >
                          <KeyRound /> Reset {loginUser === "root" ? "root" : loginUser} password
                        </Button>
                        <p className="mt-1.5 text-[12px] text-fg-subtle">
                          {offDisk
                            ? "Available once the server boots from its own disk again."
                            : settingUp
                              ? "Available once Windows has finished its first-boot setup."
                              : s.status === "RUNNING"
                                ? `Sets a new ${loginUser} password inside the server. Files and settings stay as they are.`
                                : `Power the server on to reset its ${loginUser} password.`}
                        </p>
                      </div>
                    )}
                    <div>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={
                          pending || busy || s.refunded || !["RUNNING", "STOPPED", "ERROR"].includes(s.status)
                        }
                        onClick={() => setReinstallOpen(true)}
                      >
                        <RotateCcw /> Reinstall
                      </Button>
                      <p className="mt-1.5 text-[12px] text-fg-subtle">
                        Wipes the disk and installs a fresh image. The IP address stays.
                        {blank ? " Use this to switch from your own installation to one of INRENT's images." : ""}
                      </p>
                    </div>
                    <div>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={pending || s.status === "DELETING"}
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 /> Delete server
                      </Button>
                      <p className="mt-1.5 text-[12px] text-fg-subtle">
                        Destroys the server and its disk. {refundNote}
                      </p>
                    </div>
                  </div>
                </Section>
              ) : null}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${s.name}?`}
        description={`The server and everything on its disk are destroyed. This cannot be undone. ${refundNote}`}
        confirmLabel="Delete server"
        phrase={s.name}
        pending={pending}
        onConfirm={async () => {
          const ok = await run(() => deleteServerAction(s.id), {
            success: "Deleting server",
            refresh: false,
          });
          if (ok !== undefined) {
            setConfirmDelete(false);
            router.push(hrefFor("/dashboard/vps"));
          }
        }}
      />

      <ResetPassword
        id={s.id}
        name={s.name}
        user={loginUser}
        windows={windows}
        open={confirmReset}
        onOpenChange={setConfirmReset}
        onQueued={() => void refresh()}
      />

      <Dialog open={reinstallOpen} onOpenChange={setReinstallOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reinstall {s.name}</DialogTitle>
            <DialogDescription>
              Everything on the disk is erased and a fresh image is installed. A new password is
              generated (root on Linux, Administrator on Windows).{" "}
              {s.staffTest ? null : "The server keeps its operating system family: Linux stays Linux, Windows stays Windows."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="reinstall-image">Image</Label>
              <NativeSelect
                id="reinstall-image"
                value={reinstallImage}
                onChange={(e) => setReinstall((r) => ({ ...r, image: e.target.value }))}
              >
                {reinstallImages.map((i) => (
                  <option key={i.slug} value={i.slug}>
                    {i.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
            {reinstallWindows ? (
              <p className="text-[12.5px] text-fg-muted">
                Windows: log in as Administrator with the new password over Remote Desktop. SSH keys do not apply. The first boot takes about 5–10
                minutes.
                {s.staffTest ? " If this template is an evaluation build, use the server for internal testing only and delete it when you are done." : ""}
              </p>
            ) : sshKeys.length ? (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-[13px] font-medium text-fg">SSH keys</legend>
                {sshKeys.map((k) => (
                  <label key={k.id} className="flex items-center gap-2 text-[13px] text-fg-muted">
                    <input
                      type="checkbox"
                      className="accent-[var(--color-accent)]"
                      checked={reinstall.keys.includes(k.id)}
                      onChange={(e) =>
                        setReinstall((r) => ({
                          ...r,
                          keys: e.target.checked
                            ? [...r.keys, k.id]
                            : r.keys.filter((x) => x !== k.id),
                        }))
                      }
                    />
                    {k.name}
                  </label>
                ))}
              </fieldset>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setReinstallOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={pending}
              onClick={async () => {
                const r = await run(
                  () =>
                    reinstallServerAction(s.id, {
                      image: reinstallImage,
                      sshKeyIds: reinstallWindows ? [] : reinstall.keys,
                    }),
                  { success: "Reinstalling" },
                );
                if (r) {
                  setReinstallOpen(false);
                  setPassword({ value: r.rootPassword, user: reinstallWindows ? "Administrator" : "root" });
                  void refresh();
                }
              }}
            >
              Erase and reinstall
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(password)} onOpenChange={(o) => !o && setPassword(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New {password?.user ?? "root"} password</DialogTitle>
            <DialogDescription>Shown once. INRENT does not keep a readable copy.</DialogDescription>
          </DialogHeader>
          {password ? (
            <SecretReveal secret={password.value} label={`${password.user} password`} hashedOnly={false} />
          ) : null}
          <DialogFooter>
            <Button onClick={() => setPassword(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

type ResetStep =
  | { step: "confirm" }
  | {
      step: "applying";
      jobId: string;
      password: string;
      /** Why the password is already on screen: it is slow, or the customer tried to close. */
      reveal: null | "slow" | "early";
    }
  | { step: "done"; password: string }
  | { step: "failed"; error: string };

/**
 * Confirm, queue the reset, then wait for the worker to apply it inside the server. The new
 * password is shown once it works (or after a minute, with a note), and never if it failed.
 * Once queued, the change goes ahead whatever the page does, so closing the dialog early shows the
 * password (with a note) instead of throwing it away.
 */
function ResetPassword({
  id,
  name,
  user,
  windows,
  open,
  onOpenChange,
  onQueued,
}: {
  id: string;
  name: string;
  /** The login: root on Linux, Administrator on Windows. */
  user: string;
  windows: boolean;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onQueued: () => void;
}) {
  const { run } = useAction();
  // Its own flag rather than the transition's: a transition stays pending while the page's other
  // server actions (the job polling) run, and this one must clear as soon as the reset is queued.
  const [queuing, setQueuing] = React.useState(false);
  const [flow, setFlow] = React.useState<ResetStep>({ step: "confirm" });
  const jobId = flow.step === "applying" ? flow.jobId : null;

  React.useEffect(() => {
    if (!jobId) return;
    const started = Date.now();
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const r = await jobStatusAction(id, jobId);
      if (stop) return;
      if (r.ok && r.data.status === "DONE") {
        setFlow((f) => (f.step === "applying" ? { step: "done", password: f.password } : f));
        return;
      }
      if (r.ok && r.data.status === "FAILED") {
        setFlow({
          step: "failed",
          error: r.data.error ?? "The password could not be changed.",
        });
        return;
      }
      if (Date.now() - started > 60_000)
        setFlow((f) => (f.step === "applying" && !f.reveal ? { ...f, reveal: "slow" } : f));
      timer = setTimeout(() => void tick(), 1500);
    };
    timer = setTimeout(() => void tick(), 1000);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id, jobId]);

  const close = (o: boolean) => {
    if (o) return onOpenChange(true);
    // While the reset is being queued, its answer carries the only copy of the password.
    if (queuing) return;
    // The job is queued and will change the password: closing now would lose it. Show it instead.
    if (flow.step === "applying" && !flow.reveal) {
      setFlow({ ...flow, reveal: "early" });
      return;
    }
    onOpenChange(false);
    // Forget the password as soon as the dialog has closed.
    setTimeout(() => setFlow({ step: "confirm" }), 200);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        onInteractOutside={(e) => (queuing || flow.step !== "confirm") && e.preventDefault()}
      >
        {flow.step === "confirm" ? (
          <>
            <DialogHeader>
              <DialogTitle>
                Reset the {user} password of {name}?
              </DialogTitle>
              <DialogDescription>
                INRENT sets a new random password for <code className="font-mono">{user}</code>{" "}
                inside the running server (through its guest agent). The old password stops working.{" "}
                {windows
                  ? "Files, programs and open Remote Desktop sessions are not touched; sign in again with the new password."
                  : "SSH keys, files and running programs are not touched."}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button
                disabled={queuing}
                onClick={async () => {
                  setQueuing(true);
                  const r = await run(() => resetPasswordAction(id), { refresh: false });
                  setQueuing(false);
                  if (r) {
                    setFlow({
                      step: "applying",
                      jobId: r.jobId,
                      password: r.rootPassword,
                      reveal: null,
                    });
                    onQueued();
                  }
                }}
              >
                {queuing ? <Loader2 className="animate-spin" /> : <KeyRound />} Reset password
              </Button>
            </DialogFooter>
          </>
        ) : flow.step === "applying" ? (
          <>
            <DialogHeader>
              <DialogTitle>Setting the new password…</DialogTitle>
              <DialogDescription>
                The password is being changed inside the server. This usually takes a few seconds.
              </DialogDescription>
            </DialogHeader>
            {flow.reveal ? (
              <div className="grid gap-3">
                <p className="text-[13px] text-amber">
                  {flow.reveal === "slow"
                    ? "This is taking longer than usual. Here is the new password: it applies as soon as the server answers."
                    : "The change is already on its way, so save the new password now: it applies as soon as the server answers, usually within seconds."}{" "}
                  If it does not work in a few minutes, check the activity list on this page; until
                  then the old password still works.
                </p>
                <SecretReveal secret={flow.password} label={`${user} password`} hashedOnly={false} />
                <DialogFooter>
                  <Button onClick={() => close(false)}>I&apos;ve saved it</Button>
                </DialogFooter>
              </div>
            ) : (
              <p className="flex items-center gap-2 py-2 text-[13px] text-fg-muted">
                <Loader2 className="size-4 animate-spin text-accent" /> Waiting for the server…
              </p>
            )}
          </>
        ) : flow.step === "done" ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="size-5 text-success" /> New {user} password
              </DialogTitle>
              <DialogDescription>
                It works now. Shown once: INRENT does not keep a readable copy.
              </DialogDescription>
            </DialogHeader>
            <SecretReveal secret={flow.password} label={`${user} password`} hashedOnly={false} />
            <DialogFooter>
              <Button onClick={() => close(false)}>I&apos;ve saved it</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>The password was not changed</DialogTitle>
              <DialogDescription>The old {user} password still works.</DialogDescription>
            </DialogHeader>
            <p
              role="alert"
              className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2.5 text-[13px] text-danger"
            >
              {flow.error}
            </p>
            <DialogFooter>
              <Button onClick={() => close(false)}>Close</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
