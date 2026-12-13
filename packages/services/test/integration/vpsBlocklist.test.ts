import { prisma } from "@inrent/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import {
  authoritativeServers,
  blocklistOverview,
  checkBlocklists,
  getBlocklistExtraIps,
  getBlocklistLastRun,
  isMajorListing,
  reversedName,
  setBlocklistExtraIps,
  type BlocklistDns,
  type DnsAnswer,
} from "../../src/vps/abuse/blocklist";
import { getRedis } from "../../src/redis";

/** The IP blocklist check against a real database, with a fake DNS and a fake AbuseIPDB. */

const sent: { subject: string; intro: string; body: string[] }[] = [];
vi.mock("../../src/email", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTemplateEmail: vi.fn(async (_to: string, msg: { subject: string; intro: string; body: string[] }) => {
    sent.push({ subject: msg.subject, intro: msg.intro, body: msg.body });
  }),
}));

const ASSIGNED = "203.0.113.92";
const FREE = "203.0.113.93";
const HOST = "203.0.113.96";
const NO_KEYS = { keys: {} };

/** Answers: by name, at the authoritative servers (`auth`) or the system resolver (`system`). */
function fakeDns(delayMs = 0) {
  const auth = new Map<string, DnsAnswer>();
  const system = new Map<string, DnsAnswer>();
  const calls: { name: string; servers?: string[] }[] = [];
  const dns: BlocklistDns = {
    async lookupA(name, servers) {
      calls.push({ name, servers });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const map = servers?.length ? auth : system;
      const set = map.get(name);
      if (set) return set;
      if (name.startsWith("2.0.0.127.")) return ["127.0.0.2"];
      return "NXDOMAIN";
    },
    async lookupTxt(name) {
      return [`listed: see ${name}`];
    },
    async nsNames(name) {
      return name.split(".").length >= 3 ? [`ns.${name}`] : [];
    },
    async hostAddresses() {
      return ["192.0.2.53"];
    },
  };
  return { dns, auth, system, calls };
}

beforeEach(async () => {
  await resetDatabase();
  await getRedis().del("inrent:vps-blocklist:run");
  sent.length = 0;
});
afterAll(async () => {
  await prisma.$disconnect();
  getRedis().disconnect();
});

async function world() {
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  await prisma.user.update({ where: { id: admin.id }, data: { emailVerified: true } });
  const user = await createUser();
  const { org } = await createOrg(user.id);
  await prisma.organization.update({ where: { id: org.id }, data: { name: "Acme Hosting" } });
  const region = await prisma.vpsRegion.create({ data: { slug: "in-noida-1", name: "Noida", city: "Noida" } });
  const server = await prisma.vpsInstance.create({
    data: { regionId: region.id, organizationId: org.id, name: "web-1", hostname: "web-1", vcpu: 2, ramMb: 4096, diskGb: 50, bandwidthGb: 1000, priceMonthlyCents: 100_000 },
  });
  await prisma.vpsIpAddress.create({ data: { regionId: region.id, address: ASSIGNED, status: "ASSIGNED", instanceId: server.id, isPrimary: true } });
  await prisma.vpsIpAddress.create({ data: { regionId: region.id, address: FREE, status: "FREE" } });
  await prisma.platformSetting.create({ data: { key: "vps.blocklist_extra_ips", value: HOST } });
  return { admin, org, server };
}

const status = (ip: string, list: string) =>
  prisma.ipBlocklistStatus.findUnique({ where: { ip_list: { ip, list } } });

