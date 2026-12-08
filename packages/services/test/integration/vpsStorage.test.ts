import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import * as email from "../../src/email";
import { closeRedis, getRedis } from "../../src/redis";
import { aad, encrypt } from "../../src/secrets";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { updateVpsNode, vpsAdminOverview } from "../../src/vps/admin";
import { createInstance } from "../../src/vps/instances";
import { claimVpsJob, collectVpsMetrics, runVpsJob } from "../../src/vps/jobs";
import { invalidateVpsCapsCache, setVpsMaxSnapshots } from "../../src/vps/limits";
import {
  backupNow,
  createSnapshot,
  resizeInstance,
  scheduleDailyBackups,
} from "../../src/vps/manage";
import {
  computeVpsStorageAlerts,
  notifyVpsStorageAlerts,
  STORAGE_FULL_BACKUP,
  STORAGE_FULL_BACKUP_SKIPPED,
  STORAGE_FULL_PLACEMENT,
  STORAGE_FULL_RESIZE,
  STORAGE_FULL_SNAPSHOT,
  storageLevelKey,
} from "../../src/vps/storage";
import { ProxmoxDriver, type NodeInfo } from "../../src/vps/virt";

/** Emails and other queued work: recorded instead of reaching Redis through BullMQ. */
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Queue: class {
      constructor(readonly name: string) {}
      async add() {
        return { id: "1" };
      }
      async close() {}
    },
  };
});

/**
 * Node storage against a real database (and Redis for alert dedupe): the VM disk storage setting
 * (proved through a faked Proxmox discovery before it is saved), the snapshot cap setting, and the
 * storage levels that hold back placement, disk growth, snapshots and backups and email staff.
 */
process.env.SIMULATOR_SPEED = "100000";
const RUPEE = 1_000_000_000n;
const TOKEN = "inrent@pve!control=0b1e5c8a-77aa-4f1c-9d2e-3a4b5c6d7e8f";

beforeEach(async () => {
  await resetDatabase();
  invalidateVpsCapsCache();
  const redis = getRedis();
  const keys = await redis.keys("inrent:vps:storage-level:*");
  if (keys.length) await redis.del(...keys);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await closeRedis();
  await prisma.$disconnect();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

async function region() {
  return prisma.vpsRegion.create({
    data: { slug: "in-test-1", name: "Test region", city: "Testpur" },
  });
}

/** A Proxmox node shaped like pve-01: 318 GB thin pool, backups on "local". */
async function proxmoxNode(regionId: string, overrides: { accepting?: boolean } = {}) {
  const id = randomUUID();
  return prisma.vpsNode.create({
    data: {
      id,
      name: "pve-01",
      regionId,
      driver: "PROXMOX",
      apiUrl: "https://10.0.0.5:8006",
      credentialsEnc: encrypt(TOKEN, aad.vpsNode(id)),
      driverConfig: {
        pveNode: "pve",
        storage: "local-lvm",
        backupStorage: "backup-hdd",
        tlsFingerprint: "AB".repeat(32),
      },
      status: "ONLINE",
      accepting: overrides.accepting ?? false,
      cpuModel: "Xeon Gold 6138",
      cpuCores: 40,
      cpuThreads: 80,
      ramMb: 64048,
      diskGb: 318,
      reservedRamMb: 8192,
      reservedDiskGb: 110,
    },
  });
}

/** What Proxmox reports once VM disks point at the new 960 GB SSD pool. */
const SSD_INFO: NodeInfo = {
  cpuModel: "Xeon Gold 6138",
  cpuCores: 40,
  cpuThreads: 80,
  ramMb: 64048,
  diskGb: 860,
  version: "Proxmox VE 9.2.2",
  firewallEnforced: true,
  backupStorage: { type: "dir", shared: false },
  vmStorage: { type: "lvmthin", active: true, content: ["images", "rootdir"] },
};

/** Fakes discovery; records the VM disk storage each call was made with. */
function fakeDiscover(result: NodeInfo | Error = SSD_INFO) {
  const storages: string[] = [];
  const spy = vi.spyOn(ProxmoxDriver.prototype, "discover").mockImplementation(async function (
    this: ProxmoxDriver,
  ) {
    storages.push((this as unknown as { cfg: { storage: string } }).cfg.storage);
    if (result instanceof Error) throw result;
    return result;
  });
  return { spy, storages };
}

const nodeAudits = (nodeId: string) =>
  prisma.auditLog.findMany({ where: { action: "vps.node_updated", targetId: nodeId } });

/** A simulator catalog customers can order from: one node, one image, plans and three IPs. */
async function catalog() {
  const r = await region();
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId: r.id,
      driver: "SIMULATOR",
      status: "ONLINE",
      accepting: true,
      cpuCores: 16,
      cpuThreads: 32,
      ramMb: 65536,
      diskGb: 1000,
    },
  });
  const image = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: image.id, templateRef: "9000" },
  });
  const plan = (slug: string, vcpu: number, ramMb: number, diskGb: number) =>
    prisma.vpsPlan.create({
      data: {
        slug,
        name: slug,
        vcpu,
        ramMb,
        diskGb,
        bandwidthGb: 1000,
        priceMonthlyCents: 73_000 * vcpu,
      },
    });
  await plan("small", 1, 1024, 20);
  await plan("small-plus", 2, 2048, 20); // same disk: may move while the pool is full
  await plan("big", 2, 2048, 40); // bigger disk
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12"].map((address) => ({
      regionId: r.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano: 10_000n * RUPEE });
  return { region: r, node, user, org };
}

