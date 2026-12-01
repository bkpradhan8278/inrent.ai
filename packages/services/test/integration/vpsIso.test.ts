import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { adminCreateTestServer, vpsAdminOverview } from "../../src/vps/admin";
import { createInstance, deleteInstance, instanceActivity, loadInstance, reinstallInstance, serializeInstance } from "../../src/vps/instances";
import {
  addCustomerIso,
  addLibraryIso,
  adminSetRescue,
  bootFromIso,
  deleteCustomerIso,
  deleteIsoAdmin,
  ejectIso,
  enterRescue,
  exitRescue,
  expireCustomerIsos,
  invalidateCustomerIsoSettingCache,
  isoOptions,
  listOrgIsos,
  retryIsoDownload,
  setCustomerIsoUrlsEnabled,
  updateLibraryIso,
} from "../../src/vps/iso";
import { claimVpsJob, runVpsJob, vpsHandlers, type VpsJobRow } from "../../src/vps/jobs";
import { backupNow, createSnapshot, resetRootPassword, restoreSnapshot, setBackups } from "../../src/vps/manage";
import { checkGuestSetup } from "../../src/vps/provision";
import { IsoUrlError, resolveIsoUrl } from "../../src/vps/isoUrl";
import type * as IsoUrlModule from "../../src/vps/isoUrl";
import { DriverError, SimulatorDriver, type BootMedia, type VmSpec } from "../../src/vps/virt";

/**
 * ISOs on Cloud VPS against a real database, on the simulator driver: the library (download jobs,
 * checksum, visibility, rescue image, delete refused while attached), the paid-organization rule,
 * boot from ISO and rescue mode (stop, attach, start; audit; email notice), blank servers
 * (no image, no password, no first-boot watch, reinstall to an image), customer ISOs behind their
 * setting, and expiry.
 */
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
// INRENT follows customer ISO links' redirects itself (isoUrl.ts, unit-tested): no network here.
vi.mock("../../src/vps/isoUrl", async (importOriginal) => {
  const actual = await importOriginal<typeof IsoUrlModule>();
  return { ...actual, resolveIsoUrl: vi.fn(async (url: string) => ({ url, sizeBytes: null })) };
});
process.env.SIMULATOR_SPEED = "100000";
const RUPEE = 1_000_000_000n;
const SHA = "ab".repeat(32);
// IP literals: the public-address check needs no DNS in tests.
const RESCUE_URL = "https://93.184.216.34/systemrescue-12.02-amd64.iso";
const UBUNTU_URL = "https://93.184.216.34/ubuntu-24.04.3-live-server-amd64.iso";

beforeEach(async () => {
  await resetDatabase();
  invalidateCustomerIsoSettingCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function setup() {
  const region = await prisma.vpsRegion.create({ data: { slug: "in-test-1", name: "Test region", city: "Testpur" } });
  const node = await prisma.vpsNode.create({
    data: {
      name: "sim-01",
      regionId: region.id,
      driver: "SIMULATOR",
      status: "ONLINE",
      accepting: true,
      cpuCores: 16,
      cpuThreads: 32,
      ramMb: 65536,
      diskGb: 2000,
      driverConfig: { nameservers: "1.1.1.1 9.9.9.9" },
    },
  });
  const ubuntu = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  await prisma.vpsNodeImage.create({ data: { nodeId: node.id, imageId: ubuntu.id, templateRef: "9002" } });
  await prisma.vpsPlan.create({
    data: { slug: "starter", name: "Starter", vcpu: 2, ramMb: 2048, diskGb: 50, bandwidthGb: 1000, priceMonthlyCents: 87_900 },
  });
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12", "203.0.113.13"].map((address) => ({
      regionId: region.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
  const customer = await createUser();
  const { org } = await createOrg(customer.id, { balanceNano: 10_000n * RUPEE });
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  await createOrg(admin.id, { balanceNano: 0n });
  return { node, customer, org, admin };
}

async function paid(organizationId: string) {
  await prisma.payment.create({
    data: {
      organizationId,
      provider: "RAZORPAY",
      providerPaymentId: `pay_${Math.random().toString(36).slice(2)}`,
      amountCents: 50_000,
      currency: "inr",
      creditsNano: 500n * RUPEE,
      status: "SUCCEEDED",
    },
  });
}

async function drain(max = 30) {
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    await runVpsJob(job);
  }
}

/** A library rescue ISO and an Ubuntu installer, downloaded and ready. */
async function library(adminId: string) {
  const rescue = await addLibraryIso(adminId, { name: "SystemRescue 12.02", url: RESCUE_URL, checksum: SHA, family: "linux", visible: false });
  const ubuntu = await addLibraryIso(adminId, { name: "Ubuntu 24.04 live server", url: UBUNTU_URL, checksum: `${SHA}  ubuntu.iso`, family: "linux", visible: true });
  await drain();
  await updateLibraryIso(adminId, rescue.id, { rescue: true });
  return { rescueId: rescue.id, ubuntuId: ubuntu.id };
}

async function running(customerId: string, orgId: string, name = "web-1") {
  const { instance } = await createInstance(customerId, orgId, { name, region: "in-test-1", image: "ubuntu-24-04", plan: "starter" });
  await drain();
  // Through its first boot (boot media changes wait for it).
  await checkGuestSetup();
  expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } })).guestSetupStartedAt).toBeNull();
  return instance.id;
}

