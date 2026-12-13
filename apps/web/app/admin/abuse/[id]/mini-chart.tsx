import { formatDate } from "@/lib/format";
import { areaPath, barRects, linePath, linePoints, niceMax, xAt, type ChartBox } from "./chart-math";

export interface ChartPoint {
  /** ISO time of the bucket's start. */
  t: string;
  v: number;
}

const BOX: ChartBox = { width: 300, height: 80, pad: 2 };

/** Time labels in IST: hours for a day, day and hour for a week. */
function timeLabel(t: string, span: "day" | "week"): string {
  return span === "day"
    ? formatDate(t, { hour: "2-digit", minute: "2-digit", hour12: false })
    : formatDate(t, { month: "short", day: "numeric", hour: "2-digit", hour12: false });
}

/**
 * A small time-series chart in plain SVG: an area (or line) or bars, the y-axis maximum top left,
 * the first and last time below, and a hover title on every point.
 */
export function MiniChart({
  title,
  data,
  kind = "area",
  format = (n) => n.toLocaleString("en-IN"),
  max,
  span = "day",
  tone = "accent",
}: {
  title: string;
  data: ChartPoint[];
  kind?: "area" | "line" | "bar";
  format?: (n: number) => string;
  /** A fixed top of the y-axis (100 for CPU %); otherwise a round number above the highest value. */
  max?: number;
  span?: "day" | "week";
  tone?: "accent" | "amber" | "danger" | "iris";
}) {
  const values = data.map((d) => d.v);
  const top = max ?? niceMax(Math.max(0, ...values));
  const color = { accent: "var(--color-accent)", amber: "var(--color-amber)", danger: "var(--color-danger)", iris: "var(--color-iris)" }[tone];
  const n = data.length;
  const pts = linePoints(values, top, BOX);
  const slot = n > 1 ? (BOX.width - 2 * BOX.pad) / (n - 1) : BOX.width;
  return (
    <figure className="panel rounded-xl p-3">
      <figcaption className="mb-1 flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-fg">{title}</span>
        <span className="text-fg-muted">max {format(top)}</span>
      </figcaption>
      {n === 0 ? (
        <p className="flex h-20 items-center justify-center text-xs text-fg-muted">No data in this period.</p>
      ) : (
        <svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} preserveAspectRatio="none" className="h-20 w-full" role="img" aria-label={title}>
          <line x1={0} x2={BOX.width} y1={BOX.height - BOX.pad} y2={BOX.height - BOX.pad} stroke="currentColor" strokeOpacity={0.15} vectorEffect="non-scaling-stroke" />
          {kind === "bar" ? (
            barRects(values, top, BOX).map((b, i) => (
              <rect key={data[i]!.t} x={b.x} y={b.y} width={b.w} height={Math.max(b.h, 0)} fill={color} fillOpacity={0.8}>
                <title>{`${timeLabel(data[i]!.t, span)}: ${format(data[i]!.v)}`}</title>
              </rect>
            ))
          ) : (
            <>
              {kind === "area" && <path d={areaPath(pts, BOX)} fill={color} fillOpacity={0.15} />}
              <path d={linePath(pts)} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
              {data.map((d, i) => (
                <rect key={d.t} x={xAt(i, n, BOX) - slot / 2} y={0} width={slot} height={BOX.height} fill="transparent">
                  <title>{`${timeLabel(d.t, span)}: ${format(d.v)}`}</title>
                </rect>
              ))}
            </>
          )}
        </svg>
      )}
      {n > 0 && (
        <div className="mt-1 flex justify-between text-[11px] text-fg-muted">
          <span>{timeLabel(data[0]!.t, span)}</span>
          <span>{timeLabel(data[n - 1]!.t, span)}</span>
        </div>
      )}
    </figure>
  );
}
