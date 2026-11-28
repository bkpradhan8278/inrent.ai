import { createCipheriv } from "node:crypto";

/**
 * The pieces of the RFB (VNC) protocol the gateway speaks itself.
 *
 * Proxmox protects each graphical-console session with a one-time VNC password. The gateway
 * answers that password challenge on the hypervisor side, then offers the browser a session that
 * needs no further authentication (security type None) — the browser already proved who it is
 * with its single-use console ticket. The VNC password therefore never leaves the server: it is
 * not in any page, server-action response, URL or websocket frame the browser receives.
 *
 * After both handshakes the gateway relays bytes unchanged in both directions.
 */

export class RfbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RfbError";
  }
}

/**
 * Buffers bytes that arrive in arbitrary websocket chunks and hands them out in exact lengths.
 * Used only during the handshakes; afterwards `drain()` returns whatever was read ahead.
 */
export class ByteReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private waiter: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null =
    null;
  private failed: Error | null = null;

  constructor(private readonly limit = 64 * 1024) {}

  push(data: Buffer) {
    if (this.failed) return;
    this.chunks.push(data);
    this.size += data.length;
    if (this.size > this.limit) return this.fail(new RfbError("Too much data during the handshake."));
    this.settle();
  }

  fail(err: Error) {
    if (this.failed) return;
    this.failed = err;
    const w = this.waiter;
    this.waiter = null;
    w?.reject(err);
  }

  read(n: number): Promise<Buffer> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.waiter) return Promise.reject(new RfbError("Concurrent reads."));
    return new Promise((resolve, reject) => {
      this.waiter = { n, resolve, reject };
      this.settle();
    });
  }

  /** Everything buffered and not yet read. */
  drain(): Buffer {
    const all = Buffer.concat(this.chunks);
    this.chunks = [];
    this.size = 0;
    return all;
  }

  private settle() {
    const w = this.waiter;
    if (!w || this.size < w.n) return;
    const all = Buffer.concat(this.chunks);
    this.chunks = all.length > w.n ? [all.subarray(w.n)] : [];
    this.size = all.length - w.n;
    this.waiter = null;
    w.resolve(all.subarray(0, w.n));
  }
}

const VERSION = /^RFB (\d{3})\.(\d{3})\n$/;

/** "RFB 003.008\n" → 8 (3.3, 3.7 and 3.8 are the versions in use; 3.5 counts as 3.3). */
function minor(version: Buffer): 3 | 7 | 8 {
  const m = VERSION.exec(version.toString("latin1"));
  if (!m || m[1] !== "003") throw new RfbError("Not a VNC server.");
  const v = Number(m[2]);
  return v >= 8 ? 8 : v === 7 ? 7 : 3;
}

/**
 * The VNC Authentication response: the 16-byte challenge encrypted with DES-ECB, keyed by the
 * password's first 8 bytes with each byte's bits reversed (a quirk of the original VNC). Single
 * DES is not offered by OpenSSL 3's default provider; 3DES with three identical keys is DES.
 */
export function vncAuthResponse(password: string, challenge: Buffer): Buffer {
  if (challenge.length !== 16) throw new RfbError("Bad VNC challenge.");
  const key = Buffer.alloc(8);
  Buffer.from(password, "latin1").copy(key, 0, 0, 8);
  for (let i = 0; i < 8; i++) {
    let b = key[i]!;
    b = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4);
    b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2);
    b = ((b & 0xaa) >> 1) | ((b & 0x55) << 1);
    key[i] = b;
  }
  const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

async function failureReason(r: ByteReader): Promise<string> {
  const len = (await r.read(4)).readUInt32BE(0);
  if (len > 1024) return "";
  return (await r.read(len)).toString("utf8");
}

/**
 * Hypervisor side: negotiate the protocol version and answer the VNC password challenge.
 * Resolves once the server has accepted the password and waits for ClientInit.
 */
