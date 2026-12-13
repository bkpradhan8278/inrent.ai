import { prisma, type Prisma, type VpsAbuseCategory, type VpsAbuseLevel } from "@inrent/db";
import { recordAudit } from "../../audit";
import { requireAdminPermission } from "../../authz";
import { NotFoundError, ValidationError } from "../../errors";
import { notify } from "../../notifications";
import { adminVpsInstanceAction } from "../admin";
import { ConflictError } from "../instances";
import { VPS_JOB_PRIORITY } from "../lanes";
import { ipHolderAt } from "./holdings";
import { emailAbuseStaff, type AbuseLog } from "./staffEmail";

/**
 * Abuse risk of Cloud VPS servers, from what the host collector counted (connections, ports,
 * packets, firewall drops), the IP blocklists and the complaints staff record. Every minute the
 * worker scores each live server GREEN, YELLOW or RED; staff see it on the abuse monitor, a RED
 * server emails them, and a server that is scanning or flooding is quarantined automatically:
 * every new outbound connection is dropped, inbound and replies keep working so the customer can
 * still log in. High CPU alone is usage, never a risk signal.
 */

/** Ports whose many-destination use means scanning or password guessing (SSH, telnet, SMB, databases, RDP, VNC). */
export const SCAN_PORTS = ["22", "23", "445", "1433", "3306", "3389", "5900"] as const;
export const ABUSE_THRESHOLDS = {
  scanRed: 200,
  scanYellow: 50,
  fanoutRed: 3000,
  fanoutYellow: 800,
  /** Packets a minute: 50 000 and 10 000 a second. */
  floodRedPackets: 3_000_000,
  floodYellowPackets: 600_000,
  /** Below this average packet size a packet storm looks like a flood, not a download. */
  floodMaxAvgBytes: 300,
  smtpRed: 100,
  smtpYellow: 10,
  spikeFactor: 10,
  spikeMinBytes: 5_000_000_000n,
} as const;
const WINDOW_MS = 10 * 60_000;
/** A RED server emails staff again after this long, or at once when a new reason appears. */
const RED_EMAIL_EVERY_MS = 6 * 3_600_000;
/** Codes that quarantine a server automatically (when "vps.abuse_auto_quarantine" is not "off"). */
const AUTO_QUARANTINE_CODES = new Set(["SCAN", "FANOUT", "FLOOD"]);
const AUTO_QUARANTINE_SETTING = "vps.abuse_auto_quarantine";
const MAJOR_LISTS = new Set(["spamhaus", "spamcop", "barracuda"]);

export type AbuseCode = "SCAN" | "FANOUT" | "FLOOD" | "SMTP" | "OUT_SPIKE" | "BLOCKLIST" | "COMPLAINT" | "WATCH";
export interface AbuseReason {
  code: AbuseCode;
  level: VpsAbuseLevel;
  text: string;
}

const RANK: Record<VpsAbuseLevel, number> = { GREEN: 0, YELLOW: 1, RED: 2 };
const POINTS: Record<VpsAbuseLevel, number> = { GREEN: 0, YELLOW: 25, RED: 60 };
const WATCH_POINTS = 10;

const fmt = (n: number) => n.toLocaleString("en-IN");

/** Whether a blocklist row counts as a major listing (the big mail blocklists, or AbuseIPDB ≥ 75). */
export function majorListing(row: { list: string; status: string; detail: string }): boolean {
  if (row.status !== "LISTED") return false;
  if (MAJOR_LISTS.has(row.list)) return true;
  const score = /score (\d+)/i.exec(row.detail);
  return row.list === "abuseipdb" && !!score && Number(score[1]) >= 75;
}

const emptyInputs: Inputs = {
  ipRows: [],
  tapRows: [],
  lastHourOut: 0n,
  usualHourOut: null,
  listings: [],
  openComplaints: 0,
  watch: [],
};

interface Inputs {
  ipRows: Array<{ minute: Date; outDistinctDst: number; ports: Prisma.JsonValue }>;
  tapRows: Array<{ minute: Date; txPackets: bigint | null; txBytes: bigint | null; smtpDrops: number }>;
  lastHourOut: bigint;
  /** Average outbound bytes an hour over the 7 days before the last hour; null without a day of history. */
  usualHourOut: bigint | null;
  listings: Array<{ ip: string; list: string; status: string; detail: string }>;
  openComplaints: number;
  watch: string[];
}

