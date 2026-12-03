import { describe, expect, it } from "vitest";
import {
  clampVpsOvercommit,
  vpsCapacityShrinkProblem,
  vpsNodeCapacityFigures,
  vpsReserveProblem,
  type VpsNodeSizing,
  type VpsNodeSold,
} from "../src/vpsCapacity";

// The production node: 40 cores, 64 GB RAM, 318 GB thin pool.
const pve: VpsNodeSizing = {
  cpuCores: 40,
  ramMb: 64048,
  diskGb: 318,
  reservedRamMb: 16384,
  reservedDiskGb: 150,
  cpuOvercommit: 2,
  ramOvercommit: 1,
};
const none: VpsNodeSold = { sharedVcpu: 0, dedicatedVcpu: 0, ramMb: 0, diskGb: 0 };

describe("Cloud VPS node capacity", () => {
  it("computes sellable totals the way placement does", () => {
    expect(vpsNodeCapacityFigures(pve, none)).toEqual({
      cpu: { total: 80, used: 0 },
      ramMb: { total: 47664, used: 0 },
      diskGb: { total: 168, used: 0 },
    });
    // 2.5 shared vCPUs per core sells 100 vCPU; a dedicated vCPU costs a whole core's worth.
    const f = vpsNodeCapacityFigures(
      { ...pve, cpuOvercommit: 2.5 },
      { sharedVcpu: 3, dedicatedVcpu: 2, ramMb: 4096, diskGb: 60 },
    );
    expect(f.cpu).toEqual({ total: 100, used: 8 });
    expect(vpsNodeCapacityFigures({ ...pve, reservedRamMb: 70000 }, none).ramMb.total).toBe(0);
  });

  it("clamps overcommit and rejects non-numbers", () => {
    expect(clampVpsOvercommit("cpu", 20)).toBe(8);
    expect(clampVpsOvercommit("cpu", 0.5)).toBe(1);
    expect(clampVpsOvercommit("ram", 1.5)).toBe(1.5);
    expect(clampVpsOvercommit("ram", 3)).toBe(2);
    expect(clampVpsOvercommit("cpu", Number.NaN)).toBeNull();
    expect(clampVpsOvercommit("ram", Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("bounds the reserves by the node's hardware", () => {
    expect(vpsReserveProblem(pve)).toBeNull();
    expect(vpsReserveProblem({ ...pve, reservedRamMb: 0, reservedDiskGb: 0 })).toBeNull();
    expect(vpsReserveProblem({ ...pve, reservedRamMb: 64048 - 1024 })).toBeNull();
    expect(vpsReserveProblem({ ...pve, reservedRamMb: 64048 - 1023 })).toMatch(
      /Reserved RAM .* 0 to 63024/,
    );
    expect(vpsReserveProblem({ ...pve, reservedRamMb: -1 })).toMatch(/Reserved RAM/);
    expect(vpsReserveProblem({ ...pve, reservedRamMb: 1.5 })).toMatch(/whole number/);
    expect(vpsReserveProblem({ ...pve, reservedDiskGb: 318 })).toMatch(/Reserved disk .* 0 to 317/);
    expect(vpsReserveProblem({ ...pve, reservedDiskGb: Number.NaN })).toMatch(/Reserved disk/);
  });

  it("refuses settings that leave less to sell than is sold, unless no worse than before", () => {
    const sold: VpsNodeSold = { sharedVcpu: 60, dedicatedVcpu: 0, ramMb: 40 * 1024, diskGb: 150 };
    expect(vpsCapacityShrinkProblem(pve, { ...pve, cpuOvercommit: 1.25 }, sold)).toBe(
      "CPU: these settings leave 50 vCPU to sell, but 60 vCPU are already sold on this node.",
    );
    expect(vpsCapacityShrinkProblem(pve, { ...pve, reservedRamMb: 32768 }, sold)).toMatch(
      /^RAM: these settings leave 30\.5 GB to sell, but 40 GB are already sold/,
    );
    expect(vpsCapacityShrinkProblem(pve, { ...pve, reservedDiskGb: 170 }, sold)).toMatch(
      /^Disk: these settings leave 148 GB to sell, but 150 GB/,
    );
    // A dedicated vCPU counts as cpuOvercommit units, so the sold figure moves with the factor too.
    const mixed: VpsNodeSold = { ...none, sharedVcpu: 20, dedicatedVcpu: 30 };
    expect(vpsCapacityShrinkProblem(pve, { ...pve, cpuOvercommit: 1.5 }, mixed)).toBe(
      "CPU: these settings leave 60 vCPU to sell, but 65 vCPU are already sold on this node.",
    );
    expect(vpsCapacityShrinkProblem(pve, { ...pve, cpuOvercommit: 2.5 }, sold)).toBeNull();
    // Already oversold (hardware shrank): a change that does not make it worse goes through.
    const shrunk = { ...pve, diskGb: 200 };
    expect(vpsCapacityShrinkProblem(shrunk, { ...shrunk, reservedDiskGb: 100 }, sold)).toBeNull();
    expect(vpsCapacityShrinkProblem(shrunk, { ...shrunk, cpuOvercommit: 2.5 }, sold)).toBeNull();
  });
});
