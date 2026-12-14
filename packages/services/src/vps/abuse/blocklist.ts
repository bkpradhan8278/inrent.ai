import { randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { prisma, type IpBlocklistState, type IpBlocklistStatus } from "@inrent/db";
import { recordAudit } from "../../audit";
import { requireAdminPermission } from "../../authz";
import { ValidationError } from "../../errors";
import { getRedis } from "../../redis";
import { ipHolderAt } from "./holdings";
import { emailAbuseStaff, type AbuseLog } from "./staffEmail";

/**
 * The IP blocklist check of abuse monitoring. Every public address of the pool (any status) and the
 * extra addresses staff name (the host, the website's egress) are looked up on the DNS blocklists
 * below and, when a key is set, on AbuseIPDB. A new listing is logged and emailed to staff; a
 * delisting is logged. A lookup that fails is shown as "could not check", never as listed or clean,
 * and never makes a listed address look delisted.
 *
 * DNSBLs are asked at each zone's authoritative name servers: Spamhaus refuses public resolvers.
 */

export interface Blocklist {
  key: string;
  label: string;
  /** DNS zone; null for AbuseIPDB (an HTTP API). */
  zone: string | null;
  /** A listing here hurts mail delivery widely; staff hear about it as RED. */
  major: boolean;
  link: (ip: string) => string;
}

export const BLOCKLISTS: readonly Blocklist[] = [
  { key: "spamhaus", label: "Spamhaus ZEN", zone: "zen.spamhaus.org", major: true, link: (ip) => `https://check.spamhaus.org/results/?query=${ip}` },
  { key: "spamcop", label: "SpamCop", zone: "bl.spamcop.net", major: true, link: (ip) => `https://www.spamcop.net/w3m?action=checkblock&ip=${ip}` },
  { key: "barracuda", label: "Barracuda", zone: "b.barracudacentral.org", major: true, link: () => "https://www.barracudacentral.org/lookups/lookup-reputation" },
  { key: "uceprotect", label: "UCEPROTECT level 1", zone: "dnsbl-1.uceprotect.net", major: false, link: (ip) => `https://www.uceprotect.net/en/rblcheck.php?ipr=${ip}` },
  { key: "psbl", label: "PSBL", zone: "psbl.surriel.com", major: false, link: (ip) => `https://psbl.org/listing?ip=${ip}` },
  { key: "mailspike", label: "Mailspike", zone: "bl.mailspike.net", major: false, link: () => "https://mailspike.org/iplookup.html" },
  { key: "dronebl", label: "DroneBL", zone: "dnsbl.dronebl.org", major: false, link: (ip) => `https://dronebl.org/lookup?ip=${ip}` },
  { key: "abuseipdb", label: "AbuseIPDB", zone: null, major: false, link: (ip) => `https://www.abuseipdb.com/check/${ip}` },
];

export function mxtoolboxLink(ip: string): string {
  return `https://mxtoolbox.com/SuperTool.aspx?action=blacklist%3a${ip}`;
}

export const BLOCKLIST_EXTRA_IPS_SETTING = "vps.blocklist_extra_ips";
export const BLOCKLIST_LAST_RUN_SETTING = "vps.blocklist_last_run";
export const BLOCKLIST_EXTRA_IPS_MAX = 20;
export const BLOCKLIST_INTERVAL_MS = 2 * 60 * 60_000;
const ABUSEIPDB_MAJOR_SCORE = 75;
const ABUSEIPDB_LISTED_SCORE = 25;
const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_IN_FLIGHT = 4;
const LOCK_KEY = "inrent:vps-blocklist:run";
const LOCK_TTL_MS = 15 * 60_000;
const FAILED_PREFIX = "last check failed: ";
const FAILED_SEPARATOR = " | ";

/** True when the row is a listing on a major list, or on AbuseIPDB with a score of 75 or more. */
export function isMajorListing(row: { list: string; status: IpBlocklistState; detail: string }): boolean {
  if (row.status !== "LISTED") return false;
  if (row.list === "abuseipdb") {
    const score = /score (\d+)/.exec(row.detail);
    return !!score && Number(score[1]) >= ABUSEIPDB_MAJOR_SCORE;
  }
  return BLOCKLISTS.some((l) => l.key === row.list && l.major);
}

// ---------------------------------------------------------------------------------------------
// DNS

export type DnsAnswer = string[] | "NXDOMAIN" | "ERROR";

/** The DNS the check needs; `servers` are name server addresses, none = the system resolver. */
export interface BlocklistDns {
  lookupA(name: string, servers?: string[]): Promise<DnsAnswer>;
  lookupTxt(name: string, servers?: string[]): Promise<string[]>;
  /** NS host names of exactly this name (empty when it has none). */
  nsNames(name: string): Promise<string[]>;
  /** IPv4 addresses of a host name (empty when none). */
  hostAddresses(host: string): Promise<string[]>;
}

/** `2.0.0.127.zen.spamhaus.org` for 127.0.0.2 on zen.spamhaus.org. */
export function reversedName(ip: string, zone: string): string {
  return `${ip.split(".").reverse().join(".")}.${zone}`;
}

/**
 * The addresses of the name servers that answer for `zone`. When the zone itself has no NS records
 * (bl.spamcop.net, bl.mailspike.net) its parents are asked in turn.
 */
export async function authoritativeServers(zone: string, dns: BlocklistDns): Promise<string[]> {
  const labels = zone.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    const ns = await dns.nsNames(name).catch(() => []);
    if (!ns.length) continue;
    const addrs = (await Promise.all(ns.map((h) => dns.hostAddresses(h).catch(() => [])))).flat();
    return [...new Set(addrs)];
  }
  return [];
}

