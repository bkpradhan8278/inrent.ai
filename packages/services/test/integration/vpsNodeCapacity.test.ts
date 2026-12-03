import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@inrent/db";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { updateVpsNode, vpsAdminOverview } from "../../src/vps/admin";

/**
 * A node's capacity settings (shared vCPUs per core, RAM overcommit, reserved RAM and disk) edited
 * by staff against a real database: saved and audited with before/after values, reserves bounded
 * by the hardware, changes refused when they would leave less to sell than is already sold, the
 * overcommit clamps, and the platform permission.
 */
beforeEach(() => resetDatabase());
afterAll(() => prisma.$disconnect());

async function setup() {
  const region = await prisma.vpsRegion.create({
    data: { slug: "in-test-1", name: "Test region", city: "Testpur" },
  });
  // Shaped like the production host (64 GB RAM, 318 GB thin pool) with fewer cores, so one
  // server can fill the CPU.
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId: region.id,
      driver: "SIMULATOR",
      status: "ONLINE",
      accepting: true,
      cpuCores: 4,
      cpuThreads: 8,
      ramMb: 64048,
      diskGb: 318,
      reservedRamMb: 8192,
      reservedDiskGb: 50,
      cpuOvercommit: 2,
      ramOvercommit: 1,
      driverConfig: {},
    },
  });
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  const customer = await createUser();
  const { org } = await createOrg(customer.id);
  return { region, node, admin, customer, org };
}

/** A live server of this size on the node (capacity counts rows, not VMs). */
async function sell(
  s: Awaited<ReturnType<typeof setup>>,
  size: { vcpu: number; ramMb: number; diskGb: number },
  deleted = false,
) {
  await prisma.vpsInstance.create({
    data: {
      organizationId: s.org.id,
      regionId: s.region.id,
      nodeId: s.node.id,
      name: `srv-${Math.random().toString(36).slice(2, 8)}`,
      hostname: "srv",
      ...size,
      bandwidthGb: 1000,
      priceMonthlyCents: 100_000,
      ...(deleted ? { deletedAt: new Date() } : {}),
    },
  });
}

const audits = (nodeId: string) =>
  prisma.auditLog.findMany({
    where: { action: "vps.node_updated", targetId: nodeId },
    orderBy: { createdAt: "asc" },
  });

