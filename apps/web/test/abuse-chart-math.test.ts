import { describe, expect, it } from "vitest";
import { areaPath, barRects, linePath, linePoints, niceMax, xAt, yAt, type ChartBox } from "@/app/admin/abuse/[id]/chart-math";

const box: ChartBox = { width: 100, height: 50, pad: 0 };

describe("MiniChart maths", () => {
  it("rounds the axis maximum up to 1, 2 or 5 times a power of ten", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(-3)).toBe(1);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(130)).toBe(200);
    expect(niceMax(4100)).toBe(5000);
    expect(niceMax(100)).toBe(100);
  });
  it("spreads points across the width and puts a single point in the middle", () => {
    expect([0, 1, 2].map((i) => xAt(i, 3, box))).toEqual([0, 50, 100]);
    expect(xAt(0, 1, box)).toBe(50);
    expect(xAt(4, 5, { width: 100, height: 50, pad: 10 })).toBe(90);
  });
  it("maps 0 to the bottom and max to the top, clamping values outside", () => {
    expect(yAt(0, 10, box)).toBe(50);
    expect(yAt(10, 10, box)).toBe(0);
    expect(yAt(5, 10, box)).toBe(25);
    expect(yAt(20, 10, box)).toBe(0);
    expect(yAt(-1, 10, box)).toBe(50);
  });
  it("builds the line and the closed area under it", () => {
    const pts = linePoints([0, 10], 10, box);
    expect(linePath(pts)).toBe("M0 50 L100 0");
    expect(areaPath(pts, box)).toBe("M0 50 L100 0 L100 50 L0 50 Z");
    expect(areaPath([], box)).toBe("");
  });
  it("gives each bar an equal slot with its height from the bottom", () => {
    const bars = barRects([5, 10], 10, box);
    expect(bars).toEqual([
      { x: 5, y: 25, w: 40, h: 25 },
      { x: 55, y: 0, w: 40, h: 50 },
    ]);
  });
});
