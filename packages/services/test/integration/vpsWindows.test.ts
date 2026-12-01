import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { meetsWindowsComplexity } from "@inrent/core";
import { prisma } from "@inrent/db";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { adminCreateTestServer, setVpsNodeTemplate } from "../../src/vps/admin";
import { issueConsoleTicket } from "../../src/vps/console";
import { createInstance, orderCatalog, reinstallInstance } from "../../src/vps/instances";
import { claimVpsJob, runVpsJob } from "../../src/vps/jobs";
import { resetRootPassword } from "../../src/vps/manage";
import { SimulatorDriver, type VmSpec } from "../../src/vps/virt";
import { checkGuestSetup } from "../../src/vps/provision";
import {
  invalidateWindowsSettingCache,
  setWindowsCustomerEnabled,
  WINDOWS_FORGET_MAX_MS,
} from "../../src/vps/windows";

/**
 * Windows Server on Cloud VPS against a real database, on the simulator driver: the licence gate
 * (evaluation never reaches customers; licensed only with the setting and a licence price), the
 * plan minimums, Administrator passwords, RDP firewall defaults, the first-boot watch and the
 * text-console refusal.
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
process.env.SIMULATOR_SPEED = "100000";
const RUPEE = 1_000_000_000n;

beforeEach(async () => {
  await resetDatabase();
  invalidateWindowsSettingCache();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

async function catalog() {
  const region = await prisma.vpsRegion.create({
    data: { slug: "in-test-1", name: "Test region", city: "Testpur" },
  });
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
    },
  });
  const ubuntu = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  const windows = await prisma.vpsImage.create({
    data: {
      slug: "windows-server-2022",
      name: "Windows Server 2022",
      family: "windows",
      version: "2022",
      minDiskGb: 40,
      minRamMb: 2048,
      defaultUser: "Administrator",
    },
  });
  await prisma.vpsNodeImage.create({ data: { nodeId: node.id, imageId: ubuntu.id, templateRef: "9001" } });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: windows.id, templateRef: "9010", license: "EVALUATION" },
  });
  const plan = (slug: string, diskGb: number, windowsLicenseMonthlyCents: number | null = null) =>
    prisma.vpsPlan.create({
      data: { slug, name: slug[0]!.toUpperCase() + slug.slice(1), vcpu: 2, ramMb: 2048, diskGb, bandwidthGb: 1000, priceMonthlyCents: 87_900, windowsLicenseMonthlyCents },
    });
  await plan("nano", 25);
  await plan("starter", 50);
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12", "203.0.113.13"].map((address) => ({
      regionId: region.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
  return { node, windows };
}

async function drain(max = 20) {
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({ where: { status: "QUEUED" }, data: { runAt: new Date(Date.now() - 1000) } });
    const job = await claimVpsJob();
    if (!job) break;
    await runVpsJob(job);
  }
}

async function setup() {
  const cat = await catalog();
  const customer = await createUser();
  const { org } = await createOrg(customer.id, { balanceNano: 10_000n * RUPEE });
  const admin = await createUser({ platformRole: "SUPER_ADMIN" });
  const { org: staffOrg } = await createOrg(admin.id, { balanceNano: 0n });
  return { ...cat, customer, org, admin, staffOrg };
}

const order = (image: string, plan = "starter", name = "win-1") => ({ name, region: "in-test-1", image, plan });

describe("Windows licence gate", () => {
  it("never shows an evaluation template to customers, but lets staff test servers use it", async () => {
    await setup();
    const customer = await orderCatalog();
    expect(customer.images.map((i) => i.slug)).toEqual(["ubuntu-24-04"]);
    expect(customer.regions[0]!.images).toEqual(["ubuntu-24-04"]);
    const staff = await orderCatalog({ staffTest: true });
    expect(staff.images.map((i) => i.slug)).toContain("windows-server-2022");
    expect(staff.images.find((i) => i.os === "windows")).toMatchObject({ minDiskGb: 40, minRamMb: 2048, defaultUser: "Administrator" });
    // The API's image objects carry no licence or template details.
    expect(Object.keys(staff.images[0]!)).not.toEqual(expect.arrayContaining(["license"]));
  });

  it("refuses a customer's Windows order as an unknown image, even with Windows opened", async () => {
    const { customer, org, admin } = await setup();
    await expect(createInstance(customer.id, org.id, order("windows-server-2022"))).rejects.toThrow(/Unknown image "windows-server-2022"/);
    // Opening Windows to customers is refused while every Windows template is an evaluation build.
    await expect(setWindowsCustomerEnabled(admin.id, true)).rejects.toThrow(/evaluation build/);
    expect(await prisma.platformSetting.findUnique({ where: { key: "vps.windows.customer_enabled" } })).toBeNull();
    // Even a setting written behind the admin's back opens nothing: the template is evaluation.
    await prisma.platformSetting.create({ data: { key: "vps.windows.customer_enabled", value: "true" } });
    invalidateWindowsSettingCache();
    expect((await orderCatalog()).images.map((i) => i.slug)).not.toContain("windows-server-2022");
    await expect(createInstance(customer.id, org.id, order("windows-server-2022"))).rejects.toThrow(/Unknown image/);
  });

  it("offers a licensed template only with the setting on and a licence price on the plan", async () => {
    const { node, windows, customer, org, admin } = await setup();
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9011", "LICENSED");
    expect((await orderCatalog()).images.map((i) => i.slug)).not.toContain("windows-server-2022");
    await setWindowsCustomerEnabled(admin.id, true);
    expect((await orderCatalog()).images.map((i) => i.slug)).toContain("windows-server-2022");
    await expect(createInstance(customer.id, org.id, order("windows-server-2022"))).rejects.toThrow(/not sold on this plan/);
    await prisma.vpsPlan.update({ where: { slug: "starter" }, data: { windowsLicenseMonthlyCents: 120_000 } });
    const { instance, rootPassword } = await createInstance(customer.id, org.id, order("windows-server-2022"));
    // The licence add-on is part of the price fixed at order time.
    expect(instance.priceMonthlyCents).toBe(87_900 + 120_000);
    expect(meetsWindowsComplexity(rootPassword!)).toBe(true);
    // Closing it again hides it at once.
    await setWindowsCustomerEnabled(admin.id, false);
    expect((await orderCatalog()).images.map((i) => i.slug)).not.toContain("windows-server-2022");
  });

  it("refuses NONE for a Windows template and a licence mode for a Linux one", async () => {
    const { node, windows, admin } = await setup();
    const ubuntu = await prisma.vpsImage.findUniqueOrThrow({ where: { slug: "ubuntu-24-04" } });
    await expect(setVpsNodeTemplate(admin.id, node.id, windows.id, "9010", "NONE")).rejects.toThrow(/evaluation build|SPLA/);
    await expect(setVpsNodeTemplate(admin.id, node.id, ubuntu.id, "9001", "LICENSED")).rejects.toThrow(/Only Windows/);
    // Remapping without a licence keeps the existing one.
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9012");
    const m = await prisma.vpsNodeImage.findUniqueOrThrow({ where: { nodeId_imageId: { nodeId: node.id, imageId: windows.id } } });
    expect(m).toMatchObject({ templateRef: "9012", license: "EVALUATION" });
  });

  it("resets a LICENSED mapping to EVALUATION when it is re-pointed, and audits licensing", async () => {
    const { node, windows, admin } = await setup();
    const where = { nodeId_imageId: { nodeId: node.id, imageId: windows.id } };
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9011", "LICENSED");
    expect(await prisma.auditLog.count({ where: { action: "vps.windows_template_licensed", actorId: admin.id } })).toBe(1);
    // Same template, no licence given: stays LICENSED.
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9011");
    expect((await prisma.vpsNodeImage.findUniqueOrThrow({ where })).license).toBe("LICENSED");
    // Re-pointed at another VMID (the evaluation build, say) without confirming: EVALUATION.
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9010");
    expect(await prisma.vpsNodeImage.findUniqueOrThrow({ where })).toMatchObject({ templateRef: "9010", license: "EVALUATION" });
    // Explicit LICENSED with a new template is honoured.
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9013", "LICENSED");
    expect((await prisma.vpsNodeImage.findUniqueOrThrow({ where })).license).toBe("LICENSED");
  });
});

describe("Windows staff test servers", () => {
  it("keeps Windows off plans below its minimums", async () => {
    const { admin } = await setup();
    await expect(adminCreateTestServer(admin.id, order("windows-server-2022", "nano"))).rejects.toThrow(
      "Windows Server 2022 needs at least 40 GB of disk (this plan has 25 GB).",
    );
  });

  it("builds a Windows server as Administrator with RDP open, and waits for its first boot", async () => {
    const { admin, staffOrg } = await setup();
    const specs: VmSpec[] = [];
    // The simulator's configureVm ignores its arguments; record the spec the job built.
    vi.spyOn(SimulatorDriver.prototype, "configureVm").mockImplementation(async (...args: unknown[]) => {
      specs.push(args[1] as VmSpec);
    });
    const r = await adminCreateTestServer(admin.id, order("windows-server-2022"));
    expect(meetsWindowsComplexity(r.rootPassword!)).toBe(true);
    expect(r.rootPassword).toHaveLength(20);
    const rules = await prisma.vpsFirewallRule.findMany({ where: { instanceId: r.id }, orderBy: { position: "asc" } });
    expect(rules.map((x) => `${x.protocol}:${x.portRange}`)).toEqual(["tcp:3389", "tcp:80", "tcp:443", "icmp:"]);
    await drain();
    expect(specs[0]).toMatchObject({ os: "windows", user: "Administrator", rootPassword: r.rootPassword, sshKeys: [] });
    let inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } });
    expect(inst).toMatchObject({ status: "RUNNING", staffTest: true, priceMonthlyCents: 0 });
    expect(inst.guestSetupStartedAt).not.toBeNull();

    // A password reset now would be overwritten by Cloudbase-Init: refused until setup is done.
    await expect(resetRootPassword(admin.id, staffOrg.id, r.id)).rejects.toThrow(/finishing its first-boot setup/);
    // Windows has no serial console.
    await expect(issueConsoleTicket(admin.id, staffOrg.id, r.id, {}, "serial")).rejects.toThrow(/no text console/);

    // The simulated first boot is instant at this speed: the watch marks it ready.
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } });
    expect(inst.guestSetupStartedAt).toBeNull();
    expect(inst.guestSetupNote).toBeNull();
    const notice = await prisma.notification.findFirst({ where: { organizationId: staffOrg.id, type: "vps.ready" } });
    expect(notice?.body).toMatch(/^Windows finished setting up.*Remote Desktop as Administrator\./);

    const users: string[] = [];
    vi.spyOn(SimulatorDriver.prototype, "setPassword").mockImplementation(async (_ref, user) => {
      users.push(user);
    });
    const reset = await resetRootPassword(admin.id, staffOrg.id, r.id);
    expect(meetsWindowsComplexity(reset.rootPassword)).toBe(true);
    await drain();
    expect(users).toEqual(["Administrator"]);
  });

  it("shows a server whose first boot never confirmed as ready, with a note", async () => {
    const { admin } = await setup();
    vi.spyOn(SimulatorDriver.prototype, "guestSetupState").mockResolvedValue("pending");
    const r = await adminCreateTestServer(admin.id, order("windows-server-2022"));
    await drain();
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    expect(await checkGuestSetup(new Date(Date.now() + 26 * 60_000))).toEqual({ ready: 0, timedOut: 1 });
    const inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } });
    expect(inst.guestSetupStartedAt).toBeNull();
    expect(inst.guestSetupNote).toMatch(/did not confirm/);
    // Not confirmed: the notice does not say Windows finished setting up.
    const notice = await prisma.notification.findFirst({ where: { type: "vps.ready" } });
    expect(notice?.body).toMatch(/^Windows is running.*Remote Desktop as Administrator once its setup has finished\./);
    expect(notice?.body).toMatch(/did not confirm/);
  });

  it("keeps a finished server pending until its Administrator password is removed from the hypervisor config", async () => {
    const { admin } = await setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const forget = vi
      .spyOn(SimulatorDriver.prototype, "forgetCloudInitPassword")
      .mockRejectedValueOnce(new Error("proxmox unavailable"))
      .mockResolvedValue(undefined);
    const r = await adminCreateTestServer(admin.id, order("windows-server-2022"));
    await drain();
    // The cleanup fails once: no readiness notice yet, the row is retried on the next tick.
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    let inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } });
    expect(inst.guestSetupStartedAt).not.toBeNull();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("will retry"));
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } });
    expect(inst.guestSetupStartedAt).toBeNull();
    expect(forget).toHaveBeenCalledTimes(2);
  });

  it("removes the password when first-boot setup times out, and gives up on a VM that cannot be cleaned", async () => {
    const { admin } = await setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(SimulatorDriver.prototype, "guestSetupState").mockResolvedValue("pending");
    const forget = vi.spyOn(SimulatorDriver.prototype, "forgetCloudInitPassword").mockResolvedValue(undefined);
    const r = await adminCreateTestServer(admin.id, order("windows-server-2022"));
    await drain();
    // Not expired and not complete: nothing is removed yet.
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    expect(forget).not.toHaveBeenCalled();
    const late = new Date(Date.now() + 26 * 60_000);
    expect(await checkGuestSetup(late)).toEqual({ ready: 0, timedOut: 1 });
    expect(forget).toHaveBeenCalledTimes(1);
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } })).guestSetupStartedAt).toBeNull();

    // A stopped server is cleaned up too, and a permanent failure stops blocking after the cap.
    await prisma.vpsInstance.update({
      where: { id: r.id },
      data: { status: "STOPPED", guestSetupStartedAt: new Date(Date.now() - 30 * 60_000) },
    });
    forget.mockReset().mockRejectedValue(new Error("no such node"));
    // Retried on every tick until WINDOWS_FORGET_MAX_MS has passed since the first failure.
    const t0 = Date.now();
    for (const offset of [0, 10_000, 20_000, WINDOWS_FORGET_MAX_MS - 1]) {
      expect(await checkGuestSetup(new Date(t0 + offset))).toEqual({ ready: 0, timedOut: 0 });
      expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } })).guestSetupStartedAt).not.toBeNull();
    }
    expect(await checkGuestSetup(new Date(t0 + WINDOWS_FORGET_MAX_MS))).toEqual({ ready: 0, timedOut: 1 });
    expect((await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id } })).guestSetupStartedAt).toBeNull();
    expect(forget).toHaveBeenCalledTimes(5);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Giving up"));
  });

  it("lets a staff test server switch between Linux and Windows, opening the new OS's remote access port", async () => {
    const { admin, staffOrg } = await setup();
    const r = await adminCreateTestServer(admin.id, order("ubuntu-24-04", "starter", "lin-1"));
    await drain();
    const { rootPassword } = await reinstallInstance(admin.id, staffOrg.id, r.id, { image: "windows-server-2022" });
    expect(meetsWindowsComplexity(rootPassword!)).toBe(true);
    const ports = (await prisma.vpsFirewallRule.findMany({ where: { instanceId: r.id } })).map((x) => x.portRange);
    expect(ports).toEqual(expect.arrayContaining(["22", "3389"]));
    await drain();
    const inst = await prisma.vpsInstance.findUniqueOrThrow({ where: { id: r.id }, include: { image: true } });
    expect(inst.image?.slug).toBe("windows-server-2022");
    expect(inst.guestSetupStartedAt).not.toBeNull();
    // SSH keys do not apply to Windows.
    await checkGuestSetup();
    await expect(
      reinstallInstance(admin.id, staffOrg.id, r.id, { image: "windows-server-2022", sshKeyIds: ["x"] }),
    ).rejects.toThrow(/SSH keys do not apply/);
  });

  it("does not let a non-staff member of the staff organization reinstall a test server with evaluation Windows", async () => {
    const { admin, staffOrg } = await setup();
    const r = await adminCreateTestServer(admin.id, order("ubuntu-24-04", "starter", "lin-1"));
    await drain();
    // An ordinary account that happens to be a member (with compute:write) of the staff organization.
    const member = await createUser();
    await prisma.membership.create({ data: { userId: member.id, organizationId: staffOrg.id, role: "ADMIN" } });
    await expect(reinstallInstance(member.id, staffOrg.id, r.id, { image: "windows-server-2022" })).rejects.toThrow(
      /Unknown image/,
    );
    // The same server, same image, for the staff member who owns it.
    await expect(reinstallInstance(admin.id, staffOrg.id, r.id, { image: "windows-server-2022" })).resolves.toBeDefined();
  });

  it("does not let a customer's Linux server be reinstalled with Windows", async () => {
    const { node, windows, customer, org, admin } = await setup();
    const { instance } = await createInstance(customer.id, org.id, order("ubuntu-24-04", "starter", "web-1"));
    await drain();
    // Even with a licensed template and Windows open: a licence is priced per server.
    await setVpsNodeTemplate(admin.id, node.id, windows.id, "9011", "LICENSED");
    await setWindowsCustomerEnabled(admin.id, true);
    await prisma.vpsPlan.update({ where: { slug: "starter" }, data: { windowsLicenseMonthlyCents: 120_000 } });
    await expect(reinstallInstance(customer.id, org.id, instance.id, { image: "windows-server-2022" })).rejects.toThrow(
      /cannot be reinstalled with Windows/,
    );
  });
});
