import { describe, expect, it } from "vitest";
import { formatPlanLimits, planLimitsOf, planLimitsProblem, VPS_NO_PLAN_LIMITS } from "../src/vpsPlanLimits";

describe("Cloud VPS plan limits", () => {
  it("treats a plan without limits (or no plan) as unlimited", () => {
    expect(planLimitsOf(null)).toEqual(VPS_NO_PLAN_LIMITS);
    expect(planLimitsOf({ diskReadIops: 3000 })).toEqual({ ...VPS_NO_PLAN_LIMITS, diskReadIops: 3000 });
    expect(formatPlanLimits(VPS_NO_PLAN_LIMITS)).toBe("Unlimited");
  });

  it("accepts whole numbers in range and empty fields", () => {
    expect(planLimitsProblem(VPS_NO_PLAN_LIMITS)).toBeNull();
    expect(
      planLimitsProblem({ diskReadIops: 3000, diskWriteIops: 1500, diskReadMBps: 200, diskWriteMBps: 100, netRateMbps: 1000 }),
    ).toBeNull();
  });

  it("names the first field that is out of range or not a whole number", () => {
    expect(planLimitsProblem({ diskReadIops: 50 })).toMatch(/^Disk read \(IOPS\)/);
    expect(planLimitsProblem({ diskWriteMBps: 12.5 })).toMatch(/^Disk write \(MB\/s\)/);
    expect(planLimitsProblem({ netRateMbps: Number.NaN })).toMatch(/^Network \(Mbit\/s\)/);
    expect(planLimitsProblem({ netRateMbps: 200_000 })).toMatch(/^Network/);
  });

  it("summarises limits in one line", () => {
    expect(
      formatPlanLimits({ diskReadIops: 3000, diskWriteIops: null, diskReadMBps: null, diskWriteMBps: null, netRateMbps: 1000 }),
    ).toBe("3,000/∞ IOPS · 1,000 Mbit/s");
  });
});
