"use client";

import { ChevronDown, ClipboardCopy, ClipboardPaste, Command, Keyboard, Loader2, Monitor, Proportions, RefreshCw, TerminalSquare } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import type RFB from "@novnc/novnc";
import { openConsoleAction } from "@/app/dashboard/vps/actions";
import { useReauth, withReauth } from "@/components/security/reauth";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label, Textarea } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";
import { ConsoleModeSwitch } from "./console-mode-switch";
import {
  ConsoleNotice,
  RESTARTING_MESSAGE,
  consoleLayout,
  ConsoleStatus,
  ConsoleTitle,
  FullscreenButton,
  KEY_BAR_VISIBILITY,
  KeyBar,
  PowerMenu,
  ShortcutsHelp,
  ToolButton,
  setConsolePref,
  useConsolePref,
  useFullscreen,
  useRestartWatch,
  poweredOffMessage,
  type ConsoleState,
} from "./console-kit";
import { SCREEN_PASTE_LIMIT, SEND_KEY_GROUPS, VNC_KEYS, barKeyCombo, comboEvents, parseScale, planTyping, type BarKey, type BarModifier, type KeyCombo, type Modifiers, type ScreenScale, type VncKey } from "./console-keys";

const NO_MODS: Modifiers = { ctrl: false, alt: false };
const CTRL_ALT_DEL: KeyCombo = { id: "ctrl-alt-del", label: "Ctrl+Alt+Del", keys: [VNC_KEYS.ctrl, VNC_KEYS.alt, VNC_KEYS.del] };

