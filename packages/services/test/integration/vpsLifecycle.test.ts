import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMonthsUtc } from "@inrent/core";
import { prisma } from "@inrent/db";
import { setOrganizationSuspended } from "../../src/admin";
import { aad, encrypt } from "../../src/secrets";
import { createOrg, createUser, resetDatabase } from "../../src/testing";
import { enforceVpsBalances } from "../../src/vps/billing";
import { adminVpsInstanceAction } from "../../src/vps/admin";
import { createInstance } from "../../src/vps/instances";
import { claimVpsJob, runVpsJob, vpsJanitor } from "../../src/vps/jobs";
import {
  enforceSuspendedServerLifecycle,
  invalidateLifecycleCache,
  purgeBackupsTurnedOff,
} from "../../src/vps/lifecycle";
import { backupNow, resizeInstance, setBackups } from "../../src/vps/manage";
import { checkGuestSetup } from "../../src/vps/provision";
import { DriverError, SimulatorDriver } from "../../src/vps/virt";

/**
 * Cloud VPS lifecycle policy (servers left suspended for billing, backups kept after backups were
 * turned off) and the server.* / backup.* webhooks, against a real database on the simulator.
 */

/** Emails and webhook deliveries go to queues: record what was queued instead of reaching Redis. */
const h = vi.hoisted(() => ({ added: [] as Array<{ name: string; data: unknown }> }));
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Queue: class {
      constructor(readonly name: string) {}
      async add(name: string, data: unknown) {
        h.added.push({ name, data });
        return { id: String(h.added.length) };
      }
      async close() {}
    },
  };
});
const emailSubjects = () =>
  h.added
    .map((j) => (j.data as { data?: { subject?: string } }).data?.subject)
    .filter((s): s is string => Boolean(s));

process.env.SIMULATOR_SPEED = "100000";

const RUPEE = 1_000_000_000n;
const DAY = 86_400_000;

beforeEach(async () => {
  await resetDatabase();
  invalidateLifecycleCache();
  h.added.length = 0;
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
      diskGb: 1000,
    },
  });
  const image = await prisma.vpsImage.create({
    data: { slug: "ubuntu-24-04", name: "Ubuntu 24.04", family: "ubuntu", version: "24.04" },
  });
  await prisma.vpsNodeImage.create({
    data: { nodeId: node.id, imageId: image.id, templateRef: "9000" },
  });
  for (const [slug, name, vcpu, ramMb, diskGb, price] of [
    ["small", "Small", 1, 1024, 20, 73_000],
    ["big", "Big", 2, 2048, 40, 146_000],
  ] as const)
    await prisma.vpsPlan.create({
      data: { slug, name, vcpu, ramMb, diskGb, bandwidthGb: 1000, priceMonthlyCents: price },
    });
  await prisma.vpsIpAddress.createMany({
    data: ["203.0.113.10", "203.0.113.11", "203.0.113.12"].map((address) => ({
      regionId: region.id,
      address,
      gateway: "203.0.113.1",
    })),
  });
}

async function drain(max = 30): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i++) {
    await prisma.vpsJob.updateMany({
      where: { status: "QUEUED" },
      data: { runAt: new Date(Date.now() - 1000) },
    });
    const job = await claimVpsJob();
    if (!job) break;
    outcomes.push(`${job.kind}:${await runVpsJob(job)}`);
  }
  return outcomes;
}

async function setup(balanceNano = 10_000n * RUPEE) {
  await catalog();
  const user = await createUser();
  const { org } = await createOrg(user.id, { balanceNano });
  return { user, org };
}

async function runningServer(userId: string, organizationId: string, name = "web-1") {
  const { instance } = await createInstance(userId, organizationId, {
    name,
    region: "in-test-1",
    image: "ubuntu-24-04",
    plan: "small",
  });
  await drain();
  return prisma.vpsInstance.findUniqueOrThrow({ where: { id: instance.id } });
}

const setBalance = (organizationId: string, balanceNano: bigint) =>
  prisma.creditBalance.update({ where: { organizationId }, data: { balanceNano } });

const row = (id: string) => prisma.vpsInstance.findUniqueOrThrow({ where: { id } });