describe("ISO library", () => {
  it("downloads a new ISO to every node as a job, verifying its checksum", async () => {
    const { admin, node } = await setup();
    const sim = vi.spyOn(SimulatorDriver.prototype, "downloadIso");
    const { id } = await addLibraryIso(admin.id, { name: "SystemRescue 12.02", url: RESCUE_URL, checksum: SHA.toUpperCase(), family: "linux", visible: false });
    const copy = await prisma.vpsNodeIso.findUniqueOrThrow({ where: { nodeId_isoId: { nodeId: node.id, isoId: id } } });
    expect(copy.status).toBe("DOWNLOADING");
    expect(await prisma.vpsJob.count({ where: { kind: "iso.download", status: "QUEUED" } })).toBe(1);
    await drain();
    expect(sim).toHaveBeenCalledWith(
      expect.objectContaining({ url: RESCUE_URL, checksum: SHA, checksumAlgorithm: "sha256", fileName: expect.stringMatching(/^inrent-lib-[0-9a-f]{8}-systemrescue-12.02\.iso$/) }),
    );
    const ready = await prisma.vpsNodeIso.findUniqueOrThrow({ where: { nodeId_isoId: { nodeId: node.id, isoId: id } } });
    expect(ready.status).toBe("READY");
    expect(ready.volid).toMatch(/^sim:iso\//);
    const audit = await prisma.auditLog.findFirst({ where: { action: "admin.vps_iso_added" } });
    expect(audit?.actorId).toBe(admin.id);
    // The admin overview lists it.
    expect((await vpsAdminOverview(admin.id)).isos.map((i) => [i.name, i.status])).toEqual([["SystemRescue 12.02", "READY"]]);
  });

  it("validates what staff enter, and refuses private addresses and Windows for customers", async () => {
    const { admin, customer } = await setup();
    const add = (o: Partial<Parameters<typeof addLibraryIso>[1]>) =>
      addLibraryIso(admin.id, { name: "X ISO", url: RESCUE_URL, checksum: SHA, family: "linux", visible: false, ...o });
    await expect(add({ checksum: "" })).rejects.toThrow(/SHA-256 or SHA-512/);
    await expect(add({ url: "http://93.184.216.34/a.iso" })).rejects.toThrow(/https/);
    await expect(add({ url: "https://10.0.0.5/a.iso" })).rejects.toThrow(/cannot be used/);
    await expect(add({ url: "https://192.168.1.16/a.iso" })).rejects.toThrow(/cannot be used/);
    await expect(add({ family: "windows", visible: true })).rejects.toThrow(/Windows ISOs cannot be offered/);
    await expect(add({ family: "macos" })).rejects.toThrow(/family/);
    await expect(addLibraryIso(customer.id, { name: "X ISO", url: RESCUE_URL, checksum: SHA, family: "linux", visible: true })).rejects.toThrow();
    const win = await add({ name: "Windows Server 2025", url: "https://93.184.216.34/win.iso", family: "windows" });
    await expect(updateLibraryIso(admin.id, win.id, { visible: true })).rejects.toThrow(/Windows ISOs cannot be offered/);
    await expect(updateLibraryIso(admin.id, win.id, { rescue: true })).rejects.toThrow(/rescue image/);
    // The same URL twice is refused.
    await add({});
    await expect(add({ name: "Again" })).rejects.toThrow(/already in the library/);
  });

  it("marks a failed download, and downloads it again on retry", async () => {
    const { admin, node } = await setup();
    const sim = vi.spyOn(SimulatorDriver.prototype, "downloadIso").mockRejectedValueOnce(
      new (await import("../../src/vps/virt")).DriverError("The downloaded file does not match the checksum", false),
    );
    const { id } = await addLibraryIso(admin.id, { name: "Broken", url: RESCUE_URL, checksum: SHA, family: "linux", visible: true });
    await drain();
    const failed = await prisma.vpsNodeIso.findUniqueOrThrow({ where: { nodeId_isoId: { nodeId: node.id, isoId: id } } });
    expect(failed).toMatchObject({ status: "FAILED", error: expect.stringMatching(/checksum/) });
    // A failed ISO is not offered.
    expect(await listOrgIsos("00000000-0000-4000-8000-000000000000")).toEqual([]);
    expect(await retryIsoDownload(admin.id, id)).toEqual({ queued: 1 });
    await drain();
    expect(sim).toHaveBeenCalledTimes(2);
    expect((await prisma.vpsNodeIso.findFirstOrThrow({ where: { isoId: id } })).status).toBe("READY");
  });

  it("keeps one rescue image", async () => {
    const { admin } = await setup();
    const { rescueId, ubuntuId } = await library(admin.id);
    await updateLibraryIso(admin.id, ubuntuId, { rescue: true });
    const rows = await prisma.vpsIso.findMany({ where: { rescue: true } });
    expect(rows.map((r) => r.id)).toEqual([ubuntuId]);
    expect(rescueId).not.toBe(ubuntuId);
  });
});

describe("Paid organizations only", () => {
  it("refuses boot from ISO, rescue and blank servers before the first payment, and explains why", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    const id = await running(customer.id, org.id);
    await expect(bootFromIso(customer.id, org.id, id, ubuntuId)).rejects.toThrow(/first payment/);
    await expect(enterRescue(customer.id, org.id, id)).rejects.toThrow(/first payment/);
    await expect(
      createInstance(customer.id, org.id, { name: "byo", region: "in-test-1", image: "", plan: "starter", iso: ubuntuId }),
    ).rejects.toThrow(/first payment/);
    expect((await isoOptions(org.id)).allowed).toBe(false);
    await paid(org.id);
    expect((await isoOptions(org.id)).allowed).toBe(true);
  });

  it("lets staff use ISOs on their own test servers without a payment", async () => {
    const { admin } = await setup();
    const { ubuntuId } = await library(admin.id);
    const t = await adminCreateTestServer(admin.id, { name: "byo-test", region: "in-test-1", image: "", plan: "starter", iso: ubuntuId });
    expect(t.rootPassword).toBeNull();
    await drain();
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: t.id } });
    expect(row).toMatchObject({ status: "RUNNING", imageId: null, bootMode: "ISO", isoId: ubuntuId, priceMonthlyCents: 0 });
  });
});