async function drain(max = 20) {
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({
      where: { status: "QUEUED" },
      data: { runAt: new Date(Date.now() - 1000) },
    });
    const job = await claimVpsJob();
    if (!job) return;
    await runVpsJob(job);
  }
}

async function runningServer(c: Awaited<ReturnType<typeof catalog>>, name = "web-1") {
  const { instance } = await createInstance(c.user.id, c.org.id, {
    name,
    region: "in-test-1",
    image: "ubuntu-24-04",
    plan: "small",
  });
  await drain();
  return prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } });
}

/** Replaces the node's metrics with one reading taken `ageMs` ago. */
async function metric(
  nodeId: string,
  m: { vm?: [number, number | null]; backup?: [number, number] | null },
  ageMs = 0,
) {
  await prisma.vpsNodeMetric.deleteMany({ where: { nodeId } });
  await prisma.vpsNodeMetric.create({
    data: {
      nodeId,
      ts: new Date(Date.now() - ageMs),
      cpuPct: 5,
      ramUsedMb: 4096,
      diskUsedGb: m.vm?.[0] ?? 10,
      diskTotalGb: m.vm ? m.vm[1] : 1000,
      backupUsedGb: m.backup ? m.backup[0] : null,
      backupTotalGb: m.backup ? m.backup[1] : null,
    },
  });
}

// ── (1) VM disk storage setting ──────────────────────────────────────────────

