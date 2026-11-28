import type { Prisma } from "@inrent/db";
import { prisma, type VpsInstanceStatus } from "@inrent/db";
import { notify } from "../notifications";
import { aad, decrypt } from "../secrets";
import { BILLABLE, settleInstance } from "./billing";
import { BACKUPS_KEPT } from "./manage";
import { driverFor, DriverError, type FirewallRule, type VirtDriver, type VmSpec } from "./virt";

/**
 * VPS job handlers and the pieces of the worker loop. These are the only functions that change
 * real infrastructure. Each handler loads the server and its node, calls the node's driver and
 * writes the outcome back. They are safe to run twice: a worker can die between the hypervisor
 * call and the database write, so the VM reference is recorded before any later step.
 */
export interface VpsJobRow {
  id: string;
  kind: string;
  instanceId: string | null;
  organizationId: string | null;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

const loadInclude = {
  node: true,
  image: { select: { name: true } },
  ips: { where: { isPrimary: true }, take: 1 },
} satisfies Prisma.VpsInstanceInclude;
type Loaded = Prisma.VpsInstanceGetPayload<{ include: typeof loadInclude }>;

async function load(job: VpsJobRow): Promise<{ inst: Loaded; driver: VirtDriver }> {
  if (!job.instanceId) throw new DriverError("The job is not attached to a server.", false);
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: job.instanceId },
    include: loadInclude,
  });
  if (!inst) throw new DriverError("Server no longer exists.", false);
  if (!inst.node) throw new DriverError("The server is not assigned to a machine.", false);
  return { inst, driver: driverFor(inst.node) };
}

async function buildSpec(inst: Loaded, rootPassword: string): Promise<VmSpec> {
  const [mapping, keys] = await Promise.all([
    inst.nodeId
      ? prisma.vpsNodeImage.findUnique({
          where: { nodeId_imageId: { nodeId: inst.nodeId, imageId: inst.imageId } },
        })
      : null,
    prisma.vpsInstanceSshKey.findMany({
      where: { instanceId: inst.id },
      include: { sshKey: { select: { publicKey: true } } },
    }),
  ]);
  const ip = inst.ips[0];
  return {
    instanceId: inst.id,
    hostname: inst.hostname,
    vcpu: inst.vcpu,
    ramMb: inst.ramMb,
    diskGb: inst.diskGb,
    dedicated: inst.category === "DEDICATED",
    templateRef: mapping?.templateRef ?? "",
    ip: ip ? { address: ip.address, prefixLen: ip.prefixLen, gateway: ip.gateway } : null,
    sshKeys: keys.map((k) => k.sshKey.publicKey),
    rootPassword,
  };
}

