import { createDecipheriv, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { ForbiddenError } from "@inrent/services";
import { ConflictError, type AuthorizedConsole } from "@inrent/services/vps";
import { createConsoleServer, originChecker } from "../src/server";
import { ByteReader, isRfbUserInput, vncAuthResponse } from "../src/vnc";

const quiet = { info() {}, warn() {}, error() {} };

/** A stand-in for Proxmox's vncwebsocket: records what it receives and answers like termproxy. */
let fakePve: WebSocketServer;
let pveUrl = "";
const received: string[] = [];
const pveHeaders: Record<string, string | string[] | undefined>[] = [];

let gateway: ReturnType<typeof createConsoleServer>;
let gwUrl = "";

const base: Omit<AuthorizedConsole, "open" | "openVnc" | "simulated" | "mode"> = {
  instanceId: "i1",
  organizationId: "o1",
  userId: "u1",
  name: "web-1",
};
const noVnc = async (): Promise<never> => {
  throw new Error("not a VNC ticket");
};
const noSerial = async (): Promise<never> => {
  throw new Error("not a serial ticket");
};

/**
 * A stand-in for Proxmox's VNC websocket: an RFB 3.8 server with VNC password authentication.
 * It records every byte it receives after authentication.
 */
const VNC_PASSWORD = "Xy7!kQ2z";
let fakeVnc: WebSocketServer;
let vncUrl = "";
const vncAfterAuth: Buffer[] = [];
const vncAuthResults: boolean[] = [];
const vncHeaders: Record<string, string | string[] | undefined>[] = [];
let vncPassword = VNC_PASSWORD;
/** ServerInit: 800x600, a pixel format, name "web-1". */
const SERVER_INIT = Buffer.concat([
  Buffer.from([0x03, 0x20, 0x02, 0x58]),
  Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]),
  Buffer.from([0, 0, 0, 5]),
  Buffer.from("web-1"),
]);

