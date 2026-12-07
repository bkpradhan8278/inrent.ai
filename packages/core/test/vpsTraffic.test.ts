import { describe, expect, it } from "vitest";
import { formatTrafficBytes, vpsTrafficDelta, vpsTrafficLevel, vpsTrafficResetsAt } from "../src/vpsTraffic";

const GB = 1_000_000_000n;

describe("vps transfer allowance", () => {
  it("warns from 80% and is over from 100%", () => {
    expect(vpsTrafficLevel(800n * GB - 1n, 1000)).toBe("OK");
    expect(vpsTrafficLevel(800n * GB, 1000)).toBe("WARNING");
    expect(vpsTrafficLevel(1000n * GB - 1n, 1000)).toBe("WARNING");
    expect(vpsTrafficLevel(1000n * GB, 1000)).toBe("OVER");
    expect(vpsTrafficLevel(5000n * GB, 0)).toBe("OK");
  });

  it("counts everything on a counter that restarted", () => {
    expect(vpsTrafficDelta(100n, 150n)).toBe(50n);
    expect(vpsTrafficDelta(100n, 30n)).toBe(30n);
  });

  it("starts again on the first of the next month, across a year end", () => {
    expect(vpsTrafficResetsAt("2026-11").toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(vpsTrafficResetsAt("2026-12").toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("formats bytes", () => {
    expect(formatTrafficBytes(812_440_000_000)).toBe("812.4 GB");
    expect(formatTrafficBytes(1000n * GB)).toBe("1 TB");
    expect(formatTrafficBytes(0)).toBe("0 GB");
  });
});