function press(client: RFB, keys: VncKey[]) {
  for (const e of comboEvents(keys)) client.sendKey(e.keysym, e.code, e.down);
}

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
  const rfb = React.useRef<RFB | null>(null);
  const mods = React.useRef<Modifiers>(NO_MODS);
  // Set once Shut down or Force off is requested from this page: the screen then stays closed.
  const [poweredOff, setPoweredOff] = React.useState(false);
  const live = running && !poweredOff;
  const available = live && !simulated;
  const [state, setState] = React.useState<ConsoleState>(available ? "connecting" : "closed");
  const [message, setMessage] = React.useState<string | null>(running ? null : "Power it on from the server page to use the console.");
  const [attempt, setAttempt] = React.useState(available ? 1 : 0);
  const [typing, setTyping] = React.useState(false);
  const [latched, setLatched] = React.useState<Modifiers>(NO_MODS);
  const [serverClip, setServerClip] = React.useState<string | null>(null);
  const scale: ScreenScale = parseScale(useConsolePref("scale"));
  const scaleRef = React.useRef(scale);
  const { full, lockable, toggle: toggleFull } = useFullscreen();
  const reconnect = () => {
    setState("connecting");
    setMessage(null);
    setAttempt((a) => a + 1);
  };
  const restart = useRestartWatch(() => setAttempt((a) => a + 1));

  /** Latches or releases Ctrl and Alt on the server, as if they were held down on a keyboard. */
  const setMods = React.useCallback((next: Modifiers) => {
    const client = rfb.current;
    const prev = mods.current;
    if (client)
      for (const m of ["ctrl", "alt"] as const)
        if (prev[m] !== next[m]) client.sendKey(VNC_KEYS[m].keysym, VNC_KEYS[m].code, next[m]);
    mods.current = next;
    setLatched(next);
  }, []);

  React.useEffect(() => {
    if (!attempt || !available) return;
    let cancelled = false;
    const target = screen.current;
    // A real key typed while Ctrl or Alt is latched from the key bar uses them once, then lets go.
    const onKeyUp = (e: KeyboardEvent) => {
      if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
      if (mods.current.ctrl || mods.current.alt) setTimeout(() => setMods(NO_MODS), 0);
    };
    target?.addEventListener("keyup", onKeyUp, true);
    void (async () => {
      // noVNC touches the DOM and browser APIs when it loads, so it is only ever imported here.
      const [{ default: RFBClass }, r] = await Promise.all([import("@novnc/novnc"), withReauth(requestReauth, () => openConsoleAction(id, "vnc"))]);
      if (cancelled || !screen.current) return;
      if (!r.ok) {
        if (!r.reauth && restart.retry()) return;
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
      client.scaleViewport = scaleRef.current === "fit";
      client.clipViewport = false;
      client.resizeSession = false;
      client.focusOnClick = true;
      client.background = "#07090c";
      client.qualityLevel = 7;
      client.compressionLevel = 2;
      client.addEventListener("connect", () => {
        if (cancelled) return;
        restart.stop(); // the server is back
        setState("connected");
        setMessage(null);
        client.focus();
      });
      client.addEventListener("disconnect", (e) => {
        if (cancelled) return;
        const c = closed as { code: number; reason: string } | null;
        const clean = (e as CustomEvent<{ clean: boolean }>).detail?.clean;
        // 4003: the gateway refused the session for good (ticket, permission). 4004: the
        // hypervisor could not open the display yet; like a dropped connection, that is tried
        // again while the server restarts.
        const refused = c !== null && c.code === 4003;
        const failed = c !== null && (c.code === 4002 || c.code === 4003 || c.code === 4004);
        rfb.current = null;
        mods.current = NO_MODS;
        setLatched(NO_MODS);
        if (!refused && restart.retry()) {
          setState("connecting");
          setMessage(RESTARTING_MESSAGE);
          return;
        }
        setState(failed ? "error" : "closed");
        setMessage(c?.reason || (clean ? "Disconnected." : "The connection to the screen was lost. Check your connection and reconnect."));
      });
      client.addEventListener("securityfailure", (e) => {
        if (cancelled) return;
        const reason = (e as CustomEvent<{ reason?: string }>).detail?.reason;
        setState("error");
        setMessage(reason ? `The screen refused the session: ${reason}` : "The screen refused the session. Reconnect to try again.");
      });
      // Text the server puts on its clipboard (when its VNC server shares it).
      client.addEventListener("clipboard", (e) => {
        if (cancelled) return;
        const text = (e as CustomEvent<{ text?: string }>).detail?.text;
        if (text) setServerClip(text);
      });
      rfb.current = client;
    })().catch(() => {
      if (cancelled) return;
      setState("error");
      setMessage("Could not start the screen viewer. Reload the page and try again.");
    });
    return () => {
      cancelled = true;
      target?.removeEventListener("keyup", onKeyUp, true);
      rfb.current?.disconnect();
      rfb.current = null;
      mods.current = NO_MODS;
    };
  }, [attempt, available, id, requestReauth, setMods, restart]);

  // Fit to the window, or the server's real resolution with scroll bars.
  React.useEffect(() => {
    scaleRef.current = scale;
    if (rfb.current) rfb.current.scaleViewport = scale === "fit";
  }, [scale]);

  const connected = state === "connected";

  const sendCombo = (c: KeyCombo) => {
    const client = rfb.current;
    if (!client) return;
    setMods(NO_MODS);
    press(client, c.keys);
    client.focus();
  };
  const onBarKey = (k: BarKey) => {
    const client = rfb.current;
    if (!client) return;
    // Latched modifiers are already held down on the server; press the key, then let go of them.
    press(client, barKeyCombo(k, NO_MODS));
    setMods(NO_MODS);
  };
  const onBarModifier = (m: BarModifier) => setMods({ ...mods.current, [m]: !mods.current[m] });
  const copyServerClip = async () => {
    if (!serverClip) return;
    try {
      await navigator.clipboard.writeText(serverClip);
      toast.success("Copied the server's clipboard");
    } catch {
      toast.error("The browser did not allow copying.");
    }
  };
  const typeText = async (text: string, progress: (done: number, total: number) => void, stopped: () => boolean) => {
    setMods(NO_MODS);
    const { strokes } = planTyping(text);
    for (const [i, stroke] of strokes.entries()) {
      const client = rfb.current;
      if (!client || stopped()) return i;
      press(client, stroke);
      if (i % 8 === 7 || i === strokes.length - 1) progress(i + 1, strokes.length);
      await new Promise((r) => setTimeout(r, 12));
    }
    rfb.current?.focus();
    return strokes.length;
  };

  const shortcuts = [
    { keys: "Click", what: "Sends your keyboard and mouse to the screen" },
    { keys: "Ctrl+Alt+Del", what: windows ? "Use the button: opens the Windows login" : "Use the button: your own computer would catch it" },
    { keys: "Send keys", what: "Alt+Tab, Ctrl+Alt+F1–F6, Print Screen and more" },
    { keys: "Paste text", what: "Types text for you, such as a long password" },
  ];

  return (
    <div className={consoleLayout(full)}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <ConsoleTitle id={id} name={name} icon={Monitor} simulated={simulated}>
          <ConsoleModeSwitch id={id} view="screen" textUnavailable={windows ? "Windows servers have no text console: use this screen (with Ctrl+Alt+Del to log in) or Remote Desktop." : undefined} />
          {simulated ? null : <ConsoleStatus state={state} />}
        </ConsoleTitle>
        {simulated ? null : (
          <div className="flex flex-wrap items-center gap-1 sm:gap-2">
            <ToolButton icon={ClipboardPaste} label="Paste text" disabled={!connected} onClick={() => setTyping(true)} title="Type text into the server, for example a password" />
            <Button size="sm" variant="secondary" disabled={!connected} onClick={() => sendCombo(CTRL_ALT_DEL)} className="px-2 sm:px-3" title="Send Ctrl+Alt+Del">
              Ctrl+Alt+Del
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="secondary" disabled={!connected} aria-label="Send keys" title="Send keys" className="px-2 sm:px-3">
                  <Command />
                  <span className="hidden sm:inline">Send keys</span>
                  <ChevronDown className="hidden text-fg-subtle sm:block" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-56" onCloseAutoFocus={(e) => e.preventDefault()}>
                {SEND_KEY_GROUPS.map((g, i) => (
                  <React.Fragment key={g.label}>
                    {i ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel>{g.label}</DropdownMenuLabel>
                    {g.combos.map((c) => (
                      <DropdownMenuItem key={c.id} onSelect={() => sendCombo(c)} title={c.hint}>
                        <span className="font-mono text-[12.5px]">{c.label}</span>
                        {c.hint ? <span className="ml-auto hidden pl-3 text-[11.5px] text-fg-subtle sm:inline">{c.hint}</span> : null}
                      </DropdownMenuItem>
                    ))}
                  </React.Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="secondary" aria-label="Screen size" title={scale === "fit" ? "Screen size: fit to window" : "Screen size: actual size (1:1)"} className="px-2 sm:px-3">
                  <Proportions />
                  <span className="hidden sm:inline">{scale === "fit" ? "Fit" : "1:1"}</span>
                  <ChevronDown className="hidden text-fg-subtle sm:block" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Screen size</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={scale} onValueChange={(v) => setConsolePref("scale", parseScale(v))}>
                  <DropdownMenuRadioItem value="fit">Fit to window</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="actual">Actual size (1:1, scrolls)</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            {serverClip ? <ToolButton icon={ClipboardCopy} label="Copy server text" onClick={() => void copyServerClip()} title="Copy the text the server put on its clipboard" /> : null}
            <PowerMenu
              id={id}
              running={live}
              onDone={(a) => {
                if (a === "reboot") return restart.start();
                restart.stop();
                setPoweredOff(true);
                setState("closed");
                setMessage(poweredOffMessage(a));
              }}
            />
            <ToolButton icon={state === "connecting" && live ? Loader2 : RefreshCw} label="Reconnect" disabled={!live || state === "connecting"} onClick={reconnect} className={cn(state === "connecting" && live && "[&_svg]:animate-spin")} />
            <ShortcutsHelp
              shortcuts={shortcuts}
              notes={
                <>
                  {lockable ? <p>In full screen, keys such as Esc and Alt+Tab go to the server. Hold Esc to leave full screen.</p> : <p>Your own computer keeps keys such as Alt+Tab and Ctrl+Alt+Del: send them from the menu.</p>}
                  <p>Paste text presses keys as a US English keyboard would. If the server uses another keyboard layout, some symbols come out differently.</p>
                </>
              }
            />
            <FullscreenButton full={full} onToggle={toggleFull} />
          </div>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-[#07090c] shadow-[0_20px_60px_-30px_rgba(0,0,0,0.8)]" data-theme="dark">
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
                <Link href={`/dashboard/vps/${id}/console?view=text`}>
                  <TerminalSquare /> Open the text console
                </Link>
              </Button>
            )}
          </div>
        ) : (
          <>
            <div className="relative min-h-0 flex-1">
              <div ref={screen} className={cn("h-full w-full", !connected && "opacity-40")} />
            </div>
            {/* Letters and words go through "Paste text" (the first toolbar button): noVNC opens no phone keyboard. */}
            <KeyBar className={cn(KEY_BAR_VISIBILITY, "border-t border-border bg-[#0b0e12] px-2 pt-2 pb-1.5")} mods={latched} onModifier={onBarModifier} onKey={onBarKey} disabled={!connected} />
            <ConsoleNotice state={state} message={message} running={live} onReconnect={reconnect} serverHref={`/dashboard/vps/${id}`} />
          </>
        )}
      </div>

      <p className={cn("mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle", simulated && "invisible")}>
        <span>Click the screen to type into it. Use “Paste text” to enter a long password.</span>
        {windows ? <span>Windows has no text console. Log in with Ctrl+Alt+Del, then type the Administrator password.</span> : <span className="hidden sm:inline">Copy and paste work better in the text console.</span>}
        <span>Closes after 30 minutes without input.</span>
      </p>

      <PasteTextDialog open={typing} onOpenChange={setTyping} onType={typeText} />
    </div>
  );
}

// ── Paste text: typed as key presses ──────────────────────────────────────────

function PasteTextDialog({
  open,
  onOpenChange,
  onType,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onType: (text: string, progress: (done: number, total: number) => void, stopped: () => boolean) => Promise<number>;
}) {
  const [text, setText] = React.useState("");
  const [enter, setEnter] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const stop = React.useRef(false);
  const busy = progress !== null;
  const { strokes, skipped } = React.useMemo(() => planTyping(text), [text]);
  const tooLong = text.length > SCREEN_PASTE_LIMIT;
  // Only characters the server's keyboard cannot type (Enter afterwards does not count as text).
  const nothingTypeable = !!text && strokes.length === 0;
  const close = (o: boolean) => {
    if (!o) stop.current = true;
    onOpenChange(o);
    if (!o) {
      setText("");
      setProgress(null);
    }
  };
  const fromClipboard = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) setText(t);
    } catch {
      toast.error("The browser did not allow reading the clipboard. Paste into the box with Ctrl+V instead.");
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Paste text into the server</DialogTitle>
          <DialogDescription>INRENT presses the keys for you, one character at a time. Useful for a password at a login prompt, or a short command.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text || tooLong || nothingTypeable || busy) return;
            stop.current = false;
            setProgress({ done: 0, total: 1 });
            await onType(enter ? `${text}\n` : text, (done, total) => setProgress({ done, total }), () => stop.current);
            close(false);
          }}
        >
          <div className="grid gap-1.5">
            <div className="flex items-end justify-between gap-2">
              <Label htmlFor="vnc-type-text">Text</Label>
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[12px]" disabled={busy} onClick={() => void fromClipboard()}>
                <ClipboardPaste /> From clipboard
              </Button>
            </div>
            <Textarea
              id="vnc-type-text"
              rows={4}
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className="font-mono text-[13px]"
              disabled={busy}
              autoFocus
              aria-describedby="vnc-type-text-help"
            />
            <div id="vnc-type-text-help" className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-[12px]">
              <span className={tooLong ? "text-danger" : "text-fg-subtle"}>
                {text.length.toLocaleString("en-IN")} / {SCREEN_PASTE_LIMIT.toLocaleString("en-IN")} characters
              </span>
              {nothingTypeable ? (
                <span className="text-danger">None of these characters can be typed on the server&apos;s keyboard.</span>
              ) : skipped ? (
                <span className="text-amber">
                  {skipped} character{skipped === 1 ? "" : "s"} cannot be typed and will be skipped
                </span>
              ) : null}
            </div>
          </div>
          <p className="rounded-md border border-amber/30 bg-amber/10 px-3 py-2 text-[12.5px] text-fg-muted">
            Keys are pressed as on a US English keyboard: letters, digits, symbols, spaces, tabs and new lines. If the server uses another keyboard layout, symbols such as @, &quot; and # may come out differently.
          </p>
          <label className="flex items-center gap-2 text-[13px] text-fg-muted">
            <input type="checkbox" className="accent-[var(--color-accent)]" checked={enter} disabled={busy} onChange={(e) => setEnter(e.target.checked)} />
            Press Enter afterwards
          </label>
          {progress ? (
            <div className="grid gap-1.5" role="status">
              <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} />
              </div>
              <span className="text-[12px] text-fg-subtle">
                Typing… {progress.done.toLocaleString("en-IN")} of {progress.total.toLocaleString("en-IN")}
              </span>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => (busy ? (stop.current = true) : close(false))}>
              {busy ? "Stop" : "Cancel"}
            </Button>
            <Button type="submit" disabled={!text || tooLong || nothingTypeable || busy}>
              {busy ? <Loader2 className="animate-spin" /> : <Keyboard />} Type it
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