/** Reverses the bits of each key byte the slow, obvious way, then decrypts with DES. */
function vncDecrypt(password: string, response: Buffer): Buffer {
  const key = Buffer.alloc(8);
  Buffer.from(password, "latin1").copy(key, 0, 0, 8);
  const rev = Buffer.from(
    [...key].map((b) => parseInt(b.toString(2).padStart(8, "0").split("").reverse().join(""), 2)),
  );
  const d = createDecipheriv("des-ede3-ecb", Buffer.concat([rev, rev, rev]), null);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(response), d.final()]);
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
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

  fakeVnc = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => fakeVnc.once("listening", r));
  fakeVnc.on("connection", (ws, req) => {
    vncHeaders.push(req.headers);
    const r = new ByteReader();
    let relaying = false;
    ws.on("message", (d: Buffer) => {
      if (relaying) vncAfterAuth.push(Buffer.from(d));
      else r.push(Buffer.from(d));
    });
    void (async () => {
      // The version arrives in two websocket frames, as it may from a real server.
      ws.send(Buffer.from("RFB 003"));
      ws.send(Buffer.from(".008\n"));
      if ((await r.read(12)).toString() !== "RFB 003.008\n") return ws.close();
      ws.send(Buffer.from([1, 2])); // one security type: VNC authentication
      if ((await r.read(1))[0] !== 2) return ws.close();
      const challenge = randomBytes(16);
      ws.send(challenge);
      const ok = vncDecrypt(vncPassword, await r.read(16)).equals(challenge);
      vncAuthResults.push(ok);
      if (!ok) {
        const reason = Buffer.from("Authentication failure");
        const len = Buffer.alloc(4);
        len.writeUInt32BE(reason.length);
        ws.send(Buffer.concat([Buffer.from([0, 0, 0, 1]), len, reason]));
        return ws.close();
      }
      ws.send(Buffer.from([0, 0, 0, 0]));
      const ahead = r.drain();
      if (ahead.length) vncAfterAuth.push(ahead);
      relaying = true;
      // Answer ClientInit with ServerInit, as a VNC server does.
      await until(() => Buffer.concat(vncAfterAuth).length >= 1);
      ws.send(SERVER_INIT);
    })().catch(() => ws.close());
  });
  vncUrl = `ws://127.0.0.1:${(fakeVnc.address() as AddressInfo).port}/api2/json/nodes/pve/qemu/100/vncwebsocket?port=5901&vncticket=V`;

  gateway = createConsoleServer({
    isAllowedOrigin: originChecker({ NEXT_PUBLIC_ROOT_DOMAIN: "inrent.ai" } as NodeJS.ProcessEnv),
    log: quiet,
    audit: false,
    authorize: async (ticket, mode) => {
      // Like the real authorizer, refuse a ticket that was issued for the other console mode.
      const issuedFor = ticket.startsWith("vnc") ? "vnc" : "serial";
      if (issuedFor !== mode && ticket !== "forged")
        throw new ForbiddenError(
          "This console link is for a different console. Open the console again.",
        );
      if (ticket === "vnc-real")
        return {
          ...base,
          simulated: false,
          mode,
          open: noSerial,
          openVnc: async () => ({
            kind: "proxmox-vnc",
            url: vncUrl,
            headers: { authorization: "PVEAPIToken=inrent@pve!control=x" },
            password: VNC_PASSWORD,
          }),
        };
      if (ticket === "vnc-boom")
        return {
          ...base,
          simulated: false,
          mode,
          open: noSerial,
          // What the driver throws when Proxmox cannot open a display yet (VM still starting).
          openVnc: async () => {
            throw new Error("vncproxy: VM 100 not running");
          },
        };
      if (ticket === "vnc-conflict")
        return {
          ...base,
          simulated: false,
          mode,
          open: noSerial,
          openVnc: async () => {
            throw new ConflictError("The server is not running.");
          },
        };
      if (ticket === "vnc-sim")
        return {
          ...base,
          simulated: true,
          mode,
          open: noSerial,
          openVnc: async () => ({ kind: "simulated" }),
        };
      if (ticket === "real")
        return {
          ...base,
          simulated: false,
          mode,
          openVnc: noVnc,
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
          mode,
          openVnc: noVnc,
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
  await new Promise<void>((r) => fakeVnc.close(() => r()));
});

function connect(ticket: string, origin = "https://app.inrent.ai", path = "/v1/serial") {
  const ws = new WebSocket(`${gwUrl}${path}?t=${ticket}`, { headers: { origin } });
  const chunks: string[] = [];
  ws.on("message", (d) => chunks.push(d.toString()));
  return { ws, text: () => chunks.join("") };
}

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

  it("answers 404 for unknown console paths", async () => {
    const { ws } = connect("real", "https://app.inrent.ai", "/v1/rdp");
    const status = await new Promise<number>((r) =>
      ws.on("unexpected-response", (_q, res) => r(res.statusCode ?? 0)),
    );
    expect(status).toBe(404);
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

/** A browser-side VNC viewer: collects every byte the gateway sends. */
function viewer(ticket: string) {
  const ws = new WebSocket(`${gwUrl}/v1/vnc?t=${ticket}`, ["binary"], {
    headers: { origin: "https://app.inrent.ai" },
  });
  let got = Buffer.alloc(0);
  const closed = new Promise<{ code: number; reason: string }>((r) =>
    ws.on("close", (code, reason) => r({ code, reason: reason.toString() })),
  );
  ws.on("message", (d: Buffer) => (got = Buffer.concat([got, Buffer.from(d)])));
  return {
    ws,
    closed,
    bytes: () => got,
    /** Waits until `n` bytes have arrived in total, then returns those from `from` on. */
    async upTo(n: number, from = 0) {
      await until(() => got.length >= n);
      return got.subarray(from, n);
    },
  };
}

describe("graphical console (VNC)", () => {
  it("answers the display's password itself, offers the browser no password, then relays bytes unchanged", async () => {
    vncAfterAuth.length = 0;
    vncAuthResults.length = 0;
    vncPassword = VNC_PASSWORD;
    const v = viewer("vnc-real");
    // Browser side of the handshake: version, then one security type, None (1).
    expect((await v.upTo(12)).toString()).toBe("RFB 003.008\n");
    v.ws.send(Buffer.from("RFB 003.008\n"));
    expect([...(await v.upTo(14, 12))]).toEqual([1, 1]);
    v.ws.send(Buffer.from([1]));
    expect([...(await v.upTo(18, 14))]).toEqual([0, 0, 0, 0]); // SecurityResult OK
    expect(vncAuthResults).toEqual([true]);
    expect(vncHeaders.at(-1)?.authorization).toBe("PVEAPIToken=inrent@pve!control=x");

    // From here the gateway is a pipe: ClientInit goes up, ServerInit comes down.
    v.ws.send(Buffer.from([1]));
    expect((await v.upTo(18 + SERVER_INIT.length, 18)).equals(SERVER_INIT)).toBe(true);
    const pointer = Buffer.from([5, 0, 0, 10, 0, 20]);
    v.ws.send(pointer);
    v.ws.send("not rfb"); // text frames are not VNC: dropped
    const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
    v.ws.send(key);
    await until(() => Buffer.concat(vncAfterAuth).length >= 1 + pointer.length + key.length);
    expect(
      Buffer.concat(vncAfterAuth).equals(Buffer.concat([Buffer.from([1]), pointer, key])),
    ).toBe(true);

    // The one-time VNC password never reached the browser.
    expect(v.bytes().includes(Buffer.from(VNC_PASSWORD))).toBe(false);
    v.ws.close();
  });

  it("closes with the reason when the display refuses the session password", async () => {
    vncAuthResults.length = 0;
    vncPassword = "different";
    const v = viewer("vnc-real");
    const { code, reason } = await v.closed;
    vncPassword = VNC_PASSWORD;
    expect(vncAuthResults).toEqual([false]);
    expect(code).toBe(4004);
    expect(reason).toMatch(/did not accept the session password/);
    // The browser was never offered a session.
    expect(v.bytes().length).toBe(0);
  });

  it("refuses a text-console ticket on the graphical console, and the other way round", async () => {
    const a = await viewer("real").closed;
    expect(a.code).toBe(4003);
    expect(a.reason).toMatch(/different console/);
    const c = connect("vnc-real");
    const code = await new Promise<number>((r) => c.ws.on("close", (code) => r(code)));
    expect(code).toBe(4003);
    expect(c.text()).toMatch(/different console/);
  });

  it("closes with 4004 (worth retrying) when the hypervisor cannot open the display yet", async () => {
    const { code, reason } = await viewer("vnc-boom").closed;
    expect(code).toBe(4004);
    expect(reason).toMatch(/Could not open the console/);
    // The internal error text is not shown to the browser.
    expect(reason).not.toMatch(/vncproxy/);
  });

  it("closes with 4003 (refused, no retry) when the server is not running", async () => {
    const { code, reason } = await viewer("vnc-conflict").closed;
    expect(code).toBe(4003);
    expect(reason).toMatch(/not running/);
  });

  it("explains that simulated servers have no screen", async () => {
    const { code, reason } = await viewer("vnc-sim").closed;
    expect(code).toBe(4003);
    expect(reason).toMatch(/not available for simulated servers/);
  });

  it("refuses a graphical console from another site", async () => {
    const { ws } = connect("vnc-real", "https://evil.example", "/v1/vnc");
    const status = await new Promise<number>((r) =>
      ws.on("unexpected-response", (_q, res) => r(res.statusCode ?? 0)),
    );
    expect(status).toBe(403);
  });
});

describe("graphical console idle timeout", () => {
  let idleGateway: ReturnType<typeof createConsoleServer>;
  let idleUrl = "";
  beforeAll(async () => {
    idleGateway = createConsoleServer({
      isAllowedOrigin: () => true,
      log: quiet,
      audit: false,
      idleMs: 600,
      authorize: async (_ticket, mode) => ({
        ...base,
        simulated: false,
        mode,
        open: noSerial,
        openVnc: async () => ({
          kind: "proxmox-vnc",
          url: vncUrl,
          headers: {},
          password: VNC_PASSWORD,
        }),
      }),
    });
    await new Promise<void>((r) => idleGateway.server.listen(0, "127.0.0.1", r));
    idleUrl = `ws://127.0.0.1:${(idleGateway.server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => idleGateway.server.close(() => r())));

  /** Opens a session through the idle gateway and completes the browser-side handshake. */
  async function session() {
    vncPassword = VNC_PASSWORD;
    const ws = new WebSocket(`${idleUrl}/v1/vnc?t=vnc-real`, ["binary"]);
    let got = 0;
    ws.on("message", (d: Buffer) => (got += d.length));
    const closed = new Promise<{ code: number; reason: string; at: number }>((r) =>
      ws.on("close", (code, reason) => r({ code, reason: reason.toString(), at: Date.now() })),
    );
    await until(() => got >= 12);
    ws.send(Buffer.from("RFB 003.008\n"));
    await until(() => got >= 14);
    ws.send(Buffer.from([1]));
    await until(() => got >= 18);
    ws.send(Buffer.from([1])); // ClientInit
    await until(() => got >= 18 + SERVER_INIT.length);
    return { ws, closed };
  }

  /** Sends `frame` every 50 ms until the socket closes. */
  const keepSending = (ws: WebSocket, frame: () => Buffer) => {
    const t = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame());
      else clearInterval(t);
    }, 50);
    return () => clearInterval(t);
  };

  it("closes a session whose viewer only asks for screen updates", async () => {
    const { ws, closed } = await session();
    const start = Date.now();
    // What noVNC does on its own after every screen update: an incremental update request.
    const stop = keepSending(ws, () => Buffer.from([3, 1, 0, 0, 0, 0, 3, 0x20, 2, 0x58]));
    const c = await closed;
    stop();
    expect(c.code).toBe(4000);
    expect(c.reason).toMatch(/without input/);
    expect(c.at - start).toBeLessThan(2500);
  });

  it("keeps a session open while the user moves the mouse", async () => {
    const { ws, closed } = await session();
    let isClosed = false;
    void closed.then(() => (isClosed = true));
    let x = 0;
    const stop = keepSending(ws, () => Buffer.from([5, 0, 0, x++ % 200, 0, 20]));
    await new Promise((r) => setTimeout(r, 1500)); // well past the 600 ms idle limit
    stop();
    expect(isClosed).toBe(false);
    ws.close();
  });
});

describe("VNC protocol pieces", () => {
  it("counts only keys, mouse and paste as user input", () => {
    const b = (...bytes: number[]) => Buffer.from(bytes);
    expect(isRfbUserInput(b(4, 1, 0, 0, 0, 0, 0, 0x61))).toBe(true); // KeyEvent
    expect(isRfbUserInput(b(5, 1, 0, 10, 0, 20))).toBe(true); // PointerEvent
    expect(isRfbUserInput(b(6, 0, 0, 0, 0, 0, 0, 1, 0x61))).toBe(true); // ClientCutText
    expect(isRfbUserInput(b(255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 0x1e))).toBe(true); // QEMU key
    expect(isRfbUserInput(b(3, 1, 0, 0, 0, 0, 3, 0x20, 2, 0x58))).toBe(false); // update request
    expect(isRfbUserInput(Buffer.alloc(20))).toBe(false); // SetPixelFormat
    expect(isRfbUserInput(b(2, 0, 0, 2, 0, 0, 0, 7, 0xff, 0xff, 0xfe, 0xfc))).toBe(false); // SetEncodings
    expect(isRfbUserInput(b(248, 0, 0, 0, 0, 0, 0, 0, 2, 0x61, 0x62))).toBe(false); // ClientFence
    expect(isRfbUserInput(b(255, 1, 0, 0))).toBe(false); // QEMU audio
    expect(isRfbUserInput(b(99, 4, 5))).toBe(false); // unknown
    // Several messages in one frame: an update request followed by a key press.
    expect(isRfbUserInput(b(3, 1, 0, 0, 0, 0, 3, 0x20, 2, 0x58, 4, 1, 0, 0, 0, 0, 0, 0x61))).toBe(
      true,
    );
    expect(isRfbUserInput(b(2, 0, 0, 1, 0, 0, 0, 7, 5, 0, 0, 1, 0, 1))).toBe(true);
  });

  it("computes the VNC authentication response (DES with bit-reversed key bytes)", () => {
    const challenge = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const r = vncAuthResponse("Xy7!kQ2z", challenge);
    expect(r.length).toBe(16);
    expect(vncDecrypt("Xy7!kQ2z", r).equals(challenge)).toBe(true);
    // Only the first 8 characters count, as in every VNC server.
    expect(vncAuthResponse("Xy7!kQ2zEXTRA", challenge).equals(r)).toBe(true);
    expect(vncAuthResponse("Xy7!kQ2y", challenge).equals(r)).toBe(false);
  });

  it("hands out exact lengths from arbitrary chunks and refuses floods", async () => {
    const r = new ByteReader(16);
    const p = r.read(5);
    r.push(Buffer.from("ab"));
    r.push(Buffer.from("cdefg"));
    expect((await p).toString()).toBe("abcde");
    expect(r.drain().toString()).toBe("fg");
    r.push(Buffer.alloc(17));
    await expect(r.read(1)).rejects.toThrow(/Too much data/);
  });
});

describe("close reasons", () => {
  it("fit in a close frame without breaking a character", async () => {
    const { closeReason } = await import("../src/server");
    const long = "é".repeat(100);
    const r = closeReason(long);
    expect(Buffer.byteLength(r)).toBeLessThanOrEqual(123);
    expect(r).toBe("é".repeat(61));
    expect(closeReason("short")).toBe("short");
  });
});

describe("text console after the VM restarts", () => {
  let vmGateway: ReturnType<typeof createConsoleServer>;
  let vmUrl = "";
  /** What the hypervisor answers: same VM process, a new one, or no answer at all. */
  let vmState: "same" | "restarted" | "unreachable" = "same";
  let checks = 0;
  beforeAll(async () => {
    vmGateway = createConsoleServer({
      isAllowedOrigin: () => true,
      log: quiet,
      audit: false,
      vmCheckMs: 40,
      authorize: async (_ticket, mode) => ({
        ...base,
        simulated: false,
        mode,
        openVnc: noVnc,
        open: async () => ({
          kind: "proxmox-termproxy",
          url: pveUrl,
          headers: {},
          authLine: "inrent@pve!control:PVEVNC:abc\n",
          sameVm: async () => {
            checks++;
            if (vmState === "unreachable") throw new Error("hypervisor busy");
            return vmState === "same";
          },
        }),
      }),
    });
    await new Promise<void>((r) => vmGateway.server.listen(0, "127.0.0.1", r));
    vmUrl = `ws://127.0.0.1:${(vmGateway.server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => vmGateway.server.close(() => r())));

  function open() {
    const ws = new WebSocket(`${vmUrl}/v1/serial?t=real`, ["binary"]);
    const chunks: string[] = [];
    ws.on("message", (d) => chunks.push(d.toString()));
    const closed = new Promise<{ code: number; reason: string }>((r) =>
      ws.on("close", (code, reason) => r({ code, reason: reason.toString() })),
    );
    return { ws, closed, text: () => chunks.join("") };
  }

  it("keeps the session while the VM is the same, or while the hypervisor cannot be asked", async () => {
    vmState = "same";
    checks = 0;
    const c = open();
    await until(() => c.text().includes("login:"));
    await until(() => checks >= 3);
    vmState = "unreachable";
    const seen = checks;
    await until(() => checks >= seen + 3);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    c.ws.close();
    await c.closed;
  });

  it("ends the session with a reason when the VM was restarted or stopped underneath it", async () => {
    vmState = "same";
    const c = open();
    await until(() => c.text().includes("login:"));
    vmState = "restarted";
    const { code, reason } = await c.closed;
    expect(code).toBe(4000);
    expect(reason).toMatch(/restarted or stopped/);
    expect(c.text()).toMatch(/Reconnect to continue/);
    // No more checks once the session is over.
    const after = checks;
    await new Promise((r) => setTimeout(r, 150));
    expect(checks).toBe(after);
  });
});
