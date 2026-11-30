"use client";

import { ArrowLeft, Expand, FlaskConical, Keyboard, Loader2, Minimize, Monitor, RefreshCw, TerminalSquare } from "lucide-react";
import * as React from "react";
import type RFB from "@novnc/novnc";
import { openConsoleAction } from "@/app/dashboard/vps/actions";
import { useReauth, withReauth } from "@/components/security/reauth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";
import { ConsoleModeSwitch } from "./console-mode-switch";

type State = "connecting" | "connected" | "closed" | "error";

/**
 * Graphical console: the server's screen, keyboard and mouse, drawn by noVNC.
 *
 * The page holds only a 60-second single-use ticket. The INRENT console gateway checks it, answers
 * the hypervisor's VNC password itself and then relays the VNC stream, so no VNC password is ever
 * sent to the browser (the gateway offers this page a session without a password).
 */
export function VncConsole({ id, name, running, simulated, windows = false }: { id: string; name: string; running: boolean; simulated: boolean; windows?: boolean }) {
  // Opening a console needs a recent password or authenticator check (the action asks; this confirms).
  const requestReauth = useReauth();
  const screen = React.useRef<HTMLDivElement>(null);
  const frame = React.useRef<HTMLDivElement>(null);
  const rfb = React.useRef<RFB | null>(null);
  const available = running && !simulated;
  const [state, setState] = React.useState<State>(available ? "connecting" : "closed");
  const [message, setMessage] = React.useState<string | null>(running ? null : "The server is not running. Power it on to use the console.");
  const [full, setFull] = React.useState(false);
  const [attempt, setAttempt] = React.useState(available ? 1 : 0);
  const [typing, setTyping] = React.useState(false);
  const reconnect = () => {
    setState("connecting");
    setMessage(null);
    setAttempt((a) => a + 1);
  };

  React.useEffect(() => {
    if (!attempt || !available) return;
    let cancelled = false;
    void (async () => {
      // noVNC touches the DOM and browser APIs when it loads, so it is only ever imported here.
      const [{ default: RFBClass }, r] = await Promise.all([import("@novnc/novnc"), withReauth(requestReauth, () => openConsoleAction(id, "vnc"))]);
      if (cancelled || !screen.current) return;
      if (!r.ok) {
        setState("error");
        setMessage(r.error);
        return;
      }
      const ws = new WebSocket(r.data.url, ["binary"]);
      ws.binaryType = "arraybuffer";
      // Registered before noVNC's own handlers so the gateway's reason is known when noVNC reports.
      let closed: { code: number; reason: string } | null = null;
      ws.addEventListener("close", (e) => (closed = { code: e.code, reason: e.reason }));
      const client = new RFBClass(screen.current, ws, { shared: true });
      client.scaleViewport = true;
      client.resizeSession = false;
      client.focusOnClick = true;
      client.background = "#07090c";
      client.qualityLevel = 7;
      client.compressionLevel = 2;
      client.addEventListener("connect", () => {
        if (cancelled) return;
        setState("connected");
        client.focus();
      });
      client.addEventListener("disconnect", (e) => {
        if (cancelled) return;
        const c = closed as { code: number; reason: string } | null;
        const clean = (e as CustomEvent<{ clean: boolean }>).detail?.clean;
        setState(c && (c.code === 4002 || c.code === 4003) ? "error" : "closed");
        setMessage(c?.reason || (clean ? "Disconnected." : "The connection to the screen was lost. Check your connection and reconnect."));
        rfb.current = null;
      });
      client.addEventListener("securityfailure", (e) => {
        if (cancelled) return;
        const reason = (e as CustomEvent<{ reason?: string }>).detail?.reason;
        setState("error");
        setMessage(reason ? `The screen refused the session: ${reason}` : "The screen refused the session. Reconnect to try again.");
      });
      rfb.current = client;
    })().catch(() => {
      if (cancelled) return;
      setState("error");
      setMessage("Could not start the screen viewer. Reload the page and try again.");
    });
    return () => {
      cancelled = true;
      rfb.current?.disconnect();
      rfb.current = null;
    };
  }, [attempt, available, id, requestReauth]);

  React.useEffect(() => {
    const onChange = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFull = () => (document.fullscreenElement ? void document.exitFullscreen() : void frame.current?.requestFullscreen());
  const connected = state === "connected";

  return (
    <div className="flex h-[calc(100dvh-8.5rem)] min-h-[420px] flex-col">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Link href={`/dashboard/vps/${id}`} className="inline-flex items-center gap-1.5 text-[13px] text-fg-subtle hover:text-fg">
            <ArrowLeft className="size-3.5" /> {name}
          </Link>
          <span className="text-fg-subtle">/</span>
          <h1 className="inline-flex items-center gap-2 text-[15px] font-semibold text-fg">
            <Monitor className="size-4 text-accent" /> Console
          </h1>
          <ConsoleModeSwitch id={id} view="screen" textUnavailable={windows ? "Windows servers have no text console: use this screen (with Ctrl+Alt+Del to log in) or Remote Desktop." : undefined} />
          {simulated ? (
            <Badge variant="outline">
              <FlaskConical /> Simulated
            </Badge>
          ) : (
            <Badge variant={connected ? "success" : state === "connecting" ? "amber" : state === "error" ? "danger" : "neutral"}>
              {state === "connecting" ? <Loader2 className="animate-spin" /> : <span className={cn("size-1.5 rounded-full", connected ? "bg-success" : state === "error" ? "bg-danger" : "bg-fg-subtle")} />}
              {connected ? "Connected" : state === "connecting" ? "Connecting…" : state === "error" ? "Error" : "Disconnected"}
            </Badge>
          )}
        </div>
        {simulated ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" disabled={!connected} onClick={() => setTyping(true)} title="Type text into the server, for example a password">
              <Keyboard /> Type text
            </Button>
            <Button size="sm" variant="secondary" disabled={!connected} onClick={() => rfb.current?.sendCtrlAltDel()}>
              Ctrl+Alt+Del
            </Button>
            <Button size="sm" variant="secondary" disabled={!running || state === "connecting"} onClick={reconnect}>
              <RefreshCw /> Reconnect
            </Button>
            <Button size="sm" variant="ghost" onClick={toggleFull} aria-label={full ? "Exit full screen" : "Full screen"}>
              {full ? <Minimize /> : <Expand />}
            </Button>
          </div>
        )}
      </div>

      <div ref={frame} className="relative flex-1 overflow-hidden rounded-xl border border-border bg-[#07090c] shadow-[0_20px_60px_-30px_rgba(0,0,0,0.8)]" data-theme="dark">
        {simulated ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <span className="inline-flex size-11 items-center justify-center rounded-full border border-border bg-surface-2 text-fg-subtle">
              <Monitor className="size-5" />
            </span>
            <p className="text-[15px] font-medium text-fg">The screen is not available for simulated servers</p>
            <p className="max-w-md text-[13px] text-fg-muted">
              {windows
                ? "This server runs on a simulator node, so there is no real machine with a display to show. A real Windows server shows its screen here (Windows has no text console)."
                : "This server runs on a simulator node, so there is no real machine with a display to show. The text console works and lets you try the login flow."}
            </p>
            {windows ? null : (
              <Button asChild size="sm" variant="secondary">
                <Link href={`/dashboard/vps/${id}/console`}>
                  <TerminalSquare /> Open the text console
                </Link>
              </Button>
            )}
          </div>
        ) : (
          <div ref={screen} className="h-full w-full" />
        )}
        {!simulated && message && !connected ? (
          <div className="absolute inset-x-0 bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface/95 px-4 py-3 text-[13px] text-fg-muted backdrop-blur">
            <span>{message}</span>
            {running ? (
              <Button size="sm" onClick={reconnect}>
                <RefreshCw /> Reconnect
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <p className={cn("mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle", simulated && "invisible")}>
        <span>Click the screen to type into it. Use “Type text” to enter a long password.</span>
        {windows ? <span>Windows has no text console. Log in with Ctrl+Alt+Del, then type the Administrator password.</span> : <span>Copy and paste work better in the text console.</span>}
        <span>Closes after 30 minutes without input.</span>
      </p>

      <TypeTextDialog open={typing} onOpenChange={setTyping} onType={(text) => typeInto(rfb.current, text)} />
    </div>
  );
}

// ── Typing text as key presses ───────────────────────────────────────────────

const SHIFTED: Record<string, string> = {
  "!": "Digit1", "@": "Digit2", "#": "Digit3", $: "Digit4", "%": "Digit5", "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0",
  _: "Minus", "+": "Equal", "{": "BracketLeft", "}": "BracketRight", "|": "Backslash", ":": "Semicolon", '"': "Quote", "<": "Comma", ">": "Period", "?": "Slash", "~": "Backquote",
};
const PLAIN: Record<string, string> = {
  " ": "Space", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon", "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote",
};
const SHIFT = { keysym: 0xffe1, code: "ShiftLeft" };

/** A character as the physical key (US layout) and whether Shift is held. Null if it cannot be typed. */
function keyFor(ch: string): { keysym: number; code: string; shift: boolean } | null {
  if (ch === "\n") return { keysym: 0xff0d, code: "Enter", shift: false };
  if (ch === "\t") return { keysym: 0xff09, code: "Tab", shift: false };
  const c = ch.charCodeAt(0);
  if (ch.length !== 1 || c < 0x20 || c > 0x7e) return null;
  if (/[a-z]/.test(ch)) return { keysym: c, code: `Key${ch.toUpperCase()}`, shift: false };
  if (/[A-Z]/.test(ch)) return { keysym: c, code: `Key${ch}`, shift: true };
  if (/[0-9]/.test(ch)) return { keysym: c, code: `Digit${ch}`, shift: false };
  if (SHIFTED[ch]) return { keysym: c, code: SHIFTED[ch], shift: true };
  if (PLAIN[ch]) return { keysym: c, code: PLAIN[ch], shift: false };
  return null;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Types text one key at a time, as a US keyboard would. Returns how many characters were skipped. */
async function typeInto(client: RFB | null, text: string): Promise<number> {
  if (!client) return text.length;
  let skipped = 0;
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const k = keyFor(ch);
    if (!k) {
      skipped++;
      continue;
    }
    if (k.shift) client.sendKey(SHIFT.keysym, SHIFT.code, true);
    client.sendKey(k.keysym, k.code, true);
    client.sendKey(k.keysym, k.code, false);
    if (k.shift) client.sendKey(SHIFT.keysym, SHIFT.code, false);
    await pause(12);
  }
  client.focus();
  return skipped;
}

function TypeTextDialog({ open, onOpenChange, onType }: { open: boolean; onOpenChange: (o: boolean) => void; onType: (text: string) => Promise<number> }) {
  const [text, setText] = React.useState("");
  const [enter, setEnter] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setText("");
      setNote(null);
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Type text into the server</DialogTitle>
          <DialogDescription>
            INRENT presses the keys for you, as on a US keyboard. Useful for a password at the login prompt. Letters, digits, symbols, spaces and new lines only.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text) return;
            setBusy(true);
            const skipped = await onType(enter ? `${text}\n` : text);
            setBusy(false);
            if (skipped) setNote(`${skipped} character${skipped === 1 ? "" : "s"} could not be typed and ${skipped === 1 ? "was" : "were"} skipped.`);
            else close(false);
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="vnc-type-text">Text</Label>
            <Input id="vnc-type-text" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" autoFocus />
          </div>
          <label className="flex items-center gap-2 text-[13px] text-fg-muted">
            <input type="checkbox" className="accent-[var(--color-accent)]" checked={enter} onChange={(e) => setEnter(e.target.checked)} />
            Press Enter afterwards
          </label>
          {note ? <p className="text-[12.5px] text-amber">{note}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!text || busy}>
              {busy ? <Loader2 className="animate-spin" /> : <Keyboard />} Type it
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
