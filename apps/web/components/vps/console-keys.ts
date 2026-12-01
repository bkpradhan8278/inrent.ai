/**
 * Key handling for the browser console, kept free of React and the DOM so it can be unit tested.
 *
 * Screen (VNC): keys are X11 keysyms plus the physical key's `KeyboardEvent.code`; noVNC sends both,
 * and QEMU uses the code (a scancode) when the client supports its extended key event.
 * Text (serial): keys are the bytes a terminal would send (xterm conventions).
 */

// ── Screen (VNC) ──────────────────────────────────────────────────────────────

export interface VncKey {
  keysym: number;
  code: string;
}

export const VNC_KEYS = {
  ctrl: { keysym: 0xffe3, code: "ControlLeft" },
  alt: { keysym: 0xffe9, code: "AltLeft" },
  shift: { keysym: 0xffe1, code: "ShiftLeft" },
  super: { keysym: 0xffeb, code: "MetaLeft" },
  esc: { keysym: 0xff1b, code: "Escape" },
  tab: { keysym: 0xff09, code: "Tab" },
  enter: { keysym: 0xff0d, code: "Enter" },
  backspace: { keysym: 0xff08, code: "Backspace" },
  del: { keysym: 0xffff, code: "Delete" },
  left: { keysym: 0xff51, code: "ArrowLeft" },
  up: { keysym: 0xff52, code: "ArrowUp" },
  right: { keysym: 0xff53, code: "ArrowRight" },
  down: { keysym: 0xff54, code: "ArrowDown" },
  print: { keysym: 0xff61, code: "PrintScreen" },
} satisfies Record<string, VncKey>;

/** F1 to F12. */
export function functionKey(n: number): VncKey {
  if (!Number.isInteger(n) || n < 1 || n > 12) throw new RangeError(`F${n} is not a function key`);
  return { keysym: 0xffbe + n - 1, code: `F${n}` };
}

/** A lower-case letter key (for Ctrl+C and the like). */
function letter(ch: string): VncKey {
  return { keysym: ch.charCodeAt(0), code: `Key${ch.toUpperCase()}` };
}

export interface KeyCombo {
  id: string;
  label: string;
  /** Pressed in this order and released in reverse: modifiers first. */
  keys: VncKey[];
  hint?: string;
}

const K = VNC_KEYS;

/** The "Send keys" menu: combinations the viewer's own computer would otherwise catch. */
export const SEND_KEY_GROUPS: Array<{ label: string; combos: KeyCombo[] }> = [
  {
    label: "System",
    combos: [
      { id: "ctrl-alt-del", label: "Ctrl+Alt+Del", keys: [K.ctrl, K.alt, K.del], hint: "Windows login; restarts most Linux servers" },
      { id: "alt-tab", label: "Alt+Tab", keys: [K.alt, K.tab] },
      { id: "super", label: "Windows key", keys: [K.super] },
      { id: "print", label: "Print Screen", keys: [K.print] },
    ],
  },
  {
    label: "Terminal",
    combos: [
      { id: "ctrl-c", label: "Ctrl+C", keys: [K.ctrl, letter("c")], hint: "Stop the running command" },
      { id: "ctrl-d", label: "Ctrl+D", keys: [K.ctrl, letter("d")], hint: "End of input; logs out of a shell" },
      { id: "esc", label: "Esc", keys: [K.esc] },
      { id: "tab", label: "Tab", keys: [K.tab] },
    ],
  },
  {
    label: "Linux virtual terminals",
    combos: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `ctrl-alt-f${n}`, label: `Ctrl+Alt+F${n}`, keys: [K.ctrl, K.alt, functionKey(n)] })),
  },
];

export const SEND_KEYS: KeyCombo[] = SEND_KEY_GROUPS.flatMap((g) => g.combos);

export interface VncKeyEvent extends VncKey {
  down: boolean;
}

/** Presses for a combination: every key down in order, then up in reverse order. */
export function comboEvents(keys: VncKey[]): VncKeyEvent[] {
  return [...keys.map((k) => ({ ...k, down: true })), ...[...keys].reverse().map((k) => ({ ...k, down: false }))];
}

const SHIFTED: Record<string, string> = {
  "!": "Digit1", "@": "Digit2", "#": "Digit3", $: "Digit4", "%": "Digit5", "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0",
  _: "Minus", "+": "Equal", "{": "BracketLeft", "}": "BracketRight", "|": "Backslash", ":": "Semicolon", '"': "Quote", "<": "Comma", ">": "Period", "?": "Slash", "~": "Backquote",
};
const PLAIN: Record<string, string> = {
  " ": "Space", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon", "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote",
};

/** A character as the physical key of a US keyboard, with Shift when needed. Null if it cannot be typed. */
export function keysForChar(ch: string): VncKey[] | null {
  if (ch === "\n") return [K.enter];
  if (ch === "\t") return [K.tab];
  if (ch.length !== 1) return null;
  const c = ch.charCodeAt(0);
  if (c < 0x20 || c > 0x7e) return null;
  if (/[a-z]/.test(ch)) return [{ keysym: c, code: `Key${ch.toUpperCase()}` }];
  if (/[A-Z]/.test(ch)) return [K.shift, { keysym: c, code: `Key${ch}` }];
  if (/[0-9]/.test(ch)) return [{ keysym: c, code: `Digit${ch}` }];
  if (SHIFTED[ch]) return [K.shift, { keysym: c, code: SHIFTED[ch] }];
  if (PLAIN[ch]) return [{ keysym: c, code: PLAIN[ch] }];
  return null;
}