/** Suspends servers for an empty wallet through the real wallet rules: their month and grace are over. */
async function suspendForBilling(organizationId: string) {
  const end = new Date(Date.now() - 1.1 * DAY);
  await prisma.vpsInstance.updateMany({
    where: { organizationId, status: { in: ["RUNNING", "STOPPED"] } },
    data: { billedThrough: end, billingAnchorAt: addMonthsUtc(end, -1), graceStartedAt: end },
  });
  await setBalance(organizationId, -1000n * RUPEE);
  expect((await enforceVpsBalances()).suspended).toBeGreaterThan(0);
  await drain();
}

/** Moves the start of a server's suspension into the past. */
async function suspendedDaysAgo(id: string, days: number): Promise<Date> {
  const at = new Date(Date.now() - days * DAY);
  await prisma.vpsInstance.update({ where: { id }, data: { suspendedAt: at } });
  return at;
}

const reminders = (organizationId: string) =>
  prisma.notification.findMany({
    where: { organizationId, type: "vps.deletion_scheduled" },
    orderBy: { createdAt: "asc" },
  });

/** A webhook endpoint subscribed to every server and backup event. */
async function subscribe(organizationId: string) {
  return prisma.webhook.create({
    data: {
      organizationId,
      url: "https://hooks.example.test/inrent",
      events: [
        "server.created",
        "server.ready",
        "server.failed",
        "server.suspended",
        "server.resumed",
        "server.deleted",
        "server.resized",
        "backup.completed",
        "backup.failed",
        "snapshot.completed",
      ],
      secretEncrypted: encrypt("whsec_test", aad.webhook(organizationId)),
      secretHint: "whsec_…test",
    },
  });
}

async function events() {
  const rows = await prisma.webhookDelivery.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map((r) => r.payload as { type: string; data: Record<string, unknown> });
}