/** The reasons a server is at risk now (pure, for tests). */
export function abuseReasons(i: Inputs): AbuseReason[] {
  const t = ABUSE_THRESHOLDS;
  const out: AbuseReason[] = [];
  const add = (code: AbuseCode, level: VpsAbuseLevel, text: string) => out.push({ code, level, text });

  // Scans: distinct destinations on the scan ports, the busiest minute of the window.
  let scan = 0;
  let scanPorts: string[] = [];
  for (const r of i.ipRows) {
    const ports = (r.ports ?? {}) as Record<string, { distinctDst?: number }>;
    const used = SCAN_PORTS.filter((p) => (ports[p]?.distinctDst ?? 0) > 0);
    const n = used.reduce((sum, p) => sum + (ports[p]?.distinctDst ?? 0), 0);
    if (n > scan) [scan, scanPorts] = [n, used];
  }
  if (scan >= t.scanYellow)
    add(
      "SCAN",
      scan >= t.scanRed ? "RED" : "YELLOW",
      `Connected to ${fmt(scan)} different addresses on port ${scanPorts.join(", ")} in one minute (scanning or password guessing).`,
    );

  const fanout = Math.max(0, ...i.ipRows.map((r) => r.outDistinctDst));
  if (fanout >= t.fanoutYellow)
    add("FANOUT", fanout >= t.fanoutRed ? "RED" : "YELLOW", `Connected to ${fmt(fanout)} different addresses in one minute.`);

  let flood: AbuseReason["level"] = "GREEN";
  let floodText = "";
  for (const r of i.tapRows) {
    if (r.txPackets === null || r.txBytes === null || r.txPackets === 0n) continue;
    const packets = Number(r.txPackets);
    const avg = Number(r.txBytes / r.txPackets);
    if (avg >= t.floodMaxAvgBytes) continue;
    const level = packets >= t.floodRedPackets ? "RED" : packets >= t.floodYellowPackets ? "YELLOW" : "GREEN";
    if (RANK[level] > RANK[flood]) {
      flood = level;
      floodText = `Sent ${fmt(Math.round(packets / 60))} packets a second of ${avg} bytes on average (a flood, for example taking part in a DDoS).`;
    }
  }
  if (flood !== "GREEN") add("FLOOD", flood, floodText);

  const smtp = i.tapRows.reduce((sum, r) => sum + r.smtpDrops, 0);
  if (smtp >= t.smtpYellow)
    add("SMTP", smtp >= t.smtpRed ? "RED" : "YELLOW", `${fmt(smtp)} blocked attempts to send mail directly (port 25) in 10 minutes.`);

  if (
    i.lastHourOut >= t.spikeMinBytes &&
    (i.usualHourOut === null || i.lastHourOut >= i.usualHourOut * BigInt(t.spikeFactor))
  ) {
    const gb = (Number(i.lastHourOut) / 1e9).toFixed(1);
    add(
      "OUT_SPIKE",
      "YELLOW",
      i.usualHourOut === null || i.usualHourOut === 0n
        ? `Sent ${gb} GB in the last hour.`
        : `Sent ${gb} GB in the last hour, ${Math.round(Number(i.lastHourOut) / Number(i.usualHourOut))} times its usual hour.`,
    );
  }

  for (const l of i.listings.filter((x) => x.status === "LISTED")) {
    const major = majorListing(l);
    add("BLOCKLIST", major ? "RED" : "YELLOW", `${l.ip} is listed on ${l.list}${l.detail ? ` (${l.detail})` : ""}.`);
  }

  if (i.openComplaints)
    add(
      "COMPLAINT",
      i.openComplaints >= 2 ? "RED" : "YELLOW",
      `${i.openComplaints} open abuse complaint${i.openComplaints === 1 ? "" : "s"} in the last 30 days.`,
    );

  for (const w of i.watch) add("WATCH", "GREEN", w);
  return out;
}

