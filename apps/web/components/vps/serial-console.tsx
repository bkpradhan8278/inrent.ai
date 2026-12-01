"use client";

import "@xterm/xterm/css/xterm.css";
import { AArrowDown, AArrowUp, Check, ClipboardPaste, Copy, KeyRound, Loader2, RefreshCw, TerminalSquare } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { openConsoleAction } from "@/app/dashboard/vps/actions";
import { useReauth, withReauth } from "@/components/security/reauth";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label, Textarea } from "@/components/ui/input";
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
  type PowerChoice,
  type ConsoleState,
} from "./console-kit";
import { FONT_SIZES, TEXT_PASTE_LIMIT, applyModifiers, keyFrames, parseFontSize, serialKey, stepFontSize, type BarKey, type BarModifier, type Modifiers } from "./console-keys";

// Terminal colours follow the INRENT dark palette (mint accent, iris, amber).
const THEME = {
  background: "#07090c",
  foreground: "#d7dde4",
  cursor: "#5cebc0",
  cursorAccent: "#07090c",
  selectionBackground: "#5cebc055",
  black: "#0b0e12",
  red: "#ff6b7a",
  green: "#5cebc0",
  yellow: "#f5b94a",
  blue: "#7c8cff",
  magenta: "#c08cff",
  cyan: "#56d4e8",
  white: "#d7dde4",
  brightBlack: "#5b6672",
  brightRed: "#ff8a96",
  brightGreen: "#86f2d3",
  brightYellow: "#ffd27a",
  brightBlue: "#a0acff",
  brightMagenta: "#d4adff",
  brightCyan: "#8ae4f2",
  brightWhite: "#ffffff",
};

const NO_MODS: Modifiers = { ctrl: false, alt: false };

/**
 * Sends keystrokes to the console gateway as termproxy frames of at most 1 KiB, a frame every 10 ms
 * while a long paste drains, so a paste never exceeds the gateway's frame limit or floods the line.
 */
function createSender() {
  let ws: WebSocket | null = null;
  let queue: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => ws !== null && ws.readyState === WebSocket.OPEN;
  const drain = () => {
    timer = undefined;
    const frame = queue.shift();
    if (!frame || !open()) {
      queue = [];
      return;
    }
    ws!.send(frame);
    if (queue.length) timer = setTimeout(drain, 10);
  };
  const reset = () => {
    clearTimeout(timer);
    timer = undefined;
    queue = [];
  };
  return {
    /** The socket keystrokes go to (a new one on every reconnect). */
    attach(socket: WebSocket) {
      reset();
      ws = socket;
    },
    /** Keystrokes, in order, split into frames. */
    send(data: string) {
      if (!data || !open()) return;
      queue.push(...keyFrames(data, 1024));
      if (timer === undefined) drain();
    },
    /** A control message (resize, keep-alive), sent straight away. */
    control(msg: string) {
      if (open()) ws!.send(msg);
    },
    reset,
    close() {
      reset();
      ws?.close();
      ws = null;
    },
  };
}

/** The text on the terminal's screen right now (what "Copy" takes when nothing is selected). */
function visibleText(t: Terminal): string {
  const b = t.buffer.active;
  const lines: string[] = [];
  for (let y = b.viewportY; y < b.viewportY + t.rows; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
  return lines.join("\n").replace(/\s+$/, "");
}

/**
 * Copies text: the Clipboard API first, then (where the browser blocks or lacks it) the older
 * copy command on a hidden text box. False when neither worked.
 */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked (permission, no user gesture, insecure page): try the copy command below.
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.setAttribute("aria-hidden", "true");
  area.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
  document.body.appendChild(area);
  try {
    area.select();
    // Deprecated, but still the only copy that works where the Clipboard API is blocked.
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    previous?.focus();
  }
}

