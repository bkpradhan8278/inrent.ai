"use client";

import { Check, CheckCircle2, Loader2, X, XCircle } from "lucide-react";
import * as React from "react";
import {
  formatClock,
  provisionProgress,
  provisionStageDetail,
  setupTimeoutMs,
  type VpsGuestOs,
} from "@inrent/core";
import type { SerializedProvision } from "@inrent/services/vps";
import { cn } from "@/lib/utils";
import { looksInstaller, shownStepCount, shownStepIndex, withoutFirstBoot } from "./provision-steps";

/**
 * Step-by-step build progress for a Cloud VPS server (a new server or a reinstall): Queued,
 * Preparing disk, Configuring, Starting, First-boot setup, Ready. The worker records each step
 * (packages/services/src/vps/provision.ts); the page re-reads the server while it builds, and this
 * clock moves the elapsed time and the estimate between reads.
 */

// One shared one-second clock. The server snapshot is null: the server render and hydration use the
// time the current step started, so both render the same text; the browser's clock takes over
// straight after.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const l of listeners) l();
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

function useClock(fallback: number): number {
  const tick = React.useSyncExternalStore(
    subscribe,
    () => now,
    () => null,
  );
  return tick ?? fallback;
}

function useProgress(p: SerializedProvision, installer = false) {
  const q = installer ? withoutFirstBoot(p) : p;
  const t = useClock(Date.parse(q.track.at[q.stage] ?? q.startedAt));
  return provisionProgress(q, t);
}

/** "Less than a minute left", "About 3 min left". */
function remainingText(ms: number): string {
  if (ms < 60_000) return "Less than a minute left";
  return `About ${Math.ceil(ms / 60_000)} min left`;
}

/**
 * The full progress panel on the server page. `justFinished` keeps it on screen, completed, after
 * the page saw the build reach Ready.
 */
