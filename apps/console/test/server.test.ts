import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { ForbiddenError } from "@inrent/services";
import type { AuthorizedConsole } from "@inrent/services/vps";
import { createConsoleServer, originChecker } from "../src/server";

const quiet = { info() {}, warn() {}, error() {} };

/** A stand-in for Proxmox's vncwebsocket: records what it receives and answers like termproxy. */
let fakePve: WebSocketServer;
let pveUrl = "";
const received: string[] = [];
const pveHeaders: Record<string, string | string[] | undefined>[] = [];

let gateway: ReturnType<typeof createConsoleServer>;
let gwUrl = "";

const base: Omit<AuthorizedConsole, "open" | "simulated"> = {
  instanceId: "i1",
  organizationId: "o1",
  userId: "u1",
  name: "web-1",
};

beforeAll(async () => {
  fakePve = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => fakePve.once("listening", r));
  fakePve.on("connection", (ws, req) => {
    pveHeaders.push(req.headers);
    let authed = false;
    ws.on("message", (d) => {
      const m = d.toString();
      received.push(m);
      if (!authed) {
        authed = true;
        ws.send(Buffer.from("OK"));
        ws.send(Buffer.from("web-1 login: "));
      }
    });
  });
  pveUrl = `ws://127.0.0.1:${(fakePve.address() as AddressInfo).port}/api2/json/nodes/pve/qemu/100/vncwebsocket?port=5900&vncticket=T`;

  gateway = createConsoleServer({
    isAllowedOrigin: originChecker({ NEXT_PUBLIC_ROOT_DOMAIN: "inrent.ai" } as NodeJS.ProcessEnv),
    log: quiet,
    audit: false,
    authorize: async (ticket) => {
      if (ticket === "real")
        return {
          ...base,
          simulated: false,
          open: async () => ({
            kind: "proxmox-termproxy",
            url: pveUrl,
            headers: { authorization: "PVEAPIToken=inrent@pve!control=x" },
            authLine: "inrent@pve!control:PVEVNC:abc\n",
          }),
        };
      if (ticket === "sim")
        return {
          ...base,
          simulated: true,
          open: async () => ({ kind: "simulated", hostname: "web-1" }),
        };
      throw new ForbiddenError("Console link is invalid or expired. Open the console again.");
    },
  });
  await new Promise<void>((r) => gateway.server.listen(0, "127.0.0.1", r));
  gwUrl = `ws://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => gateway.server.close(() => r()));
  await new Promise<void>((r) => fakePve.close(() => r()));
});

function connect(ticket: string, origin = "https://app.inrent.ai") {
  const ws = new WebSocket(`${gwUrl}/v1/serial?t=${ticket}`, { headers: { origin } });
  const chunks: string[] = [];
  ws.on("message", (d) => chunks.push(d.toString()));
  return { ws, text: () => chunks.join("") };
}
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

describe("origin checker", () => {
  const ok = originChecker({
    NEXT_PUBLIC_ROOT_DOMAIN: "inrent.ai",
    CONSOLE_ALLOWED_ORIGINS: "http://localhost:3200",
  } as NodeJS.ProcessEnv);
  it("accepts INRENT hosts and configured origins only", () => {
    expect(ok("https://app.inrent.ai")).toBe(true);
    expect(ok("https://inrent.ai")).toBe(true);
    expect(ok("http://localhost:3200")).toBe(true);
    expect(ok("https://inrent.ai.evil.com")).toBe(false);
    expect(ok("https://evilinrent.ai")).toBe(false);
    expect(ok(undefined)).toBe(false);
    expect(ok("null")).toBe(false);
  });
});

describe("console gateway", () => {
  it("refuses a websocket from another site before doing anything", async () => {
    const { ws } = connect("real", "https://evil.example");
    const status = await new Promise<number>((r) =>
      ws.on("unexpected-response", (_q, res) => r(res.statusCode ?? 0)),
    );
    expect(status).toBe(403);
  });

  it("explains a bad ticket and closes", async () => {
    const c = connect("forged");
    const code = await new Promise<number>((r) => c.ws.on("close", (code) => r(code)));
    expect(code).toBe(4003);
    expect(c.text()).toMatch(/invalid or expired/);
  });

  it("relays a real console: sends the auth line first, strips OK, filters client messages", async () => {
    received.length = 0;
    const c = connect("real");
    await new Promise((r) => c.ws.on("open", r));
    await until(() => c.text().includes("login:"));
    expect(c.text()).toBe("web-1 login: ");
    c.ws.send("1:120:40:");
    c.ws.send("0:4:root");
    c.ws.send("inrent@pve!control:STOLEN\n"); // not a console frame: must be dropped
    c.ws.send("0:99:short"); // wrong length: dropped
    c.ws.send("2");
    await until(() => received.length >= 4);
    expect(received).toEqual(["inrent@pve!control:PVEVNC:abc\n", "1:120:40:", "0:4:root", "2"]);
    expect(pveHeaders.at(-1)?.authorization).toBe("PVEAPIToken=inrent@pve!control=x");
    c.ws.close();
  });

  it("serves a pretend terminal for simulated servers", async () => {
    const c = connect("sim");
    await new Promise((r) => c.ws.on("open", r));
    await until(() => c.text().includes("login:"));
    c.ws.send("0:5:root\r");
    await until(() => c.text().includes("Password:"));
    c.ws.send("0:3:x\r\n".slice(0, 4));
    await until(() => c.text().includes("root@web-1:~#"));
    expect(c.text()).toContain("simulated server");
    c.ws.close();
  });
});