async function firewallRules(instanceId: string): Promise<FirewallRule[]> {
  const rows = await prisma.vpsFirewallRule.findMany({
    where: { instanceId },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((r) => ({
    direction: r.direction === "out" ? "out" : "in",
    action: r.action === "drop" ? "drop" : "accept",
    protocol: (["tcp", "udp", "icmp"].includes(r.protocol)
      ? r.protocol
      : "any") as FirewallRule["protocol"],
    portRange: r.portRange,
    sourceCidr: r.sourceCidr,
    note: r.note,
  }));
}

/** Root passwords travel to the worker encrypted and are wiped from the job once used. */
function takePassword(job: VpsJobRow): string {
  const enc = job.payload.rootPasswordEnc;
  if (typeof enc !== "string" || !job.instanceId)
    throw new DriverError("The job has no credentials (already used).", false);
  return decrypt(enc, aad.vpsRootPassword(job.instanceId));
}

async function scrub(job: VpsJobRow) {
  if (!("rootPasswordEnc" in job.payload)) return;
  const rest = { ...job.payload };
  delete rest.rootPasswordEnc;
  await prisma.vpsJob.update({
    where: { id: job.id },
    data: { payload: rest as Prisma.InputJsonValue },
  });
}

/**
 * Moves a server to a new status and keeps the billing cursor honest: leaving the billable states
 * settles the hours used; entering them starts the clock now.
 */
async function setStatus(
  inst: { id: string; status: VpsInstanceStatus },
  next: VpsInstanceStatus,
  extra: Prisma.VpsInstanceUpdateInput = {},
  onlyIf?: VpsInstanceStatus[],
) {
  const was = BILLABLE.includes(inst.status);
  const will = BILLABLE.includes(next);
  if (was && !will) await settleInstance(inst.id, { final: true });
  await prisma.vpsInstance.updateMany({
    where: { id: inst.id, ...(onlyIf ? { status: { in: onlyIf } } : {}) },
    data: {
      ...(extra as Prisma.VpsInstanceUpdateManyMutationInput),
      status: next,
      ...(!was && will ? { billedThrough: new Date() } : {}),
    },
  });
}

export const vpsHandlers: Record<string, (job: VpsJobRow) => Promise<unknown>> = {
  async "instance.provision"(job) {
    const { inst, driver } = await load(job);
    if (inst.status !== "PROVISIONING") return { skipped: `server is ${inst.status}` };
    const spec = await buildSpec(inst, takePassword(job));
    // If an earlier attempt created the VM but died before recording it, do not create a second one.
    const ref = inst.driverRef ?? (await driver.createVm(spec)).ref;
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { driverRef: ref } });
    await driver.applyFirewall(ref, inst.firewallEnabled, await firewallRules(inst.id));
    await setStatus(inst, "RUNNING", { lastError: null }, ["PROVISIONING"]);
    await scrub(job);
    await notify({
      organizationId: inst.organizationId,
      type: "vps.ready",
      title: `${inst.name} is running`,
      body: `${inst.image.name} on ${inst.ips[0]?.address ?? "a private address"}. Billing started now.${driver.simulated ? " (Simulated server — no real machine.)" : ""}`,
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-ready:${inst.id}:${job.id}`,
      email: {
        audience: "admins",
        subject: `Your server ${inst.name} is ready`,
        lines: [
          ...(inst.ips[0]?.address ? [`Connect: ssh root@${inst.ips[0].address}`] : []),
          "Log in as root with the root password shown when the server was created, or with your SSH key. You can also open the browser console from the server page.",
        ],
        actionLabel: "Open server",
      },
    });
    return { ref, simulated: driver.simulated };
  },

  async "instance.power"(job) {
    const { inst, driver } = await load(job);
    const action = job.payload.action as "start" | "stop" | "reboot" | "force_stop";
    if (!inst.driverRef) throw new DriverError("The server has no VM yet.", false);
    if (action === "start") await driver.startVm(inst.driverRef);
    else if (action === "reboot") await driver.rebootVm(inst.driverRef);
    else await driver.stopVm(inst.driverRef, action === "force_stop");
    const next = action === "stop" || action === "force_stop" ? "STOPPED" : "RUNNING";
    await setStatus(inst, next, { lastError: null }, ["RUNNING", "STOPPED"]);
    return { status: next };
  },

  async "instance.reinstall"(job) {
    const { inst, driver } = await load(job);
    const spec = await buildSpec(inst, takePassword(job));
    const { ref } = inst.driverRef
      ? await driver.reinstallVm(inst.driverRef, spec)
      : await driver.createVm(spec);
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { driverRef: ref } });
    await driver.applyFirewall(ref, inst.firewallEnabled, await firewallRules(inst.id));
    await setStatus(inst, "RUNNING", { lastError: null });
    await scrub(job);
    return { ref };
  },

  async "instance.password"(job) {
    const { inst, driver } = await load(job);
    if (!inst.driverRef) throw new DriverError("The server has no VM yet.", false);
    if (inst.status !== "RUNNING")
      throw new DriverError(
        `The password was not changed: the server is ${inst.status.toLowerCase()}. Power it on and reset the password again.`,
        false,
      );
    await driver.setPassword(inst.driverRef, "root", takePassword(job));
    await scrub(job);
    await notify({
      organizationId: inst.organizationId,
      type: "vps.password_reset",
      title: `Root password of ${inst.name} was reset`,
      body: "The root password of this server was changed from the INRENT console. The new password was shown once to the person who reset it.",
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-password:${inst.id}:${job.id}`,
      email: { audience: "admins", actionLabel: "Open server", note: "If nobody on your team did this, reset the password again and review who has access to the workspace." },
    });
    return { user: "root", simulated: driver.simulated };
  },

  async "instance.suspend"(job) {
    const { inst, driver } = await load(job);
    if (inst.status === "SUSPENDED" || inst.deletedAt) return { skipped: true };
    if (inst.driverRef && inst.status === "RUNNING") await driver.stopVm(inst.driverRef, true);
    await setStatus(inst, "SUSPENDED", { suspendedReason: String(job.payload.reason ?? "admin") });
    if (String(job.payload.reason ?? "admin") !== "billing") {
      await notify({
        organizationId: inst.organizationId,
        type: "vps.suspended",
        title: `${inst.name} was suspended by INRENT`,
        body: "The server was powered off by INRENT staff. Its disk is kept. Contact support to find out why and to get it running again.",
        link: `/dashboard/vps/${inst.id}`,
        dedupeKey: `vps-suspended-admin:${inst.id}:${job.id}`,
        email: { audience: "admins", actionLabel: "Contact support" },
      });
    }
    return { status: "SUSPENDED" };
  },

  async "instance.unsuspend"(job) {
    const { inst, driver } = await load(job);
    if (inst.status !== "SUSPENDED") return { skipped: true };
    if (inst.driverRef) await driver.startVm(inst.driverRef);
    await setStatus(inst, "RUNNING", { suspendedReason: null });
    await notify({
      organizationId: inst.organizationId,
      type: "vps.resumed",
      title: `${inst.name} is running again`,
      body: "The server was suspended and has been started again. Hourly billing resumed.",
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-resumed:${inst.id}:${job.id}`,
      email: { audience: "billing", actionLabel: "Open server" },
    });
    return { status: "RUNNING" };
  },

  async "instance.delete"(job) {
    const { inst, driver } = await load(job);
    if (inst.deletedAt) return { skipped: true };
    if (inst.driverRef) {
      // Backups live on backup storage, outside the VM: remove them before the VM itself.
      const backups = await prisma.vpsSnapshot.findMany({
        where: { instanceId: inst.id, kind: "BACKUP", driverRef: { not: null } },
      });
      for (const b of backups)
        await driver.deleteBackup(inst.driverRef, b.driverRef!).catch(() => {});
      await driver.deleteVm(inst.driverRef);
    }
    await prisma.$transaction([
      prisma.vpsSnapshot.deleteMany({ where: { instanceId: inst.id } }),
      // Released addresses rest for a day before reuse, so a new customer does not inherit stale traffic.
      prisma.vpsIpAddress.updateMany({
        where: { instanceId: inst.id },
        data: {
          status: "QUARANTINE",
          instanceId: null,
          isPrimary: false,
          rdns: "",
          releasedAt: new Date(),
        },
      }),
      prisma.vpsInstance.update({
        where: { id: inst.id },
        data: { status: "DELETED", deletedAt: new Date() },
      }),
    ]);
    await notify({
      organizationId: inst.organizationId,
      type: "vps.deleted",
      title: `${inst.name} was deleted`,
      body: "The server, its disk, snapshots and backups were removed and billing for it has stopped. Its IP address is released.",
      link: "/dashboard/vps",
      dedupeKey: `vps-deleted:${inst.id}`,
      email: { audience: "admins", actionLabel: "View servers" },
    });
    return { deleted: true };
  },

  async "instance.resize"(job) {
    const { inst, driver } = await load(job);
    if (!inst.driverRef) return { skipped: true };
    await driver.resizeVm(inst.driverRef, {
      vcpu: inst.vcpu,
      ramMb: inst.ramMb,
      diskGb: inst.diskGb,
    });
    return { vcpu: inst.vcpu, ramMb: inst.ramMb, diskGb: inst.diskGb };
  },

  async "snapshot.create"(job) {
    const { inst, driver } = await load(job);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap || snap.status !== "CREATING") return { skipped: true };
    if (!inst.driverRef) throw new DriverError("The server has no VM.", false);
    const result =
      snap.kind === "BACKUP"
        ? await driver.createBackup(inst.driverRef)
        : await driver.createSnapshot(inst.driverRef, snap.id.slice(0, 8));
    await prisma.vpsSnapshot.update({
      where: { id: snap.id },
      data: { status: "READY", driverRef: result.ref, sizeGb: result.sizeGb },
    });
    // Automated backups keep the most recent BACKUPS_KEPT.
    if (snap.kind === "BACKUP" && snap.automatic) {
      const old = await prisma.vpsSnapshot.findMany({
        where: { instanceId: inst.id, kind: "BACKUP", automatic: true, status: "READY" },
        orderBy: { createdAt: "desc" },
        skip: BACKUPS_KEPT,
      });
      for (const o of old) {
        if (o.driverRef) await driver.deleteBackup(inst.driverRef, o.driverRef).catch(() => {});
        await prisma.vpsSnapshot.delete({ where: { id: o.id } });
      }
    }
    return { ref: result.ref, sizeGb: result.sizeGb };
  },

  async "snapshot.restore"(job) {
    const { inst, driver } = await load(job);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap?.driverRef || !inst.driverRef) throw new DriverError("Snapshot not found.", false);
    await driver.restoreSnapshot(inst.driverRef, snap.driverRef);
    await prisma.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "READY" } });
    await setStatus(inst, "RUNNING", { lastError: null });
    return { restored: snap.id };
  },

  async "backup.restore"(job) {
    const { inst, driver } = await load(job);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap?.driverRef || !inst.driverRef) throw new DriverError("Backup not found.", false);
    await driver.restoreBackup(inst.driverRef, snap.driverRef);
    // The disk is now the backup's: snapshots of the replaced disk no longer exist.
    await prisma.vpsSnapshot.deleteMany({ where: { instanceId: inst.id, kind: "SNAPSHOT" } });
    await prisma.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "READY" } });
    await setStatus(inst, "RUNNING", { lastError: null });
    return { restored: snap.id };
  },

  async "snapshot.delete"(job) {
    const { inst, driver } = await load(job);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap) return { skipped: true };
    if (snap.driverRef && inst.driverRef) {
      if (snap.kind === "BACKUP") await driver.deleteBackup(inst.driverRef, snap.driverRef);
      else await driver.deleteSnapshot(inst.driverRef, snap.driverRef);
    }
    await prisma.vpsSnapshot.delete({ where: { id: snap.id } });
    return { deleted: snap.id };
  },

  async "firewall.apply"(job) {
    const { inst, driver } = await load(job);
    if (!inst.driverRef) return { skipped: true };
    const rules = await firewallRules(inst.id);
    await driver.applyFirewall(inst.driverRef, inst.firewallEnabled, rules);
    return { rules: rules.length };
  },
};

/** What to do when a job has used all its attempts. */
export async function onVpsJobExhausted(job: VpsJobRow, error: string): Promise<void> {
  // A password that was never applied must not stay in the job, even encrypted.
  await scrub(job);
  if (!job.instanceId) return;
  // A failed password reset changes nothing on the server; the job's error says why.
  if (job.kind === "instance.password") return;
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: job.instanceId },
    select: { id: true, name: true, status: true, organizationId: true },
  });
  if (!inst) return;
  const message = error.slice(0, 500);
  if (job.kind === "instance.provision") {
    // The customer never got a server and billing never started: release the address and tell them.
    await prisma.$transaction([
      prisma.vpsInstance.update({
        where: { id: inst.id },
        data: { status: "ERROR", lastError: message },
      }),
      prisma.vpsIpAddress.updateMany({
        where: { instanceId: inst.id },
        data: { status: "FREE", instanceId: null, isPrimary: false },
      }),
    ]);
    await notify({
      organizationId: inst.organizationId,
      type: "vps.failed",
      title: `${inst.name} could not be created`,
      body: "Provisioning failed and nothing was charged. Delete it and try again, or contact support.",
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-failed:${inst.id}`,
      email: { audience: "admins", actionLabel: "Open server" },
    });
    return;
  }
  if (job.kind.startsWith("snapshot.") || job.kind === "backup.restore") {
    const snapshotId = String(job.payload.snapshotId ?? "");
    const snap = await prisma.vpsSnapshot.findUnique({ where: { id: snapshotId } });
    if (snap) {
      // A failed create leaves nothing usable; a failed restore/delete leaves the copy as it was.
      await prisma.vpsSnapshot.update({
        where: { id: snap.id },
        data: {
          status: job.kind === "snapshot.create" ? "ERROR" : snap.driverRef ? "READY" : "ERROR",
        },
      });
    }
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { lastError: message } });
    return;
  }
  if (job.kind === "instance.reinstall" || job.kind === "instance.delete") {
    await setStatus(inst, "ERROR", {
      lastError: job.kind === "instance.delete" ? `Delete failed: ${message}` : message,
    });
    return;
  }
  await prisma.vpsInstance.update({ where: { id: inst.id }, data: { lastError: message } });
}

