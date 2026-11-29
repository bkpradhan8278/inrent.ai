/**
 * Per-plan disk and network limits for Cloud VPS, enforced by the hypervisor on every server of
 * the plan (Proxmox: iops_rd / iops_wr / mbps_rd / mbps_wr on the disk, rate= on the NIC). Null
 * means unlimited; for the network, a node may still have its own rate (driverConfig.rateMbps).
 * Shared by the admin panel (edit) and the services (validate, apply).
 */

export interface VpsPlanLimits {
  diskReadIops: number | null;
  diskWriteIops: number | null;
  diskReadMBps: number | null;
  diskWriteMBps: number | null;
  netRateMbps: number | null;
}

export const VPS_PLAN_LIMIT_FIELDS = [
  "diskReadIops",
  "diskWriteIops",
  "diskReadMBps",
  "diskWriteMBps",
  "netRateMbps",
] as const satisfies ReadonlyArray<keyof VpsPlanLimits>;

/** Label and accepted range of each limit. */
export const VPS_PLAN_LIMIT_BOUNDS: Record<
  keyof VpsPlanLimits,
  { label: string; unit: string; min: number; max: number }
> = {
  diskReadIops: { label: "Disk read", unit: "IOPS", min: 100, max: 1_000_000 },
  diskWriteIops: { label: "Disk write", unit: "IOPS", min: 100, max: 1_000_000 },
  diskReadMBps: { label: "Disk read", unit: "MB/s", min: 10, max: 100_000 },
  diskWriteMBps: { label: "Disk write", unit: "MB/s", min: 10, max: 100_000 },
  netRateMbps: { label: "Network", unit: "Mbit/s", min: 10, max: 100_000 },
};

export const VPS_NO_PLAN_LIMITS: VpsPlanLimits = {
  diskReadIops: null,
  diskWriteIops: null,
  diskReadMBps: null,
  diskWriteMBps: null,
  netRateMbps: null,
};

/** The first problem with a set of limits (as staff typed them), or null when they are fine. */
export function planLimitsProblem(input: Partial<VpsPlanLimits>): string | null {
  for (const key of VPS_PLAN_LIMIT_FIELDS) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    const b = VPS_PLAN_LIMIT_BOUNDS[key];
    if (!Number.isInteger(v) || v < b.min || v > b.max)
      return `${b.label} (${b.unit}): enter a whole number from ${b.min.toLocaleString("en-IN")} to ${b.max.toLocaleString("en-IN")}, or leave it empty for no limit.`;
  }
  return null;
}

/** The limits of a plan row (or none for a server without a plan). */
export function planLimitsOf(plan: Partial<VpsPlanLimits> | null | undefined): VpsPlanLimits {
  if (!plan) return { ...VPS_NO_PLAN_LIMITS };
  return {
    diskReadIops: plan.diskReadIops ?? null,
    diskWriteIops: plan.diskWriteIops ?? null,
    diskReadMBps: plan.diskReadMBps ?? null,
    diskWriteMBps: plan.diskWriteMBps ?? null,
    netRateMbps: plan.netRateMbps ?? null,
  };
}

/** A one-line summary for tables: "3,000/1,500 IOPS · 200/100 MB/s · 1,000 Mbit/s", or "Unlimited". */
export function formatPlanLimits(l: VpsPlanLimits): string {
  const n = (v: number | null) => (v === null ? "∞" : v.toLocaleString("en-IN"));
  const parts: string[] = [];
  if (l.diskReadIops !== null || l.diskWriteIops !== null)
    parts.push(`${n(l.diskReadIops)}/${n(l.diskWriteIops)} IOPS`);
  if (l.diskReadMBps !== null || l.diskWriteMBps !== null)
    parts.push(`${n(l.diskReadMBps)}/${n(l.diskWriteMBps)} MB/s`);
  if (l.netRateMbps !== null) parts.push(`${n(l.netRateMbps)} Mbit/s`);
  return parts.length ? parts.join(" · ") : "Unlimited";
}