describe("Boot from ISO and rescue mode", () => {
  it("boots a server from an ISO ahead of its disk, then ejects it", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    const calls: Array<[string, BootMedia]> = [];
    vi.spyOn(SimulatorDriver.prototype, "setBootMedia").mockImplementation(async (_ref, _inst, media) => {
      calls.push(["set", media]);
    });
    const stop = vi.spyOn(SimulatorDriver.prototype, "stopVm");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    await bootFromIso(customer.id, org.id, id, ubuntuId, { ipHash: "h" });
    // One job at a time: a second request waits for the first.
    await expect(ejectIso(customer.id, org.id, id)).rejects.toThrow(/Another operation/);
    await drain();
    expect(calls).toEqual([["set", { isoVolid: expect.stringMatching(/^sim:iso\/inrent-lib-/), first: "cdrom" }]]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    let s = serializeInstance(await loadInstance(id, { organizationId: org.id }));
    expect(s.boot).toEqual({ mode: "ISO", iso: { id: ubuntuId, name: "Ubuntu 24.04 live server" } });
    expect(s.status).toBe("RUNNING");
    // The password is changed inside the server's own system: not while it boots an ISO.
    await expect(resetRootPassword(customer.id, org.id, id)).rejects.toThrow(/Eject it/);
    await ejectIso(customer.id, org.id, id);
    await drain();
    expect(calls.at(-1)).toEqual(["set", null]);
    s = serializeInstance(await loadInstance(id, { organizationId: org.id }));
    expect(s.boot).toEqual({ mode: "DISK", iso: null });
    expect((await instanceActivity(org.id, id)).slice(0, 2).map((a) => a.action)).toEqual(["boot:DISK", "boot:ISO"]);
    const audits = await prisma.auditLog.findMany({ where: { targetId: id, action: { in: ["vps.iso_boot", "vps.iso_ejected"] } }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => a.action)).toEqual(["vps.iso_boot", "vps.iso_ejected"]);
  });

  it("enters and exits rescue mode with an email notice each way", async () => {
    const { admin, customer, org } = await setup();
    await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    await enterRescue(customer.id, org.id, id);
    await expect(enterRescue(customer.id, org.id, id)).rejects.toThrow(/Another operation/);
    await drain();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).bootMode).toBe("RESCUE");
    await expect(enterRescue(customer.id, org.id, id)).rejects.toThrow(/already in rescue/);
    await expect(ejectIso(customer.id, org.id, id)).rejects.toThrow(/Exit rescue/);
    await exitRescue(customer.id, org.id, id);
    await drain();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).bootMode).toBe("DISK");
    const notes = await prisma.notification.findMany({ where: { organizationId: org.id, type: { startsWith: "vps.rescue" } }, orderBy: { createdAt: "asc" } });
    expect(notes.map((n) => n.type)).toEqual(["vps.rescue_entered", "vps.rescue_exited"]);
    expect(notes[0]!.body).toMatch(/Someone on your team started/);
    // Staff can do it too, without the payment rule, and the customer is told it was staff.
    await adminSetRescue(admin.id, id, true);
    await drain();
    const staffNote = await prisma.notification.findFirst({ where: { organizationId: org.id, type: "vps.rescue_entered" }, orderBy: { createdAt: "desc" } });
    expect(staffNote?.body).toMatch(/INRENT staff started/);
    expect(await prisma.auditLog.count({ where: { action: "vps.admin_rescue_entered", targetId: id } })).toBe(1);
    await expect(adminSetRescue(customer.id, id, false)).rejects.toThrow();
  });

  it("refuses rescue when no rescue image is ready, and other organizations' ISOs", async () => {
    const { admin, customer, org } = await setup();
    await paid(org.id);
    const id = await running(customer.id, org.id);
    await expect(enterRescue(customer.id, org.id, id)).rejects.toThrow(/not available/);
    const other = await createUser();
    const { org: otherOrg } = await createOrg(other.id, { balanceNano: 0n });
    await paid(otherOrg.id);
    await setCustomerIsoUrlsEnabled(admin.id, true);
    const theirs = await addCustomerIso(other.id, otherOrg.id, { name: "Their ISO", url: "https://93.184.216.34/theirs.iso", checksum: SHA });
    await drain();
    await expect(bootFromIso(customer.id, org.id, id, theirs.id)).rejects.toThrow(/Unknown ISO/);
    // A hidden library ISO is unknown to customers too.
    const hidden = await addLibraryIso(admin.id, { name: "Hidden", url: "https://93.184.216.34/hidden.iso", checksum: SHA, family: "linux", visible: false });
    await drain();
    await expect(bootFromIso(customer.id, org.id, id, hidden.id)).rejects.toThrow(/Unknown ISO/);
  });

  it("does not start a server again when a boot job runs after a suspension", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    await bootFromIso(customer.id, org.id, id, ubuntuId);
    await prisma.vpsInstance.update({ where: { id }, data: { status: "SUSPENDED", suspendedReason: "admin" } });
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    await drain();
    expect(start).not.toHaveBeenCalled();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).bootMode).toBe("DISK");
  });

  it("keeps rescue mode and its ISO when a reinstall is cancelled by a suspension before the wipe", async () => {
    const { admin, customer, org } = await setup();
    const { rescueId } = await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    await enterRescue(customer.id, org.id, id);
    await drain();
    await reinstallInstance(customer.id, org.id, id, { image: "ubuntu-24-04" });
    await prisma.organization.update({ where: { id: org.id }, data: { suspendedAt: new Date() } });
    const del = vi.spyOn(SimulatorDriver.prototype, "deleteVm");
    await drain();
    expect(del).not.toHaveBeenCalled();
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id } });
    expect({ status: row.status, bootMode: row.bootMode, isoId: row.isoId }).toEqual({
      status: "SUSPENDED",
      bootMode: "RESCUE",
      isoId: rescueId,
    });
    // The rescue image is still protected from removal.
    await expect(deleteIsoAdmin(admin.id, rescueId)).rejects.toThrow(/attached to/);
  });

  it("boots the disk after a snapshot rollback, whatever was attached when the snapshot was taken", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    // Snapshot taken while booting an ISO, then the ISO is ejected.
    await bootFromIso(customer.id, org.id, id, ubuntuId);
    await drain();
    await createSnapshot(customer.id, org.id, id, "with-iso");
    await drain();
    await ejectIso(customer.id, org.id, id);
    await drain();
    // Rescue mode at the time of the rollback: the restored configuration has no rescue image.
    await enterRescue(customer.id, org.id, id);
    await drain();
    const media: BootMedia[] = [];
    vi.spyOn(SimulatorDriver.prototype, "setBootMedia").mockImplementation(async (_ref, _inst, m) => {
      media.push(m);
    });
    const rollback = vi.spyOn(SimulatorDriver.prototype, "restoreSnapshot");
    const resize = vi.spyOn(SimulatorDriver.prototype, "resizeVm");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    // The server was resized since the snapshot: the rollback brings back the old configuration.
    await prisma.vpsInstance.update({ where: { id }, data: { vcpu: 4, ramMb: 8192, diskGb: 80 } });
    const snap = await prisma.vpsSnapshot.findFirstOrThrow({ where: { instanceId: id, kind: "SNAPSHOT" } });
    await restoreSnapshot(customer.id, org.id, id, snap.id);
    await drain();
    expect(rollback).toHaveBeenCalledWith(expect.any(String), snap.driverRef, { start: false });
    expect(media).toEqual([null]);
    expect(start).toHaveBeenCalledTimes(1);
    // Today's size goes back on while the VM is off: after the rollback, before the start.
    expect(resize).toHaveBeenCalledTimes(1);
    expect(resize.mock.calls[0]![1]).toEqual({ vcpu: 4, ramMb: 8192, diskGb: 80 });
    expect(resize.mock.invocationCallOrder[0]!).toBeGreaterThan(rollback.mock.invocationCallOrder[0]!);
    expect(resize.mock.invocationCallOrder[0]!).toBeLessThan(start.mock.invocationCallOrder[0]!);
    const after = await prisma.vpsInstance.findUniqueOrThrow({ where: { id } });
    expect({ bootMode: after.bootMode, isoId: after.isoId, status: after.status }).toEqual({
      bootMode: "DISK",
      isoId: null,
      status: "RUNNING",
    });
  });

  it("puts back today's size after a backup restore, before the server starts", async () => {
    const { customer, org } = await setup();
    await paid(org.id);
    const id = await running(customer.id, org.id);
    await setBackups(customer.id, org.id, id, true);
    await backupNow(customer.id, org.id, id);
    await drain();
    const backup = await prisma.vpsSnapshot.findFirstOrThrow({ where: { instanceId: id, kind: "BACKUP", status: "READY" } });
    await prisma.vpsInstance.update({ where: { id }, data: { vcpu: 4, ramMb: 8192, diskGb: 80 } });
    const restore = vi.spyOn(SimulatorDriver.prototype, "restoreBackup");
    const resize = vi.spyOn(SimulatorDriver.prototype, "resizeVm");
    const start = vi.spyOn(SimulatorDriver.prototype, "startVm");
    await restoreSnapshot(customer.id, org.id, id, backup.id);
    await drain();
    expect(resize).toHaveBeenCalledTimes(1);
    expect(resize.mock.calls[0]![1]).toEqual({ vcpu: 4, ramMb: 8192, diskGb: 80 });
    expect(resize.mock.invocationCallOrder[0]!).toBeGreaterThan(restore.mock.invocationCallOrder[0]!);
    expect(resize.mock.invocationCallOrder[0]!).toBeLessThan(start.mock.invocationCallOrder[0]!);
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).status).toBe("RUNNING");
  });

  it("waits for the first boot to finish before booting an ISO or rescue", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const { instance } = await createInstance(customer.id, org.id, { name: "web-1", region: "in-test-1", image: "ubuntu-24-04", plan: "starter" });
    await drain();
    const id = instance.id;
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).guestSetupStartedAt).not.toBeNull();
    await expect(bootFromIso(customer.id, org.id, id, ubuntuId)).rejects.toThrow(/first-boot setup/);
    await expect(enterRescue(customer.id, org.id, id)).rejects.toThrow(/first-boot setup/);
    await expect(adminSetRescue(admin.id, id, true)).rejects.toThrow(/first-boot setup/);
    expect(await prisma.vpsJob.count({ where: { kind: "instance.boot_media" } })).toBe(0);
    // A row that is not booting its disk anyway: the watch does not ask that system's agent.
    await prisma.vpsInstance.update({ where: { id }, data: { bootMode: "RESCUE" } });
    const ask = vi.spyOn(SimulatorDriver.prototype, "guestSetupState");
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    expect(ask).not.toHaveBeenCalled();
    await prisma.vpsInstance.update({ where: { id }, data: { bootMode: "DISK" } });
    expect(await checkGuestSetup(new Date(Date.now() + 60_000))).toEqual({ ready: 1, timedOut: 0 });
    // Ready now: rescue mode is possible.
    await enterRescue(customer.id, org.id, id);
    await drain();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id } })).bootMode).toBe("RESCUE");
  });
});

