import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVISION_MS,
  formatClock,
  PROVISION_HISTORY_MIN,
  provisionProgress,
  provisionStageApi,
  provisionStageDetail,
  setupCheckIntervalMs,
  setupTimeoutMs,
  stageDurations,
  typicalProvisionMs,
  type ProvisionTrack,
} from "../src/vpsProvision";

const T0 = Date.parse("2026-11-30T10:00:00.000Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const typicalMs = { QUEUED: 2_000, PREPARING_DISK: 10_000, CONFIGURING: 5_000, STARTING: 3_000, FIRST_BOOT: 80_000 };
const track = (at: ProvisionTrack["at"], extra: Partial<ProvisionTrack> = {}): ProvisionTrack => ({
  at,
  typicalMs,
  samples: 0,
  kind: "create",
  ...extra,
});

describe("provision progress", () => {
  it("weights the bar by each step's typical time and counts the estimate down within a step", () => {
    // 5 s into Configuring: Queued (2 s) and Preparing disk (10 s) are done.
    const p = provisionProgress(
      { stage: "CONFIGURING", startedAt: iso(0), failed: false, track: track({ QUEUED: iso(0), PREPARING_DISK: iso(1), CONFIGURING: iso(12) }) },
      T0 + 14_000,
    );
    expect(p.steps.map((s) => s.state)).toEqual(["done", "done", "current", "todo", "todo", "todo"]);
    expect(p.index).toBe(2);
    expect(p.elapsedMs).toBe(14_000);
    // (2 + 10 + 2) of 100 s.
    expect(p.percent).toBe(14);
    // 3 s left of Configuring, then 3 s Starting and 80 s first boot.
    expect(p.remainingMs).toBe(86_000);
    expect(p.slow).toBe(false);
  });

  it("never fills a step before it ends, and stops estimating once a step runs past its usual time", () => {
    const at = { QUEUED: iso(0), PREPARING_DISK: iso(0) };
    const late = provisionProgress({ stage: "PREPARING_DISK", startedAt: iso(0), failed: false, track: track(at) }, T0 + 20_000);
    // Capped at 95 % of the step's share: (2 + 9.5) of 100 s.
    expect(late.percent).toBe(12);
    expect(provisionProgress({ stage: "PREPARING_DISK", startedAt: iso(0), failed: false, track: track(at) }, T0 + 5_000).percent).toBe(7);
    expect(late.remainingMs).toBeNull();
    expect(late.slow).toBe(false);
    const stuck = provisionProgress({ stage: "PREPARING_DISK", startedAt: iso(0), failed: false, track: track(at) }, T0 + 40_000);
    expect(stuck.slow).toBe(true);
  });

  it("shows the step a build failed at, with the time it gave up", () => {
    const p = provisionProgress(
      {
        stage: "STARTING",
        startedAt: iso(0),
        failed: true,
        track: track({ QUEUED: iso(0), PREPARING_DISK: iso(1), CONFIGURING: iso(12), STARTING: iso(17) }, { failedAt: iso(47) }),
      },
      T0 + 600_000,
    );
    expect(p.steps.map((s) => s.state)).toEqual(["done", "done", "done", "failed", "todo", "todo"]);
    expect(p.failed).toBe(true);
    expect(p.elapsedMs).toBe(47_000);
    expect(p.remainingMs).toBeNull();
  });

  it("is complete at Ready, with the total time it took", () => {
    const at = { QUEUED: iso(0), PREPARING_DISK: iso(1), CONFIGURING: iso(12), STARTING: iso(17), FIRST_BOOT: iso(21), READY: iso(95) };
    const p = provisionProgress({ stage: "READY", startedAt: iso(0), failed: false, track: track(at) }, T0 + 999_000);
    expect(p).toMatchObject({ done: true, percent: 100, elapsedMs: 95_000, remainingMs: 0 });
    expect(p.steps.every((s) => s.state === "done")).toBe(true);
  });

  it("estimates from the median of recent builds once there are enough of them", () => {
    const build = (disk: number, boot: number) => ({
      QUEUED: iso(0),
      PREPARING_DISK: iso(1),
      CONFIGURING: iso(1 + disk),
      STARTING: iso(6 + disk),
      FIRST_BOOT: iso(9 + disk),
      READY: iso(9 + disk + boot),
    });
    expect(stageDurations(build(10, 60))).toEqual({ QUEUED: 1000, PREPARING_DISK: 10_000, CONFIGURING: 5000, STARTING: 3000, FIRST_BOOT: 60_000 });
    // A retry that skipped a step: the step before it runs to the next one reached.
    expect(stageDurations({ QUEUED: iso(0), CONFIGURING: iso(4) })).toEqual({ QUEUED: 4000 });

    const two = [build(10, 60), build(20, 70)];
    expect(PROVISION_HISTORY_MIN).toBe(3);
    expect(typicalProvisionMs("linux", two)).toEqual({ typicalMs: DEFAULT_PROVISION_MS.linux, samples: 0 });
    const three = typicalProvisionMs("linux", [...two, build(30, 200), { QUEUED: iso(0) }]);
    expect(three.samples).toBe(3);
    expect(three.typicalMs.PREPARING_DISK).toBe(20_000);
    expect(three.typicalMs.FIRST_BOOT).toBe(70_000);
  });

  it("asks a guest every 10 seconds at first and backs off to every 30", () => {
    expect(setupCheckIntervalMs(0)).toBe(10_000);
    expect(setupCheckIntervalMs(90_000)).toBe(15_000);
    expect(setupCheckIntervalMs(10 * 60_000)).toBe(30_000);
    expect(setupTimeoutMs("linux")).toBe(15 * 60_000);
    expect(setupTimeoutMs("windows")).toBe(25 * 60_000);
  });

  it("describes the steps for people and the API", () => {
    expect(provisionStageApi("PREPARING_DISK")).toBe("preparing_disk");
    expect(provisionStageDetail("PREPARING_DISK", "linux", "reinstall")).toMatch(/Erasing the old disk/);
    expect(provisionStageDetail("FIRST_BOOT", "linux")).toMatch(/cloud-init/);
    expect(provisionStageDetail("FIRST_BOOT", "windows")).toMatch(/Administrator password/);
    expect(formatClock(42_000)).toBe("0:42");
    expect(formatClock(3_725_000)).toBe("1:02:05");
  });
});