describe("helpers", () => {
  it("builds the reversed-octet name", () => {
    expect(reversedName("127.0.0.2", "zen.spamhaus.org")).toBe("2.0.0.127.zen.spamhaus.org");
    expect(reversedName("203.174.23.92", "bl.spamcop.net")).toBe("92.23.174.203.bl.spamcop.net");
  });

  it("walks up to the parent when the zone has no NS records", async () => {
    const asked: string[] = [];
    const dns: BlocklistDns = {
      lookupA: async () => "NXDOMAIN",
      lookupTxt: async () => [],
      nsNames: async (name) => {
        asked.push(name);
        return name === "spamcop.net" ? ["ns1.spamcop.net", "ns2.spamcop.net"] : [];
      },
      hostAddresses: async (h) => (h === "ns1.spamcop.net" ? ["192.0.2.1"] : ["192.0.2.2", "192.0.2.1"]),
    };
    expect(await authoritativeServers("bl.spamcop.net", dns)).toEqual(["192.0.2.1", "192.0.2.2"]);
    expect(asked).toEqual(["bl.spamcop.net", "spamcop.net"]);
  });

  it("knows a major listing", () => {
    expect(isMajorListing({ list: "spamhaus", status: "LISTED", detail: "" })).toBe(true);
    expect(isMajorListing({ list: "spamhaus", status: "CLEAN", detail: "" })).toBe(false);
    expect(isMajorListing({ list: "psbl", status: "LISTED", detail: "" })).toBe(false);
    expect(isMajorListing({ list: "abuseipdb", status: "LISTED", detail: "score 82, 9 reports in 30 days" })).toBe(true);
    expect(isMajorListing({ list: "abuseipdb", status: "LISTED", detail: "score 40, 2 reports in 30 days" })).toBe(false);
  });
});