function resolver(servers?: string[]): Resolver {
  const r = new Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 });
  if (servers) r.setServers(servers);
  return r;
}

const isNoData = (err: unknown) => {
  const code = (err as { code?: string }).code;
  return code === "ENOTFOUND" || code === "ENODATA";
};

/** node:dns. With name servers given, each is tried in turn until one answers. */
export const nodeBlocklistDns: BlocklistDns = {
  async lookupA(name, servers) {
    for (const s of servers?.length ? servers.map((x) => [x]) : [undefined]) {
      try {
        return await resolver(s).resolve4(name);
      } catch (err) {
        if (isNoData(err)) return "NXDOMAIN";
      }
    }
    return "ERROR";
  },
  async lookupTxt(name, servers) {
    for (const s of servers?.length ? servers.map((x) => [x]) : [undefined]) {
      try {
        return (await resolver(s).resolveTxt(name)).map((parts) => parts.join(""));
      } catch (err) {
        if (isNoData(err)) return [];
      }
    }
    return [];
  },
  async nsNames(name) {
    try {
      return await resolver().resolveNs(name);
    } catch {
      return [];
    }
  },
  async hostAddresses(host) {
    try {
      return await resolver().resolve4(host);
    } catch {
      return [];
    }
  },
};

// ---------------------------------------------------------------------------------------------
// One check

type Outcome =
  | { status: "LISTED"; detail: string; codes: string[]; txt: string[]; major: boolean }
  | { status: "CLEAN" | "ERROR" | "REFUSED"; detail: string };

interface RunContext {
  dns: BlocklistDns;
  fetch: typeof fetch;
  abuseIpDbKey?: string;
  spamhausDqsKey?: string;
  /** Name server addresses per list key, for this run only. */
  servers: Map<string, Promise<string[]>>;
}

function zoneOf(list: Blocklist, ctx: RunContext): string {
  return list.key === "spamhaus" && ctx.spamhausDqsKey ? `${ctx.spamhausDqsKey}.zen.dq.spamhaus.net` : list.zone!;
}

function serversOf(list: Blocklist, ctx: RunContext): Promise<string[]> {
  // With a DQS key Spamhaus answers the system resolver.
  if (list.key === "spamhaus" && ctx.spamhausDqsKey) return Promise.resolve([]);
  let p = ctx.servers.get(list.key);
  if (!p) {
    p = authoritativeServers(list.zone!, ctx.dns);
    ctx.servers.set(list.key, p);
  }
  return p;
}