describe("Cloud VPS node capacity settings", () => {
  it("saves the reserves and audits each changed field's before and after value", async () => {
    const s = await setup();
    await updateVpsNode(s.admin.id, s.node.id, {
      reservedRamMb: 16384,
      reservedDiskGb: 150,
      cpuOvercommit: 2.5,
      ramOvercommit: 1, // unchanged: not recorded
    });
    const row = await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } });
    expect(row).toMatchObject({
      reservedRamMb: 16384,
      reservedDiskGb: 150,
      cpuOvercommit: 2.5,
      ramOvercommit: 1,
    });
    const [a] = await audits(s.node.id);
    expect(a?.actorId).toBe(s.admin.id);
    expect(a?.metadata).toEqual({
      capacity: {
        cpuOvercommit: { from: 2, to: 2.5 },
        reservedRamMb: { from: 8192, to: 16384 },
        reservedDiskGb: { from: 50, to: 150 },
      },
    });

    // The console shows the new settings and what they leave to sell.
    const overview = await vpsAdminOverview(s.admin.id);
    const n = overview.nodes.find((x) => x.id === s.node.id)!;
    expect(n).toMatchObject({ reservedRamMb: 16384, reservedDiskGb: 150, cpuOvercommit: 2.5 });
    expect(n.capacity).toMatchObject({
      cpu: { total: 10, used: 0 },
      ramMb: { total: 64048 - 16384, used: 0 },
      diskGb: { total: 168, used: 0 },
      sold: { sharedVcpu: 0, dedicatedVcpu: 0, ramMb: 0, diskGb: 0 },
    });

    // Fields sent with their current value are not recorded as changes.
    await updateVpsNode(s.admin.id, s.node.id, { notes: "rack A", reservedDiskGb: 150 });
    const [, b] = await audits(s.node.id);
    expect(b?.metadata).toEqual({ notes: "rack A" });
  });

  it("rejects reserves outside what the hardware allows, and saves nothing", async () => {
    const s = await setup();
    const cases: [Parameters<typeof updateVpsNode>[2], RegExp][] = [
      [{ reservedRamMb: 64048 - 1023 }, /Reserved RAM .*0 to 63024/],
      [{ reservedRamMb: -1 }, /Reserved RAM/],
      [{ reservedRamMb: 1.5 }, /Reserved RAM must be a whole number/],
      [{ reservedRamMb: Number.NaN }, /Reserved RAM must be a whole number/],
      [{ reservedDiskGb: 318 }, /Reserved disk .*0 to 317/],
      [{ reservedDiskGb: -5 }, /Reserved disk/],
      [{ reservedDiskGb: 10.5 }, /Reserved disk must be a whole number/],
      [{ cpuOvercommit: Number.NaN }, /Shared vCPUs per core must be a number/],
      [{ ramOvercommit: Number.POSITIVE_INFINITY }, /RAM overcommit must be a number/],
    ];
    for (const [input, message] of cases) {
      await expect(updateVpsNode(s.admin.id, s.node.id, input)).rejects.toThrow(message);
    }
    // The edges are allowed.
    await updateVpsNode(s.admin.id, s.node.id, {
      reservedRamMb: 64048 - 1024,
      reservedDiskGb: 317,
    });
    await updateVpsNode(s.admin.id, s.node.id, { reservedRamMb: 0, reservedDiskGb: 0 });
    const row = await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } });
    expect(row).toMatchObject({ reservedRamMb: 0, reservedDiskGb: 0, cpuOvercommit: 2 });
    expect(await audits(s.node.id)).toHaveLength(2);
  });

  it("refuses a change that leaves less to sell than is already sold", async () => {
    const s = await setup();
    // 6 vCPU of 8, 48 GB of 54.5 GB, 200 GB of 268 GB. A deleted server does not count.
    await sell(s, { vcpu: 6, ramMb: 49152, diskGb: 200 });
    await sell(s, { vcpu: 8, ramMb: 65536, diskGb: 300 }, true);

    await expect(updateVpsNode(s.admin.id, s.node.id, { cpuOvercommit: 1.25 })).rejects.toThrow(
      "CPU: these settings leave 5 vCPU to sell, but 6 vCPU are already sold on this node.",
    );
    await expect(updateVpsNode(s.admin.id, s.node.id, { reservedRamMb: 16384 })).rejects.toThrow(
      "RAM: these settings leave 46.5 GB to sell, but 48 GB are already sold on this node.",
    );
    await expect(updateVpsNode(s.admin.id, s.node.id, { reservedDiskGb: 150 })).rejects.toThrow(
      "Disk: these settings leave 168 GB to sell, but 200 GB are already sold on this node.",
    );
    // One bad field fails the whole change: nothing is saved, nothing is audited.
    await expect(
      updateVpsNode(s.admin.id, s.node.id, { reservedRamMb: 4096, reservedDiskGb: 150 }),
    ).rejects.toThrow(/^Disk:/);
    expect(await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } })).toMatchObject({
      cpuOvercommit: 2,
      reservedRamMb: 8192,
      reservedDiskGb: 50,
    });
    expect(await audits(s.node.id)).toHaveLength(0);

    // Down to exactly what is sold is fine.
    await updateVpsNode(s.admin.id, s.node.id, { cpuOvercommit: 1.5, reservedDiskGb: 118 });
    expect(await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } })).toMatchObject({
      cpuOvercommit: 1.5,
      reservedDiskGb: 118,
    });

    // Already oversold (the hardware shrank): a change that does not make it worse still saves.
    await prisma.vpsNode.update({ where: { id: s.node.id }, data: { diskGb: 250 } });
    await updateVpsNode(s.admin.id, s.node.id, { reservedDiskGb: 100 });
    await expect(updateVpsNode(s.admin.id, s.node.id, { reservedDiskGb: 120 })).rejects.toThrow(
      /^Disk: these settings leave 130 GB/,
    );
  });

  it("keeps clamping the overcommit factors", async () => {
    const s = await setup();
    await updateVpsNode(s.admin.id, s.node.id, { cpuOvercommit: 20, ramOvercommit: 5 });
    expect(await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } })).toMatchObject({
      cpuOvercommit: 8,
      ramOvercommit: 2,
    });
    await updateVpsNode(s.admin.id, s.node.id, { cpuOvercommit: 0.1, ramOvercommit: 0.5 });
    expect(await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } })).toMatchObject({
      cpuOvercommit: 1,
      ramOvercommit: 1,
    });
    const [first] = await audits(s.node.id);
    expect(first?.metadata).toEqual({
      capacity: { cpuOvercommit: { from: 2, to: 8 }, ramOvercommit: { from: 1, to: 2 } },
    });
  });

  it("is for staff with compute:write only", async () => {
    const s = await setup();
    const support = await createUser({ platformRole: "SUPPORT" });
    for (const actor of [s.customer.id, support.id]) {
      await expect(
        updateVpsNode(actor, s.node.id, { reservedDiskGb: 100, cpuOvercommit: 3 }),
      ).rejects.toThrow(/permission|forbidden|not allowed/i);
    }
    expect(await prisma.vpsNode.findUniqueOrThrow({ where: { id: s.node.id } })).toMatchObject({
      reservedDiskGb: 50,
      cpuOvercommit: 2,
    });
    expect(await audits(s.node.id)).toHaveLength(0);
  });
});
