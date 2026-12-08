import { generateKeyPairSync, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parsePublicKey } from "../../src/vps/sshKeys";
import { expandIpRange } from "../../src/vps/admin";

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