/** Score and level of a set of reasons: the highest level per code counts once, watch points add up. */
export function abuseScore(reasons: AbuseReason[]): { score: number; level: VpsAbuseLevel } {
  const best = new Map<AbuseCode, VpsAbuseLevel>();
  let score = 0;
  let level: VpsAbuseLevel = "GREEN";
  for (const r of reasons) {
    if (r.code === "WATCH") {
      score += WATCH_POINTS;
      continue;
    }
    const prev = best.get(r.code);
    if (!prev || RANK[r.level] > RANK[prev]) best.set(r.code, r.level);
  }
  for (const l of best.values()) {
    score += POINTS[l];
    if (RANK[l] > RANK[level]) level = l;
  }
  return { score, level };
}

export async function getAbuseAutoQuarantine(): Promise<boolean> {
  const row = await prisma.platformSetting.findUnique({ where: { key: AUTO_QUARANTINE_SETTING } });
  return row?.value !== "off";
}

export async function setAbuseAutoQuarantine(adminId: string, on: boolean): Promise<boolean> {
  await requireAdminPermission(adminId, "compute:write");
  const key = AUTO_QUARANTINE_SETTING;
  await prisma.platformSetting.upsert({
    where: { key },
    create: { key, value: on ? "on" : "off", updatedById: adminId },
    update: { value: on ? "on" : "off", updatedById: adminId },
  });
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_abuse_auto_quarantine",
    targetType: "platform_setting",
    targetId: key,
    metadata: { on },
  });
  return on;
}

const LIVE: Prisma.VpsInstanceWhereInput = {
  deletedAt: null,
  driverRef: { not: null },
  status: { notIn: ["DELETING", "DELETED"] },
};

/**
 * Worker, every minute: scores every live server, records level changes in the abuse log, emails
 * staff about RED servers and quarantines scanning or flooding ones. Idempotent: running it twice
 * in a minute changes nothing the second time.
 */