describe("Servers left suspended for an empty wallet", () => {
  it("starts the suspension clock on suspension and clears it on resume", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    expect(server.suspendedAt).toBeNull();
    await suspendForBilling(org.id);
    const suspended = await row(server.id);
    expect(suspended).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
    expect(suspended.suspendedAt).toBeInstanceOf(Date);
    expect(Date.now() - suspended.suspendedAt!.getTime()).toBeLessThan(60_000);

    await setBalance(org.id, 1_000n * RUPEE);
    await enforceVpsBalances();
    await drain();
    expect(await row(server.id)).toMatchObject({ status: "RUNNING", suspendedAt: null });
  });

  it("reminds on days 1, 3, 7 and 13, once each, and says when it will be deleted", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    h.added.length = 0;

    // Less than a day in: nothing yet.
    await suspendedDaysAgo(server.id, 0.5);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 0, deleted: 0 });

    const at = await suspendedDaysAgo(server.id, 1.2);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 1, deleted: 0 });
    // The janitor runs every hour: the same day sends nothing more.
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 0, deleted: 0 });
    // Day 2 is not a reminder day: the day-1 reminder is the latest, already sent.
    expect(await enforceSuspendedServerLifecycle(new Date(at.getTime() + 2.5 * DAY))).toEqual({
      reminded: 0,
      deleted: 0,
    });
    for (const day of [3, 7, 13]) {
      expect(
        await enforceSuspendedServerLifecycle(new Date(at.getTime() + (day + 0.1) * DAY)),
      ).toEqual({ reminded: 1, deleted: 0 });
    }
    const sent = await reminders(org.id);
    expect(sent.map((n) => n.dedupeKey?.split(":").pop())).toEqual(["d1of14", "d3of14", "d7of14", "d13of14"]);
    expect(sent[0]!.body).toMatch(/suspended for 1 day because its renewal was not paid/);
    expect(sent[0]!.body).toMatch(/deleted on \d{1,2} \w{3,4} \d{4}/);
    expect(sent[0]!.body).toMatch(/Add ₹[\d,.]+ or more/);
    expect(sent[3]!.title).toBe("web-1 will be deleted tomorrow");
    const subjects = emailSubjects();
    expect(subjects.filter((s) => /will be deleted/.test(s))).toHaveLength(4);
    expect(subjects.at(-1)).toMatch(/^Final notice: your INRENT server web-1 will be deleted tomorrow$/);
    expect((await row(server.id)).status).toBe("SUSPENDED");
  });

  it("deletes after 14 days through the delete job, a day after the final reminder", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    await subscribe(org.id);
    const at = await suspendedDaysAgo(server.id, 13.2);
    expect(await enforceSuspendedServerLifecycle()).toMatchObject({ reminded: 1, deleted: 0 });

    // Fourteen days in, and the final reminder went out more than a day ago.
    const later = new Date(at.getTime() + 14.3 * DAY);
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 1 });
    expect(await row(server.id)).toMatchObject({ status: "DELETING" });
    const job = await prisma.vpsJob.findFirstOrThrow({
      where: { instanceId: server.id, kind: "instance.delete" },
    });
    expect(job.payload).toMatchObject({ reason: "suspended_expired", suspendedDays: 14 });
    expect(
      await prisma.auditLog.count({ where: { action: "vps.auto_deleted", targetId: server.id } }),
    ).toBe(1);
    // Queued once: the next janitor run finds nothing to do.
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 0 });

    expect(await drain()).toEqual(["instance.delete:done"]);
    expect(await row(server.id)).toMatchObject({ status: "DELETED" });
    // The address is back in the pool once the VM is gone.
    expect(
      await prisma.vpsIpAddress.findUniqueOrThrow({ where: { address: "203.0.113.10" } }),
    ).toMatchObject({ status: "FREE", instanceId: null, releasedAt: expect.any(Date) });
    const notice = await prisma.notification.findFirstOrThrow({
      where: { organizationId: org.id, type: "vps.deleted" },
    });
    expect(notice.body).toMatch(/suspended for 14 days because its renewal was not paid/);
    const deleted = (await events()).find((e) => e.type === "server.deleted");
    expect(deleted?.data).toMatchObject({
      reason: "suspended_expired",
      server: { id: server.id, status: "deleted", ipv4: "203.0.113.10" },
    });
  });

  it("never deletes a server less than a day after the final reminder, even when it is late", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    // The worker was down: the server is already 20 days in and no reminder went out.
    const at = await suspendedDaysAgo(server.id, 20);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 1, deleted: 0 });
    const [final] = await reminders(org.id);
    expect(final!.dedupeKey).toMatch(/:d13of14$/);
    expect(final!.title).toBe("web-1 will be deleted tomorrow");
    // Twelve hours later: still waiting.
    expect(await enforceSuspendedServerLifecycle(new Date(Date.now() + 0.5 * DAY))).toEqual({
      reminded: 0,
      deleted: 0,
    });
    expect(await enforceSuspendedServerLifecycle(new Date(Date.now() + 1.05 * DAY))).toEqual({
      reminded: 0,
      deleted: 1,
    });
    expect(at).toBeInstanceOf(Date);
  });

  it("does not delete a server whose wallet covers it again, or one busy with a job", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    const at = await suspendedDaysAgo(server.id, 13.5);
    await enforceSuspendedServerLifecycle();
    const later = new Date(at.getTime() + 15 * DAY);

    // Topped up: the billing sweep starts it again within ten minutes; nothing is deleted.
    await setBalance(org.id, 1_000n * RUPEE);
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 0 });

    // A resume already queued wins as well.
    await prisma.vpsJob.create({
      data: { kind: "instance.unsuspend", instanceId: server.id, organizationId: org.id, payload: {} },
    });
    await setBalance(org.id, -1000n * RUPEE);
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 0 });
    expect((await row(server.id)).status).toBe("SUSPENDED");
  });

  it("leaves servers held for the workspace or by staff alone, and restarts the clock on release", async () => {
    const { user, org } = await setup();
    const admin = await createUser({ platformRole: "SUPER_ADMIN" });
    const a = await runningServer(user.id, org.id, "web-1");
    const b = await runningServer(user.id, org.id, "web-2");
    await suspendForBilling(org.id);

    // Staff hold on one: it stays off as a staff suspension, and the customer and their
    // integrations are told that a top-up no longer starts it and it is no longer deleted.
    await subscribe(org.id);
    h.added.length = 0;
    await adminVpsInstanceAction(admin.id, b.id, "suspend");
    expect(await row(b.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "admin" });
    const held = await prisma.notification.findFirstOrThrow({
      where: { organizationId: org.id, type: "vps.suspended", title: "web-2 is now held by INRENT" },
    });
    expect(held.body).toMatch(/Adding credits no longer starts it/);
    const heldEvent = (await events()).find((e) => e.type === "server.suspended");
    expect(heldEvent?.data).toMatchObject({
      reason: "admin",
      scheduled_deletion_at: null,
      server: { id: b.id },
    });
    expect(h.added.some((j) => j.name === "deliver")).toBe(true);
    // Holding it again is refused, and writes no second audit entry.
    await expect(adminVpsInstanceAction(admin.id, b.id, "suspend")).rejects.toThrow(/Already suspended/);
    expect(await prisma.auditLog.count({ where: { action: "vps.admin_hold", targetId: b.id } })).toBe(1);

    // The workspace is suspended: the other one is now held for it.
    await setOrganizationSuspended(admin.id, org.id, true, "abuse report");
    expect(await row(a.id)).toMatchObject({ status: "SUSPENDED", suspendedReason: "org" });
    await suspendedDaysAgo(a.id, 30);
    await suspendedDaysAgo(b.id, 30);
    const far = new Date(Date.now() + 30 * DAY);
    expect(await enforceSuspendedServerLifecycle(far)).toEqual({ reminded: 0, deleted: 0 });

    // Restored: back under the wallet's rules, with a fresh clock.
    await setOrganizationSuspended(admin.id, org.id, false);
    const restored = await row(a.id);
    expect(restored).toMatchObject({ status: "SUSPENDED", suspendedReason: "billing" });
    expect(Date.now() - restored.suspendedAt!.getTime()).toBeLessThan(60_000);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 0, deleted: 0 });
    expect(await reminders(org.id)).toHaveLength(0);
  });

  it("can be switched off, and changed, with the platform setting", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    await suspendedDaysAgo(server.id, 40);

    await prisma.platformSetting.create({ data: { key: "vps.suspended_delete_days", value: "0" } });
    invalidateLifecycleCache();
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 0, deleted: 0 });

    await prisma.platformSetting.update({
      where: { key: "vps.suspended_delete_days" },
      data: { value: "5" },
    });
    invalidateLifecycleCache();
    const at = await suspendedDaysAgo(server.id, 3.5);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 1, deleted: 0 });
    expect((await reminders(org.id))[0]!.dedupeKey).toMatch(/:d3of5$/);
    // Day 4 is the day before deletion with a 5-day period.
    expect(await enforceSuspendedServerLifecycle(new Date(at.getTime() + 4.1 * DAY))).toEqual({
      reminded: 1,
      deleted: 0,
    });
    expect(await enforceSuspendedServerLifecycle(new Date(at.getTime() + 6 * DAY))).toEqual({
      reminded: 0,
      deleted: 1,
    });
  });

  it("never takes a reminder sent under another setting as the final notice", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    const at = await suspendedDaysAgo(server.id, 7.1);
    // 14 days: the day-7 reminder goes out with the day-14 date.
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 1, deleted: 0 });
    expect((await reminders(org.id)).map((n) => n.dedupeKey?.split(":").pop())).toEqual(["d7of14"]);

    // Staff shorten the period to 8 days: day 7 is now the final reminder, not yet sent.
    await prisma.platformSetting.create({ data: { key: "vps.suspended_delete_days", value: "8" } });
    invalidateLifecycleCache();
    const day8 = new Date(at.getTime() + 8 * DAY);
    expect(await enforceSuspendedServerLifecycle(day8)).toEqual({ reminded: 1, deleted: 0 });
    expect(await prisma.vpsJob.count({ where: { instanceId: server.id, kind: "instance.delete" } })).toBe(0);
    const final = (await reminders(org.id)).at(-1)!;
    expect(final.dedupeKey).toMatch(/:d7of8$/);
    expect(final.title).toBe("web-1 will be deleted tomorrow");
    // The row is stamped with the real clock: date it to the simulated day 8 it was sent on.
    await prisma.notification.update({ where: { id: final.id }, data: { createdAt: day8 } });

    // Not deleted before a full day after that final notice.
    expect(
      await enforceSuspendedServerLifecycle(new Date(day8.getTime() + 23 * 3_600_000)),
    ).toEqual({ reminded: 0, deleted: 0 });
    expect(await enforceSuspendedServerLifecycle(new Date(day8.getTime() + DAY + 60_000))).toEqual({
      reminded: 0,
      deleted: 1,
    });
    expect(await prisma.vpsJob.count({ where: { instanceId: server.id, kind: "instance.delete" } })).toBe(1);
  });

  it("keeps every server the wallet covers on its own; one is resumed, the other is judged again", async () => {
    const { user, org } = await setup();
    const a = await runningServer(user.id, org.id, "web-1");
    const b = await runningServer(user.id, org.id, "web-2");
    await suspendForBilling(org.id);
    await suspendedDaysAgo(a.id, 13.5);
    await suspendedDaysAgo(b.id, 13.4);
    expect(await enforceSuspendedServerLifecycle()).toEqual({ reminded: 2, deleted: 0 });
    // web-1 is resumed first, so starting web-2 takes the money for both.
    const own = (await reminders(org.id)).map((n) => /Add (₹[\d,.]+) or more/.exec(n.body ?? "")?.[1]);
    expect(own).toEqual(["₹1,730", "₹2,460"]);

    // A partial top-up: a month of one server, not of both.
    await setBalance(org.id, 1_000n * RUPEE);
    const later = new Date(Date.now() + 1.5 * DAY);
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 0 });
    await enforceVpsBalances();
    await drain();
    expect((await row(a.id)).status).toBe("RUNNING");
    expect(await enforceSuspendedServerLifecycle(later)).toEqual({ reminded: 0, deleted: 1 });
    expect((await row(b.id)).status).toBe("DELETING");
  });

  it("runs from the hourly janitor", async () => {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await suspendForBilling(org.id);
    await suspendedDaysAgo(server.id, 1.5);
    expect(await vpsJanitor()).toEqual({ reminded: 1, deleted: 0, backupsPurged: 0, isosExpired: 0 });
  });
});