export function SerialConsole({ id, name, ipv4, running, simulated }: { id: string; name: string; ipv4: string | null; running: boolean; simulated: boolean }) {
  // Opening a console needs a recent password or authenticator check (the action asks; this confirms).
  const requestReauth = useReauth();
  const host = React.useRef<HTMLDivElement>(null);
  const term = React.useRef<Terminal | null>(null);
  const fit = React.useRef<FitAddon | null>(null);
  const mods = React.useRef<Modifiers>(NO_MODS);
  const [sender] = React.useState(createSender);
  // Set once Shut down or Force off is requested from this page: the console then stays closed.
  const [poweredOff, setPoweredOff] = React.useState(false);
  const live = running && !poweredOff;
  const [state, setState] = React.useState<ConsoleState>(running ? "connecting" : "closed");
  const [message, setMessage] = React.useState<string | null>(running ? null : "Power it on from the server page to use the console.");
  const [attempt, setAttempt] = React.useState(0);
  const [latched, setLatched] = React.useState<Modifiers>(NO_MODS);
  const [size, setSize] = React.useState<{ cols: number; rows: number } | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [pasteOpen, setPasteOpen] = React.useState(false);
  // Text the browser would not copy, shown in a box to copy by hand.
  const [copyText, setCopyText] = React.useState<string | null>(null);
  const [ready, setReady] = React.useState(false);
  const fontPref = useConsolePref("fontSize");
  const fontSize = parseFontSize(fontPref);
  const refit = React.useCallback(() => {
    try {
      fit.current?.fit();
    } catch {
      // The terminal is hidden or being disposed.
    }
  }, []);
  const { full, lockable, toggle: toggleFull } = useFullscreen();

  const setMods = React.useCallback((m: Modifiers) => {
    mods.current = m;
    setLatched(m);
  }, []);

  const flashCopied = React.useCallback(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, []);

  const pasteText = React.useCallback((text: string) => {
    const t = term.current;
    if (!t || !text) return;
    if (text.length > TEXT_PASTE_LIMIT) {
      toast.error(`That is ${text.length.toLocaleString("en-IN")} characters; one paste can be up to ${TEXT_PASTE_LIMIT.toLocaleString("en-IN")}. Copy large files with scp or SFTP instead.`);
      return;
    }
    // xterm adds bracketed paste markers when the program asked for them (shells, vim), so a
    // pasted block is not run line by line.
    t.paste(text);
    t.focus();
  }, []);

  const pasteFromClipboard = React.useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) pasteText(text);
      else term.current?.focus();
    } catch {
      // No clipboard access (blocked, or the browser does not allow reading it): paste by hand.
      setPasteOpen(true);
    }
  }, [pasteText]);

  const copy = React.useCallback(async () => {
    const t = term.current;
    if (!t) return;
    const text = t.hasSelection() ? t.getSelection() : visibleText(t);
    if (!text) return t.focus();
    if (await writeClipboard(text)) {
      flashCopied();
      t.focus();
    } else setCopyText(text);
  }, [flashCopied]);

  // The terminal's key handler calls the latest copy and paste handlers without being recreated.
  const showCopyFallback = React.useCallback((text: string) => setCopyText(text), []);
  const handlers = React.useRef({ flashCopied, pasteFromClipboard, showCopyFallback });
  React.useEffect(() => {
    handlers.current = { flashCopied, pasteFromClipboard, showCopyFallback };
  });

  // Create the terminal once.
  React.useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    let frameId = 0;
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !host.current) return;
      let initialSize: number = FONT_SIZES.default;
      try {
        initialSize = parseFontSize(localStorage.getItem("inrent.console.fontSize"));
      } catch {
        // Storage blocked: default size.
      }
      const t = new Terminal({
        theme: THEME,
        fontFamily: "var(--font-mono), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: initialSize,
        lineHeight: 1.2,
        cursorBlink: true,
        scrollback: 5000,
        allowProposedApi: false,
        convertEol: false,
        rightClickSelectsWord: true,
      });
      const f = new FitAddon();
      t.loadAddon(f);
      t.open(host.current);
      term.current = t;
      fit.current = f;
      refit();
      setSize({ cols: t.cols, rows: t.rows });
      t.onData((d) => {
        const m = mods.current;
        if (m.ctrl || m.alt) {
          d = applyModifiers(d, m);
          setMods(NO_MODS);
        }
        sender.send(d);
      });
      t.onResize(({ cols, rows }) => {
        setSize({ cols, rows });
        sender.control(`1:${cols}:${rows}:`);
      });
      // Copy on select, like most terminals.
      t.onSelectionChange(() => {
        if (t.hasSelection()) void writeClipboard(t.getSelection());
      });
      // Ctrl+Shift+C and Ctrl+Shift+V copy and paste; plain Ctrl+C still reaches the server.
      t.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return true;
        if (e.code === "KeyC") {
          e.preventDefault();
          if (t.hasSelection()) {
            const text = t.getSelection();
            void writeClipboard(text).then((ok) => (ok ? handlers.current.flashCopied() : handlers.current.showCopyFallback(text)));
          }
          return false;
        }
        if (e.code === "KeyV") {
          e.preventDefault();
          void handlers.current.pasteFromClipboard();
          return false;
        }
        return true;
      });
      // Refit whenever the frame changes size (window, full screen, key bar, font).
      observer = new ResizeObserver(() => {
        cancelAnimationFrame(frameId);
        frameId = requestAnimationFrame(refit);
      });
      observer.observe(host.current);
      t.focus();
      setReady(true);
      setAttempt((a) => a + 1); // connect once the terminal exists
    })();
    return () => {
      disposed = true;
      observer?.disconnect();
      cancelAnimationFrame(frameId);
      sender.close();
      term.current?.dispose();
      term.current = null;
    };
  }, [sender, refit, setMods]);

  // Font size changes (from this page or another tab).
  React.useEffect(() => {
    const t = term.current;
    if (!t || t.options.fontSize === fontSize) return;
    t.options.fontSize = fontSize;
    refit();
  }, [fontSize, refit]);

  const restart = useRestartWatch(() => setAttempt((a) => a + 1));

  // (Re)connect.
  React.useEffect(() => {
    if (!attempt || !live || !term.current) return;
    let cancelled = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    let settled: ReturnType<typeof setTimeout> | undefined;
    const t = term.current;
    setState("connecting");
    setMessage(restart.active() ? RESTARTING_MESSAGE : null);
    void (async () => {
      const r = await withReauth(requestReauth, () => openConsoleAction(id));
      if (cancelled) return;
      if (!r.ok) {
        if (!r.reauth && restart.retry()) return;
        setState("error");
        setMessage(r.error);
        return;
      }
      const ws = new WebSocket(r.data.url, ["binary"]);
      ws.binaryType = "arraybuffer";
      sender.attach(ws);
      ws.onopen = () => {
        setState("connected");
        refit();
        ws.send(`1:${t.cols}:${t.rows}:`);
        ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("2"), 30_000);
        // The server is back once a session stays open for a moment. (While the VM is still
        // starting, the gateway's notice or "VM not running" arrives just before the close, so the
        // first message does not prove it.)
        settled = setTimeout(() => restart.stop(), 3000);
        t.focus();
      };
      let woke = false;
      ws.onmessage = (e) => {
        t.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
        // A serial console shows nothing until it gets input, and Proxmox ignores input sent before
        // it has attached to the port. Once it speaks, press Enter once so the login prompt appears.
        if (!woke) {
          woke = true;
          setTimeout(() => ws.readyState === WebSocket.OPEN && sender.send("\r"), 400);
        }
      };
      ws.onclose = (e) => {
        clearInterval(ping);
        clearTimeout(settled);
        sender.reset();
        if (cancelled) return;
        // 4003: refused for good (ticket, permission). Anything else, including 4002 and 4004 (the
        // hypervisor could not open it yet), tries again while the server restarts.
        if (e.code !== 4003 && restart.retry()) {
          setState("connecting");
          setMessage(RESTARTING_MESSAGE);
          return;
        }
        setState(e.code === 4003 || e.code === 4002 || e.code === 4004 ? "error" : "closed");
        setMessage(e.reason || "The connection to the console was lost. Check your connection and reconnect.");
      };
      ws.onerror = () => {
        // A close follows; while the server restarts, that close schedules the next attempt.
        if (!cancelled && !restart.active()) {
          setState("error");
          setMessage("Could not reach the console service. Check your connection and try again.");
        }
      };
    })();
    return () => {
      cancelled = true;
      clearInterval(ping);
      clearTimeout(settled);
      sender.close();
    };
  }, [attempt, id, live, requestReauth, refit, sender, restart]);

  const reconnect = () => setAttempt((a) => a + 1);
  const poweredDown = (a: PowerChoice) => {
    restart.stop();
    setPoweredOff(true);
    setState("closed");
    setMessage(poweredOffMessage(a));
  };
  const connected = state === "connected";
  const changeFont = (delta: 1 | -1) => setConsolePref("fontSize", String(stepFontSize(fontSize, delta)));

  const onBarKey = (k: BarKey) => {
    const t = term.current;
    sender.send(serialKey(k, mods.current, t?.modes.applicationCursorKeysMode ?? false));
    setMods(NO_MODS);
  };
  const onBarModifier = (m: BarModifier) => {
    setMods({ ...mods.current, [m]: !mods.current[m] });
    term.current?.focus();
  };

  const shortcuts = [
    { keys: "Select", what: "Copies the selected text" },
    { keys: "Ctrl+Shift+C", what: "Copy the selection" },
    { keys: "Ctrl+Shift+V", what: "Paste (as one block where the program supports it)" },
    { keys: "Ctrl+C", what: "Goes to the server: stops the running command" },
    { keys: "Right-click", what: "Selects a word" },
    { keys: "Enter", what: "Wakes a blank screen (shows the login prompt)" },
  ];

  return (
    <div className={consoleLayout(full)}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <ConsoleTitle id={id} name={name} icon={TerminalSquare} simulated={simulated}>
          <ConsoleModeSwitch id={id} view="text" />
          <ConsoleStatus state={state} />
        </ConsoleTitle>
        <div className="flex flex-wrap items-center gap-1 sm:gap-2">
          <ToolButton icon={copied ? Check : Copy} label={copied ? "Copied" : "Copy"} disabled={!ready} onClick={() => void copy()} title="Copy the selected text, or the whole screen when nothing is selected" />
          <ToolButton icon={ClipboardPaste} label="Paste" disabled={!connected} onClick={() => void pasteFromClipboard()} title="Paste from the clipboard (Ctrl+Shift+V)" />
          <div className="inline-flex items-center rounded-md border border-border-strong bg-surface-2" role="group" aria-label="Text size">
            <Button size="icon-sm" variant="ghost" className="rounded-r-none" disabled={fontSize <= FONT_SIZES.min} onClick={() => changeFont(-1)} aria-label="Smaller text" title="Smaller text">
              <AArrowDown />
            </Button>
            <span className="min-w-7 text-center font-mono text-[11.5px] text-fg-subtle" aria-live="polite" title="Text size">
              {fontSize}
            </span>
            <Button size="icon-sm" variant="ghost" className="rounded-l-none" disabled={fontSize >= FONT_SIZES.max} onClick={() => changeFont(1)} aria-label="Larger text" title="Larger text">
              <AArrowUp />
            </Button>
          </div>
          <PowerMenu id={id} running={live} onDone={(a) => (a === "reboot" ? restart.start() : poweredDown(a))} />
          <ToolButton icon={state === "connecting" && live ? Loader2 : RefreshCw} label="Reconnect" disabled={!live || state === "connecting"} onClick={reconnect} className={cn(state === "connecting" && live && "[&_svg]:animate-spin")} />
          <ShortcutsHelp
            shortcuts={shortcuts}
            notes={
              <>
                {lockable ? <p>In full screen, keys such as Esc go to the server. Hold Esc to leave full screen.</p> : null}
                {size ? (
                  <p>
                    This window fits {size.cols} × {size.rows} characters. A serial line does not tell the server its size, so full-screen programs may draw at 80 × 24. To match, run{" "}
                    <code className="font-mono text-fg-muted">
                      stty cols {size.cols} rows {size.rows}
                    </code>
                    .
                  </p>
                ) : null}
              </>
            }
          />
          <FullscreenButton full={full} onToggle={toggleFull} />
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-[#07090c] shadow-[0_20px_60px_-30px_rgba(0,0,0,0.8)]" data-theme="dark">
        <div className="relative min-h-0 flex-1 p-2">
          <div ref={host} className="h-full w-full" />
        </div>
        <KeyBar className={cn(KEY_BAR_VISIBILITY, "border-t border-border bg-[#0b0e12] px-2 pt-2 pb-1.5")} mods={latched} onModifier={onBarModifier} onKey={onBarKey} disabled={!connected} />
        <ConsoleNotice state={state} message={message} running={live} onReconnect={reconnect} serverHref={`/dashboard/vps/${id}`} />
      </div>

      <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle">
        <span>
          <KeyRound className="mr-1.5 inline size-3.5 align-[-2px]" />
          Log in as <code className="font-mono text-fg-muted">root</code> with the server&apos;s root password (lost it? reset it on the server page).
        </span>
        <span>Press Enter if the screen is blank.</span>
        {ipv4 ? (
          <span className="hidden sm:inline">
            Prefer SSH? <code className="font-mono text-fg-muted">ssh root@{ipv4}</code>
          </span>
        ) : null}
        <span>Closes after 30 minutes without typing.</span>
      </p>

      <PasteDialog open={pasteOpen} onOpenChange={setPasteOpen} limit={TEXT_PASTE_LIMIT} onPaste={pasteText} />
      <CopyDialog
        text={copyText}
        onClose={() => {
          setCopyText(null);
          term.current?.focus();
        }}
      />
    </div>
  );
}