export async function evaluateAbuseRisk(
  log: AbuseLog = () => {},
  now = new Date(),
): Promise<{ servers: number; red: number; yellow: number; quarantined: number }> {
  const servers = await prisma.vpsInstance.findMany({
    where: LIVE,
    select: {
      id: true,
      name: true,
      status: true,
      organizationId: true,
      organization: { select: { name: true, createdAt: true } },
      ips: { select: { address: true } },
      abuseState: true,
    },
  });
  const out = { servers: servers.length, red: 0, yellow: 0, quarantined: 0 };
  if (!servers.length) return out;
  const ids = servers.map((s) => s.id);
  const since = new Date(now.getTime() - WINDOW_MS);
  const hourAgo = new Date(now.getTime() - 3_600_000);
  const weekAgo = new Date(hourAgo.getTime() - 7 * 86_400_000);

  const [ipRows, tapRows, lastHour, week, listings, complaints, paid, orgServers] = await Promise.all([
    prisma.vpsNetflowSample.findMany({
      where: { instanceId: { in: ids }, minute: { gte: since } },
      select: { instanceId: true, minute: true, outDistinctDst: true, ports: true },
    }),
    prisma.vpsTapSample.findMany({
      where: { instanceId: { in: ids }, minute: { gte: since } },
      select: { instanceId: true, minute: true, txPackets: true, txBytes: true, smtpDrops: true },
    }),
    prisma.vpsTapSample.groupBy({
      by: ["instanceId"],
      where: { instanceId: { in: ids }, minute: { gte: hourAgo } },
      _sum: { txBytes: true },
    }),
    prisma.vpsTapSample.groupBy({
      by: ["instanceId"],
      where: { instanceId: { in: ids }, minute: { gte: weekAgo, lt: hourAgo }, txBytes: { not: null } },
      _sum: { txBytes: true },
      _count: { _all: true },
    }),
    prisma.ipBlocklistStatus.findMany({
      where: { ip: { in: servers.flatMap((s) => s.ips.map((i) => i.address)) }, status: "LISTED" },
    }),
    prisma.vpsAbuseComplaint.groupBy({
      by: ["instanceId"],
      where: { instanceId: { in: ids }, status: "OPEN", receivedAt: { gte: new Date(now.getTime() - 30 * 86_400_000) } },
      _count: { _all: true },
    }),
    prisma.payment.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: [...new Set(servers.map((s) => s.organizationId))] }, status: "SUCCEEDED" },
      _count: { _all: true },
    }),
    prisma.vpsInstance.groupBy({ by: ["organizationId"], where: LIVE, _count: { _all: true } }),
  ]);
  const autoQuarantine = await getAbuseAutoQuarantine();

  for (const s of servers) {
    try {
      const addresses = new Set(s.ips.map((i) => i.address));
      const usual = week.find((w) => w.instanceId === s.id);
      const watch: string[] = [];
      if (now.getTime() - s.organization.createdAt.getTime() < 7 * 86_400_000) watch.push("New account (under 7 days old).");
      if (!paid.some((p) => p.organizationId === s.organizationId))
        watch.push("No online payment yet (wallet funded by staff or cash credit only).");
      const many = orgServers.find((o) => o.organizationId === s.organizationId)?._count._all ?? 0;
      if (many >= 3) watch.push(`${many} servers on one account.`);
      const reasons = abuseReasons({
        ipRows: ipRows.filter((r) => r.instanceId === s.id),
        tapRows: tapRows.filter((r) => r.instanceId === s.id),
        lastHourOut: lastHour.find((h) => h.instanceId === s.id)?._sum.txBytes ?? 0n,
        // Less than a day of history: no "usual" yet.
        usualHourOut:
          usual && usual._count._all >= 24 * 60
            ? ((usual._sum.txBytes ?? 0n) * 60n) / BigInt(usual._count._all)
            : null,
        listings: listings.filter((l) => addresses.has(l.ip)),
        openComplaints: complaints.find((c) => c.instanceId === s.id)?._count._all ?? 0,
        watch,
      });
      const { score, level } = abuseScore(reasons);
      if (level === "RED") out.red++;
      if (level === "YELLOW") out.yellow++;
      await recordRisk(s, reasons, score, level, now, log);
      // Automatic quarantine looks only at what happened after the last release: the burst that got
      // a server quarantined is still in the 10-minute window when staff release it.
      const releasedAt = s.abuseState?.releasedAt?.getTime() ?? 0;
      const fresh = (r: { minute: Date }) => r.minute.getTime() >= releasedAt;
      const auto = (
        releasedAt
          ? abuseReasons({
              ...emptyInputs,
              ipRows: ipRows.filter((r) => r.instanceId === s.id && fresh(r)),
              tapRows: tapRows.filter((r) => r.instanceId === s.id && fresh(r)),
            })
          : reasons
      ).filter((r) => r.level === "RED" && AUTO_QUARANTINE_CODES.has(r.code));
      if (autoQuarantine && auto.length && !s.abuseState?.quarantinedAt && s.status === "RUNNING") {
        await quarantine(s.id, auto.map((r) => r.text).join(" "), "auto", now, log);
        out.quarantined++;
      }
    } catch (err) {
      log("abuse risk of a server could not be evaluated", { server: s.id, error: String(err) });
    }
  }
  return out;
}

