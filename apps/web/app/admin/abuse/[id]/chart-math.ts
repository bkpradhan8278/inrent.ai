/** Geometry for MiniChart: pure, so it is tested without a browser. */

export interface ChartBox {
  width: number;
  height: number;
  /** Space kept free on every side, in the same units. */
  pad: number;
}

/** Rounds a maximum up to 1, 2 or 5 × a power of ten, so the y-axis label is a round number. */
export function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(max));
  const f = max / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * exp;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** The x of point i of n: spread across the box; a single point sits in the middle. */
export function xAt(i: number, n: number, box: ChartBox): number {
  if (n <= 1) return r1(box.width / 2);
  return r1(box.pad + (i * (box.width - 2 * box.pad)) / (n - 1));
}

/** The y of a value against max: 0 at the bottom edge, max at the top edge; out-of-range values are clamped. */
export function yAt(v: number, max: number, box: ChartBox): number {
  const frac = max > 0 ? Math.min(Math.max(v / max, 0), 1) : 0;
  return r1(box.height - box.pad - frac * (box.height - 2 * box.pad));
}

export function linePoints(values: number[], max: number, box: ChartBox): Array<{ x: number; y: number }> {
  return values.map((v, i) => ({ x: xAt(i, values.length, box), y: yAt(v, max, box) }));
}

export function linePath(points: Array<{ x: number; y: number }>): string {
  return points.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join(" ");
}

/** The line closed down to the bottom edge, for the filled area under it. */
export function areaPath(points: Array<{ x: number; y: number }>, box: ChartBox): string {
  if (!points.length) return "";
  const base = box.height - box.pad;
  return `${linePath(points)} L${points.at(-1)!.x} ${base} L${points[0]!.x} ${base} Z`;
}

/** One bar per value in equal slots across the box, with a small gap between bars. */
export function barRects(values: number[], max: number, box: ChartBox): Array<{ x: number; y: number; w: number; h: number }> {
  const n = values.length;
  if (!n) return [];
  const slot = (box.width - 2 * box.pad) / n;
  const w = r1(Math.max(slot * 0.8, 0.5));
  const base = box.height - box.pad;
  return values.map((v, i) => {
    const y = yAt(v, max, box);
    return { x: r1(box.pad + i * slot + (slot - w) / 2), y, w, h: r1(base - y) };
  });
}
