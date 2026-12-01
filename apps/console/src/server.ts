import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { recordAudit, ServiceError } from "@inrent/services";
import {
  authorizeConsoleTicket,
  DriverError,
  isAllowedConsoleMessage,
  type AuthorizedConsole,
  type ConsoleMode,
  type SerialConsole,
  type VncConsole,
} from "@inrent/services/vps";
import { acceptClient, authenticateUpstream, ByteReader, isRfbUserInput, RfbError } from "./vnc";

/**
 * Console gateway.
 *
 *   browser ──wss /v1/serial?t=<ticket>──► gateway ──wss vncwebsocket (API token, pinned TLS)──► Proxmox termproxy ──► VM serial0
 *   browser ──wss /v1/vnc?t=<ticket>─────► gateway ──wss vncwebsocket (API token, pinned TLS)──► Proxmox vncproxy ──► VM display
 *
 * The browser only ever holds a 60-second single-use ticket, issued for one of the two modes. The
 * gateway checks the Origin (so another site cannot open a console with the user's ticket),
 * verifies and consumes the ticket, re-checks permission and server state, then relays bytes.
 *
 * Serial: client messages are restricted to keystrokes, resize and keep-alive.
 * VNC: the gateway answers the hypervisor's VNC password challenge itself (vnc.ts), so the
 * one-time VNC password never reaches the browser, then relays binary frames unchanged within
 * size limits.
 */

export interface Log {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface ConsoleServerOptions {
  isAllowedOrigin: (origin: string | undefined) => boolean;
  authorize?: (ticket: string, mode: ConsoleMode) => Promise<AuthorizedConsole>;
  log: Log;
  /**
   * Close a session after this long without user input: a keystroke on the text console; a key,
   * mouse or paste on the graphical one (the viewer's own screen-update requests do not count).
   */
  idleMs?: number;
  /** Hard limit on one session. */
  maxSessionMs?: number;
  /** How often a text console checks that the VM was not restarted or stopped underneath it. */
  vmCheckMs?: number;
  audit?: boolean;
}

// No TLS session resumption: on a resumed session Node exposes no peer certificate to pin against.
const PINNED_AGENT = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });

const say = (text: string) => `\r\n\x1b[38;5;79m[INRENT]\x1b[0m ${text}\r\n`;

const ROUTES: Record<string, ConsoleMode> = { "/v1/serial": "serial", "/v1/vnc": "vnc" };
/** Largest message from the browser in a VNC session (key and pointer events are a few bytes). */
const VNC_CLIENT_MAX = 128 * 1024;
/** Largest message accepted from the hypervisor in a VNC session (screen updates can be large). */
const VNC_UPSTREAM_MAX = 16 * 1024 * 1024;
/** Stop reading from the hypervisor while this much is waiting to reach a slow browser. */
const VNC_BACKPRESSURE = 8 * 1024 * 1024;
const VNC_HANDSHAKE_MS = 20_000;

/** A websocket close reason is limited to 123 bytes; cut on a character boundary. */
export function closeReason(text: string): string {
  let r = text;
  while (Buffer.byteLength(r) > 123) r = r.slice(0, -1);
  return r;
}