describe("VM disk storage setting", () => {
  it("is refused while the node accepts orders, without asking the node", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id, { accepting: true });
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const { spy } = fakeDiscover();
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /Turn off Accepting on this node first/,
    );
    expect(spy).not.toHaveBeenCalled();
    // Accepting in the same change is refused as well.
    await prisma.vpsNode.update({ where: { id: node.id }, data: { accepting: false } });
    await expect(
      updateVpsNode(admin.id, node.id, { storage: "ssd-data", accepting: true }),
    ).rejects.toThrow(/Turn off Accepting/);
    expect(
      (await prisma.vpsNode.findUniqueOrThrow({ where: { id: node.id } })).driverConfig,
    ).toMatchObject({
      storage: "local-lvm",
    });
    expect(await nodeAudits(node.id)).toHaveLength(0);
  });

  it("is refused while the node has a live server (a deleted one does not count)", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const { org } = await createOrg(admin.id);
    const server = (deletedAt: Date | null) =>
      prisma.vpsInstance.create({
        data: {
          organizationId: org.id,
          regionId: r.id,
          nodeId: node.id,
          name: `srv-${Math.random().toString(36).slice(2, 8)}`,
          hostname: "srv",
          vcpu: 1,
          ramMb: 1024,
          diskGb: 20,
          bandwidthGb: 1000,
          priceMonthlyCents: 0,
          staffTest: true,
          deletedAt,
        },
      });
    await server(new Date());
    const live = await server(null);
    const { spy } = fakeDiscover();
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /This node has 1 server \(staff test servers included\) whose disks are on local-lvm.*delete them first/,
    );
    expect(spy).not.toHaveBeenCalled();
    // Once it is deleted the change goes through.
    await prisma.vpsInstance.update({ where: { id: live.id }, data: { deletedAt: new Date() } });
    await updateVpsNode(admin.id, node.id, { storage: "ssd-data" });
  });

  it("must differ from the backup storage, and must be a storage ID", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const { spy } = fakeDiscover();
    await expect(updateVpsNode(admin.id, node.id, { storage: "backup-hdd" })).rejects.toThrow(
      /Backups would be written to the same storage as the servers' disks \(backup-hdd\)/,
    );
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd data!" })).rejects.toThrow(
      /Enter the Proxmox storage ID/,
    );
    expect(spy).not.toHaveBeenCalled();
    const sim = await prisma.vpsNode.create({
      data: {
        name: "sim-01",
        regionId: r.id,
        driver: "SIMULATOR",
        cpuCores: 4,
        ramMb: 8192,
        diskGb: 100,
      },
    });
    await expect(updateVpsNode(admin.id, sim.id, { storage: "ssd-data" })).rejects.toThrow(
      /Only Proxmox nodes/,
    );
  });

  it("reads the new storage from the node, saves it with the disk size it reports, and audits both", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    await prisma.vpsNode.update({
      where: { id: node.id },
      data: { status: "OFFLINE", lastError: "old" },
    });
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const { storages } = fakeDiscover();
    await updateVpsNode(admin.id, node.id, { storage: " ssd-data " });
    expect(storages).toEqual(["ssd-data"]); // proved against the NEW storage
    const row = await prisma.vpsNode.findUniqueOrThrow({ where: { id: node.id } });
    expect(row).toMatchObject({ diskGb: 860, status: "ONLINE", lastError: null, accepting: false });
    expect(row.driverConfig).toMatchObject({
      storage: "ssd-data",
      backupStorage: "backup-hdd",
      pveNode: "pve",
      backupStorageInfo: { type: "dir", shared: false },
    });
    const [a] = await nodeAudits(node.id);
    expect(a?.actorId).toBe(admin.id);
    expect(a?.metadata).toEqual({
      storage: { from: "local-lvm", to: "ssd-data" },
      diskGb: { from: 318, to: 860 },
    });
    // The console shows what is left to sell from the new pool (860 − 110 reserved).
    const n = (await vpsAdminOverview(admin.id)).nodes.find((x) => x.id === node.id)!;
    expect(n.capacity.diskGb).toEqual({ total: 750, used: 0 });

    // The same storage again is no change: nothing is read, nothing recorded about storage.
    const before = storages.length;
    await updateVpsNode(admin.id, node.id, { storage: "ssd-data" });
    expect(storages).toHaveLength(before);
    const audits = await nodeAudits(node.id);
    expect(audits.at(-1)?.metadata).toEqual({});
  });

  it("leaves everything unchanged when the node cannot read the storage", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    fakeDiscover(
      new Error(
        "Proxmox GET /nodes/pve/storage/ssd-data/status failed: 500 storage 'ssd-data' does not exist",
      ),
    );
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /Could not read storage "ssd-data" on the node: .*does not exist/,
    );
    // Inactive, no disk-image content, no space, or too small for the reserve: also refused.
    vi.restoreAllMocks();
    fakeDiscover({
      ...SSD_INFO,
      vmStorage: { type: "lvmthin", active: false, content: ["images"] },
    });
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /inactive/,
    );
    vi.restoreAllMocks();
    fakeDiscover({
      ...SSD_INFO,
      vmStorage: { type: "dir", active: true, content: ["backup", "iso"] },
    });
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /does not hold disk images/,
    );
    vi.restoreAllMocks();
    fakeDiscover({ ...SSD_INFO, diskGb: 0 });
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /no space/,
    );
    vi.restoreAllMocks();
    fakeDiscover({ ...SSD_INFO, diskGb: 100 });
    await expect(updateVpsNode(admin.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /Storage "ssd-data" has 100 GB\. Reserved disk .*Lower the reserve in Capacity first/,
    );
    const row = await prisma.vpsNode.findUniqueOrThrow({ where: { id: node.id } });
    expect(row).toMatchObject({ diskGb: 318, cpuCores: 40, status: "ONLINE" });
    expect(row.driverConfig).toEqual(node.driverConfig);
    expect(await nodeAudits(node.id)).toHaveLength(0);
  });

  it("is for staff with compute:write only", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    const support = await createUser({ platformRole: "SUPPORT" });
    const { spy } = fakeDiscover();
    await expect(updateVpsNode(support.id, node.id, { storage: "ssd-data" })).rejects.toThrow(
      /permission|forbidden|not allowed/i,
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

// ── (2) Snapshot cap ─────────────────────────────────────────────────────────

describe("Snapshot cap setting", () => {
  it("defaults to one snapshot per server, keeps snapshots above a lowered cap, and can turn snapshots off", async () => {
    const c = await catalog();
    const s = await runningServer(c);
    await createSnapshot(c.user.id, c.org.id, s.id, "first");
    await drain();
    await expect(createSnapshot(c.user.id, c.org.id, s.id, "second")).rejects.toThrow(
      "A server can keep 1 snapshot. Delete one first.",
    );

    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    await setVpsMaxSnapshots(admin.id, 3);
    await createSnapshot(c.user.id, c.org.id, s.id, "second");
    await drain();
    await createSnapshot(c.user.id, c.org.id, s.id, "third");
    await drain();

    // Lowered to 1: the three snapshots are kept, a new one is refused with what to do.
    await setVpsMaxSnapshots(admin.id, 1);
    await expect(createSnapshot(c.user.id, c.org.id, s.id, "fourth")).rejects.toThrow(
      "A server can keep 1 snapshot. Delete 3 first.",
    );
    expect(
      await prisma.vpsSnapshot.count({
        where: { instanceId: s.id, kind: "SNAPSHOT", status: "READY" },
      }),
    ).toBe(3);

    await setVpsMaxSnapshots(admin.id, 0);
    await expect(createSnapshot(c.user.id, c.org.id, s.id, "x")).rejects.toThrow(
      "Snapshots are not available. Use backups instead.",
    );
    expect((await vpsAdminOverview(admin.id)).maxSnapshots).toBe(0);

    const audits = await prisma.auditLog.findMany({
      where: { action: "admin.vps_max_snapshots_updated" },
      orderBy: { createdAt: "asc" },
    });
    expect(audits.map((a) => a.metadata)).toEqual([
      { from: 1, to: 3 },
      { from: 3, to: 1 },
      { from: 1, to: 0 },
    ]);
  });

  it("accepts 0 to 5 from staff with compute:write only", async () => {
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    for (const bad of [-1, 6, 1.5, Number.NaN])
      await expect(setVpsMaxSnapshots(admin.id, bad)).rejects.toThrow(/whole number from 0 to 5/);
    const support = await createUser({ platformRole: "SUPPORT" });
    await expect(setVpsMaxSnapshots(support.id, 2)).rejects.toThrow(
      /permission|forbidden|not allowed/i,
    );
    expect(await prisma.platformSetting.count({ where: { key: "vps.max_snapshots" } })).toBe(0);
    await setVpsMaxSnapshots(admin.id, 5);
    expect(
      (await prisma.platformSetting.findUniqueOrThrow({ where: { key: "vps.max_snapshots" } }))
        .value,
    ).toBe("5");
  });
});

// ── (3) Storage protection ───────────────────────────────────────────────────

describe("Storage protection", () => {
  it("records the VM and backup storage of each node every minute", async () => {
    const c = await catalog();
    await collectVpsMetrics();
    const m = await prisma.vpsNodeMetric.findFirstOrThrow({ where: { nodeId: c.node.id } });
    expect(m).toMatchObject({ diskTotalGb: 1000, backupTotalGb: 1117 });
    expect(m.backupUsedGb).toBeGreaterThanOrEqual(0);
  });

  it("places no new server on a node whose VM storage is critical, and ignores stale readings", async () => {
    const c = await catalog();
    const order = (name: string) =>
      createInstance(c.user.id, c.org.id, {
        name,
        region: "in-test-1",
        image: "ubuntu-24-04",
        plan: "small",
      });

    await metric(c.node.id, { vm: [850, 1000] }); // 85 %: CRITICAL
    await expect(order("web-1")).rejects.toThrow(STORAGE_FULL_PLACEMENT);
    expect(await prisma.vpsInstance.count()).toBe(0);
    expect(await prisma.vpsIpAddress.count({ where: { status: "FREE" } })).toBe(3);

    await metric(c.node.id, { vm: [849, 1000] }); // 84.9 %: WARNING, still placed
    await expect(order("web-1")).resolves.toBeTruthy();

    // A reading older than ten minutes is not acted on.
    await metric(c.node.id, { vm: [990, 1000] }, 11 * 60_000);
    await expect(order("web-2")).resolves.toBeTruthy();

    // Rows from before the total was recorded use the node's size (1000 GB). (Two servers are
    // the new-account limit: retire them so only the storage can refuse.)
    await prisma.vpsInstance.updateMany({ data: { deletedAt: new Date() } });
    await metric(c.node.id, { vm: [900, null] });
    await expect(order("web-3")).rejects.toThrow(STORAGE_FULL_PLACEMENT);
  });

  it("refuses disk growth while the VM storage is critical, but lets CPU and memory change", async () => {
    const c = await catalog();
    const s = await runningServer(c);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { status: "STOPPED" } });
    await metric(c.node.id, { vm: [900, 1000] });
    await expect(resizeInstance(c.user.id, c.org.id, s.id, "big")).rejects.toThrow(
      STORAGE_FULL_RESIZE,
    );
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: s.id } })).diskGb).toBe(20);
    await resizeInstance(c.user.id, c.org.id, s.id, "small-plus");
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({
      vcpu: 2,
      diskGb: 20,
    });
  });

  it("refuses new snapshots while the VM storage is critical, also those already queued", async () => {
    const c = await catalog();
    const s = await runningServer(c);
    await metric(c.node.id, { vm: [860, 1000] });
    await expect(createSnapshot(c.user.id, c.org.id, s.id, "x")).rejects.toThrow(
      STORAGE_FULL_SNAPSHOT,
    );

    // Queued while there was room, run once the pool is full: it fails without touching the node.
    await metric(c.node.id, { vm: [100, 1000] });
    const { id } = await createSnapshot(c.user.id, c.org.id, s.id, "queued");
    await metric(c.node.id, { vm: [860, 1000] });
    await drain();
    expect((await prisma.vpsSnapshot.findUniqueOrThrow({ where: { id } })).status).toBe("ERROR");
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { kind: "snapshot.create", instanceId: s.id },
    });
    expect(job).toMatchObject({ status: "FAILED", error: STORAGE_FULL_SNAPSHOT });
  });

  it("stops manual and scheduled backups while the backup storage is critical, keeping existing ones", async () => {
    const c = await catalog();
    const s = await runningServer(c);
    await prisma.vpsInstance.update({ where: { id: s.id }, data: { backupsEnabled: true } });
    const old = await prisma.vpsSnapshot.create({
      data: {
        instanceId: s.id,
        kind: "BACKUP",
        name: "auto-old",
        automatic: true,
        status: "READY",
        driverRef: "backup-hdd:backup/vzdump-qemu-100.vma.zst",
        createdAt: new Date(Date.now() - 2 * 86_400_000),
      },
    });
    await metric(c.node.id, { vm: [100, 1000], backup: [960, 1117] }); // 85.9 %
    await expect(backupNow(c.user.id, c.org.id, s.id)).rejects.toThrow(STORAGE_FULL_BACKUP);

    // The daily backup is due: recorded as failed with the reason, nothing queued, nothing deleted.
    expect(await scheduleDailyBackups()).toBe(0);
    const skipped = await prisma.vpsSnapshot.findFirstOrThrow({
      where: { instanceId: s.id, kind: "BACKUP", id: { not: old.id } },
    });
    expect(skipped).toMatchObject({ status: "ERROR", automatic: true });
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { kind: "snapshot.create", instanceId: s.id },
    });
    expect(job).toMatchObject({
      status: "FAILED",
      error: STORAGE_FULL_BACKUP_SKIPPED,
      backup: true,
    });
    expect(await prisma.vpsSnapshot.findUnique({ where: { id: old.id } })).toMatchObject({
      status: "READY",
    });
    expect(skipped.name.endsWith("-skipped")).toBe(true);
    // Recorded (and the customer told) once per day, not on every run while the storage is full.
    expect(await scheduleDailyBackups()).toBe(0);
    expect(await prisma.vpsSnapshot.count({ where: { instanceId: s.id, kind: "BACKUP" } })).toBe(2);
    expect(
      await prisma.vpsJob.count({ where: { kind: "snapshot.create", instanceId: s.id } }),
    ).toBe(1);

    // The skip is not the day's backup: once the storage has room again the backup still runs.
    await metric(c.node.id, { vm: [100, 1000], backup: [100, 1117] });
    expect(await scheduleDailyBackups()).toBe(1);
    await prisma.vpsJob.deleteMany({ where: { instanceId: s.id, status: "QUEUED" } });
    await prisma.vpsSnapshot.deleteMany({
      where: { instanceId: s.id, status: "CREATING" },
    });

    // A backup queued before the storage filled up fails without writing anything.
    await metric(c.node.id, { vm: [100, 1000], backup: [100, 1117] });
    const { id } = await backupNow(c.user.id, c.org.id, s.id);
    await metric(c.node.id, { vm: [100, 1000], backup: [1000, 1117] });
    await drain();
    expect((await prisma.vpsSnapshot.findUniqueOrThrow({ where: { id } })).status).toBe("ERROR");
    expect(await prisma.vpsSnapshot.findUnique({ where: { id: old.id } })).toMatchObject({
      status: "READY",
    });
  });
});

