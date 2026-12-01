"use client";

import { ArrowLeft, ChevronDown, CircleHelp, Expand, FlaskConical, Loader2, Minimize, Power, PowerOff, RefreshCw, RotateCcw, WifiOff, Zap } from "lucide-react";
import { Popover } from "radix-ui";
import * as React from "react";
import { powerServerAction } from "@/app/dashboard/vps/actions";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import Link from "@/components/ui/link";
import { useStoredValue } from "@/lib/hooks";
import { cn } from "@/lib/utils";
import { BAR_KEYS, type BarKey, type BarModifier, type Modifiers } from "./console-keys";
import { POWER_LABEL } from "./format";

export type ConsoleState = "connecting" | "connected" | "closed" | "error";

// ── Preferences (this browser only) ───────────────────────────────────────────

const PREF_EVENT = "inrent:console-pref";
/** Choices made on this page, for when the browser blocks storage (the stored value wins otherwise). */
const memory = new Map<string, string>();

/** A console preference remembered in this browser (font size, screen scale). Null before hydration. */
export function useConsolePref(key: string): string | null {
  const v = useStoredValue("local", `inrent.console.${key}`, PREF_EVENT, "\u0000");
  return v === "\u0000" ? (memory.get(key) ?? null) : v;
}

export function setConsolePref(key: string, value: string) {
  memory.set(key, value);
  try {
    localStorage.setItem(`inrent.console.${key}`, value);
  } catch {
    // Private windows and blocked storage: the choice lasts for this page only.
  }
  window.dispatchEvent(new Event(PREF_EVENT));
}

// ── Full screen ───────────────────────────────────────────────────────────────