export function ProvisionProgress({
  provision,
  os,
  justFinished = false,
  installer = false,
  className,
}: {
  provision: SerializedProvision;
  os: VpsGuestOs;
  justFinished?: boolean;
  /**
   * A blank server installed from an ISO: nothing of INRENT's runs inside it, so there is no
   * first-boot step, and "ready" means its installer is running.
   */
  installer?: boolean;
  className?: string;
}) {
  const p = useProgress(provision, installer);
  const shownSteps = installer ? p.steps.filter((s) => s.stage !== "FIRST_BOOT") : p.steps;
  const titleId = React.useId();
  const reinstall = provision.kind === "reinstall";
  const current = p.steps[p.index]!;
  const total = shownStepCount(installer);
  const step = shownStepIndex(p.index, installer) + 1;
  const firstBoot = provision.stage === "FIRST_BOOT";
  // Whether the guest itself said its first-boot setup finished. Otherwise INRENT stopped waiting
  // (an image it cannot check, no guest agent, a timeout) and the server page's note says so.
  const outcome = provision.track.setupOutcome;
  const confirmed = !outcome || outcome === "complete" || outcome === "errors";

  const title = p.done
    ? installer
      ? "Your server started the installer"
      : reinstall
        ? "Reinstall finished"
        : confirmed
          ? "Your server is ready"
          : "Your server is running"
    : p.failed
      ? reinstall
        ? "The reinstall failed"
        : "The server could not be created"
      : reinstall
        ? "Reinstalling the server"
        : "Creating your server";

  const status = p.done
    ? `Took ${formatClock(p.elapsedMs)}`
    : p.failed
      ? `Stopped at ${current.label.toLowerCase()} after ${formatClock(p.elapsedMs)}`
      : p.remainingMs !== null
        ? remainingText(p.remainingMs)
        : p.slow
          ? "Taking longer than usual"
          : "A little longer than usual";
  const basis =
    provision.track.samples > 0
      ? `Estimate from the last ${provision.track.samples} builds on this server's node`
      : "Estimate from typical build times";

  const valueText = p.done
    ? "Ready"
    : `Step ${step} of ${total}: ${current.label}${p.failed ? " (failed)" : ""}. ${status}.`;

  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        "panel rounded-xl px-5 py-4",
        p.failed ? "border-danger/30" : p.done ? "border-success/30" : "border-amber/30",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id={titleId} className="flex items-center gap-2 text-[15px] font-semibold text-fg">
          {p.done ? (
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
          ) : p.failed ? (
            <XCircle className="size-4 shrink-0 text-danger" aria-hidden />
          ) : (
            <Loader2 className="size-4 shrink-0 animate-spin text-amber" aria-hidden />
          )}
          {title}
        </h2>
        <p className="flex items-center gap-3 text-[13px] text-fg-muted">
          {!p.done && !p.failed ? (
            <span className="font-mono tabular-nums text-fg" title="Time since the build started" suppressHydrationWarning>
              {formatClock(p.elapsedMs)}
            </span>
          ) : null}
          <span title={!p.done && !p.failed && p.remainingMs !== null ? basis : undefined} suppressHydrationWarning>
            {status}
          </span>
        </p>
      </div>

      <div
        role="progressbar"
        aria-labelledby={titleId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={p.percent}
        aria-valuetext={valueText}
        className="mt-3 h-2 overflow-hidden rounded-full bg-surface-3"
        suppressHydrationWarning
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-700 ease-out motion-reduce:transition-none",
            p.failed ? "bg-danger" : p.done ? "bg-success" : "bg-amber",
          )}
          style={{ width: `${p.percent}%` }}
          suppressHydrationWarning
        />
      </div>

      {/* Mobile: the current step in words while it builds; the full list from the small breakpoint. */}
      {!p.done ? (
        <p className="mt-2 text-[12.5px] text-fg-muted sm:hidden" aria-hidden>
          Step {step} of {total}: <span className="font-medium text-fg">{current.label}</span>
        </p>
      ) : null}
      <ol className={cn("mt-3 hidden gap-2 sm:grid", installer ? "grid-cols-5" : "grid-cols-6")} aria-label="Build steps">
        {shownSteps.map((step, i) => (
          <li
            key={step.stage}
            aria-current={step.state === "current" || step.state === "failed" ? "step" : undefined}
            className={cn(
              "flex min-w-0 items-center gap-1.5 text-[12px]",
              step.state === "done" && "text-fg-muted",
              step.state === "current" && "font-medium text-fg",
              step.state === "failed" && "font-medium text-danger",
              step.state === "todo" && "text-fg-subtle",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-full border text-[9px]",
                step.state === "done" && "border-success/40 bg-success-soft text-success",
                step.state === "current" && "border-amber/50 bg-amber-soft text-amber",
                step.state === "failed" && "border-danger/50 bg-danger-soft text-danger",
                step.state === "todo" && "border-border-strong",
              )}
            >
              {step.state === "done" ? (
                <Check className="size-2.5" />
              ) : step.state === "failed" ? (
                <X className="size-2.5" />
              ) : step.state === "current" ? (
                <span className="size-1.5 animate-pulse rounded-full bg-amber motion-reduce:animate-none" />
              ) : (
                i + 1
              )}
            </span>
            <span className="truncate">{step.label}</span>
            <span className="sr-only">
              {step.state === "done" ? " (done)" : step.state === "current" ? " (in progress)" : step.state === "failed" ? " (failed)" : ""}
            </span>
          </li>
        ))}
      </ol>

      {!p.done ? (
        <div className="mt-3 space-y-1 text-[13px] text-fg-muted">
          <p>
            {p.failed ? (
              <>
                The build stopped at <span className="font-medium text-fg">{current.label}</span>.
                {reinstall ? " The server's old disk may already be erased." : " Billing never started for this server."}
              </>
            ) : installer && (provision.stage === "PREPARING_DISK" || provision.stage === "CONFIGURING") ? (
              provision.stage === "PREPARING_DISK" ? (
                "Creating an empty disk and putting the ISO in the server's drive."
              ) : (
                "Setting the size, network card and firewall."
              )
            ) : (
              provisionStageDetail(provision.stage, os, provision.kind)
            )}
          </p>
          {firstBoot && !p.failed ? (
            <p>
              {os === "windows"
                ? "Remote Desktop and password resets work once this is done; you can watch it in the Screen console."
                : "Logging in and password resets work once this is done; you can watch it in the console."}
              {p.slow
                ? ` INRENT shows the server as ready after ${Math.round(setupTimeoutMs(os) / 60_000)} minutes at most, even if the setup has not confirmed it finished.`
                : ""}
            </p>
          ) : null}
        </div>
      ) : justFinished && confirmed ? (
        <p className="mt-3 text-[13px] text-fg-muted">
          {installer
            ? "Run the installer in the Screen console."
            : os === "windows"
              ? "Connect with Remote Desktop below."
              : "You can log in now."}
        </p>
      ) : null}

      {/* Announced when the step changes, not on every tick of the clock. */}
      <p className="sr-only" aria-live="polite">
        {p.done ? title : p.failed ? `${title} at ${current.label}` : `${current.label}`}
      </p>
    </section>
  );
}

/** A small bar and the current step, for the server lists. */
export function ProvisionProgressCompact({
  provision,
  installer,
  className,
}: {
  provision: SerializedProvision;
  /** A blank server installed from an ISO (no first-boot step). */
  installer?: boolean;
  className?: string;
}) {
  const blank = installer ?? looksInstaller(provision);
  const p = useProgress(provision, blank);
  const current = p.steps[p.index]!;
  const total = shownStepCount(blank);
  const step = shownStepIndex(p.index, blank) + 1;
  const text = `${step}/${total} · ${current.label}`;
  return (
    <div className={cn("mt-1.5 w-full min-w-24 max-w-40", className)}>
      <div
        role="progressbar"
        aria-label={provision.kind === "reinstall" ? "Reinstall progress" : "Build progress"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={p.percent}
        aria-valuetext={`Step ${step} of ${total}: ${current.label}${p.failed ? " (failed)" : ""}`}
        className="h-1 overflow-hidden rounded-full bg-surface-3"
        suppressHydrationWarning
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-700 ease-out motion-reduce:transition-none",
            p.failed ? "bg-danger" : "bg-amber",
          )}
          style={{ width: `${p.percent}%` }}
          suppressHydrationWarning
        />
      </div>
      <div className={cn("mt-1 truncate text-[11.5px]", p.failed ? "text-danger" : "text-fg-subtle")} aria-hidden>
        {p.failed ? `Failed at ${current.label.toLowerCase()}` : text}
        {!p.failed && p.remainingMs !== null && p.remainingMs >= 60_000 ? (
          <span suppressHydrationWarning> · ~{Math.ceil(p.remainingMs / 60_000)} min</span>
        ) : null}
      </div>
    </div>
  );
}
