import type { Metadata } from "next";
import {
  BLOCKLISTS,
  BLOCKLIST_INTERVAL_MS,
  abuseComplaintList,
  abuseEventLog,
  abuseOverview,
  abuseTopUsers,
  blocklistOverview,
  getBlocklistExtraIps,
} from "@inrent/services/vps";
import { PageHeader, StatCard } from "@/components/dashboard/ui";
import { LiveRefresh } from "@/components/vps/live-refresh";
import { formatRelative } from "@/lib/format";
import { requireAdmin } from "@/lib/session";
import { AbuseMonitor, type AbuseTab } from "./abuse-monitor";
import { EVENT_KINDS, LEVELS, istLocalToDate, istTime, type EventKind, type Level } from "./abuse-shared";

export const metadata: Metadata = { title: "Abuse monitor" };

const TABS: readonly AbuseTab[] = ["servers", "top", "blocklists", "complaints", "log", "settings"];

type SearchParams = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : "");

export default async function AdminAbusePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // The blocklist reads below do not check permissions themselves: this must stay first.
  const admin = await requireAdmin("compute:read");
  const sp = await searchParams;
  const kind = one(sp.kind);
  const level = one(sp.level);
  const before = one(sp.before);
  const logFilter = {
    kind: (EVENT_KINDS as readonly string[]).includes(kind) ? (kind as EventKind) : null,
    level: (LEVELS as readonly string[]).includes(level) ? (level as Level) : null,
    instanceId: /^[0-9a-f-]{36}$/i.test(one(sp.server)) ? one(sp.server) : null,
    ip: one(sp.ip) || null,
    from: one(sp.from),
    to: one(sp.to),
  };
  const beforeDate = before && !Number.isNaN(Date.parse(before)) ? new Date(before) : null;
  const tabParam = one(sp.tab) as AbuseTab;
  const tab: AbuseTab = TABS.includes(tabParam) ? tabParam : "servers";

  const [overview, top, blocklists, extraIps, openComplaints, allComplaints, log] = await Promise.all([
    abuseOverview(admin.user.id),
    abuseTopUsers(admin.user.id),
    blocklistOverview(),
    getBlocklistExtraIps(),
    abuseComplaintList(admin.user.id, "OPEN"),
    abuseComplaintList(admin.user.id),
    abuseEventLog(admin.user.id, {
      kind: logFilter.kind,
      level: logFilter.level,
      instanceId: logFilter.instanceId,
      ip: logFilter.ip,
      from: istLocalToDate(logFilter.from),
      to: istLocalToDate(logFilter.to),
      before: beforeDate,
      take: 50,
    }),
  ]);

  const { counts, collector } = overview;
  const lastRun = blocklists.lastRun;
  const now = Date.parse(overview.now);
  const intervalHours = BLOCKLIST_INTERVAL_MS / 3_600_000;
  return (
    <>
      <LiveRefresh active intervalMs={60_000} />
      <PageHeader
        title="Abuse monitor"
        description="Connections, packets and blocklists of every customer server. Only metadata is measured, never what is inside a server."
      />
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="Servers"
          value={
            <span className="tabular-nums">
              <span className="text-danger">{counts.red}</span>
              <span className="text-fg-subtle"> / </span>
              <span className="text-amber">{counts.yellow}</span>
              <span className="text-fg-subtle"> / </span>
              <span className="text-success">{counts.green}</span>
            </span>
          }
          hint="Red / yellow / green"
          tone={counts.red ? "danger" : counts.yellow ? "amber" : "default"}
        />
        <StatCard
          label="Quarantined"
          value={counts.quarantined}
          hint="New outbound connections blocked"
          tone={counts.quarantined ? "amber" : "default"}
        />
        <StatCard
          label="IPs listed"
          value={counts.ipsListed}
          hint={`${counts.ipsCouldNotCheck} could not check`}
          tone={counts.ipsListed ? "danger" : "default"}
        />
        <StatCard
          label="Open complaints"
          value={counts.openComplaints}
          tone={counts.openComplaints ? "amber" : "default"}
        />
        <StatCard
          label="Collector"
          value={
            !collector.installed
              ? "Not installed yet"
              : `Last report ${formatRelative(collector.lastSeenAt!, now)}`
          }
          hint={
            collector.logPaused
              ? "The host's connection log is paused: events are being missed"
              : collector.silent
                ? "Silent: no report from the host lately"
                : (collector.node ?? undefined)
          }
          tone={!collector.installed || collector.logPaused ? "amber" : collector.silent ? "danger" : "default"}
        />
        <StatCard
          label="Blocklist check"
          value={lastRun ? formatRelative(lastRun.at, now) : "Not run yet"}
          hint={lastRun ? `Next ${istTime(lastRun.next)}` : `Runs every ${intervalHours} hours`}
        />
      </div>
      <AbuseMonitor
        tab={tab}
        overview={overview}
        top={top}
        blocklists={blocklists}
        blocklistColumns={BLOCKLISTS.map((b) => ({ key: b.key, label: b.label }))}
        extraIps={extraIps}
        openComplaints={openComplaints}
        allComplaints={allComplaints}
        log={log}
        logFilter={{ ...logFilter, paged: !!beforeDate }}
        canWrite={admin.can("compute:write")}
      />
    </>
  );
}