describe("checkBlocklists", () => {
  it("a clean run records every address as clean and the run times", async () => {
    await world();
    const { dns, calls } = fakeDns();
    const r = await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS, now: new Date("2026-12-13T10:00:00Z") });
    expect(r.ran).toBe(true);
    expect(r.rows).toHaveLength(3 * 7);
    expect(r.rows.every((row) => row.status === "CLEAN")).toBe(true);
    expect(calls.filter((c) => !c.servers?.length)).toHaveLength(0); // all at the authoritative servers
    expect(await prisma.vpsAbuseEvent.count()).toBe(0);
    expect(sent).toHaveLength(0);
    expect(await getBlocklistLastRun()).toMatchObject({ at: "2026-12-13T10:00:00.000Z", next: "2026-12-13T12:00:00.000Z", ips: 3 });
  });

  it("a first listing alerts once naming the holder; still listed sends nothing; delisting is logged without email", async () => {
    const { server, org } = await world();
    const { dns, auth } = fakeDns();
    auth.set(reversedName(ASSIGNED, "zen.spamhaus.org"), ["127.0.0.4", "127.0.0.2"]);
    auth.set(reversedName(FREE, "psbl.surriel.com"), ["127.0.0.2"]);
    auth.set(reversedName(HOST, "bl.spamcop.net"), ["127.0.0.2"]);
    const first = new Date();
    await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS, now: first });

    expect(sent.map((s) => s.subject).sort()).toEqual([
      `[INRENT BLOCKLIST] ${ASSIGNED} is listed on Spamhaus ZEN`,
      `[INRENT BLOCKLIST] ${FREE} is listed on PSBL`,
      `[INRENT BLOCKLIST] ${HOST} is listed on SpamCop`,
    ]);
    const mail = (ip: string) => sent.find((s) => s.subject.includes(ip))!;
    expect(mail(ASSIGNED).intro).toContain(`server web-1 (${server.id}) of customer Acme Hosting`);
    expect(mail(ASSIGNED).body.join("\n")).toContain(`https://check.spamhaus.org/results/?query=${ASSIGNED}`);
    expect(mail(FREE).intro).toContain("free in the pool");
    expect(mail(HOST).intro).toContain("INRENT host");
    const events = await prisma.vpsAbuseEvent.findMany({ orderBy: { ip: "asc" } });
    expect(events.map((e) => [e.ip, e.kind, e.level])).toEqual([
      [ASSIGNED, "BLOCKLIST_LISTED", "RED"],
      [FREE, "BLOCKLIST_LISTED", "YELLOW"],
      [HOST, "BLOCKLIST_LISTED", "RED"],
    ]);
    expect(events[0]).toMatchObject({ instanceId: server.id, organizationId: org.id });
    expect(events[0]!.data).toMatchObject({ list: "spamhaus", codes: ["127.0.0.2", "127.0.0.4"] });
    expect((await status(ASSIGNED, "spamhaus"))!.listedSince).toEqual(first);

    sent.length = 0;
    await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS, now: new Date(first.getTime() + 60_000) });
    expect(sent).toHaveLength(0);
    expect(await prisma.vpsAbuseEvent.count()).toBe(3);
    expect((await status(ASSIGNED, "spamhaus"))!.listedSince).toEqual(first);

    auth.delete(reversedName(ASSIGNED, "zen.spamhaus.org"));
    const r = await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS });
    expect(r.cleared).toBe(1);
    expect(sent).toHaveLength(0);
    const cleared = await prisma.vpsAbuseEvent.findFirstOrThrow({ where: { kind: "BLOCKLIST_CLEARED" } });
    expect(cleared).toMatchObject({ ip: ASSIGNED, level: "GREEN", instanceId: server.id });
    expect(await status(ASSIGNED, "spamhaus")).toMatchObject({ status: "CLEAN", listedSince: null });
  });

  it("a failed check on a listed address keeps it LISTED with last check failed", async () => {
    await world();
    const { dns, auth, system } = fakeDns();
    const name = reversedName(ASSIGNED, "b.barracudacentral.org");
    auth.set(name, ["127.0.0.2"]);
    const first = new Date();
    await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS, now: first });
    auth.set(name, "ERROR");
    system.set(name, "ERROR");
    sent.length = 0;
    await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS });
    const row = (await status(ASSIGNED, "barracuda"))!;
    expect(row.status).toBe("LISTED");
    expect(row.listedSince).toEqual(first);
    expect(row.detail).toMatch(/^last check failed: lookup timed out or failed \| codes 127\.0\.0\.2/);
    expect(await prisma.vpsAbuseEvent.count({ where: { kind: "BLOCKLIST_CLEARED" } })).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("falls back to the system resolver; Spamhaus 127.255.255.254 there is REFUSED, never listed", async () => {
    await world();
    const { dns, auth, system } = fakeDns();
    const sh = reversedName(ASSIGNED, "zen.spamhaus.org");
    auth.set(sh, "ERROR");
    system.set(sh, ["127.255.255.254"]);
    const db = reversedName(ASSIGNED, "dnsbl.dronebl.org");
    auth.set(db, "ERROR");
    system.set(db, ["127.0.0.3"]);
    await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS });
    expect(await status(ASSIGNED, "spamhaus")).toMatchObject({ status: "REFUSED", listedSince: null });
    expect((await status(ASSIGNED, "spamhaus"))!.detail).toContain("127.255.255.254");
    expect(await status(ASSIGNED, "dronebl")).toMatchObject({ status: "LISTED" });
    expect(sent.map((s) => s.subject)).toEqual([`[INRENT BLOCKLIST] ${ASSIGNED} is listed on DroneBL`]);
  });

  it("a list failing its self-test is ERROR for every address and alerts nothing", async () => {
    await world();
    const { dns, auth, system } = fakeDns();
    auth.set(reversedName("127.0.0.2", "bl.mailspike.net"), "NXDOMAIN");
    system.set(reversedName("127.0.0.2", "bl.mailspike.net"), "NXDOMAIN");
    auth.set(reversedName(ASSIGNED, "bl.mailspike.net"), ["127.0.0.2"]);
    const r = await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS });
    const rows = r.rows.filter((row) => row.list === "mailspike");
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.status === "ERROR" && row.detail.startsWith("list not answering correctly"))).toBe(true);
    expect(r.rows.filter((row) => row.list !== "mailspike").every((row) => row.status === "CLEAN")).toBe(true);
    expect(sent).toHaveLength(0);
    expect(await prisma.vpsAbuseEvent.count()).toBe(0);
  });

  it("a list whose walked-up servers do not serve it is asked through the system resolver", async () => {
    await world();
    const { dns, auth, system, calls } = fakeDns();
    auth.set(reversedName("127.0.0.2", "bl.spamcop.net"), "NXDOMAIN");
    system.set(reversedName(ASSIGNED, "bl.spamcop.net"), ["127.0.0.2"]);
    const r = await checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS });
    expect(r.rows.filter((row) => row.list === "spamcop").map((row) => row.status).sort()).toEqual(["CLEAN", "CLEAN", "LISTED"]);
    expect(calls.some((c) => c.name === reversedName(ASSIGNED, "bl.spamcop.net") && c.servers?.length)).toBe(false);
  });

  it("AbuseIPDB: score thresholds, and skipped without a key", async () => {
    await world();
    const { dns } = fakeDns();
    const scores: Record<string, number> = { [ASSIGNED]: 80, [FREE]: 30, [HOST]: 10 };
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const ip = new URL(String(url)).searchParams.get("ipAddress")!;
      expect((init?.headers as Record<string, string>).Key).toBe("k-test");
      return new Response(JSON.stringify({ data: { abuseConfidenceScore: scores[ip], totalReports: 3 } }), { status: 200 });
    });

    await checkBlocklists({ trigger: "schedule", dns, keys: {}, fetch: fetchMock as typeof fetch });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.ipBlocklistStatus.count({ where: { list: "abuseipdb" } })).toBe(0);

    await checkBlocklists({ trigger: "schedule", dns, keys: { abuseIpDb: "k-test" }, fetch: fetchMock as typeof fetch });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const a = (await status(ASSIGNED, "abuseipdb"))!;
    expect(a).toMatchObject({ status: "LISTED", detail: "score 80, 3 reports in 30 days" });
    expect(isMajorListing(a)).toBe(true);
    const f = (await status(FREE, "abuseipdb"))!;
    expect(f.status).toBe("LISTED");
    expect(isMajorListing(f)).toBe(false);
    expect((await status(HOST, "abuseipdb"))!.status).toBe("CLEAN");
    const levels = await prisma.vpsAbuseEvent.findMany({ select: { ip: true, level: true }, orderBy: { ip: "asc" } });
    expect(levels).toEqual([
      { ip: ASSIGNED, level: "RED" },
      { ip: FREE, level: "YELLOW" },
    ]);
  });

  it("two runs at once: one runs", async () => {
    await world();
    const { dns } = fakeDns(20);
    const [a, b] = await Promise.all([
      checkBlocklists({ trigger: "schedule", dns, ...NO_KEYS }),
      checkBlocklists({ trigger: "manual", dns, ...NO_KEYS }),
    ]);
    expect([a.ran, b.ran].sort()).toEqual([false, true]);
    // The lock is released afterwards.
    expect((await checkBlocklists({ trigger: "manual", dns, ...NO_KEYS })).ran).toBe(true);
  });
});

