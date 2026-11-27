import { generateKeyPairSync, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  accrue,
  hourlyNano,
  HOURS_PER_MONTH,
  monthlyNano,
  orderDepositNano,
} from "../../src/vps/pricing";
import { parsePublicKey } from "../../src/vps/sshKeys";
import { expandIpRange } from "../../src/vps/admin";

const H = 3_600_000;

describe("Cloud VPS pricing", () => {
  it("rounds the hourly rate up so 730 hours always reach the monthly price", () => {
    // $5.00 / 730 h = 0.006849315… → rounded up to the next nano-dollar.
    expect(hourlyNano(500)).toBe(6_849_316n);
    expect(hourlyNano(500) * BigInt(HOURS_PER_MONTH)).toBeGreaterThanOrEqual(monthlyNano(500));
    expect(orderDepositNano(500)).toBe(6_849_316n * 24n);
  });

  it("charges only whole elapsed hours on a regular run and moves the cursor by exactly those hours", () => {
    const from = new Date("2026-11-10T10:37:00Z");
    const r = accrue({ priceMonthlyCents: 1000, from, to: new Date(from.getTime() + 5.9 * H) });
    expect(r.hours).toBe(5);
    expect(r.totalNano).toBe(hourlyNano(1000) * 5n);
    expect(r.billedThrough.toISOString()).toBe("2026-11-10T15:37:00.000Z");
  });

  it("rounds a started hour up on a final settlement", () => {
    const from = new Date("2026-11-10T10:00:00Z");
    expect(
      accrue({ priceMonthlyCents: 1000, from, to: new Date(from.getTime() + 61_000), final: true })
        .hours,
    ).toBe(1);
    expect(
      accrue({ priceMonthlyCents: 1000, from, to: new Date(from.getTime() + 61_000) }).hours,
    ).toBe(0);
  });

  it("never charges more than the monthly price within one calendar month", () => {
    const from = new Date("2026-11-01T00:00:00Z");
    const to = new Date("2026-12-01T00:00:00Z"); // 720 h, under 730
    const full = accrue({ priceMonthlyCents: 500, from, to });
    expect(full.totalNano).toBe(hourlyNano(500) * 720n);
    // Already charged most of the month: only the remainder up to the cap is due.
    const capped = accrue({
      priceMonthlyCents: 500,
      from,
      to,
      spentByPeriod: { "2026-11": monthlyNano(500) - 1_000n },
    });
    expect(capped.totalNano).toBe(1_000n);
    // And nothing at all once the cap is reached.
    expect(
      accrue({ priceMonthlyCents: 500, from, to, spentByPeriod: { "2026-11": monthlyNano(500) } })
        .totalNano,
    ).toBe(0n);
  });

  it("splits hours across calendar months so each month has its own cap", () => {
    const from = new Date("2026-11-30T22:00:00Z");
    const r = accrue({ priceMonthlyCents: 500, from, to: new Date("2026-12-01T03:00:00Z") });
    expect(r.entries.map((e) => [e.period, e.hours])).toEqual([
      ["2026-11", 2],
      ["2026-12", 3],
    ]);
  });

  it("charges nothing when no time has passed or the clock went backwards", () => {
    const from = new Date("2026-11-10T10:00:00Z");
    expect(accrue({ priceMonthlyCents: 500, from, to: from, final: true }).totalNano).toBe(0n);
    expect(
      accrue({ priceMonthlyCents: 500, from, to: new Date(from.getTime() - H), final: true }).hours,
    ).toBe(0);
  });
});

describe("SSH public keys", () => {
  it("computes the same SHA256 fingerprint as ssh-keygen", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const type = Buffer.from("ssh-ed25519");
    const blob = Buffer.concat([
      Buffer.from([0, 0, 0, type.length]),
      type,
      Buffer.from([0, 0, 0, 32]),
      raw,
    ]);
    const line = `ssh-ed25519 ${blob.toString("base64")} me@laptop`;
    const parsed = parsePublicKey(line);
    expect(parsed.fingerprint).toBe(
      `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
    );
    expect(parsed.comment).toBe("me@laptop");
    expect(parsed.publicKey).toBe(line);
  });

  it("rejects private keys, junk and keys whose contents do not match their type", () => {
    expect(() => parsePublicKey("-----BEGIN OPENSSH PRIVATE KEY-----")).toThrow(
      /OpenSSH public key/,
    );
    expect(() => parsePublicKey("ssh-ed25519 not*base64")).toThrow(/base64/);
    const wrong = Buffer.concat([
      Buffer.from([0, 0, 0, 7]),
      Buffer.from("ssh-rsa"),
      Buffer.alloc(300),
    ]).toString("base64");
    expect(() => parsePublicKey(`ssh-ed25519 ${wrong}`)).toThrow(/damaged/);
  });
});

describe("IP ranges", () => {
  it("expands a CIDR without network, broadcast and gateway", () => {
    const ips = expandIpRange("203.0.113.0/29", "203.0.113.1");
    expect(ips).toEqual([
      "203.0.113.2",
      "203.0.113.3",
      "203.0.113.4",
      "203.0.113.5",
      "203.0.113.6",
    ]);
  });

  it("expands an explicit range across an octet boundary", () => {
    expect(expandIpRange("198.51.100.254 - 198.51.101.1")).toEqual([
      "198.51.100.254",
      "198.51.100.255",
      "198.51.101.0",
      "198.51.101.1",
    ]);
  });

  it("refuses ranges that are reversed, too large or malformed", () => {
    expect(() => expandIpRange("203.0.113.9-203.0.113.1")).toThrow(/ends before/);
    expect(() => expandIpRange("10.0.0.0/8")).toThrow(/between \/20 and \/30/);
    expect(() => expandIpRange("hello")).toThrow(/range like/);
  });
});
