import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isWindowsImage } from "@inrent/core";
import { prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireOrgPermission } from "../authz";
import { getServerEnv } from "../env";
import { ForbiddenError, NotFoundError } from "../errors";
import { getRedis } from "../redis";
import { ConflictError, loadInstance, type ActorMeta } from "./instances";
import { driverFor, type SerialConsole, type VncConsole } from "./virt";

/**
 * Browser console for Cloud VPS.
 *
 * The browser never talks to Proxmox. It asks the web app for a console ticket (a server action
 * that checks `compute:write`, because a console is root access), then opens a websocket to the
 * console gateway (apps/console) with that ticket. The gateway verifies the ticket, consumes it so
 * it cannot be replayed, re-checks permission and server state, and only then opens the
 * hypervisor console with INRENT's own API token and relays bytes.
 *
 * Ticket = base64url(JSON payload) "." base64url(HMAC-SHA256(payload)), keyed from
 * INTERNAL_SERVICE_SECRET with a purpose label so it can never be confused with another token.
 * It is valid for 60 seconds and once, and for one console mode: a ticket issued for the text
 * (serial) console cannot open the graphical (VNC) console, and the other way round.
 */

export const CONSOLE_TICKET_TTL_MS = 60_000;

/** Windows has no serial console: its templates have no serial port and Windows uses its screen. */
export const WINDOWS_NO_TEXT_CONSOLE =
  "Windows servers have no text console. Use the Screen console (keyboard, mouse and Ctrl+Alt+Del), or connect with Remote Desktop.";

/** "serial": text console over the VM's serial port. "vnc": the VM's screen, keyboard and mouse. */
export type ConsoleMode = "serial" | "vnc";
export const CONSOLE_MODES: readonly ConsoleMode[] = ["serial", "vnc"];

interface ConsoleTicketPayload {
  /** purpose */
  p: "vps-console";
  /** instance id */
  i: string;
  /** user id */
  u: string;
  /** organization id */
  o: string;
  /** nonce (single use) */
  n: string;
  /** expiry, ms since epoch */
  e: number;
  /** console mode. Absent on tickets from before modes existed, which were serial. */
  m?: ConsoleMode;
}

function key(): Buffer {
  return createHmac("sha256", getServerEnv().INTERNAL_SERVICE_SECRET)
    .update("inrent:vps-console-ticket:v1")
    .digest();
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function signConsoleTicket(
  payload: Omit<ConsoleTicketPayload, "p" | "n" | "e" | "m"> & { m?: ConsoleMode },
  now = Date.now(),
): string {
  const full: ConsoleTicketPayload = {
    p: "vps-console",
    ...payload,
    m: payload.m ?? "serial",
    n: randomBytes(16).toString("hex"),
    e: now + CONSOLE_TICKET_TTL_MS,
  };
  const body = b64(JSON.stringify(full));
  return `${body}.${b64(createHmac("sha256", key()).update(body).digest())}`;
}

/** Returns the payload of a genuine, unexpired ticket, or null. Does not consume it. */
export function verifyConsoleTicket(
  ticket: string,
  now = Date.now(),
): (ConsoleTicketPayload & { m: ConsoleMode }) | null {
  if (typeof ticket !== "string" || ticket.length > 1024) return null;
  const [body, sig, extra] = ticket.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const expected = createHmac("sha256", key()).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let p: ConsoleTicketPayload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ConsoleTicketPayload;
  } catch {
    return null;
  }
  if (p.p !== "vps-console" || typeof p.e !== "number" || p.e < now || !p.i || !p.u || !p.o || !p.n)
    return null;
  const m = p.m ?? "serial";
  if (!CONSOLE_MODES.includes(m)) return null;
  return { ...p, m };
}

// Single use. Redis when available (shared by every gateway replica); otherwise this process only.
const usedLocally = new Map<string, number>();
async function consumeNonce(nonce: string): Promise<boolean> {
  const now = Date.now();
  for (const [n, exp] of usedLocally) if (exp < now) usedLocally.delete(n);
  if (usedLocally.has(nonce)) return false;
  usedLocally.set(nonce, now + CONSOLE_TICKET_TTL_MS * 2);
  try {
    const ok = await Promise.race([
      getRedis().set(
        `inrent:vps-console:nonce:${nonce}`,
        "1",
        "PX",
        CONSOLE_TICKET_TTL_MS * 2,
        "NX",
      ),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 1500)),
    ]);
    if (ok === "timeout") return true; // Redis unreachable: the local map still blocks replays to this gateway.
    return ok === "OK";
  } catch {
    return true;
  }
}