// ── Worker loop pieces ───────────────────────────────────────────────────────

/**
 * Claims the next due job. Jobs for one server run one at a time; different servers run in
 * parallel across any number of worker processes (FOR UPDATE SKIP LOCKED).
 */
export async function claimVpsJob(): Promise<VpsJobRow | null> {
  const rows = await prisma.$queryRaw<VpsJobRow[]>`
    UPDATE "VpsJob" SET status = 'RUNNING', "lockedAt" = now(), attempts = attempts + 1
    WHERE id = (
      SELECT j.id FROM "VpsJob" j
      WHERE j.status = 'QUEUED' AND j."runAt" <= now()
        AND NOT EXISTS (SELECT 1 FROM "VpsJob" r WHERE r."instanceId" = j."instanceId" AND r.status = 'RUNNING')
      ORDER BY j."runAt", j."createdAt" FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING id::text, kind, "instanceId"::text AS "instanceId", "organizationId"::text AS "organizationId", payload, attempts, "maxAttempts"`;
  return rows[0] ?? null;
}

export async function runVpsJob(
  job: VpsJobRow,
  log: (msg: string, extra?: Record<string, unknown>) => void = () => {},
): Promise<"done" | "retry" | "failed"> {
  const handler = vpsHandlers[job.kind];
  const started = Date.now();
  try {
    if (!handler) throw new DriverError(`No handler for job kind "${job.kind}".`, false);
    const result = await handler(job);
    await prisma.vpsJob.update({
      where: { id: job.id },
      data: {
        status: "DONE",
        finishedAt: new Date(),
        error: null,
        result: (result ?? {}) as Prisma.InputJsonValue,
      },
    });
    log("vps job done", { kind: job.kind, id: job.id, ms: Date.now() - started });
    return "done";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const retryable = !(err instanceof DriverError) || err.retryable;
    if (retryable && job.attempts < job.maxAttempts) {
      const backoff = 15 * 2 ** (job.attempts - 1);
      await prisma.vpsJob.update({
        where: { id: job.id },
        data: {
          status: "QUEUED",
          error: message.slice(0, 1000),
          runAt: new Date(Date.now() + backoff * 1000),
        },
      });
      log("vps job failed, will retry", {
        kind: job.kind,
        id: job.id,
        attempt: job.attempts,
        backoff,
        error: message,
      });
      return "retry";
    }
    await prisma.vpsJob.update({
      where: { id: job.id },
      data: { status: "FAILED", finishedAt: new Date(), error: message.slice(0, 1000) },
    });
    log("vps job FAILED", { kind: job.kind, id: job.id, error: message });
    await onVpsJobExhausted(job, message).catch((e) =>
      log("vps failure handler crashed", { error: String(e) }),
    );
    return "failed";
  }
}

