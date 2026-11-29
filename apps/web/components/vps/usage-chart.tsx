"use client";

import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { DISPLAY_TIME_ZONE } from "@/lib/format";

export interface UsagePoint {
  t: string;
  cpu: number;
  ram: number;
  disk: number;
  netIn: number;
  netOut: number;
}

type Series = { key: keyof Omit<UsagePoint, "t">; label: string; token: string; text: string };

const FRAME = "w-full text-fg-subtle [&_.recharts-cartesian-grid_line]:stroke-ink/5";
const TICK = { fill: "currentColor", fontSize: 11 };

// A fixed zone (DISPLAY_TIME_ZONE), so the server render and the browser agree; the tooltip says "IST".
const time = (t: string, long: boolean) => new Date(t).toLocaleString("en-US", { timeZone: DISPLAY_TIME_ZONE, ...(long ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" }) });

function fmt(v: number, unit: "pct" | "kbps") {
  if (unit === "pct") return `${Math.round(v)}%`;
  return v >= 1000 ? `${(v / 1000).toFixed(1)} Mb/s` : `${Math.round(v)} kb/s`;
}

/** One small chart per metric; percent metrics share a 0–100 axis so they compare at a glance. */
export function UsageChart({ points, series, unit, long = false, height = 160 }: { points: UsagePoint[]; series: Series[]; unit: "pct" | "kbps"; long?: boolean; height?: number }) {
  return (
    <div style={{ height }} className={FRAME} role="img" aria-label={series.map((s) => s.label).join(" and ")}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={points} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
          <defs>
            {series.map((s) => (
              <linearGradient key={s.key} id={`vps-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: s.token }} stopOpacity={0.3} />
                <stop offset="100%" style={{ stopColor: s.token }} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="t" tickFormatter={(t: string) => time(t, long)} tick={TICK} axisLine={false} tickLine={false} minTickGap={32} />
          <YAxis domain={unit === "pct" ? [0, 100] : [0, "auto"]} tickFormatter={(v: number) => fmt(v, unit)} tick={TICK} axisLine={false} tickLine={false} width={unit === "pct" ? 40 : 64} />
          <Tooltip
            cursor={{ className: "stroke-ink/15" }}
            content={({ active, payload, label }) =>
              active && payload?.length ? (
                <div className="rounded-md border border-border-strong bg-surface-2 px-2.5 py-1.5 text-xs shadow-xl">
                  <div className="text-fg-subtle">{time(String(label), true)} IST</div>
                  {payload.map((p) => {
                    const s = series.find((x) => x.key === p.dataKey);
                    return (
                      <div key={String(p.dataKey)} className="font-mono text-fg">
                        {s?.label}: {fmt(Number(p.value), unit)}
                      </div>
                    );
                  })}
                </div>
              ) : null
            }
          />
          {series.map((s) => (
            <Area key={s.key} type="monotone" dataKey={s.key} className={s.text} stroke="currentColor" strokeWidth={1.6} fill={`url(#vps-${s.key})`} isAnimationActive={false} connectNulls />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export const SERIES = {
  cpu: { key: "cpu", label: "CPU", token: "var(--color-accent)", text: "text-accent" },
  ram: { key: "ram", label: "Memory", token: "var(--color-iris)", text: "text-iris" },
  disk: { key: "disk", label: "Disk", token: "var(--color-amber)", text: "text-amber" },
  netIn: { key: "netIn", label: "In", token: "var(--color-accent)", text: "text-accent" },
  netOut: { key: "netOut", label: "Out", token: "var(--color-iris)", text: "text-iris" },
} satisfies Record<string, Series>;
