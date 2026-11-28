"use client";

import "@xterm/xterm/css/xterm.css";
import { ArrowLeft, Expand, FlaskConical, KeyRound, Loader2, Minimize, RefreshCw, TerminalSquare } from "lucide-react";
import * as React from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { openConsoleAction } from "@/app/dashboard/vps/actions";
import { useReauth, withReauth } from "@/components/security/reauth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";
import { ConsoleModeSwitch } from "./console-mode-switch";

type State = "connecting" | "connected" | "closed" | "error";

const encoder = new TextEncoder();
/** Proxmox termproxy framing: keystrokes "0:<bytes>:<data>", resize "1:<cols>:<rows>:", keep-alive "2". */
const keys = (d: string) => `0:${encoder.encode(d).length}:${d}`;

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

export function SerialConsole({ id, name, ipv4, running, simulated }: { id: string; name: string; ipv4: string | null; running: boolean; simulated: boolean }) {
  // Opening a console needs a recent password or authenticator check (the action asks; this confirms).
  const requestReauth = useReauth();
  const host = React.useRef<HTMLDivElement>(null);
  const frame = React.useRef<HTMLDivElement>(null);
  const term = React.useRef<Terminal | null>(null);
  const fit = React.useRef<FitAddon | null>(null);
  const sock = React.useRef<WebSocket | null>(null);
  const [state, setState] = React.useState<State>(running ? "connecting" : "closed");
  const [message, setMessage] = React.useState<string | null>(running ? null : "The server is not running. Power it on to use the console.");
  const [full, setFull] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  // Create the terminal once.
  React.useEffect(() => {
    let disposed = false;
    let onResize: (() => void) | null = null;
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !host.current) return;
      const t = new Terminal({
        theme: THEME,
        fontFamily: "var(--font-mono), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 14,
        lineHeight: 1.2,
        cursorBlink: true,
        scrollback: 5000,
        allowProposedApi: false,
        convertEol: false,
      });
      const f = new FitAddon();
      t.loadAddon(f);
      t.open(host.current);
      f.fit();
      t.onData((d) => sock.current?.readyState === WebSocket.OPEN && sock.current.send(keys(d)));
      t.onResize(({ cols, rows }) => sock.current?.readyState === WebSocket.OPEN && sock.current.send(`1:${cols}:${rows}:`));
      onResize = () => f.fit();
      window.addEventListener("resize", onResize);
      term.current = t;
      fit.current = f;
      t.focus();
      setAttempt((a) => a + 1); // connect once the terminal exists
    })();
    return () => {
      disposed = true;
      if (onResize) window.removeEventListener("resize", onResize);
      sock.current?.close();
      term.current?.dispose();
      term.current = null;
    };
  }, []);

  // (Re)connect.
  React.useEffect(() => {
    if (!attempt || !running || !term.current) return;
    let cancelled = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    const t = term.current;
    setState("connecting");
    setMessage(null);
    void (async () => {
      const r = await withReauth(requestReauth, () => openConsoleAction(id));
      if (cancelled) return;
      if (!r.ok) {
        setState("error");
        setMessage(r.error);
        return;
      }
      const ws = new WebSocket(r.data.url, ["binary"]);
      ws.binaryType = "arraybuffer";
      sock.current = ws;
      ws.onopen = () => {
        setState("connected");
        fit.current?.fit();
        ws.send(`1:${t.cols}:${t.rows}:`);
        ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("2"), 30_000);
        t.focus();
      };
      let woke = false;
      ws.onmessage = (e) => {
        t.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
        // A serial console shows nothing until it gets input, and Proxmox ignores input sent before
        // it has attached to the port. Once it speaks, press Enter once so the login prompt appears.
        if (!woke) {
          woke = true;
          setTimeout(() => ws.readyState === WebSocket.OPEN && ws.send(keys("\r")), 400);
        }
      };
      ws.onclose = (e) => {
        clearInterval(ping);
        if (cancelled) return;
        setState(e.code === 4003 || e.code === 4002 ? "error" : "closed");
        setMessage(e.reason || "Disconnected.");
      };
      ws.onerror = () => {
        if (!cancelled) {
          setState("error");
          setMessage("Could not reach the console service. Check your connection and try again.");
        }
      };
    })();
    return () => {
      cancelled = true;
      clearInterval(ping);
      sock.current?.close();
    };
  }, [attempt, id, running, requestReauth]);

  // Refit when entering or leaving full screen.
  React.useEffect(() => {
    const onChange = () => {
      setFull(Boolean(document.fullscreenElement));
      setTimeout(() => fit.current?.fit(), 50);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFull = () => (document.fullscreenElement ? void document.exitFullscreen() : void frame.current?.requestFullscreen());

  return (
    <div className="flex h-[calc(100dvh-8.5rem)] min-h-[420px] flex-col">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Link href={`/dashboard/vps/${id}`} className="inline-flex items-center gap-1.5 text-[13px] text-fg-subtle hover:text-fg">
            <ArrowLeft className="size-3.5" /> {name}
          </Link>
          <span className="text-fg-subtle">/</span>
          <h1 className="inline-flex items-center gap-2 text-[15px] font-semibold text-fg">
            <TerminalSquare className="size-4 text-accent" /> Console
          </h1>
          <ConsoleModeSwitch id={id} view="text" />
          <Badge variant={state === "connected" ? "success" : state === "connecting" ? "amber" : state === "error" ? "danger" : "neutral"}>
            {state === "connecting" ? <Loader2 className="animate-spin" /> : <span className={cn("size-1.5 rounded-full", state === "connected" ? "bg-success" : state === "error" ? "bg-danger" : "bg-fg-subtle")} />}
            {state === "connected" ? "Connected" : state === "connecting" ? "Connecting…" : state === "error" ? "Error" : "Disconnected"}
          </Badge>
          {simulated ? (
            <Badge variant="outline">
              <FlaskConical /> Simulated
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" disabled={!running || state === "connecting"} onClick={() => setAttempt((a) => a + 1)}>
            <RefreshCw /> Reconnect
          </Button>
          <Button size="sm" variant="ghost" onClick={toggleFull} aria-label={full ? "Exit full screen" : "Full screen"}>
            {full ? <Minimize /> : <Expand />}
          </Button>
        </div>
      </div>

      <div ref={frame} className="relative flex-1 overflow-hidden rounded-xl border border-border bg-[#07090c] p-2 shadow-[0_20px_60px_-30px_rgba(0,0,0,0.8)]" data-theme="dark">
        <div ref={host} className="h-full w-full" />
        {message && state !== "connected" ? (
          <div className="absolute inset-x-0 bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface/95 px-4 py-3 text-[13px] text-fg-muted backdrop-blur">
            <span>{message}</span>
            {running ? (
              <Button size="sm" onClick={() => setAttempt((a) => a + 1)}>
                <RefreshCw /> Reconnect
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle">
        <span className="inline-flex items-center gap-1.5">
          <KeyRound className="size-3.5" /> Log in as <code className="font-mono text-fg-muted">root</code> with the server&apos;s root password (lost it? reset it on the server page).
        </span>
        {ipv4 ? (
          <span>
            Prefer SSH? <code className="font-mono text-fg-muted">ssh root@{ipv4}</code>
          </span>
        ) : null}
        <span>Closes after 30 minutes without typing.</span>
      </p>
    </div>
  );
}
