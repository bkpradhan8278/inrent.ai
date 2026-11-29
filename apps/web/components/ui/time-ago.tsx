"use client";

import * as React from "react";
import { formatDateTime, formatRelative } from "@/lib/format";

/**
 * One shared clock for every <TimeAgo> on the page, ticking every 30 seconds while any is mounted.
 * The server snapshot is null: the server and the hydrating client cannot agree on "now".
 */
const TICK_MS = 30_000;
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
    }, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * A relative time ("3 minutes ago") that is safe in a client component's server render. The
 * server and the browser render it a moment apart (and in production on different clocks), so
 * their text can differ by a second or a minute: that would be a hydration mismatch (React
 * #418). The element keeps the server's text through hydration (suppressHydrationWarning, its
 * text only), then shows the browser's own and keeps it current. The tooltip and dateTime are
 * the same everywhere (fixed time zone).
 */
export function TimeAgo({ date, className }: { date: string | Date; className?: string }) {
  const tick = React.useSyncExternalStore(
    subscribe,
    () => now,
    () => null,
  );
  const d = typeof date === "string" ? new Date(date) : date;
  return (
    <time
      dateTime={d.toISOString()}
      title={formatDateTime(d)}
      className={className}
      suppressHydrationWarning
    >
      {/* Server render and hydration: the time of the render (tick is null). Then the shared clock. */}
      {tick === null ? formatRelative(d) : formatRelative(d, tick)}
    </time>
  );
}