describe("Blank servers (install from ISO)", () => {
  it("creates an empty-disk server booting the installer: no image, no password, no first-boot watch", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const specs: VmSpec[] = [];
    vi.spyOn(SimulatorDriver.prototype, "createBlankVm").mockImplementation(async (spec) => {
      specs.push(spec);
      return { ref: "sim-blank" };
    });
    const clone = vi.spyOn(SimulatorDriver.prototype, "cloneVm");
    const configure = vi.spyOn(SimulatorDriver.prototype, "configureVm");
    await expect(
      createInstance(customer.id, org.id, { name: "byo", region: "in-test-1", image: "", plan: "starter", iso: ubuntuId, sshKeyIds: ["x"] }),
    ).rejects.toThrow(/SSH keys are not added/);
    const r = await createInstance(customer.id, org.id, { name: "byo", region: "in-test-1", image: "", plan: "starter", iso: ubuntuId });
    expect(r.rootPassword).toBeNull();
    expect(r.instance).toMatchObject({
      blank: true,
      image: { slug: "custom", defaultUser: "" },
      boot: { mode: "ISO", iso: { id: ubuntuId } },
      network: { address: "203.0.113.10", prefixLen: 24, gateway: "203.0.113.1", nameservers: ["1.1.1.1", "9.9.9.9"] },
      priceMonthlyCents: 87_900,
    });
    const job = await prisma.vpsJob.findFirstOrThrow({ where: { kind: "instance.provision" } });
    expect(job.payload).toEqual({ blank: true, isoId: ubuntuId });
    await drain();
    expect(clone).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
    expect(specs[0]).toMatchObject({ diskGb: 50, blank: { isoVolid: expect.stringMatching(/^sim:iso\//), windows: false } });
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.instance.id } });
    expect(row).toMatchObject({ status: "RUNNING", provisionStage: "READY", guestSetupStartedAt: null, driverRef: "sim-blank" });
    // No first boot to watch: its estimate never counted one.
    expect(row.provision).toMatchObject({ typicalMs: { FIRST_BOOT: 0 } });
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    const note = await prisma.notification.findFirstOrThrow({ where: { organizationId: org.id, type: "vps.ready" } });
    expect(note.title).toBe("byo is booting Ubuntu 24.04 live server");
    expect(note.link).toBe(`/dashboard/vps/${r.instance.id}/console?view=screen`);
    // The ISO cannot be removed while the server has it.
    await expect(deleteIsoAdmin(admin.id, ubuntuId)).rejects.toThrow(/attached to byo/);
    // No INRENT password to reset.
    await expect(resetRootPassword(customer.id, org.id, r.instance.id)).rejects.toThrow(/installed this server's operating system yourself/);
    // Reinstalling with an image turns it into an ordinary server.
    vi.restoreAllMocks();
    await reinstallInstance(customer.id, org.id, r.instance.id, { image: "ubuntu-24-04" });
    // The old VM still has the ISO until the worker deletes it.
    expect(await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.instance.id } })).toMatchObject({ bootMode: "ISO", isoId: ubuntuId });
    await drain();
    const after = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.instance.id }, include: { image: true } });
    expect(after).toMatchObject({ bootMode: "DISK", isoId: null, status: "RUNNING" });
    expect(after.image?.slug).toBe("ubuntu-24-04");
    // Detached now: the ISO can be removed.
    await deleteInstance(customer.id, org.id, r.instance.id);
    await drain();
    await deleteIsoAdmin(admin.id, ubuntuId);
    await drain();
    expect(await prisma.vpsIso.findUnique({ where: { id: ubuntuId } })).toBeNull();
  });

  it("lets the ISO be removed once a blank server that had it is deleted", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const r = await createInstance(customer.id, org.id, { name: "byo", region: "in-test-1", image: "", plan: "starter", iso: ubuntuId });
    await drain();
    await deleteInstance(customer.id, org.id, r.instance.id);
    await drain();
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.instance.id } })).isoId).toBeNull();
    await deleteIsoAdmin(admin.id, ubuntuId);
    await drain();
    expect(await prisma.vpsIso.findUnique({ where: { id: ubuntuId } })).toBeNull();
  });

  it("refuses an ISO that is not ready yet", async () => {
    const { admin, customer, org } = await setup();
    await paid(org.id);
    const { id } = await addLibraryIso(admin.id, { name: "Slow", url: UBUNTU_URL, checksum: SHA, family: "linux", visible: true });
    await expect(createInstance(customer.id, org.id, { name: "byo", region: "in-test-1", image: "", plan: "starter", iso: id })).rejects.toThrow(
      /not ready yet/,
    );
    expect(await prisma.vpsInstance.count()).toBe(0);
  });

  it("keeps a blank server blank when its reinstall stops before the old VM is deleted", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const blank = async (name: string) => {
      const r = await createInstance(customer.id, org.id, { name, region: "in-test-1", image: "", plan: "starter", iso: ubuntuId });
      await drain();
      return r.instance.id;
    };
    const a = await blank("byo-a");
    const b = await blank("byo-b");
    // a: the job fails for good before the wipe.
    const del = vi.spyOn(SimulatorDriver.prototype, "deleteVm").mockRejectedValue(new DriverError("The VM is locked.", false));
    await reinstallInstance(customer.id, org.id, a, { image: "ubuntu-24-04" });
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: a } })).imageId).not.toBeNull();
    await drain();
    expect(del).toHaveBeenCalled();
    const failed = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: a } });
    expect(failed).toMatchObject({ status: "ERROR", imageId: null, bootMode: "ISO", isoId: ubuntuId });
    expect(serializeInstance(await loadInstance(a, { organizationId: org.id })).blank).toBe(true);
    vi.restoreAllMocks();
    // b: the organization is suspended before the job runs, so the reinstall is dropped.
    await reinstallInstance(customer.id, org.id, b, { image: "ubuntu-24-04" });
    await prisma.organization.update({ where: { id: org.id }, data: { suspendedAt: new Date() } });
    await drain();
    const held = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: b } });
    expect(held).toMatchObject({ status: "SUSPENDED", imageId: null, bootMode: "ISO", isoId: ubuntuId });
  });

  it("installs a staff Windows blank server only with the VirtIO drivers ISO beside it, and opens RDP, not SSH", async () => {
    const { admin } = await setup();
    const win = await addLibraryIso(admin.id, {
      name: "Windows Server 2022 evaluation",
      url: "https://93.184.216.34/windows-server-2022.iso",
      checksum: SHA,
      family: "windows",
      visible: false,
    });
    await drain();
    const create = (name: string) =>
      adminCreateTestServer(admin.id, { name, region: "in-test-1", image: "", plan: "starter", iso: win.id });
    // No drivers ISO yet: refused with what staff must do, and nothing is created.
    await expect(create("win-byo")).rejects.toThrow(/VirtIO drivers ISO \(virtio-win\).*Admin → Cloud VPS → Images/);
    expect(await prisma.vpsInstance.count()).toBe(0);
    const virtio = await addLibraryIso(admin.id, {
      name: "virtio-win 0.1.285",
      url: "https://93.184.216.34/virtio-win-0.1.285.iso",
      checksum: SHA,
      family: "other",
      visible: false,
    });
    await drain();
    await expect(updateLibraryIso(admin.id, virtio.id, { drivers: true, rescue: true })).rejects.toThrow(/two different ISOs/);
    await updateLibraryIso(admin.id, virtio.id, { drivers: true });

    const specs: VmSpec[] = [];
    vi.spyOn(SimulatorDriver.prototype, "createBlankVm").mockImplementation(async (spec) => {
      specs.push(spec);
      return { ref: "sim-win" };
    });
    const t = await create("win-byo");
    await drain();
    expect(specs[0]).toMatchObject({
      blank: { windows: true, isoVolid: expect.stringMatching(/windows-server/), driversVolid: expect.stringMatching(/virtio-win/) },
    });
    const rules = await prisma.vpsFirewallRule.findMany({ where: { instanceId: t.id }, orderBy: { position: "asc" } });
    expect(rules.map((r) => [r.protocol, r.portRange])).toEqual([
      ["tcp", "3389"],
      ["tcp", "80"],
      ["tcp", "443"],
      ["icmp", ""],
    ]);
    // The drivers ISO is attached beside the Windows ISO: it cannot be removed meanwhile.
    await expect(deleteIsoAdmin(admin.id, virtio.id)).rejects.toThrow(/drivers ISO goes with every Windows ISO/);
    // Nor can it stop being the drivers ISO meanwhile (it could then be removed under the server),
    // and a Windows ISO is never the drivers ISO.
    await expect(updateLibraryIso(admin.id, virtio.id, { drivers: false })).rejects.toThrow(/drivers ISO cannot change yet/);
    await expect(updateLibraryIso(admin.id, win.id, { drivers: true })).rejects.toThrow(/not a Windows ISO/);

    // Eject empties both cdrom drives; booting the Windows ISO again brings the drivers back.
    const media: BootMedia[] = [];
    vi.spyOn(SimulatorDriver.prototype, "setBootMedia").mockImplementation(async (_ref, _inst, m) => {
      media.push(m);
    });
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: t.id } });
    await ejectIso(admin.id, row.organizationId, t.id);
    await drain();
    expect(media).toEqual([null]);
    await bootFromIso(admin.id, row.organizationId, t.id, win.id);
    await drain();
    expect(media[1]).toEqual({
      isoVolid: expect.stringMatching(/windows-server/),
      first: "cdrom",
      driversVolid: expect.stringMatching(/virtio-win/),
    });
    await ejectIso(admin.id, row.organizationId, t.id);
    await drain();
    // Nothing attached any more: the drivers ISO can go, and it stops being the drivers ISO.
    await deleteIsoAdmin(admin.id, virtio.id);
    await expect(create("win-byo-2")).rejects.toThrow(/VirtIO drivers ISO/);
  });
});