// ── (3) Alerts ───────────────────────────────────────────────────────────────

describe("Storage alerts", () => {
  it("lists WARNING and CRITICAL storages, critical first", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    await metric(node.id, { vm: [240, 318], backup: [1000, 1117] });
    const alerts = await computeVpsStorageAlerts();
    expect(alerts.map((a) => [a.kind, a.severity, a.subject, a.pct])).toEqual([
      ["backup_storage", "critical", "pve-01 · backup-hdd", 89.5],
      ["vm_storage", "warning", "pve-01 · local-lvm", 75.5],
    ]);
    expect(alerts[0]!.message).toMatch(/stopped manual and scheduled backups/);
    // Stale readings raise nothing.
    await metric(node.id, { vm: [300, 318] }, 15 * 60_000);
    expect(await computeVpsStorageAlerts()).toEqual([]);
  });

  it("emails active admins once per level change, including the recovery", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    const superAdmin = await createUser({
      platformRole: "SUPER_ADMIN",
      email: "owner@inrent.test",
    });
    await createUser({ platformRole: "ADMIN", email: "ops@inrent.test" });
    // Not told: unverified, deleted, placeholder address, other staff roles, customers.
    const unverified = await createUser({ platformRole: "ADMIN", email: "new@inrent.test" });
    await prisma.user.update({ where: { id: unverified.id }, data: { emailVerified: false } });
    const gone = await createUser({ platformRole: "ADMIN", email: "gone@inrent.test" });
    await prisma.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await createUser({
      platformRole: "ADMIN",
      email: `919800000000@${email.PLACEHOLDER_EMAIL_DOMAIN}`,
    });
    await createUser({ platformRole: "SUPPORT", email: "support@inrent.test" });
    await createUser({ email: "customer@inrent.test" });
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    const sent = () => send.mock.calls.map(([m]) => `${m.to}: ${m.subject}`);

    // First reading OK: remembered, nobody emailed.
    await metric(node.id, { vm: [100, 318], backup: [100, 1117] });
    expect(await notifyVpsStorageAlerts()).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    await metric(node.id, { vm: [250, 318], backup: [100, 1117] }); // 78.6 %
    const [warn] = await notifyVpsStorageAlerts();
    expect(warn).toMatchObject({
      storage: "vm",
      storageId: "local-lvm",
      from: "OK",
      to: "WARNING",
      emailed: 2,
    });
    expect(sent()).toEqual([
      "owner@inrent.test: [INRENT WARNING] VM disk storage on pve-01 is WARNING: 78.6% full",
      "ops@inrent.test: [INRENT WARNING] VM disk storage on pve-01 is WARNING: 78.6% full",
    ]);
    const text = send.mock.calls[0]![0].text;
    expect(text).toContain("250 of 318 GB (78.6%)");
    expect(text).toContain("What INRENT is doing: Nothing is refused yet.");
    expect(text).toContain("What to do:");

    // Same level on the next runs: no more email.
    send.mockClear();
    expect(await notifyVpsStorageAlerts()).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    await metric(node.id, { vm: [280, 318], backup: [100, 1117] }); // 88 %
    expect((await notifyVpsStorageAlerts()).map((c) => [c.from, c.to])).toEqual([
      ["WARNING", "CRITICAL"],
    ]);
    expect(send.mock.calls[0]![0].subject).toBe(
      "[INRENT CRITICAL] VM disk storage on pve-01 is CRITICAL: 88.1% full",
    );
    expect(send.mock.calls[0]![0].text).toContain(
      "INRENT has stopped placing new servers on this node",
    );

    // No recent reading (node offline): the last level stands, nothing is sent.
    send.mockClear();
    await metric(node.id, { vm: [10, 318] }, 20 * 60_000);
    expect(await notifyVpsStorageAlerts()).toEqual([]);

    // Recovery is reported too.
    await metric(node.id, { vm: [100, 318], backup: [100, 1117] });
    const [ok] = await notifyVpsStorageAlerts();
    expect(ok).toMatchObject({ from: "CRITICAL", to: "OK", emailed: 2 });
    expect(send.mock.calls[0]![0].subject).toBe(
      "[INRENT OK] VM disk storage on pve-01 is back to OK: 31.4% full",
    );
    expect(send.mock.calls.map(([m]) => m.to)).toEqual([superAdmin.email, "ops@inrent.test"]);
    expect(await getRedis().get(storageLevelKey(node.id, "vm"))).toBe("OK");
  });

  it("reports a storage already WARNING on its first reading, and retries a change nobody was told about", async () => {
    const r = await region();
    const node = await proxmoxNode(r.id);
    await createUser({ platformRole: "SUPER_ADMIN", email: "owner@inrent.test" });
    const send = vi
      .spyOn(email.getEmailProvider(), "send")
      .mockRejectedValue(new Error("SMTP down"));
    const logged: string[] = [];
    await metric(node.id, { vm: [100, 318], backup: [900, 1117] }); // backup 80.6 %
    const [first] = await notifyVpsStorageAlerts((msg) => logged.push(msg));
    expect(first).toMatchObject({
      storage: "backup",
      storageId: "backup-hdd",
      from: "OK",
      to: "WARNING",
      emailed: 0,
    });
    expect(logged.some((l) => l.startsWith("vps storage alert email failed"))).toBe(true);
    expect(
      logged.some((l) =>
        l.startsWith("vps storage WARNING: pve-01 backup storage backup-hdd 80.6%"),
      ),
    ).toBe(true);
    // Nobody was told, so the next run tries again (and now succeeds).
    send.mockResolvedValue(undefined);
    const [again] = await notifyVpsStorageAlerts();
    expect(again).toMatchObject({ to: "WARNING", emailed: 1 });
    expect(await notifyVpsStorageAlerts()).toEqual([]);
  });
});