describe("Backups kept after backups were turned off", () => {
  async function serverWithBackups() {
    const { user, org } = await setup();
    const server = await runningServer(user.id, org.id);
    await setBackups(user.id, org.id, server.id, true);
    // Two automatic backups and one manual one, all finished.
    for (const name of ["auto-1", "auto-2"])
      await prisma.vpsSnapshot.create({
        data: { instanceId: server.id, kind: "BACKUP", name, automatic: true, status: "READY", driverRef: `ref-${name}` },
      });
    await backupNow(user.id, org.id, server.id);
    await drain();
    return { user, org, server };
  }

  it("deletes the automatic backups 7 days after backups were turned off, and keeps manual ones", async () => {
    const { user, org, server } = await serverWithBackups();
    await setBackups(user.id, org.id, server.id, false);
    const off = (await row(server.id)).backupsDisabledAt!;
    expect(off).toBeInstanceOf(Date);

    expect(await purgeBackupsTurnedOff(new Date(off.getTime() + 6.9 * DAY))).toBe(0);
    expect(await purgeBackupsTurnedOff(new Date(off.getTime() + 7.1 * DAY))).toBe(2);
    // Queued once.
    expect(await purgeBackupsTurnedOff(new Date(off.getTime() + 7.2 * DAY))).toBe(0);
    expect(await drain()).toEqual(["snapshot.delete:done", "snapshot.delete:done"]);
    const left = await prisma.vpsSnapshot.findMany({ where: { instanceId: server.id } });
    expect(left.map((s) => ({ automatic: s.automatic, kind: s.kind }))).toEqual([
      { automatic: false, kind: "BACKUP" },
    ]);
    expect(org.id).toBeTruthy();
  });

  it("keeps them when backups are turned back on in time", async () => {
    const { user, org, server } = await serverWithBackups();
    await setBackups(user.id, org.id, server.id, false);
    const off = (await row(server.id)).backupsDisabledAt!;
    await setBackups(user.id, org.id, server.id, true);
    expect((await row(server.id)).backupsDisabledAt).toBeNull();
    expect(await purgeBackupsTurnedOff(new Date(off.getTime() + 30 * DAY))).toBe(0);
    expect(await prisma.vpsSnapshot.count({ where: { instanceId: server.id } })).toBe(3);
  });
});