describe("Customer ISO links", () => {
  it("are off by default; when on: paid, https, per-org limit, own org only, removed after 7 days", async () => {
    const { admin, customer, org } = await setup();
    const input = { name: "Arch", url: "https://93.184.216.34/archlinux.iso", checksum: SHA };
    await expect(addCustomerIso(customer.id, org.id, input)).rejects.toThrow(/not available/);
    await setCustomerIsoUrlsEnabled(admin.id, true);
    await expect(addCustomerIso(customer.id, org.id, input)).rejects.toThrow(/first payment/);
    await paid(org.id);
    await expect(addCustomerIso(customer.id, org.id, { ...input, url: "https://127.0.0.1/a.iso" })).rejects.toThrow(/cannot be used/);
    await expect(addCustomerIso(customer.id, org.id, { ...input, checksum: "nope" })).rejects.toThrow(/checksum/);
    // A checksum is required: it is what keeps a redirected download from being kept.
    await expect(addCustomerIso(customer.id, org.id, { ...input, checksum: "" })).rejects.toThrow(/checksum/);
    await expect(addCustomerIso(customer.id, org.id, { name: "Arch", url: input.url })).rejects.toThrow(/checksum/);
    // A redirect INRENT refuses, and a file whose size nobody reports.
    vi.mocked(resolveIsoUrl).mockRejectedValueOnce(new IsoUrlError("The ISO address redirects somewhere that cannot be used: URL points to a private address."));
    await expect(addCustomerIso(customer.id, org.id, input)).rejects.toThrow(/redirects somewhere/);
    vi.spyOn(SimulatorDriver.prototype, "isoUrlSize").mockResolvedValueOnce(null);
    await expect(addCustomerIso(customer.id, org.id, input)).rejects.toThrow(/does not say how large/);
    // Over the size cap, as the hypervisor reports it.
    vi.spyOn(SimulatorDriver.prototype, "isoUrlSize").mockResolvedValueOnce(20 * 1024 ** 3);
    await expect(addCustomerIso(customer.id, org.id, input)).rejects.toThrow(/up to 8 GB/);
    const a = await addCustomerIso(customer.id, org.id, input);
    await addCustomerIso(customer.id, org.id, { ...input, url: "https://93.184.216.34/b.iso" });
    await addCustomerIso(customer.id, org.id, { ...input, url: "https://93.184.216.34/c.iso" });
    await expect(addCustomerIso(customer.id, org.id, { ...input, url: "https://93.184.216.34/d.iso" })).rejects.toThrow(/up to 3/);
    // The download job follows the link again and hands the hypervisor where it ends.
    vi.mocked(resolveIsoUrl).mockImplementation(async (url: string) => ({ url: url.replace("93.184.216.34", "93.184.216.35"), sizeBytes: 1024 ** 3 }));
    const download = vi.spyOn(SimulatorDriver.prototype, "downloadIso");
    await drain();
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://93.184.216.35/archlinux.iso", checksum: SHA, expectedBytes: 1024 ** 3 }),
    );
    vi.mocked(resolveIsoUrl).mockImplementation(async (url: string) => ({ url, sizeBytes: null }));
    const mine = await listOrgIsos(org.id);
    expect(mine.filter((i) => i.own)).toHaveLength(3);
    expect(mine[0]!.expiresAt).not.toBeNull();
    // Another organization does not see them.
    const other = await createUser();
    const { org: otherOrg } = await createOrg(other.id, { balanceNano: 0n });
    expect(await listOrgIsos(otherOrg.id)).toEqual([]);
    await expect(deleteCustomerIso(other.id, otherOrg.id, a.id)).rejects.toThrow(/not found/);
    // Removed once they are 7 days old, unless a server has one attached.
    const id = await running(customer.id, org.id);
    await bootFromIso(customer.id, org.id, id, a.id);
    await drain();
    const removed = await expireCustomerIsos(new Date(Date.now() + 8 * 86_400_000));
    expect(removed).toBe(2);
    await drain();
    expect((await prisma.vpsIso.findMany({ where: { organizationId: org.id } })).map((i) => i.id)).toEqual([a.id]);
    expect(await prisma.auditLog.count({ where: { action: "vps.iso_expired" } })).toBe(2);
    // The customer deletes their own (after ejecting it).
    await expect(deleteCustomerIso(customer.id, org.id, a.id)).rejects.toThrow(/attached to web-1/);
    await ejectIso(customer.id, org.id, id);
    await drain();
    await deleteCustomerIso(customer.id, org.id, a.id);
    await drain();
    expect(await prisma.vpsIso.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe("Worker", () => {
  it("records a failed boot job on the server and shows it as off when it did not start", async () => {
    const { admin, customer, org } = await setup();
    const { ubuntuId } = await library(admin.id);
    await paid(org.id);
    const id = await running(customer.id, org.id);
    vi.spyOn(SimulatorDriver.prototype, "startVm").mockRejectedValue(new (await import("../../src/vps/virt")).DriverError("boom", false));
    vi.spyOn(SimulatorDriver.prototype, "vmRunning").mockResolvedValue(false);
    await bootFromIso(customer.id, org.id, id, ubuntuId);
    await drain();
    const row = await prisma.vpsInstance.findUniqueOrThrow({ where: { id } });
    expect(row.lastError).toMatch(/Booting from the ISO failed: boom/);
    expect(row.status).toBe("STOPPED");
    expect(row.bootMode).toBe("DISK");
  });

  it("has handlers for every ISO job kind", () => {
    for (const k of ["iso.download", "iso.delete", "instance.boot_media"]) expect(typeof vpsHandlers[k]).toBe("function");
    const row: VpsJobRow = { id: "x", kind: "iso.download", instanceId: null, organizationId: null, payload: {}, attempts: 1, maxAttempts: 3 };
    expect(row.instanceId).toBeNull();
  });

  it("refuses a download whose address now reports more than the cap, without downloading it", async () => {
    const { admin, customer, org, node } = await setup();
    await setCustomerIsoUrlsEnabled(admin.id, true);
    await paid(org.id);
    const iso = await addCustomerIso(customer.id, org.id, { name: "Arch", url: "https://93.184.216.34/archlinux.iso", checksum: SHA });
    vi.mocked(resolveIsoUrl).mockImplementation(async (url: string) => ({ url, sizeBytes: 60 * 1024 ** 3 }));
    const download = vi.spyOn(SimulatorDriver.prototype, "downloadIso");
    await drain();
    vi.mocked(resolveIsoUrl).mockImplementation(async (url: string) => ({ url, sizeBytes: null }));
    expect(download).not.toHaveBeenCalled();
    const copy = await prisma.vpsNodeIso.findUniqueOrThrow({ where: { nodeId_isoId: { nodeId: node.id, isoId: iso.id } } });
    expect(copy.status).toBe("FAILED");
    expect(copy.error).toMatch(/now 60 GB, more than the 8 GB allowed/);
    // Not retried: the same address would be refused again.
    expect(await prisma.vpsJob.findFirstOrThrow({ where: { kind: "iso.download" } })).toMatchObject({ status: "FAILED", attempts: 1 });
  });
});