/** Web app side: issue a ticket for a server the user may control. */
export async function issueConsoleTicket(
  userId: string,
  organizationId: string,
  instanceId: string,
  meta: ActorMeta = {},
  mode: ConsoleMode = "serial",
) {
  if (!CONSOLE_MODES.includes(mode)) throw new ForbiddenError("Unknown console mode.");
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(instanceId, { organizationId });
  if (row.status !== "RUNNING")
    throw new ConflictError(
      `The console is available while the server is running. It is ${row.status.toLowerCase()}.`,
    );
  if (!row.driverRef) throw new ConflictError("The server has no VM yet.");
  if (mode === "serial" && isWindowsImage(row.image))
    throw new ConflictError(WINDOWS_NO_TEXT_CONSOLE);
  if (mode === "vnc" && row.node?.driver === "SIMULATOR")
    throw new ConflictError(
      "The graphical console is not available for simulated servers: there is no real screen to show. Use the text console.",
    );
  await recordAudit({
    organizationId,
    actorType: "USER",
    actorId: userId,
    action: "vps.console_ticket",
    targetType: "vps_instance",
    targetId: row.id,
    metadata: { mode },
    ...meta,
  });
  return {
    ticket: signConsoleTicket({ i: row.id, u: userId, o: organizationId, m: mode }),
    expiresInMs: CONSOLE_TICKET_TTL_MS,
  };
}

export interface AuthorizedConsole {
  instanceId: string;
  organizationId: string;
  userId: string;
  name: string;
  simulated: boolean;
  mode: ConsoleMode;
  /** Opens the serial console (mode "serial"). */
  open: () => Promise<SerialConsole>;
  /** Opens the graphical console (mode "vnc"). */
  openVnc: () => Promise<VncConsole>;
}

/**
 * Gateway side: verify and consume a ticket for the console mode the browser asked for, then
 * re-check that the user still has `compute:write` in the organization and that the server is
 * still theirs and running.
 */
export async function authorizeConsoleTicket(
  ticket: string,
  mode: ConsoleMode = "serial",
): Promise<AuthorizedConsole> {
  const p = verifyConsoleTicket(ticket);
  if (!p) throw new ForbiddenError("Console link is invalid or expired. Open the console again.");
  if (p.m !== mode)
    throw new ForbiddenError("This console link is for a different console. Open the console again.");
  if (!(await consumeNonce(p.n)))
    throw new ForbiddenError("This console link was already used. Open the console again.");
  await requireOrgPermission(p.u, p.o, "compute:write");
  const inst = await prisma.vpsInstance.findFirst({
    where: { id: p.i, organizationId: p.o, deletedAt: null },
    include: { node: true, image: { select: { family: true } } },
  });
  if (!inst || !inst.node) throw new NotFoundError("Server");
  if (inst.status !== "RUNNING" || !inst.driverRef)
    throw new ConflictError("The server is not running.");
  if (p.m === "serial" && isWindowsImage(inst.image)) throw new ConflictError(WINDOWS_NO_TEXT_CONSOLE);
  const node = inst.node;
  const ref = inst.driverRef;
  return {
    instanceId: inst.id,
    organizationId: inst.organizationId,
    userId: p.u,
    name: inst.name,
    simulated: node.driver === "SIMULATOR",
    mode: p.m,
    open: () => driverFor(node).serialConsole(ref, inst.hostname),
    openVnc: () => driverFor(node).vncConsole(ref),
  };
}

/**
 * Messages a browser may send through the gateway, in Proxmox termproxy framing:
 *   "0:<len>:<data>"  keystrokes      "1:<cols>:<rows>:"  resize      "2"  keep-alive
 * Anything else is dropped, so a client can never inject a second auth line or other control data.
 */
export function isAllowedConsoleMessage(msg: string): boolean {
  if (msg.length > 64 * 1024) return false;
  if (msg === "2") return true;
  if (/^1:\d{1,4}:\d{1,4}:$/.test(msg)) return true;
  const m = /^0:(\d{1,6}):/.exec(msg);
  if (!m) return false;
  const data = msg.slice(m[0].length);
  return Buffer.byteLength(data, "utf8") === Number(m[1]);
}