/** Most characters "Paste text" types into the screen in one go. */
export const SCREEN_PASTE_LIMIT = 4096;

/**
 * Text as a list of key combinations, one per character (Windows and old Mac line endings become
 * Enter). Characters a US keyboard cannot type (accents, emoji, other scripts) are counted and skipped.
 */
export function planTyping(text: string): { strokes: VncKey[][]; skipped: number } {
  const strokes: VncKey[][] = [];
  let skipped = 0;
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const k = keysForChar(ch);
    if (k) strokes.push(k);
    else skipped++;
  }
  return { strokes, skipped };
}

// ── On-screen key bar (phones and tablets) ────────────────────────────────────

export type BarKey = "esc" | "tab" | "left" | "up" | "down" | "right" | "enter";
export type BarModifier = "ctrl" | "alt";
export interface Modifiers {
  ctrl: boolean;
  alt: boolean;
}

export const BAR_KEYS: Array<{ key: BarKey; label: string; aria: string }> = [
  { key: "esc", label: "Esc", aria: "Escape" },
  { key: "tab", label: "Tab", aria: "Tab" },
  { key: "left", label: "←", aria: "Left arrow" },
  { key: "up", label: "↑", aria: "Up arrow" },
  { key: "down", label: "↓", aria: "Down arrow" },
  { key: "right", label: "→", aria: "Right arrow" },
  { key: "enter", label: "Enter", aria: "Enter" },
];

/** The screen keys a key bar key stands for, with any latched modifiers in front. */
export function barKeyCombo(key: BarKey, mods: Modifiers): VncKey[] {
  return [...(mods.ctrl ? [K.ctrl] : []), ...(mods.alt ? [K.alt] : []), K[key]];
}

// ── Text (serial) ─────────────────────────────────────────────────────────────

const ARROW: Record<"up" | "down" | "right" | "left", string> = { up: "A", down: "B", right: "C", left: "D" };

/**
 * The bytes a terminal sends for a key bar key. Arrows follow the terminal's cursor key mode
 * (`appCursor`, set by programs such as vim) and use xterm's modifier form with Ctrl or Alt.
 */
export function serialKey(key: BarKey, mods: Modifiers, appCursor = false): string {
  if (key in ARROW) {
    const final = ARROW[key as keyof typeof ARROW];
    const m = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
    if (m > 1) return `\x1b[1;${m}${final}`;
    return `${appCursor ? "\x1bO" : "\x1b["}${final}`;
  }
  const base = key === "esc" ? "\x1b" : key === "tab" ? "\t" : "\r";
  return mods.alt ? `\x1b${base}` : base;
}

/** The control character Ctrl+<ch> produces, or null when Ctrl does not change it. */
export function ctrlChar(ch: string): string | null {
  if (ch.length !== 1) return null;
  const c = ch.charCodeAt(0);
  if ((c >= 0x61 && c <= 0x7a) || (c >= 0x40 && c <= 0x5f)) return String.fromCharCode(c & 0x1f); // a-z, @, A-Z, [ \ ] ^ _
  if (ch === " " || ch === "2") return "\x00";
  if (ch === "?" || ch === "8") return "\x7f";
  if (ch >= "3" && ch <= "7") return String.fromCharCode(0x1b + c - 0x33); // Ctrl+3..7 = ESC, FS, GS, RS, US
  return null;
}

/** Typed text with latched key bar modifiers applied (Ctrl to a single character, Alt as an Esc prefix). */
export function applyModifiers(data: string, mods: Modifiers): string {
  let out = data;
  if (mods.ctrl) out = ctrlChar(out) ?? out;
  if (mods.alt) out = `\x1b${out}`;
  return out;
}

/** Most characters one paste sends to the text console. */
export const TEXT_PASTE_LIMIT = 32 * 1024;

const encoder = new TextEncoder();

/**
 * Keystrokes as Proxmox termproxy frames ("0:<byte length>:<data>"), split so that no frame is larger
 * than `maxBytes` (the console gateway drops frames over 64 KiB) and no character is cut in half.
 */
export function keyFrames(data: string, maxBytes = 4096): string[] {
  const frames: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const ch of data) {
    const n = encoder.encode(ch).length;
    if (bytes + n > maxBytes && chunk) {
      frames.push(`0:${bytes}:${chunk}`);
      chunk = "";
      bytes = 0;
    }
    chunk += ch;
    bytes += n;
  }
  if (chunk) frames.push(`0:${bytes}:${chunk}`);
  return frames;
}

// ── Preferences ───────────────────────────────────────────────────────────────

export const FONT_SIZES = { min: 10, max: 24, default: 14 } as const;

/** A stored terminal font size, or the default when missing or out of range. */
export function parseFontSize(raw: string | null | undefined): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n)) return FONT_SIZES.default;
  return Math.min(FONT_SIZES.max, Math.max(FONT_SIZES.min, n));
}

export function stepFontSize(current: number, delta: 1 | -1): number {
  return Math.min(FONT_SIZES.max, Math.max(FONT_SIZES.min, current + delta));
}

export type ScreenScale = "fit" | "actual";
export const parseScale = (raw: string | null | undefined): ScreenScale => (raw === "actual" ? "actual" : "fit");