async function checkDnsbl(list: Blocklist, ip: string, ctx: RunContext): Promise<Outcome> {
  const name = reversedName(ip, zoneOf(list, ctx));
  const servers = await serversOf(list, ctx);
  let answer = servers.length ? await ctx.dns.lookupA(name, servers) : "ERROR";
  let via = servers.length ? servers : undefined;
  if (answer === "ERROR") {
    // No authoritative server answered: the system resolver. For Spamhaus a public resolver gets
    // 127.255.255.x, which is REFUSED below.
    answer = await ctx.dns.lookupA(name);
    via = undefined;
  }
  if (answer === "NXDOMAIN" || (Array.isArray(answer) && !answer.length)) return { status: "CLEAN", detail: "" };
  if (answer === "ERROR") return { status: "ERROR", detail: "lookup timed out or failed" };
  if (answer.some((a) => a.startsWith("127.255.255.")))
    return { status: "REFUSED", detail: `query refused (${answer.join(", ")})` };
  if (!answer.every((a) => a.startsWith("127.")))
    return { status: "ERROR", detail: `unexpected answer (${answer.join(", ")})` };
  const txt = await ctx.dns.lookupTxt(name, via).catch(() => []);
  const codes = [...answer].sort();
  return {
    status: "LISTED",
    codes,
    txt,
    major: list.major,
    detail: `codes ${codes.join(", ")}${txt.length ? ` — ${txt.join(" ")}` : ""}`,
  };
}

async function checkAbuseIpDb(ip: string, ctx: RunContext): Promise<Outcome> {
  try {
    const res = await ctx.fetch(
      `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=30`,
      { headers: { Key: ctx.abuseIpDbKey!, Accept: "application/json" }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) },
    );
    if (!res.ok) return { status: "ERROR", detail: `AbuseIPDB answered ${res.status}` };
    const body = (await res.json()) as { data?: { abuseConfidenceScore?: unknown; totalReports?: unknown } };
    const score = body.data?.abuseConfidenceScore;
    if (typeof score !== "number") return { status: "ERROR", detail: "AbuseIPDB answer without a score" };
    const reports = typeof body.data?.totalReports === "number" ? body.data.totalReports : 0;
    const detail = `score ${score}, ${reports} reports in 30 days`;
    if (score < ABUSEIPDB_LISTED_SCORE) return { status: "CLEAN", detail };
    return { status: "LISTED", detail, codes: [`score ${score}`], txt: [], major: score >= ABUSEIPDB_MAJOR_SCORE };
  } catch (err) {
    return { status: "ERROR", detail: `AbuseIPDB lookup failed: ${(err as Error).message}` };
  }
}

/** A list must answer its test entry 127.0.0.2 with a 127.x address, or its results are not used. */
async function selfTest(list: Blocklist, ctx: RunContext): Promise<string | null> {
  let r = await checkDnsbl(list, "127.0.0.2", ctx);
  if (r.status !== "LISTED" && list.key !== "spamhaus" && (await serversOf(list, ctx)).length) {
    // The servers found by walking up (bl.spamcop.net, bl.mailspike.net) may not serve the zone
    // itself: then this run asks the system resolver for that list.
    ctx.servers.set(list.key, Promise.resolve([]));
    r = await checkDnsbl(list, "127.0.0.2", ctx);
  }
  return r.status === "LISTED" ? null : `list not answering correctly (test entry: ${r.status.toLowerCase()}${r.detail ? `, ${r.detail}` : ""})`;
}

function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Settings

/**
 * Whether an address can be on a public blocklist at all. Private, loopback, link-local, shared
 * (CGNAT), "this network" and multicast/reserved addresses never are (staff test servers use LAN
 * addresses), so they are not checked or shown.
 */
export function isPublicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

function parseIps(value: string | undefined | null): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter((s) => isIPv4(s));
}

export async function getBlocklistExtraIps(): Promise<string[]> {
  const row = await prisma.platformSetting.findUnique({ where: { key: BLOCKLIST_EXTRA_IPS_SETTING } });
  return parseIps(row?.value);
}

