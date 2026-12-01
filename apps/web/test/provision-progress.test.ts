import { describe, expect, it } from "vitest";
import { DEFAULT_PROVISION_MS, PROVISION_STAGES, provisionProgress, type ProvisionStage } from "@inrent/core";
import type { SerializedProvision } from "@inrent/services/vps";
import { shownStepCount, shownStepIndex, withoutFirstBoot } from "@/components/vps/provision-steps";

/** A blank server's build (installed from an ISO): no first boot, so no first-boot share in the estimate. */
const T0 = Date.parse("2026-12-01T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

function build(stage: ProvisionStage, firstBootMs: number): SerializedProvision {
  return {
    stage,
    startedAt: at(0),
    failed: false,
    kind: "create",
    track: {
      at: { QUEUED: at(0), PREPARING_DISK: at(3), CONFIGURING: at(18), STARTING: at(24), ...(stage === "READY" ? { READY: at(28) } : {}) },
      typicalMs: { ...DEFAULT_PROVISION_MS.linux, FIRST_BOOT: firstBootMs },
      samples: 0,
      kind: "create",
    },
  } as unknown as SerializedProvision;
}

describe("Blank server build progress", () => {
  it("leaves the first boot out of the time left, also for builds stored with the Linux estimate", () => {
    const now = T0 + 25_000;
    const blank = provisionProgress(withoutFirstBoot(build("STARTING", 90_000)), now);
    expect(blank.remainingMs).toBe(DEFAULT_PROVISION_MS.linux.STARTING - 1_000);
    // 25 s of a 28 s build, not 25 s of 118 s (a bar stalled near a quarter).
    expect(blank.percent).toBe(89);
    // A build that already stored no first boot is used as it is.
    const stored = build("STARTING", 0);
    expect(withoutFirstBoot(stored)).toBe(stored);
    // An ordinary server still counts it.
    expect(provisionProgress(build("STARTING", 90_000), now).remainingMs).toBe(DEFAULT_PROVISION_MS.linux.STARTING - 1_000 + 90_000);
  });

  it("numbers the steps without the first boot: Ready is step 5 of 5", () => {
    const ready = PROVISION_STAGES.indexOf("READY");
    expect(shownStepCount(true)).toBe(5);
    expect(shownStepIndex(ready, true) + 1).toBe(5);
    expect(shownStepIndex(PROVISION_STAGES.indexOf("STARTING"), true) + 1).toBe(4);
    expect(shownStepCount(false)).toBe(6);
    expect(shownStepIndex(ready, false) + 1).toBe(6);
  });
});
