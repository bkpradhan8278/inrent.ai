/**
 * Cloud VPS transfer allowance (owner's rule, 2026-12-07): every server includes 1 TB a month,
 * inbound and outbound together. From 80% the customer and INRENT staff are told; once it is used
 * up the server runs at VPS_TRAFFIC_SLOW_MBPS until the next month. Nothing extra is charged and
 * the server is never stopped for it. Months are the billing months (UTC).
 */

/** Transfer included with every size, in GB (decimal: 1 TB = 1,000 GB). */
export const VPS_TRAFFIC_INCLUDED_GB = 1000;
export const VPS_TRAFFIC_WARN_PCT = 80;
/** Network speed of a server that has used its allowance, in Mbit/s. */
export const VPS_TRAFFIC_SLOW_MBPS = 10;

const GB = 1_000_000_000n;

export type VpsTrafficLevel = "OK" | "WARNING" | "OVER";

/** A server without an allowance (0 GB) is never warned about or slowed. */
export function vpsTrafficLevel(usedBytes: bigint, allowanceGb: number): VpsTrafficLevel {
  if (allowanceGb <= 0) return "OK";
  const allowance = BigInt(allowanceGb) * GB;
  if (usedBytes >= allowance) return "OVER";
  return usedBytes * 100n >= allowance * BigInt(VPS_TRAFFIC_WARN_PCT) ? "WARNING" : "OK";
}

/**
 * Bytes moved since the last reading of a hypervisor counter. Counters start again at zero when a
 * VM restarts, so a lower value means everything on it is new.
 */
export function vpsTrafficDelta(previous: bigint, current: bigint): bigint {
  return current >= previous ? current - previous : current;
}

/** When the allowance of a billing month ("2026-12") starts again. */
export function vpsTrafficResetsAt(month: string): Date {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1));
}

/** 812_400_000_000 → "812.4 GB"; 1_000_000_000_000 → "1 TB". */
export function formatTrafficBytes(bytes: number | bigint): string {
  const gb = Number(bytes) / 1e9;
  return gb >= 1000 ? `${Math.round(gb / 10) / 100} TB` : `${Math.round(gb * 10) / 10} GB`;
}