async function recordRisk(
  s: { id: string; name: string; organizationId: string; organization: { name: string }; abuseState: Prisma.VpsAbuseStateGetPayload<object> | null },
  reasons: AbuseReason[],
  score: number,
  level: VpsAbuseLevel,
  now: Date,
  log: AbuseLog,
): Promise<void> {
  const prev = s.abuseState;
  const prevLevel = prev?.level ?? "GREEN";
  const codes = [...new Set(reasons.filter((r) => r.level !== "GREEN").map((r) => r.code))];
  const alerted = new Set((prev?.lastAlertCodes as string[] | null) ?? []);
  const newCodes = codes.filter((c) => !alerted.has(c));
  const state = { score, level, reasons: reasons as unknown as Prisma.InputJsonValue, evaluatedAt: now };
  await prisma.vpsAbuseState.upsert({
    where: { instanceId: s.id },
    create: { instanceId: s.id, ...state },
    update: state,
  });
  const text = reasons.filter((r) => r.level !== "GREEN").map((r) => r.text);
  // lastAlertCodes: the reasons already announced in the log during this episode (cleared once the
  // server is GREEN again), so a level that holds is logged once, and a new reason is logged at once.
  if (RANK[level] > RANK[prevLevel] || (level !== "GREEN" && newCodes.length)) {
    await prisma.vpsAbuseEvent.create({
      data: {
        kind: "ALERT",
        level,
        instanceId: s.id,
        organizationId: s.organizationId,
        message: `${s.name} is ${level}: ${text.join(" ")}`,
        data: { score, codes },
      },
    });
    await prisma.vpsAbuseState.update({
      where: { instanceId: s.id },
      data: { lastAlertCodes: [...new Set([...alerted, ...codes])] },
    });
  } else if (level === "GREEN" && prevLevel !== "GREEN")
    await prisma.vpsAbuseEvent.create({
      data: { kind: "SIGNAL", level: "GREEN", instanceId: s.id, organizationId: s.organizationId, message: `${s.name} is back to normal.` },
    });

  if (level === "GREEN") {
    if ((prev?.lastAlertCodes as string[] | null)?.length)
      await prisma.vpsAbuseState.update({ where: { instanceId: s.id }, data: { lastAlertCodes: [] } });
    return;
  }
  // Emails: at most one per 6 hours per server, unless it names a reason the last one did not. This
  // is counted from the emails, not the episode, so a server that flaps GREEN/RED does not email
  // every time it turns RED.
  if (level !== "RED") return;
  const recent = !!prev?.lastAlertAt && now.getTime() - prev.lastAlertAt.getTime() < RED_EMAIL_EVERY_MS;
  const emailed = new Set(recent ? ((prev?.lastEmailCodes as string[] | null) ?? []) : []);
  if (recent && codes.every((c) => emailed.has(c))) return;
  const told = await emailAbuseStaff(
    `[INRENT ABUSE RED] ${s.name} (${s.organization.name})`,
    `${s.name} looks like it is being used for abuse`,
    `Server ${s.name} of ${s.organization.name} scores ${score} (RED).`,
    [...text, "Open it on the abuse monitor to see its connections, then quarantine or suspend it if needed."],
    log,
    { label: "Open the server on the abuse monitor", path: `/abuse/${s.id}` },
  );
  if (told)
    await prisma.vpsAbuseState.update({
      where: { instanceId: s.id },
      data: { lastAlertLevel: level, lastAlertAt: now, lastEmailCodes: [...new Set([...emailed, ...codes])] },
    });
}

/** Queues a firewall push for the quarantine change unless one is already waiting (it reads the policy when it runs). */
async function queueFirewallPush(instance: { id: string; organizationId: string }): Promise<void> {
  const waiting = await prisma.vpsJob.count({ where: { instanceId: instance.id, kind: "firewall.apply", status: "QUEUED" } });
  if (!waiting)
    await prisma.vpsJob.create({
      data: {
        kind: "firewall.apply",
        instanceId: instance.id,
        organizationId: instance.organizationId,
        payload: { reason: "quarantine" },
        priority: VPS_JOB_PRIORITY.REQUESTED,
      },
    });
}

const QUARANTINE_NOTICE =
  "Outbound connections from this server were blocked because it looked like it was being used for abuse";

async function quarantine(instanceId: string, reason: string, by: string, now: Date, log: AbuseLog): Promise<void> {
  const inst = await prisma.vpsInstance.findUniqueOrThrow({
    where: { id: instanceId },
    select: { id: true, name: true, organizationId: true, organization: { select: { name: true } } },
  });
  const data = { quarantinedAt: now, quarantineReason: reason.slice(0, 1000), quarantinedBy: by, policyChangedAt: now };
  await prisma.vpsAbuseState.upsert({ where: { instanceId }, create: { instanceId, ...data }, update: data });
  await queueFirewallPush(inst);
  const auto = by === "auto";
  await prisma.vpsAbuseEvent.create({
    data: {
      kind: "QUARANTINE",
      level: "RED",
      instanceId,
      organizationId: inst.organizationId,
      message: `${inst.name} quarantined ${auto ? "automatically" : "by staff"}: ${reason}`,
      actorUserId: auto ? null : by,
    },
  });
  await notify({
    organizationId: inst.organizationId,
    type: "vps.quarantined",
    title: `Outbound traffic of ${inst.name} is blocked`,
    body: `${QUARANTINE_NOTICE} (${auto ? "detected automatically" : "INRENT staff"}): ${reason} You can still log in to it. Reply to INRENT support to have it restored.`,
    link: `/dashboard/vps/${instanceId}`,
    dedupeKey: `vps-quarantine:${instanceId}:${now.getTime()}`,
    email: { audience: "admins", actionLabel: "Open the server" },
  });
  await emailAbuseStaff(
    `[INRENT ABUSE] ${inst.name} quarantined${auto ? " automatically" : ""}`,
    `${inst.name} is quarantined`,
    `New outbound connections from ${inst.name} (${inst.organization.name}) are now blocked; inbound and replies still work.`,
    [reason, "The customer was told. Release it on the abuse monitor once it is cleaned up."],
    log,
    { label: "Open the server on the abuse monitor", path: `/abuse/${instanceId}` },
  );
}