/** Staff: the addresses checked besides the pool (the host, the website's egress). */
export async function setBlocklistExtraIps(actorUserId: string, ips: string[]): Promise<string[]> {
  await requireAdminPermission(actorUserId, "compute:write");
  const clean = [...new Set(ips.map((s) => s.trim()).filter(Boolean))];
  const bad = clean.filter((s) => !isIPv4(s));
  if (bad.length) throw new ValidationError(`Not an IPv4 address: ${bad.join(", ")}.`);
  if (clean.length > BLOCKLIST_EXTRA_IPS_MAX)
    throw new ValidationError(`At most ${BLOCKLIST_EXTRA_IPS_MAX} extra addresses can be checked.`);
  const key = BLOCKLIST_EXTRA_IPS_SETTING;
  await prisma.$transaction(async (tx) => {
    const before = await tx.platformSetting.findUnique({ where: { key } });
    await tx.platformSetting.upsert({
      where: { key },
      create: { key, value: clean.join(","), updatedById: actorUserId },
      update: { value: clean.join(","), updatedById: actorUserId },
    });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: actorUserId,
        action: "admin.vps_blocklist_extra_ips_updated",
        targetType: "platform_setting",
        targetId: key,
        metadata: { from: parseIps(before?.value), to: clean },
      },
      tx,
    );
  });
  return clean;
}

export interface BlocklistLastRun {
  at: string;
  next: string;
  trigger: "schedule" | "manual";
  actorUserId?: string;
  ips: number;
  listed: number;
  couldNotCheck: number;
}