describe("extra addresses and the overview", () => {
  it("validates the extra addresses", async () => {
    const { admin } = await world();
    const user = await createUser();
    await expect(setBlocklistExtraIps(user.id, ["203.0.113.1"])).rejects.toThrow();
    await expect(setBlocklistExtraIps(admin.id, ["203.0.113.1", "not-an-ip"])).rejects.toThrow(/Not an IPv4/);
    await expect(setBlocklistExtraIps(admin.id, ["2001:db8::1"])).rejects.toThrow(/Not an IPv4/);
    const many = Array.from({ length: 21 }, (_, i) => `198.51.100.${i + 1}`);
    await expect(setBlocklistExtraIps(admin.id, many)).rejects.toThrow(/At most 20/);
    expect(await setBlocklistExtraIps(admin.id, [" 203.174.23.96 ", "203.174.23.96", "198.51.100.7"])).toEqual(["203.174.23.96", "198.51.100.7"]);
    expect(await getBlocklistExtraIps()).toEqual(["203.174.23.96", "198.51.100.7"]);
  });

  it("shows each address with its holder, list results and counts", async () => {
    const { server } = await world();
    const { dns, auth } = fakeDns();
    auth.set(reversedName(ASSIGNED, "zen.spamhaus.org"), ["127.0.0.2"]);
    await checkBlocklists({ trigger: "manual", dns, ...NO_KEYS });
    const o = await blocklistOverview();
    expect(o.ips.map((i) => [i.ip, i.holder.kind])).toEqual([
      [ASSIGNED, "server"],
      [FREE, "free"],
      [HOST, "extra"],
    ]);
    expect(o.ips[0]!.holder).toMatchObject({ instanceId: server.id, instanceName: "web-1", organizationName: "Acme Hosting" });
    const sh = o.ips[0]!.lists.find((l) => l.key === "spamhaus")!;
    expect(sh).toMatchObject({ status: "LISTED", major: true, link: `https://check.spamhaus.org/results/?query=${ASSIGNED}` });
    expect(o.ips[0]!.lists.find((l) => l.key === "abuseipdb")!.status).toBeNull();
    expect(o.ips[0]!.mxtoolbox).toBe(`https://mxtoolbox.com/SuperTool.aspx?action=blacklist%3a${ASSIGNED}`);
    expect(o).toMatchObject({ listed: 1, couldNotCheck: 0 });
    expect(o.lastRun).toMatchObject({ trigger: "manual", ips: 3, listed: 1 });
  });
});
