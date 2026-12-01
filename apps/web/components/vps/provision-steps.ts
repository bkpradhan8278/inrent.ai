import { PROVISION_STAGES } from "@inrent/core";
import type { SerializedProvision } from "@inrent/services/vps";

/** Step numbering and estimates for the build progress views (provision-progress.tsx). */

/**
 * A blank server's build has no first boot to watch: that step takes no time in its estimate.
 * (Builds recorded before blank builds stored that themselves still carry the Linux estimate.)
 */
export function withoutFirstBoot(p: SerializedProvision): SerializedProvision {
  return p.track.typicalMs.FIRST_BOOT === 0
    ? p
    : { ...p, track: { ...p.track, typicalMs: { ...p.track.typicalMs, FIRST_BOOT: 0 } } };
}

/**
 * Where a step sits among the steps shown: a blank server's list leaves out the first boot, so
 * the steps after it move up one.
 */
export function shownStepIndex(index: number, installer: boolean): number {
  const fb = PROVISION_STAGES.indexOf("FIRST_BOOT");
  return installer && index > fb ? index - 1 : index;
}

/** How many steps are shown: a blank server's list leaves out the first boot. */
export function shownStepCount(installer: boolean): number {
  return installer ? PROVISION_STAGES.length - 1 : PROVISION_STAGES.length;
}

/** Whether a build is a blank server's, from its stored estimate (when the caller cannot say). */
export function looksInstaller(p: SerializedProvision): boolean {
  return p.track.typicalMs.FIRST_BOOT === 0;
}