interface KeyboardLock {
  lock?: (codes?: string[]) => Promise<void>;
  unlock?: () => void;
}
const keyboardApi = () => (typeof navigator === "undefined" ? undefined : (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard);
const noop = () => () => {};

/**
 * Full screen for the console. The console (toolbar included) fills the window and the browser goes
 * full screen; the whole page is the full-screen element, so dialogs and menus still show. Where
 * the browser has no full-screen API (iPhone), the console still fills the window.
 * Where it supports Keyboard Lock (Chrome, Edge), keys such as Esc and Alt+Tab then go to the
 * server instead of the browser; holding Esc leaves.
 */
export function useFullscreen() {
  const [full, setFull] = React.useState(false);
  const lockable = React.useSyncExternalStore(noop, () => typeof keyboardApi()?.lock === "function" && document.fullscreenEnabled !== false, () => false);
  React.useEffect(() => {
    // The browser left full screen (Esc, or its own controls): the console shrinks back too.
    const handler = () => {
      if (document.fullscreenElement) return;
      keyboardApi()?.unlock?.();
      setFull(false);
    };
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);
  // Leaving the page while full screen: let the browser go back too.
  React.useEffect(() => {
    if (!full) return;
    return () => {
      if (document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => {});
    };
  }, [full]);
  const toggle = React.useCallback(() => {
    if (full) {
      setFull(false);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      return;
    }
    setFull(true);
    if (document.fullscreenEnabled && !document.fullscreenElement)
      void document.documentElement
        .requestFullscreen()
        .then(() => keyboardApi()?.lock?.())
        .catch(() => {});
  }, [full]);
  return { full, lockable, toggle };
}

/** Layout of the console page: fills the space under the header, or the whole window in full screen. */
export function consoleLayout(full: boolean) {
  return cn("flex flex-col", full ? "fixed inset-0 z-40 h-dvh bg-bg p-2 sm:p-3" : "h-[calc(100dvh-8.5rem)] min-h-[420px]");
}

// ── Reconnecting after a restart ─────────────────────────────────────────────

export const RESTARTING_MESSAGE = "The server is restarting. The console reconnects when it is back.";

/**
 * After Restart is chosen on this page, the console drops while the server restarts. For the next
 * three minutes, a dropped or failed connection tries again every five seconds instead of stopping.
 */
export function useRestartWatch(reconnect: () => void) {
  const latest = React.useRef(reconnect);
  React.useEffect(() => {
    latest.current = reconnect;
  });
  const [watch] = React.useState(() => {
    let until = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
      start() {
        until = Date.now() + 180_000;
      },
      active: () => Date.now() < until,
      /** A connection ended or failed: true when another attempt is scheduled. */
      retry() {
        if (Date.now() >= until) return false;
        clearTimeout(timer);
        timer = setTimeout(() => latest.current(), 5000);
        return true;
      },
      stop() {
        until = 0;
        clearTimeout(timer);
      },
    };
  });
  React.useEffect(() => () => watch.stop(), [watch]);
  return watch;
}

// ── Header ────────────────────────────────────────────────────────────────────

const STATUS_TEXT: Record<ConsoleState, string> = { connected: "Connected", connecting: "Connecting…", error: "Error", closed: "Disconnected" };

export function ConsoleStatus({ state }: { state: ConsoleState }) {
  return (
    <Badge variant={state === "connected" ? "success" : state === "connecting" ? "amber" : state === "error" ? "danger" : "neutral"}>
      {state === "connecting" ? <Loader2 className="animate-spin" /> : <span className={cn("size-1.5 rounded-full", state === "connected" ? "bg-success" : state === "error" ? "bg-danger" : "bg-fg-subtle")} />}
      <span aria-live="polite">{STATUS_TEXT[state]}</span>
    </Badge>
  );
}

/** Title row: back link, "Console", the Text | Screen switch and the connection state. */
export function ConsoleTitle({ id, name, icon: Icon, children, simulated }: { id: string; name: string; icon: React.ElementType; children?: React.ReactNode; simulated?: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <Link href={`/dashboard/vps/${id}`} className="inline-flex min-w-0 max-w-[50vw] items-center gap-1.5 text-[13px] text-fg-subtle hover:text-fg sm:max-w-none">
        <ArrowLeft className="size-3.5 shrink-0" /> <span className="truncate">{name}</span>
      </Link>
      <span className="text-fg-subtle" aria-hidden>
        /
      </span>
      <h1 className="inline-flex items-center gap-2 text-[15px] font-semibold text-fg">
        <Icon className="size-4 text-accent" /> Console
      </h1>
      {children}
      {simulated ? (
        <Badge variant="outline">
          <FlaskConical /> Simulated
        </Badge>
      ) : null}
    </div>
  );
}

/** A toolbar button: icon and label on wider screens, icon only (with an accessible name) on phones. */
export function ToolButton({ icon: Icon, label, className, ...props }: { icon: React.ElementType; label: string } & React.ComponentProps<typeof Button>) {
  return (
    <Button size="sm" variant="secondary" aria-label={label} title={props.title ?? label} className={cn("px-2 sm:px-3", className)} {...props}>
      <Icon />
      <span className="hidden sm:inline">{label}</span>
    </Button>
  );
}

export function FullscreenButton({ full, onToggle }: { full: boolean; onToggle: () => void }) {
  return (
    <Button size="icon-sm" variant="ghost" onClick={onToggle} aria-label={full ? "Exit full screen" : "Full screen"} title={full ? "Exit full screen" : "Full screen"}>
      {full ? <Minimize /> : <Expand />}
    </Button>
  );
}

// ── Power ─────────────────────────────────────────────────────────────────────

export type PowerChoice = "reboot" | "stop" | "force_stop";

/** What the console says after Shut down or Force off was chosen on it. */
export const poweredOffMessage = (a: PowerChoice) =>
  a === "force_stop" ? "The server was switched off. Power it on again from the server page." : "The server is shutting down. Power it on again from the server page.";

const POWER_CONFIRM: Record<PowerChoice, { title: string; body: string; icon: React.ElementType }> = {
  reboot: {
    title: "Restart this server?",
    body: "The operating system is asked to restart. Unsaved work in running programs is lost. The console disconnects meanwhile and reconnects when the server is back.",
    icon: RotateCcw,
  },
  stop: {
    title: "Shut this server down?",
    body: "The operating system is asked to shut down cleanly. The console closes, and you can power the server on again from its page.",
    icon: PowerOff,
  },
  force_stop: {
    title: "Force this server off?",
    body: "Power is cut immediately, like pulling the plug. Use this only when the server does not respond to Shut down: unsaved data can be lost and the disk may need a check on the next start.",
    icon: Zap,
  },
};

/** Restart, Shut down and Force off, each confirmed first: the same actions as the server page. */
export function PowerMenu({ id, running, onDone }: { id: string; running: boolean; onDone?: (action: PowerChoice) => void }) {
  const { pending, run } = useAction();
  const [confirm, setConfirm] = React.useState<PowerChoice | null>(null);
  const c = confirm ? POWER_CONFIRM[confirm] : null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="secondary" disabled={!running || pending} aria-label="Power" title="Power" className="px-2 sm:px-3">
            {pending ? <Loader2 className="animate-spin" /> : <Power />}
            <span className="hidden sm:inline">Power</span>
            <ChevronDown className="hidden text-fg-subtle sm:block" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>Power</DropdownMenuLabel>
          {(Object.keys(POWER_CONFIRM) as PowerChoice[]).map((a) => {
            const Icon = POWER_CONFIRM[a].icon;
            return (
              <DropdownMenuItem key={a} onSelect={() => setConfirm(a)} className={a === "force_stop" ? "text-danger data-[highlighted]:text-danger" : undefined}>
                <Icon /> {POWER_LABEL[a]}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={c?.title ?? ""}
        description={c?.body ?? ""}
        confirmLabel={confirm ? POWER_LABEL[confirm] : "Confirm"}
        pending={pending}
        onConfirm={async () => {
          const action = confirm;
          if (!action) return;
          // The action returns nothing on success: map it to `true`, since `run` gives undefined on failure.
          const done = await run(
            async () => {
              const r = await powerServerAction(id, action);
              return r.ok ? { ok: true as const, data: true } : r;
            },
            { success: `${POWER_LABEL[action]} requested`, refresh: false },
          );
          setConfirm(null);
          if (done) onDone?.(action);
        }}
      />
    </>
  );
}

// ── Shortcuts help ────────────────────────────────────────────────────────────

export interface Shortcut {
  keys: string;
  what: string;
}

export function ShortcutsHelp({ shortcuts, notes }: { shortcuts: Shortcut[]; notes?: React.ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label="Keyboard shortcuts" title="Keyboard shortcuts">
          <CircleHelp />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          collisionPadding={12}
          className="z-50 w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border border-ink/10 bg-surface-2 p-3 text-fg shadow-[var(--shadow-lift),0_0_0_1px_rgb(0_0_0/.08)] light:bg-surface data-[state=open]:animate-fade-in"
        >
          <p className="mb-2 text-[13px] font-semibold text-fg">Keyboard shortcuts</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[12.5px]">
            {shortcuts.map((s) => (
              <React.Fragment key={s.keys}>
                <dt>
                  <kbd className="whitespace-nowrap rounded border border-border-strong bg-surface-3 px-1.5 py-0.5 font-mono text-[11.5px] text-fg">{s.keys}</kbd>
                </dt>
                <dd className="text-fg-muted">{s.what}</dd>
              </React.Fragment>
            ))}
          </dl>
          {notes ? <div className="mt-3 grid gap-1.5 border-t border-border pt-2.5 text-[12px] text-fg-subtle">{notes}</div> : null}
          <Popover.Arrow className="fill-surface-2 light:fill-surface" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// ── On-screen keys (phones and tablets) ───────────────────────────────────────

/**
 * Esc, Tab, Ctrl, Alt, arrows and Enter for touch screens, which have no such keys. Ctrl and Alt
 * latch: they apply to the next key (from this bar or typed). The buttons never take focus, so the
 * phone's keyboard stays open while they are used.
 */
export function KeyBar({ mods, onModifier, onKey, disabled, children, className }: { mods: Modifiers; onModifier: (m: BarModifier) => void; onKey: (k: BarKey) => void; disabled?: boolean; children?: React.ReactNode; className?: string }) {
  const keep = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault();
  const base = "inline-flex h-9 min-w-8 flex-auto select-none items-center justify-center rounded-md border border-border-strong bg-surface-2 px-1.5 font-mono text-[12px] text-fg transition-colors active:bg-surface-3 disabled:opacity-40";
  return (
    <div role="toolbar" aria-label="Extra keys" className={cn("flex gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none]", className)}>
      {(["ctrl", "alt"] as const).map((m) => (
        <button
          key={m}
          type="button"
          disabled={disabled}
          aria-pressed={mods[m]}
          onPointerDown={keep}
          onMouseDown={keep}
          onClick={() => onModifier(m)}
          className={cn(base, mods[m] && "border-accent/60 bg-accent-soft text-accent")}
        >
          {m === "ctrl" ? "Ctrl" : "Alt"}
        </button>
      ))}
      {BAR_KEYS.map((k) => (
        <button key={k.key} type="button" disabled={disabled} aria-label={k.aria} onPointerDown={keep} onMouseDown={keep} onClick={() => onKey(k.key)} className={base}>
          {k.label}
        </button>
      ))}
      {children}
    </div>
  );
}

/** Shows the key bar on phones and touch tablets. */
export const KEY_BAR_VISIBILITY = "flex md:hidden pointer-coarse:flex";

// ── Not connected ─────────────────────────────────────────────────────────────

/**
 * Over the console while it is not connected: a spinner while connecting, otherwise what happened
 * and a Reconnect button. The last picture stays dimmed underneath.
 */
export function ConsoleNotice({ state, message, running, onReconnect, serverHref }: { state: ConsoleState; message: string | null; running: boolean; onReconnect: () => void; serverHref: string }) {
  if (state === "connected") return null;
  if (state === "connecting")
    return (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#07090c]/60">
        <span role="status" className="mx-4 inline-flex items-center gap-2 rounded-full border border-border bg-surface/90 px-3.5 py-1.5 text-[13px] text-fg-muted backdrop-blur">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" /> {message ?? "Connecting…"}
        </span>
      </div>
    );
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-[#07090c]/75 p-4 backdrop-blur-[2px]">
      <div role="status" className="grid max-w-sm justify-items-center gap-3 rounded-xl border border-border bg-surface/95 px-5 py-5 text-center shadow-[var(--shadow-lift)]">
        <span className={cn("inline-flex size-10 items-center justify-center rounded-full border", state === "error" ? "border-danger/35 bg-danger-soft text-danger" : "border-border bg-surface-2 text-fg-subtle")}>
          {running ? <WifiOff className="size-4.5" /> : <PowerOff className="size-4.5" />}
        </span>
        <p className="text-[14px] font-medium text-fg">{running ? (state === "error" ? "The console could not connect" : "The console is disconnected") : "The server is not running"}</p>
        {message ? <p className="text-[13px] text-fg-muted">{message}</p> : null}
        {running ? (
          <Button size="sm" onClick={onReconnect} autoFocus>
            <RefreshCw /> Reconnect
          </Button>
        ) : (
          <Button asChild size="sm" variant="secondary">
            <Link href={serverHref}>
              <Power /> Open the server page
            </Link>
          </Button>
        )}
      </div>
    </div>
  );
}
