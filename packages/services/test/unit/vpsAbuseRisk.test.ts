import { describe, expect, it } from "vitest";
import { abuseReasons, abuseScore, majorListing } from "../../src/vps/abuse/risk";
import { ProxmoxDriver } from "../../src/vps/virt/proxmox";

const quiet = {
  ipRows: [],
  tapRows: [],
  lastHourOut: 0n,
  usualHourOut: null,
  listings: [],
  openComplaints: 0,
  watch: [],
};
const at = new Date("2026-12-13T10:00:00Z");
const ports = (p: Record<string, number>) => Object.fromEntries(Object.entries(p).map(([k, n]) => [k, { conns: n, distinctDst: n }]));
const codes = (r: ReturnType<typeof abuseReasons>) => r.map((x) => `${x.code}:${x.level}`);

describe("abuse reasons", () => {
  it("a quiet server has none and is GREEN", () => {
    expect(abuseReasons(quiet)).toEqual([]);
    expect(abuseScore([])).toEqual({ score: 0, level: "GREEN" });
  });

  it("scans: distinct destinations on login and database ports in the busiest minute", () => {
    const row = (p: Record<string, number>) => ({ minute: at, outDistinctDst: 10, ports: ports(p) });
    expect(codes(abuseReasons({ ...quiet, ipRows: [row({ "22": 49 })] }))).toEqual([]);
    expect(codes(abuseReasons({ ...quiet, ipRows: [row({ "22": 30, "3389": 20 })] }))).toEqual(["SCAN:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, ipRows: [row({ "22": 10 }), row({ "23": 200 })] }))).toEqual(["SCAN:RED"]);
    // Port 443 is not a scan port, however many destinations.
    expect(codes(abuseReasons({ ...quiet, ipRows: [row({ "443": 700 })] }))).toEqual([]);
    expect(abuseReasons({ ...quiet, ipRows: [row({ "3389": 250 })] })[0]!.text).toContain("port 3389");
  });

  it("fan-out: distinct destinations on any port", () => {
    const row = (n: number) => ({ minute: at, outDistinctDst: n, ports: {} });
    expect(codes(abuseReasons({ ...quiet, ipRows: [row(799)] }))).toEqual([]);
    expect(codes(abuseReasons({ ...quiet, ipRows: [row(800)] }))).toEqual(["FANOUT:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, ipRows: [row(3000)] }))).toEqual(["FANOUT:RED"]);
  });

  it("floods: many small packets a minute; large packets are a transfer, not a flood", () => {
    const tap = (packets: number, avg: number) => ({ minute: at, txPackets: BigInt(packets), txBytes: BigInt(packets * avg), smtpDrops: 0 });
    expect(codes(abuseReasons({ ...quiet, tapRows: [tap(600_000, 100)] }))).toEqual(["FLOOD:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, tapRows: [tap(3_000_000, 64)] }))).toEqual(["FLOOD:RED"]);
    expect(codes(abuseReasons({ ...quiet, tapRows: [tap(3_000_000, 1400)] }))).toEqual([]);
    expect(codes(abuseReasons({ ...quiet, tapRows: [{ minute: at, txPackets: null, txBytes: null, smtpDrops: 0 }] }))).toEqual([]);
  });

  it("blocked mail, an outbound spike, blocklists, complaints", () => {
    const tap = (smtp: number) => ({ minute: at, txPackets: 10n, txBytes: 10_000n, smtpDrops: smtp });
    expect(codes(abuseReasons({ ...quiet, tapRows: [tap(5), tap(5)] }))).toEqual(["SMTP:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, tapRows: [tap(100)] }))).toEqual(["SMTP:RED"]);
    expect(codes(abuseReasons({ ...quiet, lastHourOut: 6_000_000_000n, usualHourOut: 1_000_000_000n }))).toEqual([]);
    expect(codes(abuseReasons({ ...quiet, lastHourOut: 10_000_000_000n, usualHourOut: 1_000_000_000n }))).toEqual(["OUT_SPIKE:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, lastHourOut: 4_000_000_000n, usualHourOut: 0n }))).toEqual([]);
    expect(codes(abuseReasons({ ...quiet, lastHourOut: 5_000_000_000n, usualHourOut: null }))).toEqual(["OUT_SPIKE:YELLOW"]);
    const listings = [
      { ip: "203.0.113.9", list: "spamhaus", status: "LISTED", detail: "127.0.0.3" },
      { ip: "203.0.113.9", list: "psbl", status: "LISTED", detail: "" },
      { ip: "203.0.113.9", list: "spamcop", status: "CLEAN", detail: "" },
    ];
    expect(codes(abuseReasons({ ...quiet, listings }))).toEqual(["BLOCKLIST:RED", "BLOCKLIST:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, openComplaints: 1 }))).toEqual(["COMPLAINT:YELLOW"]);
    expect(codes(abuseReasons({ ...quiet, openComplaints: 2 }))).toEqual(["COMPLAINT:RED"]);
  });

  it("scores the highest level once per code; watch points add up but never raise the level", () => {
    const watch = abuseReasons({ ...quiet, watch: ["New account.", "No online payment.", "3 servers."] });
    expect(abuseScore(watch)).toEqual({ score: 30, level: "GREEN" });
    const listings = [
      { ip: "203.0.113.9", list: "spamhaus", status: "LISTED", detail: "" },
      { ip: "203.0.113.10", list: "barracuda", status: "LISTED", detail: "" },
    ];
    expect(abuseScore(abuseReasons({ ...quiet, listings, openComplaints: 1, watch: ["New account."] }))).toEqual({
      score: 60 + 25 + 10,
      level: "RED",
    });
  });

  it("AbuseIPDB counts as major from a score of 75", () => {
    expect(majorListing({ list: "abuseipdb", status: "LISTED", detail: "score 82, 14 reports" })).toBe(true);
    expect(majorListing({ list: "abuseipdb", status: "LISTED", detail: "score 40" })).toBe(false);
    expect(majorListing({ list: "spamhaus", status: "ERROR", detail: "" })).toBe(false);
  });
});

describe("firewall policy rules", () => {
  it("a quarantined server gets a logged drop-all-outbound rule above the logged SMTP block", () => {
    expect(ProxmoxDriver.policyRules({ allowOutboundSmtp: false, quarantined: true })).toEqual([
      { type: "out", action: "DROP", enable: 1, log: "info", comment: ProxmoxDriver.QUARANTINE_COMMENT },
      { type: "out", action: "DROP", enable: 1, proto: "tcp", dport: "25", log: "info", comment: ProxmoxDriver.SMTP_BLOCK_COMMENT },
    ]);
    expect(ProxmoxDriver.policyRules({ allowOutboundSmtp: true, quarantined: true }).map((r) => r.comment)).toEqual([
      ProxmoxDriver.QUARANTINE_COMMENT,
    ]);
    expect(ProxmoxDriver.policyRules({ allowOutboundSmtp: true })).toEqual([]);
  });
});

describe("blocklist addresses", () => {
  it("checks public addresses only", async () => {
    const { isPublicIPv4 } = await import("../../src/vps/abuse/blocklist");
    for (const ip of ["203.174.23.92", "203.0.113.10", "8.8.8.8", "172.32.0.1", "100.128.0.1"]) expect(isPublicIPv4(ip)).toBe(true);
    for (const ip of ["192.168.1.210", "10.0.0.5", "172.16.0.1", "172.31.255.255", "127.0.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "nope"])
      expect(isPublicIPv4(ip)).toBe(false);
  });
});