async function liveServer(instanceId: string) {
  const inst = await prisma.vpsInstance.findFirst({
    where: { id: instanceId, deletedAt: null },
    select: { id: true, name: true, organizationId: true, status: true, abuseState: true },
  });
  if (!inst) throw new NotFoundError("Server");
  return inst;
}

const cleanText = (v: string, what: string, max = 1000) => {
  const t = v.trim();
  if (!t) throw new ValidationError(`${what} is required.`);
  return t.slice(0, max);
};

/** Staff: quarantine a server now (every new outbound connection dropped). */
export async function quarantineVpsForAbuse(adminId: string, instanceId: string, reason: string, log: AbuseLog = () => {}): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const inst = await liveServer(instanceId);
  if (inst.abuseState?.quarantinedAt) throw new ConflictError("This server is already quarantined.");
  const why = cleanText(reason, "A reason");
  await quarantine(instanceId, why, adminId, new Date(), log);
  await recordAudit({
    organizationId: inst.organizationId,
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_quarantined",
    targetType: "vps_instance",
    targetId: instanceId,
    metadata: { reason: why },
  });
}

/** Staff: lift a quarantine. */
export async function releaseVpsQuarantine(adminId: string, instanceId: string, note: string): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const inst = await liveServer(instanceId);
  if (!inst.abuseState?.quarantinedAt) throw new ConflictError("This server is not quarantined.");
  const why = note.trim().slice(0, 1000);
  const now = new Date();
  await prisma.vpsAbuseState.update({
    where: { instanceId },
    data: { quarantinedAt: null, quarantineReason: null, quarantinedBy: null, policyChangedAt: now, releasedAt: now },
  });
  await queueFirewallPush(inst);
  await prisma.vpsAbuseEvent.create({
    data: {
      kind: "RELEASE",
      level: "GREEN",
      instanceId,
      organizationId: inst.organizationId,
      message: `${inst.name} released from quarantine${why ? `: ${why}` : "."}`,
      actorUserId: adminId,
    },
  });
  await notify({
    organizationId: inst.organizationId,
    type: "vps.quarantine_released",
    title: `Outbound traffic of ${inst.name} is open again`,
    body: "INRENT staff lifted the block on outbound connections from this server.",
    link: `/dashboard/vps/${instanceId}`,
    dedupeKey: `vps-quarantine-released:${instanceId}:${now.getTime()}`,
    email: { audience: "admins", actionLabel: "Open the server" },
  });
  await recordAudit({
    organizationId: inst.organizationId,
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_quarantine_released",
    targetType: "vps_instance",
    targetId: instanceId,
    metadata: { note: why },
  });
}

/**
 * Staff: suspend a server for abuse. The existing staff suspension (it powers the server off, keeps
 * its disk and is never deleted automatically), plus the reason in the abuse log.
 */
export async function suspendVpsForAbuse(adminId: string, instanceId: string, reason: string): Promise<void> {
  const why = cleanText(reason, "A reason");
  await adminVpsInstanceAction(adminId, instanceId, "suspend");
  const inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instanceId }, select: { name: true, organizationId: true } });
  await prisma.vpsAbuseEvent.create({
    data: {
      kind: "SUSPEND",
      level: "RED",
      instanceId,
      organizationId: inst.organizationId,
      message: `${inst.name} suspended for abuse: ${why}`,
      actorUserId: adminId,
    },
  });
}

/** Staff: a note in the abuse log, about a server, an IP or nothing in particular. */
export async function addVpsAbuseNote(
  adminId: string,
  input: { instanceId?: string | null; ip?: string | null; message: string },
): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const message = cleanText(input.message, "The note", 2000);
  let organizationId: string | null = null;
  if (input.instanceId) organizationId = (await liveServerOrDeleted(input.instanceId)).organizationId;
  await prisma.vpsAbuseEvent.create({
    data: { kind: "NOTE", instanceId: input.instanceId ?? null, organizationId, ip: input.ip ?? null, message, actorUserId: adminId },
  });
}

