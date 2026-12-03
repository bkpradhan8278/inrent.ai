import { describe, expect, it } from "vitest";
import { parseMaxSnapshots, VPS_DEFAULT_MAX_SNAPSHOTS } from "../src/vpsLimits";
import {
  VPS_STORAGE_CRITICAL_PCT,
  VPS_STORAGE_METRIC_MAX_AGE_MS,
  VPS_STORAGE_WARNING_PCT,
  vpsStorageLevel,
  vpsStorageReportedLevel,
  vpsStoragePct,
  vpsStorageReadingFresh,
} from "../src/vpsStorage";

describe("Cloud VPS storage levels", () => {
  it("uses 75 % for WARNING and 85 % for CRITICAL", () => {
    expect(VPS_STORAGE_WARNING_PCT).toBe(75);
    expect(VPS_STORAGE_CRITICAL_PCT).toBe(85);
  });

  it("puts each reading in its level, the thresholds included", () => {
    expect(vpsStorageLevel(0, 100)).toBe("OK");
    expect(vpsStorageLevel(74, 100)).toBe("OK");
    expect(vpsStorageLevel(74.99, 100)).toBe("OK");
    expect(vpsStorageLevel(75, 100)).toBe("WARNING");
    expect(vpsStorageLevel(84.96, 100)).toBe("WARNING"); // not rounded up to 85
    expect(vpsStorageLevel(85, 100)).toBe("CRITICAL");
    expect(vpsStorageLevel(100, 100)).toBe("CRITICAL");
    expect(vpsStorageLevel(120, 100)).toBe("CRITICAL"); // thin pools can report more than total
    // The production thin pool: 318 GB.
    expect(vpsStorageLevel(238, 318)).toBe("OK"); // 74.8 %
    expect(vpsStorageLevel(239, 318)).toBe("WARNING"); // 75.2 %
    expect(vpsStorageLevel(271, 318)).toBe("CRITICAL"); // 85.2 %
  });

  it("is unknown without a usable total", () => {
    expect(vpsStorageLevel(10, 0)).toBeNull();
    expect(vpsStorageLevel(10, null)).toBeNull();
    expect(vpsStorageLevel(null, 100)).toBeNull();
    expect(vpsStorageLevel(undefined, undefined)).toBeNull();
    expect(vpsStorageLevel(Number.NaN, 100)).toBeNull();
    expect(vpsStorageLevel(10, Number.POSITIVE_INFINITY)).toBeNull();
    expect(vpsStorageLevel(-1, 100)).toBeNull();
  });

  it("gives the used share with one decimal", () => {
    expect(vpsStoragePct(239, 318)).toBe(75.2);
    expect(vpsStoragePct(0, 50)).toBe(0);
    expect(vpsStoragePct(5, 0)).toBeNull();
    expect(vpsStoragePct(null, 10)).toBeNull();
  });

  it("trusts readings for ten minutes", () => {
    const now = new Date("2026-12-03T10:00:00Z");
    expect(vpsStorageReadingFresh(new Date(now.getTime() - 60_000), now)).toBe(true);
    expect(
      vpsStorageReadingFresh(new Date(now.getTime() - VPS_STORAGE_METRIC_MAX_AGE_MS), now),
    ).toBe(true);
    expect(
      vpsStorageReadingFresh(new Date(now.getTime() - VPS_STORAGE_METRIC_MAX_AGE_MS - 1), now),
    ).toBe(false);
  });
});

describe("Snapshot cap setting", () => {
  it("defaults to 1 and accepts 0 to 5", () => {
    expect(VPS_DEFAULT_MAX_SNAPSHOTS).toBe(1);
    expect(parseMaxSnapshots(undefined)).toBe(1);
    expect(parseMaxSnapshots(null)).toBe(1);
    expect(parseMaxSnapshots("0")).toBe(0);
    expect(parseMaxSnapshots(" 5 ")).toBe(5);
    for (const bad of ["6", "-1", "2.5", "abc", ""]) expect(parseMaxSnapshots(bad)).toBe(1);
  });
});

describe("vpsStorageReportedLevel (hysteresis for staff emails)", () => {
  it("reports rises at once", () => {
    expect(vpsStorageReportedLevel("WARNING", 75, "OK")).toBe("WARNING");
    expect(vpsStorageReportedLevel("CRITICAL", 85, "OK")).toBe("CRITICAL");
    expect(vpsStorageReportedLevel("CRITICAL", 85, null)).toBe("CRITICAL");
  });
  it("reports falls only 3 points below the threshold left", () => {
    expect(vpsStorageReportedLevel("WARNING", 84, "CRITICAL")).toBe("CRITICAL");
    expect(vpsStorageReportedLevel("WARNING", 82, "CRITICAL")).toBe("CRITICAL");
    expect(vpsStorageReportedLevel("WARNING", 81.9, "CRITICAL")).toBe("WARNING");
    expect(vpsStorageReportedLevel("OK", 74, "WARNING")).toBe("WARNING");
    expect(vpsStorageReportedLevel("OK", 71.9, "WARNING")).toBe("OK");
    expect(vpsStorageReportedLevel("OK", 50, "CRITICAL")).toBe("OK");
    expect(vpsStorageReportedLevel("OK", 80, "CRITICAL")).toBe("WARNING");
  });
});