export async function getBlocklistLastRun(): Promise<BlocklistLastRun | null> {
  const row = await prisma.platformSetting.findUnique({ where: { key: BLOCKLIST_LAST_RUN_SETTING } });
  if (!row) return null;
  try {
    return JSON.parse(row.value) as BlocklistLastRun;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The run

export interface CheckBlocklistsOptions {
  trigger: "schedule" | "manual";
  actorUserId?: string;
  dns?: BlocklistDns;
  fetch?: typeof fetch;
  /** Defaults to process.env ABUSEIPDB_API_KEY / SPAMHAUS_DQS_KEY. */
  keys?: { abuseIpDb?: string; spamhausDqs?: string };
  now?: Date;
  log?: AbuseLog;
}

export interface BlocklistRunResult {
  /** False when another run was already going; nothing was checked. */
  ran: boolean;
  rows: IpBlocklistStatus[];
  listed: number;
  cleared: number;
  couldNotCheck: number;
}

const baseDetail = (detail: string) =>
  detail.startsWith(FAILED_PREFIX) && detail.includes(FAILED_SEPARATOR)
    ? detail.slice(detail.indexOf(FAILED_SEPARATOR) + FAILED_SEPARATOR.length)
    : detail;

async function holderText(ip: string, pool: Set<string>, now: Date) {
  const holder = await ipHolderAt(ip, now, now);
  if (holder) {
    const server = await prisma.vpsInstance.findUnique({
      where: { id: holder.instanceId },
      select: { name: true, organization: { select: { name: true } } },
    });
    return {
      holder,
      text: `server ${server?.name ?? "?"} (${holder.instanceId}) of customer ${server?.organization.name ?? "?"} (${holder.organizationId})`,
    };
  }
  return { holder: null, text: pool.has(ip) ? "free in the pool" : "INRENT host" };
}

/** Looks up every checked address on every list and records what changed. Every 2 hours, and on demand. */
export async function checkBlocklists(opts: CheckBlocklistsOptions): Promise<BlocklistRunResult> {
  const log: AbuseLog = opts.log ?? (() => {});
  const redis = getRedis();
  const token = randomUUID();
  const locked = await redis.set(LOCK_KEY, token, "PX", LOCK_TTL_MS, "NX");
  if (locked !== "OK") return { ran: false, rows: [], listed: 0, cleared: 0, couldNotCheck: 0 };
  try {
    return await run(opts, log);
  } finally {
    await redis
      .eval('if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0', 1, LOCK_KEY, token)
      .catch((err: unknown) => log("blocklist lock release failed", { error: String(err) }));
  }
}

async function run(opts: CheckBlocklistsOptions, log: AbuseLog): Promise<BlocklistRunResult> {
  const now = opts.now ?? new Date();
  const keys = opts.keys ?? {
    abuseIpDb: process.env.ABUSEIPDB_API_KEY || undefined,
    spamhausDqs: process.env.SPAMHAUS_DQS_KEY || undefined,
  };
  const ctx: RunContext = {
    dns: opts.dns ?? nodeBlocklistDns,
    fetch: opts.fetch ?? fetch,
    abuseIpDbKey: keys.abuseIpDb,
    spamhausDqsKey: keys.spamhausDqs,
    servers: new Map(),
  };
  const poolIps = (await prisma.vpsIpAddress.findMany({ where: { version: 4 }, select: { address: true } })).map((r) => r.address);
  const pool = new Set(poolIps);
  const ips = [...new Set([...poolIps, ...(await getBlocklistExtraIps())])].filter((ip) => isPublicIPv4(ip));
  const lists = BLOCKLISTS.filter((l) => l.zone || ctx.abuseIpDbKey);
  const limit = limiter(MAX_IN_FLIGHT);

  const broken = new Map<string, string>();
  await Promise.all(
    lists
      .filter((l) => l.zone)
      .map((l) =>
        limit(() => selfTest(l, ctx)).then((why) => {
          if (why) {
            broken.set(l.key, why);
            log("blocklist self-test failed", { list: l.key, why });
          }
        }),
      ),
  );

  const results = await Promise.all(
    ips.flatMap((ip) =>
      lists.map(async (list) => {
        const why = broken.get(list.key);
        const outcome: Outcome = why
          ? { status: "ERROR", detail: why }
          : await limit(() => (list.zone ? checkDnsbl(list, ip, ctx) : checkAbuseIpDb(ip, ctx)));
        return { ip, list, outcome };
      }),
    ),
  );

  const previous = await prisma.ipBlocklistStatus.findMany({ where: { ip: { in: ips } } });
  const prevOf = new Map(previous.map((r) => [`${r.ip}|${r.list}`, r]));
  const rows: IpBlocklistStatus[] = [];
  let listed = 0;
  let cleared = 0;
  let couldNotCheck = 0;

  for (const { ip, list, outcome } of results) {
    const prev = prevOf.get(`${ip}|${list.key}`);
    const where = { ip_list: { ip, list: list.key } };
    let data: { status: IpBlocklistState; detail: string; listedSince: Date | null };
    if (outcome.status === "LISTED") {
      listed++;
      const isNew = prev?.status !== "LISTED";
      data = { status: "LISTED", detail: outcome.detail, listedSince: isNew ? now : (prev.listedSince ?? now) };
      if (isNew) {
        const { holder, text } = await holderText(ip, pool, now);
        const major = outcome.major;
        await prisma.vpsAbuseEvent.create({
          data: {
            kind: "BLOCKLIST_LISTED",
            level: major ? "RED" : "YELLOW",
            instanceId: holder?.instanceId ?? null,
            organizationId: holder?.organizationId ?? null,
            ip,
            message: `${ip} is listed on ${list.label}`,
            data: { list: list.key, codes: outcome.codes, txt: outcome.txt },
          },
        });
        await emailAbuseStaff(
          `[INRENT BLOCKLIST] ${ip} is listed on ${list.label}`,
          `${ip} is listed on ${list.label}`,
          `${list.label}${major ? ", a major blocklist," : ""} lists ${ip}. Held by: ${text}.`,
          [
            `Return codes: ${outcome.codes.join(", ")}`,
            ...(outcome.txt.length ? [`Reason given: ${outcome.txt.join(" ")}`] : []),
            `Look it up: ${list.link(ip)}`,
            `All lists at once: ${mxtoolboxLink(ip)}`,
          ],
          log,
        );
      }
    } else if (outcome.status === "CLEAN") {
      data = { status: "CLEAN", detail: outcome.detail, listedSince: null };
      if (prev?.status === "LISTED") {
        cleared++;
        const holder = await ipHolderAt(ip, now, now);
        await prisma.vpsAbuseEvent.create({
          data: {
            kind: "BLOCKLIST_CLEARED",
            level: "GREEN",
            instanceId: holder?.instanceId ?? null,
            organizationId: holder?.organizationId ?? null,
            ip,
            message: `${ip} is no longer listed on ${list.label}`,
            data: { list: list.key },
          },
        });
      }
    } else {
      couldNotCheck++;
      // A failed check is not a delisting: a listed entry stays listed, with its listing reason.
      data =
        prev?.status === "LISTED"
          ? {
              status: "LISTED",
              detail: `${FAILED_PREFIX}${outcome.detail}${FAILED_SEPARATOR}${baseDetail(prev.detail)}`,
              listedSince: prev.listedSince,
            }
          : { status: outcome.status, detail: outcome.detail, listedSince: null };
    }
    rows.push(
      await prisma.ipBlocklistStatus.upsert({
        where,
        create: { ip, list: list.key, checkedAt: now, ...data },
        update: { checkedAt: now, ...data },
      }),
    );
  }

  const lastRun: BlocklistLastRun = {
    at: now.toISOString(),
    next: new Date(now.getTime() + BLOCKLIST_INTERVAL_MS).toISOString(),
    trigger: opts.trigger,
    ...(opts.actorUserId ? { actorUserId: opts.actorUserId } : {}),
    ips: ips.length,
    listed,
    couldNotCheck,
  };
  await prisma.platformSetting.upsert({
    where: { key: BLOCKLIST_LAST_RUN_SETTING },
    create: { key: BLOCKLIST_LAST_RUN_SETTING, value: JSON.stringify(lastRun), updatedById: opts.actorUserId ?? null },
    update: { value: JSON.stringify(lastRun), updatedById: opts.actorUserId ?? null },
  });
  return { ran: true, rows, listed, cleared, couldNotCheck };
}

// ---------------------------------------------------------------------------------------------
// The dashboard

export interface BlocklistOverviewIp {
  ip: string;
  holder:
    | { kind: "server"; instanceId: string; instanceName: string; organizationId: string; organizationName: string }
    | { kind: "free" }
    | { kind: "extra" };
  lists: {
    key: string;
    label: string;
    major: boolean;
    link: string;
    /** Null when not checked yet. */
    status: IpBlocklistState | null;
    detail: string;
    checkedAt: Date | null;
    listedSince: Date | null;
  }[];
  mxtoolbox: string;
  listed: number;
  couldNotCheck: number;
}

/** Every checked address with its holder and each list's last result. */
export async function blocklistOverview(): Promise<{
  ips: BlocklistOverviewIp[];
  lastRun: BlocklistLastRun | null;
  listed: number;
  couldNotCheck: number;
}> {
  const pool = await prisma.vpsIpAddress.findMany({
    where: { version: 4 },
    orderBy: { address: "asc" },
    select: {
      address: true,
      instance: { select: { id: true, name: true, organization: { select: { id: true, name: true } } } },
    },
  });
  const inPool = new Set(pool.map((p) => p.address));
  const extra = (await getBlocklistExtraIps()).filter((ip) => !inPool.has(ip) && isPublicIPv4(ip));
  const all = [...pool.map((p) => p.address).filter(isPublicIPv4), ...extra];
  const statuses = await prisma.ipBlocklistStatus.findMany({ where: { ip: { in: all } } });
  const byKey = new Map(statuses.map((s) => [`${s.ip}|${s.list}`, s]));
  const entries: { ip: string; holder: BlocklistOverviewIp["holder"] }[] = [
    ...pool.filter((p) => isPublicIPv4(p.address)).map((p) => ({
      ip: p.address,
      holder: p.instance
        ? {
            kind: "server" as const,
            instanceId: p.instance.id,
            instanceName: p.instance.name,
            organizationId: p.instance.organization.id,
            organizationName: p.instance.organization.name,
          }
        : { kind: "free" as const },
    })),
    ...extra.map((ip) => ({ ip, holder: { kind: "extra" as const } })),
  ];
  const ips = entries.map(({ ip, holder }) => {
    const lists = BLOCKLISTS.map((l) => {
      const s = byKey.get(`${ip}|${l.key}`);
      return {
        key: l.key,
        label: l.label,
        major: l.major,
        link: l.link(ip),
        status: s?.status ?? null,
        detail: s?.detail ?? "",
        checkedAt: s?.checkedAt ?? null,
        listedSince: s?.listedSince ?? null,
      };
    });
    return {
      ip,
      holder,
      lists,
      mxtoolbox: mxtoolboxLink(ip),
      listed: lists.filter((l) => l.status === "LISTED").length,
      couldNotCheck: lists.filter((l) => l.status === "ERROR" || l.status === "REFUSED").length,
    };
  });
  return {
    ips,
    lastRun: await getBlocklistLastRun(),
    listed: ips.reduce((n, i) => n + i.listed, 0),
    couldNotCheck: ips.reduce((n, i) => n + i.couldNotCheck, 0),
  };
}