export async function authenticateUpstream(
  r: ByteReader,
  send: (b: Buffer) => void,
  password: string,
): Promise<void> {
  const v = minor(await r.read(12));
  send(Buffer.from(v === 8 ? "RFB 003.008\n" : v === 7 ? "RFB 003.007\n" : "RFB 003.003\n"));
  if (v === 3) {
    const type = (await r.read(4)).readUInt32BE(0);
    if (type === 0) throw new RfbError(`The display refused the connection: ${await failureReason(r)}`);
    if (type !== 2) throw new RfbError(`Unsupported VNC security type ${type}.`);
  } else {
    const count = (await r.read(1))[0]!;
    if (count === 0)
      throw new RfbError(`The display refused the connection: ${await failureReason(r)}`);
    const types = [...(await r.read(count))];
    if (!types.includes(2))
      throw new RfbError(`The display offers no password authentication (${types.join(",")}).`);
    send(Buffer.from([2]));
  }
  send(vncAuthResponse(password, await r.read(16)));
  const result = (await r.read(4)).readUInt32BE(0);
  if (result !== 0) {
    const reason = v === 8 ? await failureReason(r).catch(() => "") : "";
    throw new RfbError(`The display did not accept the session password${reason ? `: ${reason}` : ""}.`);
  }
}

/**
 * Browser side: act as a VNC server that needs no password (the console ticket already
 * authenticated this connection). Resolves once the browser may send ClientInit.
 */
export async function acceptClient(r: ByteReader, send: (b: Buffer) => void): Promise<void> {
  send(Buffer.from("RFB 003.008\n"));
  const v = minor(await r.read(12));
  if (v === 3) {
    send(Buffer.from([0, 0, 0, 1])); // security type None; 3.3 has no SecurityResult for None
    return;
  }
  send(Buffer.from([1, 1])); // one security type: None
  const choice = (await r.read(1))[0];
  if (choice !== 1) throw new RfbError("The viewer chose an unsupported security type.");
  if (v === 8) send(Buffer.from([0, 0, 0, 0])); // SecurityResult OK (3.8 sends it for None too)
}

/**
 * Whether a websocket frame from the viewer, after the handshakes, holds real user input: a key
 * press, mouse movement or click, or pasted text. A viewer also sends messages on its own (noVNC
 * asks for the next screen update after every update it draws), and those must not keep an
 * abandoned session open.
 *
 * noVNC sends one message per frame, but the frame is walked message by message so that a viewer
 * which batches messages is classified correctly too. An unknown message type ends the walk: the
 * rest of the frame cannot be located, so it does not count as input.
 */
export function isRfbUserInput(frame: Buffer): boolean {
  let off = 0;
  while (off < frame.length) {
    const type = frame[off];
    // 4 KeyEvent, 5 PointerEvent, 6 ClientCutText.
    if (type === 4 || type === 5 || type === 6) return true;
    let len: number;
    switch (type) {
      case 0: // SetPixelFormat
        len = 20;
        break;
      case 2: // SetEncodings: u8 type, pad, u16 count, s32 × count
        if (off + 4 > frame.length) return false;
        len = 4 + 4 * frame.readUInt16BE(off + 2);
        break;
      case 3: // FramebufferUpdateRequest
      case 150: // EnableContinuousUpdates
        len = 10;
        break;
      case 248: // ClientFence: u8 type, pad×3, u32 flags, u8 length, payload
        if (off + 9 > frame.length) return false;
        len = 9 + frame.readUInt8(off + 8);
        break;
      case 250: // XVP
        len = 4;
        break;
      case 251: // SetDesktopSize: u8 type, pad, u16 w, u16 h, u8 screens, pad, 16 × screens
        if (off + 8 > frame.length) return false;
        len = 8 + 16 * frame.readUInt8(off + 6);
        break;
      case 255: // QEMU: sub-type 0 is the extended key event (a key press).
        return frame[off + 1] === 0;
      default:
        return false;
    }
    off += len;
  }
  return false;
}