async function liveServerOrDeleted(instanceId: string) {
  const inst = await prisma.vpsInstance.findUnique({ where: { id: instanceId }, select: { organizationId: true } });
  if (!inst) throw new NotFoundError("Server");
  return inst;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Staff: who held an IP at a time (to show before saving a complaint). */
export async function abuseComplaintHolder(adminId: string, ip: string, at: Date) {
  await requireAdminPermission(adminId, "compute:read");
  if (!IPV4.test(ip.trim())) throw new ValidationError("Enter an IPv4 address.");
  const held = await ipHolderAt(ip.trim(), at);
  if (!held) return null;
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: held.instanceId },
    select: { id: true, name: true, organization: { select: { id: true, name: true } } },
  });
  return inst ? { instanceId: inst.id, serverName: inst.name, organizationId: inst.organization.id, organizationName: inst.organization.name } : null;
}

export interface AbuseComplaintInput {
  ip: string;
  receivedAt: Date;
  occurredAt: Date | null;
  reporter: string;
  category: VpsAbuseCategory;
  description: string;
  evidence: string;
}

/** Staff: record an abuse complaint. It is tied to whoever held the IP when it happened. */
export async function createVpsAbuseComplaint(adminId: string, input: AbuseComplaintInput): Promise<{ id: string }> {
  await requireAdminPermission(adminId, "compute:write");
  const ip = input.ip.trim();
  if (!IPV4.test(ip)) throw new ValidationError("Enter an IPv4 address.");
  if (Number.isNaN(input.receivedAt.getTime()) || (input.occurredAt && Number.isNaN(input.occurredAt.getTime())))
    throw new ValidationError("Enter valid dates.");
  const held = await ipHolderAt(ip, input.occurredAt ?? input.receivedAt);
  const c = await prisma.vpsAbuseComplaint.create({
    data: {
      ip,
      receivedAt: input.receivedAt,
      occurredAt: input.occurredAt,
      reporter: cleanText(input.reporter, "Who reported it", 300),
      category: input.category,
      description: cleanText(input.description, "A description", 5000),
      evidence: input.evidence.trim().slice(0, 20_000),
      instanceId: held?.instanceId ?? null,
      organizationId: held?.organizationId ?? null,
      createdBy: adminId,
    },
  });
  await prisma.vpsAbuseEvent.create({
    data: {
      kind: "COMPLAINT",
      level: "YELLOW",
      instanceId: c.instanceId,
      organizationId: c.organizationId,
      ip,
      message: `Complaint from ${c.reporter} (${c.category.toLowerCase().replace("_", " ")}): ${c.description.slice(0, 300)}`,
      data: { complaintId: c.id },
      actorUserId: adminId,
    },
  });
  return { id: c.id };
}

/** Staff: close a complaint as actioned or dismissed (or reopen it). */
export async function setVpsAbuseComplaintStatus(
  adminId: string,
  id: string,
  status: "OPEN" | "ACTIONED" | "DISMISSED",
  resolution: string,
): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const c = await prisma.vpsAbuseComplaint.findUnique({ where: { id } });
  if (!c) throw new NotFoundError("Complaint");
  const open = status === "OPEN";
  await prisma.vpsAbuseComplaint.update({
    where: { id },
    data: {
      status,
      resolution: open ? null : resolution.trim().slice(0, 2000) || null,
      handledBy: open ? null : adminId,
      handledAt: open ? null : new Date(),
    },
  });
  await prisma.vpsAbuseEvent.create({
    data: {
      kind: "COMPLAINT",
      level: open ? "YELLOW" : "GREEN",
      instanceId: c.instanceId,
      organizationId: c.organizationId,
      ip: c.ip,
      message: `Complaint from ${c.reporter} ${open ? "reopened" : status.toLowerCase()}${resolution.trim() ? `: ${resolution.trim().slice(0, 300)}` : "."}`,
      data: { complaintId: id },
      actorUserId: adminId,
    },
  });
}