export function createConsoleServer(opts: ConsoleServerOptions) {
  const authorize = opts.authorize ?? authorizeConsoleTicket;
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const maxSessionMs = opts.maxSessionMs ?? 4 * 3600_000;
  const vmCheckMs = opts.vmCheckMs ?? 5_000;
  const checkEveryMs = Math.max(50, Math.min(15_000, Math.floor(idleMs / 4)));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  let active = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions: active }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://gateway");
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const mode = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : undefined;
    if (!mode) return reject(404, "Not Found");
    if (!opts.isAllowedOrigin(req.headers.origin)) {
      opts.log.warn({ origin: req.headers.origin }, "console: origin refused");
      return reject(403, "Forbidden");
    }
    const ticket = url.searchParams.get("t") ?? "";
    wss.handleUpgrade(req, socket, head, (client) => void session(client, ticket, mode));
  });

  async function session(client: WebSocket, ticket: string, mode: ConsoleMode) {
    const started = Date.now();
    // A terminal shows text frames; a VNC viewer cannot, so it only gets the close reason
    // (a close frame carries at most 123 bytes of it).
    const fail = (text: string, code = 4003) => {
      if (client.readyState === WebSocket.OPEN) {
        if (mode === "serial") client.send(Buffer.from(say(text)));
        client.close(code, closeReason(text));
      }
    };

    let auth: AuthorizedConsole;
    let sc: SerialConsole | null = null;
    let vc: VncConsole | null = null;
    try {
      auth = await authorize(ticket, mode);
      if (mode === "vnc") vc = await auth.openVnc();
      else sc = await auth.open();
    } catch (e) {
      const text =
        e instanceof ServiceError
          ? e.message
          : "Could not open the console. Try again in a moment.";
      if (!(e instanceof ServiceError)) opts.log.error({ err: e }, "console: open failed");
      // 4003: refused for good (bad, used or expired ticket, no permission, server not running);
      // the page does not retry. 4004: the hypervisor could not open it right now (for example a
      // VM whose new process is still starting after a restart); the page may try again.
      const refused = e instanceof ServiceError || (e instanceof DriverError && !e.retryable);
      return fail(text, refused ? 4003 : 4004);
    }
    if (vc?.kind === "simulated")
      return fail("The graphical console is not available for simulated servers.");

    active++;
    opts.log.info(
      { instanceId: auth.instanceId, userId: auth.userId, simulated: auth.simulated, mode },
      "console: session open",
    );
    if (opts.audit !== false) {
      await recordAudit({
        organizationId: auth.organizationId,
        actorType: "USER",
        actorId: auth.userId,
        action: "vps.console_opened",
        targetType: "vps_instance",
        targetId: auth.instanceId,
        metadata: { mode },
      }).catch(() => {});
    }

    let lastInput = Date.now();
    let closed = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (reason: string) => {
      if (closed) return;
      closed = true;
      active--;
      timers.forEach(clearInterval);
      const seconds = Math.round((Date.now() - started) / 1000);
      opts.log.info(
        { instanceId: auth.instanceId, mode, reason, seconds },
        "console: session closed",
      );
      if (opts.audit !== false) {
        void recordAudit({
          organizationId: auth.organizationId,
          actorType: "USER",
          actorId: auth.userId,
          action: "vps.console_closed",
          targetType: "vps_instance",
          targetId: auth.instanceId,
          metadata: { mode, reason, seconds },
        }).catch(() => {});
      }
    };
    timers.push(
      setInterval(() => {
        if (Date.now() - lastInput > idleMs) {
          fail("Closed after 30 minutes without input. Reconnect to continue.", 4000);
          finish("idle");
        } else if (Date.now() - started > maxSessionMs) {
          fail("Session time limit reached. Reconnect to continue.", 4000);
          finish("max-duration");
        }
      }, checkEveryMs),
    );

    if (vc?.kind === "proxmox-vnc")
      return relayVnc(client, vc, auth, () => (lastInput = Date.now()), fail, finish, timers);
    if (!sc) return;
    if (sc.kind === "simulated")
      return simulated(client, sc.hostname, () => (lastInput = Date.now()), finish);

    // ── Real hypervisor serial console ──
    const authLine = sc.authLine;
    const upstream = openUpstream(sc, auth);
    let gotOk = false;
    const pending: string[] = [];

    upstream.on("open", () => {
      upstream.send(authLine);
      for (const m of pending.splice(0)) upstream.send(m);
      timers.push(
        setInterval(() => upstream.readyState === WebSocket.OPEN && upstream.send("2"), 30_000),
      );
    });
    upstream.on("message", (data: RawData) => {
      let buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      // Proxmox answers the auth line with "OK" before any terminal output.
      if (!gotOk) {
        gotOk = true;
        if (buf.subarray(0, 2).toString() === "OK") buf = buf.subarray(2);
        if (!buf.length) return;
      }
      if (client.readyState === WebSocket.OPEN) client.send(buf);
    });
    upstream.on("close", () => {
      fail("The server's console closed.", 4000);
      finish("upstream-closed");
    });
    // termproxy stays open when the VM's process ends (a restart or shutdown from the hypervisor)
    // and the terminal would just freeze: end the session instead, so the browser can reconnect.
    // A failed check (hypervisor busy or unreachable) leaves the session alone.
    const sameVm = sc.sameVm;
    if (sameVm) {
      let checking = false;
      timers.push(
        setInterval(() => {
          if (checking || closed) return;
          checking = true;
          sameVm()
            .then((same) => {
              if (same || closed) return;
              fail("The server restarted or stopped. Reconnect to continue.", 4000);
              upstream.close();
              finish("vm-restarted");
            })
            .catch(() => {})
            .finally(() => (checking = false));
        }, vmCheckMs),
      );
    }
    upstream.on("error", (err) => {
      opts.log.warn({ err: err.message, instanceId: auth.instanceId }, "console: upstream error");
      fail("Lost the connection to the server's console.", 4002);
      finish("upstream-error");
    });

    client.on("message", (data: RawData, isBinary) => {
      const msg = isBinary ? Buffer.from(data as Buffer).toString("utf8") : data.toString();
      if (!isAllowedConsoleMessage(msg)) return;
      if (msg.startsWith("0:")) lastInput = Date.now();
      if (upstream.readyState === WebSocket.OPEN) upstream.send(msg);
      else if (pending.length < 100) pending.push(msg);
    });
    client.on("close", () => {
      upstream.close();
      finish("client-closed");
    });
    client.on("error", () => upstream.close());
  }

  /** Connects to the hypervisor's websocket with INRENT's API token, pinning its certificate. */
  function openUpstream(
    target: { url: string; headers: Record<string, string>; tlsFingerprint?: string },
    auth: AuthorizedConsole,
    maxPayload?: number,
  ) {
    const pin = target.tlsFingerprint;
    const upstream = new WebSocket(target.url, ["binary"], {
      headers: target.headers,
      ...(target.url.startsWith("wss:") ? { agent: PINNED_AGENT, rejectUnauthorized: !pin } : {}),
      handshakeTimeout: 15_000,
      ...(maxPayload ? { maxPayload } : {}),
    });
    upstream.on("upgrade", (res) => {
      if (!pin) return;
      const actual = (res.socket as TLSSocket)
        .getPeerCertificate?.()
        .fingerprint256?.replace(/:/g, "")
        .toUpperCase();
      if (actual !== pin) {
        opts.log.error(
          { instanceId: auth.instanceId },
          "console: hypervisor certificate does not match the pinned fingerprint",
        );
        upstream.terminate();
      }
    });
    return upstream;
  }

  /**
   * Graphical console. Two handshakes, then a raw relay:
   *   1. gateway ⇄ hypervisor: RFB version and the VNC password challenge, answered with the
   *      session's one-time password (which is never sent to the browser);
   *   2. gateway ⇄ browser: RFB version and security type None (the ticket was the credential);
   *   3. bytes flow unchanged both ways, starting with the browser's ClientInit.
   */
  function relayVnc(
    client: WebSocket,
    vc: Extract<VncConsole, { kind: "proxmox-vnc" }>,
    auth: AuthorizedConsole,
    touched: () => void,
    fail: (text: string, code?: number) => void,
    finish: (reason: string) => void,
    timers: NodeJS.Timeout[],
  ) {
    // The browser may have gone while the ticket was being checked.
    if (client.readyState !== WebSocket.OPEN) return finish("client-closed");
    const upstream = openUpstream(vc, auth, VNC_UPSTREAM_MAX);
    const fromServer = new ByteReader();
    const fromClient = new ByteReader();
    let relaying = false;

    const toServer = (buf: Buffer) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(buf);
    };
    const toClient = (buf: Buffer) => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(buf);
      // A slow browser: stop reading from the hypervisor until it catches up.
      if (client.bufferedAmount > VNC_BACKPRESSURE && !upstream.isPaused) {
        upstream.pause();
        const wait = setInterval(() => {
          if (
            client.readyState !== WebSocket.OPEN ||
            client.bufferedAmount < VNC_BACKPRESSURE / 4
          ) {
            clearInterval(wait);
            timers.splice(timers.indexOf(wait), 1);
            if (upstream.readyState === WebSocket.OPEN) upstream.resume();
          }
        }, 25);
        timers.push(wait);
      }
    };

    const handshakeTimer = setTimeout(() => {
      fromServer.fail(new RfbError("The server's display did not answer in time."));
      fromClient.fail(new RfbError("The viewer did not answer in time."));
    }, VNC_HANDSHAKE_MS);
    timers.push(handshakeTimer);

    upstream.on("open", () => {
      void (async () => {
        try {
          await authenticateUpstream(fromServer, toServer, vc.password);
          await acceptClient(fromClient, (b) => {
            if (client.readyState === WebSocket.OPEN) client.send(b);
          });
        } catch (e) {
          const text =
            e instanceof RfbError
              ? e.message
              : "Could not open the server's display. Try again in a moment.";
          opts.log.warn(
            { instanceId: auth.instanceId, err: e instanceof Error ? e.message : String(e) },
            "console: vnc handshake failed",
          );
          fail(text, 4004);
          upstream.close();
          return finish("handshake-failed");
        }
        clearTimeout(handshakeTimer);
        relaying = true;
        // Whatever arrived during the handshakes (normally the browser's ClientInit) goes first.
        const ahead = fromClient.drain();
        if (ahead.length) toServer(ahead);
        const back = fromServer.drain();
        if (back.length) toClient(back);
      })();
    });
    upstream.on("message", (data: RawData) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (relaying) toClient(buf);
      else fromServer.push(buf);
    });
    upstream.on("close", () => {
      fromServer.fail(new RfbError("The server's display closed."));
      fail("The server's display closed.", 4000);
      finish("upstream-closed");
    });
    upstream.on("error", (err) => {
      opts.log.warn({ err: err.message, instanceId: auth.instanceId }, "console: upstream error");
      fromServer.fail(new RfbError("Lost the connection to the server's display."));
      fail("Lost the connection to the server's display.", 4004);
      finish("upstream-error");
    });

    client.on("message", (data: RawData, isBinary) => {
      // RFB is a binary protocol: a viewer never sends text frames.
      if (!isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      if (buf.length > VNC_CLIENT_MAX) return;
      if (relaying) {
        if (isRfbUserInput(buf)) touched();
        toServer(buf);
      } else fromClient.push(buf);
    });
    client.on("close", () => {
      fromClient.fail(new RfbError("The viewer closed."));
      upstream.close();
      finish("client-closed");
    });
    client.on("error", () => upstream.close());
  }

  /** A pretend terminal for servers on simulator nodes, so the console can be tried without hardware. */
  function simulated(
    client: WebSocket,
    hostname: string,
    touched: () => void,
    finish: (reason: string) => void,
  ) {
    const out = (s: string) => client.readyState === WebSocket.OPEN && client.send(Buffer.from(s));
    let stage: "login" | "password" | "shell" = "login";
    let line = "";
    out(
      `\r\nUbuntu 24.04 LTS ${hostname} ttyS0  \x1b[33m(simulated server — no real machine)\x1b[0m\r\n\r\n${hostname} login: `,
    );
    client.on("message", (data: RawData) => {
      const msg = data.toString();
      if (!isAllowedConsoleMessage(msg) || !msg.startsWith("0:")) return;
      touched();
      const input = msg.slice(msg.indexOf(":", 2) + 1);
      for (const ch of input) {
        if (ch === "\r") {
          out("\r\n");
          if (stage === "login") {
            stage = "password";
            out("Password: ");
          } else if (stage === "password") {
            stage = "shell";
            out(`Welcome to Ubuntu 24.04 LTS (simulated)\r\n\r\nroot@${hostname}:~# `);
          } else {
            const cmd = line.trim();
            if (cmd === "exit" || cmd === "logout") {
              stage = "login";
              out(`\r\n${hostname} login: `);
            } else {
              if (cmd)
                out(`${cmd.split(" ")[0]}: this is a simulated server, commands do not run.\r\n`);
              out(`root@${hostname}:~# `);
            }
          }
          line = "";
        } else if (ch === "\x7f") {
          if (line.length) {
            line = line.slice(0, -1);
            if (stage !== "password") out("\b \b");
          }
        } else if (ch >= " ") {
          line += ch;
          if (stage !== "password") out(ch);
        }
      }
    });
    client.on("close", () => finish("client-closed"));
  }

  return { server, sessions: () => active };
}

/**
 * Allowed browser origins: the INRENT root domain and its subdomains (e.g. app.inrent.ai), from
 * NEXT_PUBLIC_ROOT_DOMAIN / NEXT_PUBLIC_APP_URL, plus CONSOLE_ALLOWED_ORIGINS (comma-separated).
 */
export function originChecker(
  env: NodeJS.ProcessEnv = process.env,
): (origin: string | undefined) => boolean {
  const roots = new Set<string>();
  const add = (v?: string) => {
    if (!v) return;
    try {
      roots.add(new URL(v.includes("://") ? v : `http://${v}`).hostname.toLowerCase());
    } catch {
      /* ignore malformed */
    }
  };
  add(env.NEXT_PUBLIC_ROOT_DOMAIN);
  add(env.NEXT_PUBLIC_APP_URL ?? env.APP_URL);
  const exact = new Set(
    (env.CONSOLE_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return (origin) => {
    if (!origin) return false;
    if (exact.has(origin.toLowerCase())) return true;
    let host: string;
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      return false;
    }
    for (const r of roots) if (host === r || host.endsWith(`.${r}`)) return true;
    return false;
  };
}