describe("Server and backup webhooks", () => {
  it("sends server.* and backup.* events with the server, never secrets or node details", async () => {
    const { user, org } = await setup();
    await subscribe(org.id);
    const server = await runningServer(user.id, org.id);
    // Created; ready only once the first-boot setup finished (the watch sees it), and only once.
    expect((await events()).map((e) => e.type)).toEqual(["server.created"]);
    expect(await checkGuestSetup()).toEqual({ ready: 1, timedOut: 0 });
    expect(await checkGuestSetup()).toEqual({ ready: 0, timedOut: 0 });
    expect((await events()).map((e) => e.type)).toEqual(["server.created", "server.ready"]);
    const ready = (await events())[1]!;
    expect(ready.data.server).toEqual({
      id: server.id,
      name: "web-1",
      hostname: "web-1",
      status: "running",
      region: "in-test-1",
      plan: "small",
      custom: false,
      image: "ubuntu-24-04",
      ipv4: "203.0.113.10",
      vcpu: 1,
      memory_mb: 1024,
      disk_gb: 20,
      backups_enabled: false,
    });

    // Backups and snapshots.
    await setBackups(user.id, org.id, server.id, true);
    await backupNow(user.id, org.id, server.id);
    await drain();
    const backup = (await events()).find((e) => e.type === "backup.completed")!;
    expect(backup.data).toMatchObject({
      server: { id: server.id, backups_enabled: true },
      backup: { name: expect.stringMatching(/^manual-/), automatic: false },
    });

    // A backup that fails for good.
    vi.spyOn(SimulatorDriver.prototype, "createBackup").mockRejectedValue(
      new DriverError("vzdump failed on node pve-7 (VMID 123)", false),
    );
    await prisma.vpsSnapshot.updateMany({ data: { createdAt: new Date(Date.now() - 2 * 3_600_000) } });
    await backupNow(user.id, org.id, server.id);
    await drain();
    const failed = (await events()).find((e) => e.type === "backup.failed")!;
    expect(failed.data).toMatchObject({ backup: { automatic: false } });
    vi.restoreAllMocks();

    // Suspended for the wallet: says why and when it would be deleted.
    await suspendForBilling(org.id);
    const suspended = (await events()).find((e) => e.type === "server.suspended")!;
    expect(suspended.data).toMatchObject({ reason: "billing", server: { status: "suspended" } });
    const deleteAt = new Date(String(suspended.data.scheduled_deletion_at));
    expect(Math.round((deleteAt.getTime() - Date.now()) / DAY)).toBe(14);

    // Resumed.
    await setBalance(org.id, 10_000n * RUPEE);
    await enforceVpsBalances();
    await drain();
    expect((await events()).filter((e) => e.type === "server.resumed")).toHaveLength(1);

    // Resized (from a shut-down server).
    await prisma.vpsJob.create({
      data: { kind: "instance.power", instanceId: server.id, organizationId: org.id, payload: { action: "stop" } },
    });
    await drain();
    await resizeInstance(user.id, org.id, server.id, "big");
    await drain();
    const resized = (await events()).find((e) => e.type === "server.resized")!;
    expect(resized.data).toMatchObject({
      server: { plan: "big", vcpu: 2, memory_mb: 2048, disk_gb: 40 },
      previous: { plan: "small", vcpu: 1, memory_mb: 1024, disk_gb: 20 },
    });

    // Nothing sensitive, ever.
    const all = JSON.stringify(await events());
    for (const leak of ["driverRef", "rootPassword", "password", "sim-01", "pve-7", "VMID", "node"])
      expect(all).not.toContain(leak);
    // Every delivery was queued for the webhook worker.
    expect(h.added.filter((j) => j.name === "deliver").length).toBe((await events()).length);
  });

  it("sends server.failed when a build gives up", async () => {
    const { user, org } = await setup();
    await subscribe(org.id);
    vi.spyOn(SimulatorDriver.prototype, "cloneVm").mockRejectedValue(
      new DriverError("template 9000 missing on node", false),
    );
    await createInstance(user.id, org.id, {
      name: "web-1",
      region: "in-test-1",
      image: "ubuntu-24-04",
      plan: "small",
    });
    await drain();
    const failed = (await events()).find((e) => e.type === "server.failed")!;
    expect(failed.data).toMatchObject({ operation: "provision", server: { status: "error" } });
    expect(JSON.stringify(failed)).not.toContain("template 9000");
  });

  it("sends nothing to workspaces that did not subscribe", async () => {
    const { user, org } = await setup();
    await prisma.webhook.create({
      data: {
        organizationId: org.id,
        url: "https://hooks.example.test/inrent",
        events: ["credit.low"],
        secretEncrypted: encrypt("whsec_test", aad.webhook(org.id)),
        secretHint: "whsec_…test",
      },
    });
    await runningServer(user.id, org.id);
    expect(await prisma.webhookDelivery.count()).toBe(0);
  });
});
