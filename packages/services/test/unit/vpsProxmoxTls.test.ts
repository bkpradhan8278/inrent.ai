import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProxmoxDriver } from "../../src/vps/virt/proxmox";
import type { NodeRecord } from "../../src/vps/virt/types";

/**
 * Certificate pinning over real TLS. Regression test: Node resumes TLS sessions by default and a
 * resumed session exposes no peer certificate, which made every request after the first fail the
 * pin check against a real Proxmox server. Self-signed certificate below is for this test only.
 */
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgMdke/MLH3oRsP7X+
he+N2dRbmpnnTCUK2iJHgqW6o8yhRANCAATWQxQPHP+SFBrDVI1Enu+jKyAlZBSS
/75NjPSwM2N46hNoj4o1I9o7GjhJJuncDQ3kL3uTFEgVANvT5Y/qAtd7
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUR9J4bdil1ki4GhopmIIfSgvEt/AwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQcHZlLXRlc3QuaW52YWxpZDAgFw0yNjExMjcxNTEwMzRaGA8y
MTI2MTEwMzE1MTAzNFowGzEZMBcGA1UEAwwQcHZlLXRlc3QuaW52YWxpZDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABNZDFA8c/5IUGsNUjUSe76MrICVkFJL/vk2M
9LAzY3jqE2iPijUj2jsaOEkm6dwNDeQve5MUSBUA29Plj+oC13ujUzBRMB0GA1Ud
DgQWBBQUOH0jWrtKbWZFWrcObH0zGRrR6zAfBgNVHSMEGDAWgBQUOH0jWrtKbWZF
WrcObH0zGRrR6zAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIBGJ
x3QxKH3Zj9Rc2hZSO30Vi/Ro6zStfkQrpeTTdRTkAiEAoOQ7zYpl0am3cTQx03Sm
7esYb5Spscx+YsaW9MuMe34=
-----END CERTIFICATE-----`;
const PIN =
  "8D:31:DD:CC:00:F8:8C:C0:AF:6D:5E:EA:BA:04:16:0D:A6:92:D7:EF:07:AC:AE:D5:CA:C2:45:47:5B:00:9B:AB";

let server: https.Server;
let base = "";
let connections = 0;

beforeAll(async () => {
  server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    if (req.url?.endsWith("/version"))
      return res.end(JSON.stringify({ data: { version: "9.2.2" } }));
    if (req.url?.endsWith("/status"))
      return res.end(
        JSON.stringify({
          data: {
            cpuinfo: { model: "Test", cpus: 8, cores: 4, sockets: 1 },
            memory: { total: 8 * 1024 ** 3, used: 0 },
            cpu: 0,
            loadavg: ["0"],
          },
        }),
      );
    return res.end(JSON.stringify({ data: { total: 100 * 1024 ** 3, used: 0 } }));
  });
  server.on("secureConnection", () => connections++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const node = (pin: string): NodeRecord => ({
  id: "n1",
  name: "pve-tls",
  driver: "PROXMOX",
  apiUrl: base,
  token: "inrent@pve!control=0b1e5c8a-77aa-4f1c-9d2e-3a4b5c6d7e8f",
  driverConfig: { pveNode: "pve", storage: "local-lvm", tlsFingerprint: pin },
  cpuCores: 0,
  cpuThreads: 0,
  ramMb: 0,
  diskGb: 0,
});

describe("Proxmox TLS pinning", () => {
  it("keeps verifying across many fresh connections (no session resumption)", async () => {
    const driver = new ProxmoxDriver(node(PIN));
    for (let i = 0; i < 4; i++)
      await expect(driver.discover()).resolves.toMatchObject({ cpuCores: 4, cpuThreads: 8 });
    expect(connections).toBeGreaterThanOrEqual(4);
  });

  it("refuses a server whose certificate does not match the pin", async () => {
    const driver = new ProxmoxDriver(node(PIN.replace(/^8D/, "00")));
    await expect(driver.discover()).rejects.toThrow(/pinned fingerprint/);
  });
});