/** Paste by hand, for browsers that do not let the page read the clipboard. */
function PasteDialog({ open, onOpenChange, limit, onPaste }: { open: boolean; onOpenChange: (o: boolean) => void; limit: number; onPaste: (text: string) => void }) {
  const [text, setText] = React.useState("");
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) setText("");
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Paste into the console</DialogTitle>
          <DialogDescription>This browser did not let the page read the clipboard. Paste the text here (Ctrl+V, or long-press on a phone) and send it.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text || text.length > limit) return;
            onPaste(text);
            close(false);
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="serial-paste">Text</Label>
            <Textarea id="serial-paste" rows={6} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono text-[13px]" autoFocus aria-describedby="serial-paste-count" />
            <p id="serial-paste-count" className={cn("text-[12px]", text.length > limit ? "text-danger" : "text-fg-subtle")}>
              {text.length.toLocaleString("en-IN")} / {limit.toLocaleString("en-IN")} characters
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!text || text.length > limit}>
              <ClipboardPaste /> Paste
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Copy by hand, for browsers that do not let the page write to the clipboard. */
function CopyDialog({ text, onClose }: { text: string | null; onClose: () => void }) {
  return (
    <Dialog open={text !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Copy from the console</DialogTitle>
          <DialogDescription>The browser did not allow copying. Copy the text from the box below; it is already selected.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="serial-copy">Text</Label>
          <Textarea id="serial-copy" rows={8} value={text ?? ""} readOnly spellCheck={false} className="font-mono text-[13px]" autoFocus onFocus={(e) => e.currentTarget.select()} />
        </div>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
