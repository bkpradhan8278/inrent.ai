/**
 * How much of a Cloud VPS node (a physical server) can be sold, shared by the control plane
 * (packages/services/src/vps/instances.ts nodeCapacity, and updateVpsNode which refuses settings
 * that would leave less than is already sold) and the admin console's Capacity dialog (preview).
 *
 * - CPU is counted in "vCPU units": a shared vCPU is one unit; a dedicated vCPU is `cpuOvercommit`
 *   units because it takes a whole core out of the shared pool. Sellable = cores × cpuOvercommit.
 * - RAM: (installed − reserved) × ramOvercommit. The reserve covers the host, the INRENT app VM
 *   and each VM's own overhead.
 * - Disk: installed − reserved. The reserve covers the app VM, the templates and thin-pool headroom.
 */

export const VPS_MIN_CPU_OVERCOMMIT = 1;
export const VPS_MAX_CPU_OVERCOMMIT = 8;
export const VPS_MIN_RAM_OVERCOMMIT = 1;
export const VPS_MAX_RAM_OVERCOMMIT = 2;
/** The host always keeps at least this much RAM out of sale (reservedRamMb ≤ ramMb − this). */
export const VPS_MIN_UNRESERVED_RAM_MB = 1024;

/** The node settings that decide how much of it can be sold. */
export interface VpsNodeSizing {
  cpuCores: number;
  ramMb: number;
  diskGb: number;
  reservedRamMb: number;
  reservedDiskGb: number;
  cpuOvercommit: number;
  ramOvercommit: number;
}

/** What the live servers on a node add up to (deleted servers excluded). */
export interface VpsNodeSold {
  sharedVcpu: number;
  dedicatedVcpu: number;
  ramMb: number;
  diskGb: number;
}

export interface VpsNodeCapacityFigures {
  cpu: { total: number; used: number };
  ramMb: { total: number; used: number };
  diskGb: { total: number; used: number };
}

/** Sellable totals and what is sold, in vCPU units, MB of RAM and GB of disk. */
export function vpsNodeCapacityFigures(
  n: VpsNodeSizing,
  sold: VpsNodeSold,
): VpsNodeCapacityFigures {
  return {
    cpu: {
      total: Math.floor(n.cpuCores * n.cpuOvercommit),
      used: Math.ceil(sold.sharedVcpu + sold.dedicatedVcpu * n.cpuOvercommit),
    },
    ramMb: {
      total: Math.max(0, Math.floor((n.ramMb - n.reservedRamMb) * n.ramOvercommit)),
      used: sold.ramMb,
    },
    diskGb: { total: Math.max(0, n.diskGb - n.reservedDiskGb), used: sold.diskGb },
  };
}

/** Clamps an overcommit factor to its bounds; null when it is not a finite number. */
export function clampVpsOvercommit(kind: "cpu" | "ram", value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return kind === "cpu"
    ? Math.min(VPS_MAX_CPU_OVERCOMMIT, Math.max(VPS_MIN_CPU_OVERCOMMIT, value))
    : Math.min(VPS_MAX_RAM_OVERCOMMIT, Math.max(VPS_MIN_RAM_OVERCOMMIT, value));
}

/** Why the reserves are not allowed on a node of this size, or null. */
export function vpsReserveProblem(
  n: Pick<VpsNodeSizing, "ramMb" | "diskGb" | "reservedRamMb" | "reservedDiskGb">,
): string | null {
  const maxRam = n.ramMb - VPS_MIN_UNRESERVED_RAM_MB;
  if (!Number.isInteger(n.reservedRamMb) || n.reservedRamMb < 0 || n.reservedRamMb > maxRam)
    return maxRam < 0
      ? `This node has ${n.ramMb} MB of RAM, too little to sell from. Run Test to read its hardware again.`
      : `Reserved RAM must be a whole number of MB from 0 to ${maxRam} (the node has ${n.ramMb} MB; at least ${VPS_MIN_UNRESERVED_RAM_MB} MB must stay unreserved).`;
  const maxDisk = n.diskGb - 1;
  if (!Number.isInteger(n.reservedDiskGb) || n.reservedDiskGb < 0 || n.reservedDiskGb > maxDisk)
    return maxDisk < 0
      ? `This node reports no disk. Run Test to read its hardware again.`
      : `Reserved disk must be a whole number of GB from 0 to ${maxDisk} (the node has ${n.diskGb} GB).`;
  return null;
}

/**
 * Why new settings cannot be saved because they would leave less to sell than is already sold, or
 * null. A resource that is already oversold (e.g. after the hardware shrank) does not block a change
 * that leaves it no worse.
 */
export function vpsCapacityShrinkProblem(
  before: VpsNodeSizing,
  after: VpsNodeSizing,
  sold: VpsNodeSold,
): string | null {
  const b = vpsNodeCapacityFigures(before, sold);
  const a = vpsNodeCapacityFigures(after, sold);
  const worse = (k: keyof VpsNodeCapacityFigures) =>
    a[k].total < a[k].used && a[k].total - a[k].used < b[k].total - b[k].used;
  if (worse("cpu"))
    return `CPU: these settings leave ${a.cpu.total} vCPU to sell, but ${a.cpu.used} vCPU are already sold on this node.`;
  if (worse("ramMb"))
    return `RAM: these settings leave ${formatGb(a.ramMb.total)} GB to sell, but ${formatGb(a.ramMb.used)} GB are already sold on this node.`;
  if (worse("diskGb"))
    return `Disk: these settings leave ${a.diskGb.total} GB to sell, but ${a.diskGb.used} GB are already sold on this node.`;
  return null;
}

function formatGb(mb: number): string {
  const gb = mb / 1024;
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1);
}