/** Reads usage of every node and every running server through its driver. */
export async function collectVpsMetrics(): Promise<{ nodes: number; servers: number }> {
  const nodes = await prisma.vpsNode.findMany({ where: { status: { not: "MAINTENANCE" } } });
  let servers = 0;
  for (const node of nodes) {
    try {
      const driver = driverFor(node);
      const usage = await driver.usage();
      await prisma.vpsNodeMetric.create({
        data: {
          nodeId: node.id,
          cpuPct: usage.cpuPct,
          ramUsedMb: usage.ramUsedMb,
          diskUsedGb: usage.diskUsedGb,
          load1: usage.load1,
          simulated: driver.simulated,
        },
      });
      await prisma.vpsNode.updateMany({
        where: { id: node.id, status: { in: ["ONLINE", "OFFLINE", "ERROR"] } },
        data: { status: "ONLINE", lastSeenAt: new Date(), lastError: null },
      });
      const running = await prisma.vpsInstance.findMany({
        where: { nodeId: node.id, status: "RUNNING", driverRef: { not: null }, deletedAt: null },
        select: { id: true, driverRef: true, vcpu: true, ramMb: true, diskGb: true },
      });
      for (const inst of running) {
        const u = await driver
          .vmUsage(inst.driverRef!, { vcpu: inst.vcpu, ramMb: inst.ramMb, diskGb: inst.diskGb })
          .catch(() => null);
        if (!u || u.state !== "running") continue;
        await prisma.vpsInstanceMetric.create({
          data: {
            instanceId: inst.id,
            cpuPct: u.cpuPct,
            ramPct: u.ramPct,
            diskPct: u.diskPct,
            netInKbps: u.netInKbps,
            netOutKbps: u.netOutKbps,
            simulated: driver.simulated,
          },
        });
        servers++;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await prisma.vpsNode.updateMany({
        where: { id: node.id, status: { not: "MAINTENANCE" } },
        data: {
          status: err instanceof DriverError && !err.retryable ? "ERROR" : "OFFLINE",
          lastError: message.slice(0, 500),
        },
      });
    }
  }
  return { nodes: nodes.length, servers };
}

/** Hourly clean-up: old metrics, IP quarantine, and jobs left behind by a worker that died. */
export async function vpsJanitor(): Promise<void> {
  const now = Date.now();
  await prisma.vpsInstanceMetric.deleteMany({
    where: { ts: { lt: new Date(now - 8 * 86_400_000) } },
  });
  await prisma.vpsNodeMetric.deleteMany({ where: { ts: { lt: new Date(now - 31 * 86_400_000) } } });
  await prisma.vpsIpAddress.updateMany({
    where: { status: "QUARANTINE", releasedAt: { lt: new Date(now - 86_400_000) } },
    data: { status: "FREE", releasedAt: null },
  });
  await prisma.vpsJob.updateMany({
    where: { status: "RUNNING", lockedAt: { lt: new Date(now - 20 * 60_000) } },
    data: { status: "QUEUED", runAt: new Date() },
  });
}
