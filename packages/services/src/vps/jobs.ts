import {
  applyVpsDiscount,
  CUSTOMER_ISO_MAX_BYTES,
  formatIsoSize,
  guestOsOf,
  LIBRARY_ISO_MAX_BYTES,
  planLimitsOf,
  deletionDelayText,
  scheduledDeletionAt,
  type IsoChecksumAlgorithm,
  formatLifecycleDate,
} from "@inrent/core";
import { Prisma, prisma, type VpsInstanceStatus } from "@inrent/db";
import { recordAudit } from "../audit";
import { notify } from "../notifications";
import { aad, decrypt } from "../secrets";
import {
  refundFailedResize,
  refundUnbuiltServer,
  refundUnstartableServer,
  renewInstance,
  sweepResizeRefunds,
} from "./billing";
import { emitCopyEvent, emitServerEvent, serverEventServer } from "./events";
import {
  emailVpsStaff,
  enforceSuspendedServerLifecycle,
  getSuspendedDeleteDays,
  purgeBackupsTurnedOff,
} from "./lifecycle";
import { expireCustomerIsos, type BootMediaPayload } from "./iso";
import { loadDriversIso } from "./isoAccess";
import { IsoUrlError, resolveIsoUrl } from "./isoUrl";
import { nameserversOf } from "./instances";
import { activeDiscountTerms } from "./orderPrice";
import { applyNetworkAfterStart, heldIp, networkDiskReplaced, reconcileNetworks, UNASSIGNED_IP } from "./ipPool";
import { closeIpHoldings, repairIpHoldings } from "./abuse/holdings";
import { purgeAbuseData } from "./abuse/ingest";
import { busyVpsJobWhere, getVpsBackupPolicy, VPS_JOB_PRIORITY } from "./lanes";
import { BACKUPS_KEPT, type ResizePayload } from "./manage";
import { nodeStorageOf, STORAGE_FULL_BACKUP_SKIPPED, STORAGE_FULL_SNAPSHOT } from "./storage";
import {
  advanceProvision,
  blankReadyData,
  failProvision,
  firstBootData,
  sendInstallerNotice,
} from "./provision";
import { withTrafficLimit } from "./traffic";
import {
  driverFor,
  DriverError,
  type BootMedia,
  type FirewallRule,
  type NetworkPolicy,
  type VirtDriver,
  type VmLimits,
  type VmSpec,
} from "./virt";

/**
 * VPS job handlers and the pieces of the worker loop. These are the only functions that change
 * real infrastructure. Each handler loads the server and its node, calls the node's driver and
 * writes the outcome back. They are safe to run twice: a worker can die between the hypervisor
 * call and the database write, so the VM reference is recorded the moment the VM exists (right
 * after the clone), and a retry first looks for a VM an earlier attempt made but never recorded.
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

/** The plan columns that hold its disk and network limits. */
const LIMIT_SELECT = {
  diskReadIops: true,
  diskWriteIops: true,
  diskReadMBps: true,
  diskWriteMBps: true,
  netRateMbps: true,
} satisfies Prisma.VpsPlanSelect;

/** The disk and network limits of a plan, read fresh (staff may have just changed them). */
async function limitsOfPlan(planId: string | null | undefined): Promise<VmLimits> {
  const plan = planId
    ? await prisma.vpsPlan.findUnique({ where: { id: planId }, select: LIMIT_SELECT })
    : null;
  return planLimitsOf(plan);
}

/**
 * The disk and network limits a server is built with: its plan's, or for a custom server its
 * profile plan's (VpsInstance.limitsPlanId). A server that used up its transfer stays slowed down
 * through a reinstall, restore or resize.
 */
function limitsOfInstance(inst: Pick<Loaded, "plan" | "limitsPlan" | "traffic">): VmLimits {
  return withTrafficLimit(planLimitsOf(inst.plan ?? inst.limitsPlan), inst.traffic);
}

const loadInclude = {
  node: true,
  image: { select: { name: true, family: true, defaultUser: true } },
  iso: { select: { id: true, name: true, family: true } },
  plan: { select: LIMIT_SELECT },
  limitsPlan: { select: LIMIT_SELECT },
  traffic: { select: { month: true, slowedAt: true } },
  ips: { where: { isPrimary: true }, take: 1 },
  organization: { select: { suspendedAt: true } },
} satisfies Prisma.VpsInstanceInclude;
type Loaded = Prisma.VpsInstanceGetPayload<{ include: typeof loadInclude }>;

/**
 * Thrown by a handler that has nothing left to do (the server is being deleted, or is held by a
 * suspension). The job ends DONE with `{ skipped: message }`, never retried.
 */
class JobSkipped extends Error {}

/**
 * Loads the job's server and its driver. A server that is being deleted or is gone is skipped by
 * every handler except the delete itself: its VM id may already belong to another customer's VM.
 */
async function load(
  job: VpsJobRow,
  opts: { allowGone?: boolean } = {},
): Promise<{ inst: Loaded; driver: VirtDriver }> {
  if (!job.instanceId) throw new DriverError("The job is not attached to a server.", false);
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: job.instanceId },
    include: loadInclude,
  });
  if (!inst) throw new DriverError("Server no longer exists.", false);
  if (!opts.allowGone && (inst.deletedAt || inst.status === "DELETING" || inst.status === "DELETED"))
    throw new JobSkipped("server is being deleted");
  if (!inst.node) throw new DriverError("The server is not assigned to a machine.", false);
  return { inst, driver: driverFor(inst.node) };
}

/** Whether the organization is suspended now (read fresh, not from the loaded row). */
async function organizationSuspended(organizationId: string): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { suspendedAt: true },
  });
  return Boolean(org?.suspendedAt);
}

/**
 * Whether the server's VM was ever fully built, from its build jobs (newest first): a provision
 * or reinstall that finished records the VM's ref in its result. A reinstall that never wiped
 * the old VM did not change it. "pending" when the build is still queued.
 */
async function vmBuilt(instanceId: string): Promise<boolean | "pending"> {
  const jobs = await prisma.vpsJob.findMany({
    where: { instanceId, kind: { in: ["instance.provision", "instance.reinstall"] } },
    orderBy: { createdAt: "desc" },
    select: { kind: true, status: true, payload: true, result: true },
  });
  for (const j of jobs) {
    const result = (j.result ?? {}) as Record<string, unknown>;
    const payload = (j.payload ?? {}) as Record<string, unknown>;
    if (j.status === "DONE" && typeof result.ref === "string") return true;
    if (j.status === "QUEUED" || j.status === "RUNNING") return "pending";
    if (j.kind === "instance.reinstall" && !payload.wiped) continue;
    return false;
  }
  return true; // No build job on record (created before jobs were kept): trust the VM.
}

/** The volume of an ISO's ready copy on a node, or a non-retryable error. */
async function isoVolidOn(nodeId: string | null, isoId: string | null, what: string): Promise<string> {
  const copy =
    nodeId && isoId
      ? await prisma.vpsNodeIso.findUnique({ where: { nodeId_isoId: { nodeId, isoId } } })
      : null;
  if (!copy || copy.status !== "READY" || !copy.volid)
    throw new DriverError(`${what} is not available on the machine this server runs on any more.`, false);
  return copy.volid;
}

/**
 * The VirtIO drivers ISO's volume on a node, for a Windows ISO (isoAccess.ts), or a non-retryable
 * error: without it Windows' installer cannot see the disk, so the server is not built or booted.
 */
async function driversVolidOn(nodeId: string | null): Promise<string> {
  const drivers = await loadDriversIso();
  const volid = nodeId ? drivers?.ready.get(nodeId) : undefined;
  if (!volid)
    throw new DriverError(
      drivers
        ? `The VirtIO drivers ISO (${drivers.iso.name}) is not available on the machine this server runs on; a Windows installer cannot see the disk without it.`
        : "No VirtIO drivers ISO is set up; a Windows installer cannot see the disk without it. Mark one in Admin -> Cloud VPS -> Images.",
      false,
    );
  return volid;
}

async function buildSpec(inst: Loaded, rootPassword: string): Promise<VmSpec> {
  const [mapping, keys] = await Promise.all([
    inst.nodeId && inst.imageId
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
    os: guestOsOf(inst.image),
    user: inst.image?.defaultUser,
    rootPassword,
    limits: limitsOfInstance(inst),
    // A blank server: an empty disk booting its ISO (no template, no cloud-init).
    ...(inst.imageId
      ? {}
      : {
          blank: {
            isoVolid: await isoVolidOn(inst.nodeId, inst.isoId, inst.iso?.name ?? "The server's ISO"),
            windows: inst.iso?.family === "windows",
            // Windows' installer loads the virtio disk and network drivers from a second cdrom.
            ...(inst.iso?.family === "windows" ? { driversVolid: await driversVolidOn(inst.nodeId) } : {}),
          },
        }),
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

/**
 * Every public address a server has: the only source addresses its VM may send from. One the
 * customer removed is left out, so any push takes it off the allow-list.
 */
async function addresses(instanceId: string): Promise<string[]> {
  const rows = await prisma.vpsIpAddress.findMany({
    where: { instanceId, ...heldIp },
    select: { address: true },
  });
  return rows.map((r) => r.address);
}

/**
 * INRENT's network policy for a server, read fresh at push time (staff may have just changed it):
 * outbound port 25 stays blocked unless staff opened it for the organization, and a server in abuse
 * quarantine sends nothing new.
 */
async function networkPolicy(instanceId: string): Promise<NetworkPolicy> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: {
      organization: { select: { vpsAllowOutboundSmtp: true } },
      abuseState: { select: { quarantinedAt: true } },
    },
  });
  return {
    allowOutboundSmtp: row?.organization.vpsAllowOutboundSmtp === true,
    quarantined: !!row?.abuseState?.quarantinedAt,
  };
}

/** Pushes the server's whole network policy: anti-spoofing, the SMTP block and the customer's rules. */
async function pushFirewall(
  driver: VirtDriver,
  ref: string,
  inst: { id: string; firewallEnabled: boolean },
): Promise<number> {
  const rules = await firewallRules(inst.id);
  await driver.applyFirewall(
    ref,
    inst.firewallEnabled,
    rules,
    await addresses(inst.id),
    inst.id,
    await networkPolicy(inst.id),
  );
  return rules.length;
}

/**
 * Builds, or finishes building, the VM for a server: adopt a VM an earlier attempt left behind or
 * clone a new one, record its ref at once, then configure it, push the firewall (anti-spoofing on)
 * and only then start it. Every step is safe to repeat, so a retry continues where the last
 * attempt stopped instead of creating a second VM with the same IP address.
 *
 * A VM that is already running (an earlier attempt started it, then its worker died) is not
 * configured again: cloud-init only applies at first boot, and CPU or memory changes would only
 * be pending anyway. `start: false` builds a suspended server's VM and leaves it off.
 */
async function buildVm(
  job: VpsJobRow,
  inst: { id: string; driverRef: string | null; firewallEnabled: boolean },
  driver: VirtDriver,
  spec: VmSpec,
  opts: { start: boolean } = { start: true },
): Promise<string> {
  let ref = inst.driverRef;
  if (!ref) {
    await advanceProvision(inst.id, "PREPARING_DISK");
    if (job.attempts > 1) ref = await driver.findVm(inst.id, spec.hostname);
    // A blank server's VM is created with its whole configuration (an empty disk, no cloud-init).
    if (!ref) ref = (spec.blank ? await driver.createBlankVm(spec) : await driver.cloneVm(spec)).ref;
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { driverRef: ref } });
  }
  await advanceProvision(inst.id, "CONFIGURING");
  const running = await driver.vmRunning(ref);
  if (!running && !spec.blank) await driver.configureVm(ref, spec);
  await pushFirewall(driver, ref, inst);
  if (opts.start) {
    await advanceProvision(inst.id, "STARTING");
    await driver.startVm(ref);
  } else if (running) await driver.stopVm(ref, true);
  return ref;
}

/** Stops a server's VM, if it has one, for a suspension that interrupts a build. */
async function stopIfAny(driver: VirtDriver, ref: string | null) {
  if (ref) await driver.stopVm(ref, true);
}

/** Root passwords travel to the worker encrypted and are wiped from the job once used. */
function takePassword(job: VpsJobRow): string {
  const enc = job.payload.rootPasswordEnc;
  if (typeof enc !== "string" || !job.instanceId)
    throw new DriverError("The job has no credentials (already used).", false);
  return decrypt(enc, aad.vpsRootPassword(job.instanceId));
}

/**
 * After a snapshot rollback or a backup restore, while the VM is still off: puts back the size the
 * server has now. The restored configuration is the copy's, so a copy taken before a resize would
 * otherwise bring back the old CPU, memory and limits while the plan and price (and the node's
 * capacity, counted from the server row) stay at the new size. resizeVm also writes the balloon,
 * the plan's network and disk limits, and grows a disk the copy brought back smaller.
 */
async function restoreSize(driver: VirtDriver, inst: Loaded) {
  if (!inst.driverRef) return;
  await driver.resizeVm(
    inst.driverRef,
    { vcpu: inst.vcpu, ramMb: inst.ramMb, diskGb: inst.diskGb },
    limitsOfInstance(inst),
  );
}

/**
 * Switches a resized server to its new plan (or custom size) and price, in one transaction with
 * the job's `applied` mark (a failed job that has it is not rolled back). A running discount is
 * re-applied to the new list price: a percentage to the new base price, a fixed amount up to the
 * new base price; never to a separate Windows licence charge. What the current period still owed for
 * the new size was paid when the resize was requested. A discount whose coupon is not valid for
 * the new size (not one of its plans, or a custom size it does not allow) ends with the resize.
 */
async function applyResizePrice(job: VpsJobRow, instanceId: string, to: ResizePayload["to"]) {
  // Jobs queued before prices were split into parts: the list price, all of it discountable.
  const parts = to.parts ?? {
    baseMonthlyCents: to.priceMonthlyCents,
    licenseMonthlyCents: 0,
  };
  const payload = { ...job.payload, applied: true };
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${instanceId}::uuid FOR UPDATE`;
    // Given up meanwhile (this worker looked dead) and refunded: the new size must not be applied.
    const current = await tx.vpsJob.findUnique({ where: { id: job.id }, select: { status: true } });
    if (current?.status === "FAILED") throw new DriverError("The resize was given up while it was running.", false);
    const row = await tx.vpsInstance.findUniqueOrThrow({
      where: { id: instanceId },
      select: {
        id: true,
        organizationId: true,
        couponId: true,
        discountCents: true,
        discountPct: true,
      },
    });
    // Jobs queued before the payload named the plan's slug: look it up.
    const planSlug =
      to.planSlug !== undefined
        ? to.planSlug
        : to.planId
          ? ((await tx.vpsPlan.findUnique({ where: { id: to.planId }, select: { slug: true } }))
              ?.slug ?? null)
          : null;
    const terms = await activeDiscountTerms(tx, row, { planSlug });
    const price = applyVpsDiscount(parts, terms);
    const dropped = !terms && row.discountCents !== null;
    await tx.vpsInstance.update({
      where: { id: instanceId },
      data: {
        planId: to.planId,
        limitsPlanId: to.planId ? null : (to.limitsPlanId ?? null),
        bandwidthGb: to.bandwidthGb,
        priceMonthlyCents: price.monthlyCents,
        listPriceMonthlyCents: price.listMonthlyCents,
        ...(terms ? { discountCents: price.discountCents } : {}),
        ...(dropped ? { discountPct: null, discountCents: null, discountEndsAt: null } : {}),
        lastError: null,
      },
    });
    if (dropped)
      await recordAudit(
        {
          organizationId: row.organizationId,
          actorType: "SYSTEM",
          action: "vps.discount_ended",
          targetType: "vps_instance",
          targetId: row.id,
          metadata: {
            reason: "resize_not_eligible",
            couponId: row.couponId,
            to: { plan: planSlug ?? "custom", priceMonthlyCents: price.monthlyCents },
          },
        },
        tx,
      );
    await tx.vpsJob.update({
      where: { id: job.id },
      data: { payload: payload as Prisma.InputJsonValue },
    });
  });
  // Only once committed: the failure handler reads this mark from the same job object.
  job.payload = payload;
}

/**
 * A reinstall that stops before the old VM was deleted leaves the server's own system on its disk:
 * the server row names the image it was asked for (written when the reinstall was requested), so
 * put back the one the disk holds. Jobs queued before fromImageId was recorded are left as they are.
 */
async function restoreImage(job: VpsJobRow, instanceId: string) {
  if (job.kind !== "instance.reinstall" || job.payload.wiped || !("fromImageId" in job.payload)) return;
  const from = typeof job.payload.fromImageId === "string" ? job.payload.fromImageId : null;
  // An image removed from the catalog since: nothing better to name, keep the row as it is.
  if (from && !(await prisma.vpsImage.findUnique({ where: { id: from }, select: { id: true } }))) return;
  await prisma.vpsInstance.update({ where: { id: instanceId }, data: { imageId: from } });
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
 * Moves a server to a new status. The paid period stays as it is, whatever the status (billing.ts).
 * Entering SUSPENDED starts the suspension clock (the lifecycle policy deletes servers left suspended for billing); leaving it
 * clears the clock. Returns whether the row moved (`onlyIf` may have kept it as it was).
 */
async function setStatus(
  inst: { id: string; status: VpsInstanceStatus },
  next: VpsInstanceStatus,
  extra: Prisma.VpsInstanceUpdateInput = {},
  onlyIf?: VpsInstanceStatus[],
): Promise<boolean> {
  const moved = await prisma.vpsInstance.updateMany({
    where: { id: inst.id, ...(onlyIf ? { status: { in: onlyIf } } : {}) },
    data: {
      ...(next === "SUSPENDED"
        ? inst.status === "SUSPENDED"
          ? {}
          : { suspendedAt: new Date() }
        : { suspendedAt: null }),
      ...(extra as Prisma.VpsInstanceUpdateManyMutationInput),
      status: next,
    },
  });
  return moved.count > 0;
}

/** The server.suspended event, with the deletion date when the suspension is the wallet's. */
async function emitSuspended(
  inst: { id: string; organizationId: string },
  reason: string,
): Promise<void> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: inst.id },
    select: { status: true, suspendedReason: true, suspendedAt: true, billedThrough: true },
  });
  if (row?.status !== "SUSPENDED") return;
  const deleteAt = scheduledDeletionAt(row, await getSuspendedDeleteDays());
  await emitServerEvent("server.suspended", inst.organizationId, inst.id, {
    reason: row.suspendedReason ?? reason,
    scheduled_deletion_at: deleteAt?.toISOString() ?? null,
  });
}

export const vpsHandlers: Record<string, (job: VpsJobRow) => Promise<unknown>> = {
  async "instance.provision"(job) {
    const { inst, driver } = await load(job);
    if (inst.status !== "PROVISIONING" && inst.status !== "SUSPENDED") {
      await scrub(job);
      // Already built (a worker died after the status write): the result still names the VM.
      const built = (inst.status === "RUNNING" || inst.status === "STOPPED") && inst.driverRef;
      return { skipped: `server is ${inst.status}`, ...(built ? { ref: inst.driverRef } : {}) };
    }
    // A suspension (wallet, staff or the organization's) that lands during the build does not
    // stop it: the VM is finished and left off, so a later resume starts a configured server.
    const held = inst.status === "SUSPENDED" || Boolean(inst.organization.suspendedAt);
    // A blank server (no image) carries no password: its login is set up in the installer.
    const blank = !inst.imageId;
    if (held && !blank && !("rootPasswordEnc" in job.payload)) {
      // This build already finished and used its password (its worker died before the job closed).
      return { skipped: "already built", ...(inst.driverRef ? { ref: inst.driverRef } : {}) };
    }
    const spec = await buildSpec(inst, blank ? "" : takePassword(job));
    const ref = await buildVm(job, inst, driver, spec, { start: !held });
    if (held) {
      if (inst.status === "PROVISIONING") {
        const moved = await setStatus(inst, "SUSPENDED", { suspendedReason: "org", lastError: null }, [
          "PROVISIONING",
        ]);
        if (moved) await emitSuspended(inst, "org");
      }
      // Built and left off: nothing boots until the server is resumed.
      await advanceProvision(inst.id, "READY");
      await scrub(job);
      return { ref, held: true, simulated: driver.simulated };
    }
    if (blank) {
      // Nothing of INRENT's runs inside a blank server, so there is no first boot to watch: it is
      // ready once its VM boots the installer. server.ready and the notice go out now.
      const moved = await setStatus(inst, "RUNNING", { lastError: null, ...(await blankReadyData(inst)) }, [
        "PROVISIONING",
      ]);
      if (moved) {
        await emitServerEvent("server.ready", inst.organizationId, inst.id);
        await sendInstallerNotice(inst, {
          isoName: inst.iso?.name ?? "the ISO",
          nameservers: nameserversOf(inst.node),
          simulated: driver.simulated,
        });
      }
      return { ref, simulated: driver.simulated, setup: "installer" };
    }
    // The server is running from here, but not ready yet: cloud-init (Linux), or
    // sysprep's specialize pass and Cloudbase-Init (Windows), still set it up inside. The
    // first-boot watch (checkGuestSetup, provision.ts) sees it finish, then sends the server.ready
    // event and the notice. The organization may have been suspended while this build ran; its
    // hold queued a suspend for this server, which runs next and powers it off again.
    // The FIRST_BOOT step is written with the status, so the watch never sees one without the other.
    const firstBoot = await firstBootData({
      id: inst.id,
      nodeId: inst.nodeId,
      os: guestOsOf(inst.image),
      kind: "create",
    });
    await setStatus(inst, "RUNNING", { lastError: null, ...firstBoot }, ["PROVISIONING"]);
    await scrub(job);
    return { ref, simulated: driver.simulated, setup: spec.os ?? "linux" };
  },

  async "instance.power"(job) {
    const { inst, driver } = await load(job);
    const action = job.payload.action as "start" | "stop" | "reboot" | "force_stop";
    if (!inst.driverRef) throw new DriverError("The server has no VM yet.", false);
    // A start (or a reboot, which also leaves it running) queued or retrying before a suspension
    // must not bring the server back: it would run unpaid, or in a suspended organization. The
    // row was read just now, after any suspension that ran ahead of this job.
    if ((action === "start" || action === "reboot") && inst.status === "SUSPENDED")
      throw new JobSkipped("server is suspended");
    if ((action === "start" || action === "reboot") && inst.organization.suspendedAt)
      throw new JobSkipped("organization suspended");
    if (action === "start") await driver.startVm(inst.driverRef);
    else if (action === "reboot") await driver.rebootVm(inst.driverRef);
    else await driver.stopVm(inst.driverRef, action === "force_stop");
    const next = action === "stop" || action === "force_stop" ? "STOPPED" : "RUNNING";
    const moved = await setStatus(inst, next, { lastError: null }, ["RUNNING", "STOPPED"]);
    if (moved && next === "RUNNING") await applyNetworkAfterStart(inst);
    return { status: next };
  },

  async "instance.reinstall"(job) {
    const { inst, driver } = await load(job);
    if (inst.status !== "REINSTALLING" && inst.status !== "SUSPENDED") {
      await scrub(job);
      // Already done (a worker died after the status write): the result still names the VM.
      const built = (inst.status === "RUNNING" || inst.status === "STOPPED") && inst.driverRef;
      return { skipped: `server is ${inst.status}`, ...(built ? { ref: inst.driverRef } : {}) };
    }
    const held = inst.status === "SUSPENDED" || Boolean(inst.organization.suspendedAt);
    if (held && !job.payload.wiped) {
      // Suspended before the wipe: keep the disk as it is and drop the reinstall.
      await restoreImage(job, inst.id);
      if (inst.status === "REINSTALLING") {
        await stopIfAny(driver, inst.driverRef);
        const moved = await setStatus(
          inst,
          "SUSPENDED",
          { suspendedReason: "org", lastError: "The reinstall was cancelled because the server was suspended." },
          ["REINSTALLING"],
        );
        if (moved) await emitSuspended(inst, "org");
      } else {
        await prisma.vpsInstance.update({
          where: { id: inst.id },
          data: { lastError: "The reinstall was cancelled because the server was suspended." },
        });
      }
      await scrub(job);
      return { skipped: "server is suspended" };
    }
    if (held && !("rootPasswordEnc" in job.payload)) {
      // This rebuild already finished and used its password (its worker died before the job closed).
      return { skipped: "already built", ...(inst.driverRef ? { ref: inst.driverRef } : {}) };
    }
    const spec = await buildSpec(inst, takePassword(job));
    // Wipe the old VM exactly once. The job remembers it did, so a retry that runs after the new
    // VM was cloned (and recorded) finishes that VM instead of deleting it too.
    let current = inst.driverRef;
    if (!job.payload.wiped) {
      await advanceProvision(inst.id, "PREPARING_DISK");
      if (current) await driver.deleteVm(current, inst.id);
      job.payload = { ...job.payload, wiped: true };
      const { payload } = job;
      await prisma.$transaction(async (tx) => {
        // The old VM, cdrom and all, is gone: the new one is cloned from the image and boots its disk
        // (this is also how a blank server or one in rescue mode goes back to an ordinary image).
        await tx.vpsInstance.update({
          where: { id: inst.id },
          data: { driverRef: null, bootMode: "DISK", isoId: null },
        });
        // The server keeps its extra addresses; they are set up again after the first boot.
        await networkDiskReplaced(tx, inst);
        await tx.vpsJob.update({
          where: { id: job.id },
          data: { payload: payload as Prisma.InputJsonValue },
        });
      });
      current = null;
    }
    // Suspended after the wipe: finish the new VM (the old one is gone) and leave it off.
    const ref = await buildVm(job, { ...inst, driverRef: current }, driver, spec, {
      start: !held,
    });
    if (held) {
      if (inst.status === "REINSTALLING") {
        const moved = await setStatus(inst, "SUSPENDED", { suspendedReason: "org", lastError: null }, [
          "REINSTALLING",
        ]);
        if (moved) await emitSuspended(inst, "org");
      }
      await advanceProvision(inst.id, "READY");
      await scrub(job);
      return { ref, held: true };
    }
    // Only from REINSTALLING: a suspension that ran meanwhile is not overwritten. A reinstall is
    // watched through its first boot like a new server.
    const firstBoot = await firstBootData({
      id: inst.id,
      nodeId: inst.nodeId,
      os: guestOsOf(inst.image),
      kind: "reinstall",
    });
    await setStatus(inst, "RUNNING", { lastError: null, ...firstBoot }, ["REINSTALLING"]);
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
    // cloud-init (Linux) or Cloudbase-Init (Windows) sets the password during the first boot; a
    // reset before it finished would be overwritten.
    if (inst.guestSetupStartedAt)
      throw new DriverError(
        `The password was not changed: ${guestOsOf(inst.image) === "windows" ? "Windows" : "the server"} is still finishing its first-boot setup. Wait until the server page shows it as ready, then reset the password again.`,
        false,
      );
    // Requested before the server went into rescue or ISO boot (or a blank server, which has no
    // INRENT login): the system the agent would reach is not the server's own.
    if (!inst.image || inst.bootMode !== "DISK")
      throw new DriverError(
        "The password was not changed: the server is not running its own system from its disk (rescue mode, an ISO, or an OS you installed yourself).",
        false,
      );
    const user = inst.image.defaultUser || "root";
    await driver.setPassword(inst.driverRef, user, takePassword(job));
    await scrub(job);
    const who = user === "root" ? "Root" : user;
    await notify({
      organizationId: inst.organizationId,
      type: "vps.password_reset",
      title: `${who} password of ${inst.name} was reset`,
      body: `The ${user} password of this server was changed from the INRENT console. The new password was shown once to the person who reset it.`,
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-password:${inst.id}:${job.id}`,
      email: { audience: "admins", actionLabel: "Open server", note: "If nobody on your team did this, reset the password again and review who has access to the workspace." },
    });
    return { user, simulated: driver.simulated };
  },

  async "instance.suspend"(job) {
    const { inst, driver } = await load(job);
    const reason = String(job.payload.reason ?? "admin");
    // The wallet suspended it while the organization was being suspended: the organization's hold
    // counts, so a top-up cannot start it and the time spent held cannot get it deleted.
    if (reason === "org" && inst.status === "SUSPENDED" && inst.organization.suspendedAt)
      await prisma.vpsInstance.updateMany({
        where: { id: inst.id, status: "SUSPENDED", suspendedReason: "billing" },
        data: { suspendedReason: "org" },
      });
    // A failed or departing server runs nothing, and "resuming" it later must not mark it running.
    if (["SUSPENDED", "ERROR", "DELETING", "DELETED"].includes(inst.status) || inst.deletedAt)
      return { skipped: true };
    // Restored while this suspension waited in the queue: nothing to hold any more.
    if (reason === "org" && !inst.organization.suspendedAt)
      return { skipped: "organization restored" };
    // Paid while this suspension waited in the queue, or covered by credits that just arrived.
    if (reason === "billing") {
      if (inst.billedThrough <= new Date()) await renewInstance(inst.id);
      const { billedThrough } = await prisma.vpsInstance.findUniqueOrThrow({
        where: { id: inst.id },
        select: { billedThrough: true },
      });
      if (billedThrough > new Date()) return { skipped: "renewed" };
    }
    // Stop whatever VM the server has, whatever its status says: a start or build that ran just
    // before may have left it running. stopVm does nothing for a VM that is off or gone.
    if (inst.driverRef) await driver.stopVm(inst.driverRef, true);
    // The organization may have been restored while the VM was stopping. Its release only moves
    // servers already suspended for it; this one goes under the wallet's rules instead, so the
    // next balance check starts it again when the wallet covers it.
    // The other way round, an organization suspended meanwhile holds the server.
    const finalReason =
      reason === "admin" ? reason : (await organizationSuspended(inst.organizationId)) ? "org" : "billing";
    const moved = await setStatus(inst, "SUSPENDED", { suspendedReason: finalReason }, [
      "RUNNING",
      "STOPPED",
      "PROVISIONING",
      "REINSTALLING",
    ]);
    if (moved) await emitSuspended(inst, finalReason);
    // Tells the customer and staff, with the time it is deleted. The billing check sends it if this
    // fails: the server is never deleted without it.
    if (finalReason === "billing")
      await enforceSuspendedServerLifecycle(new Date(), inst.id).catch((e) =>
        console.error(`Could not send the suspension notice for server ${inst.id}: ${e instanceof Error ? e.message : String(e)}`),
      );
    // An organization's suspension sends one notice for the whole workspace instead.
    if (reason === "admin") {
      await notify({
        organizationId: inst.organizationId,
        type: "vps.suspended",
        title: `${inst.name} was suspended by INRENT`,
        body: "The server was powered off by INRENT staff. Its disk is kept. Contact support to find out why and to get it running again.",
        link: `/dashboard/vps/${inst.id}`,
        dedupeKey: `vps-suspended-admin:${inst.id}:${job.id}`,
        email: { audience: "admins", actionLabel: "Contact support", actionLink: "/dashboard/support" },
      });
    }
    return { status: "SUSPENDED" };
  },

  async "instance.unsuspend"(job) {
    const { inst, driver } = await load(job);
    if (inst.status !== "SUSPENDED") return { skipped: true };
    // A resume queued (or retrying) before the organization was suspended must not start it. Only
    // staff may start a server of a suspended organization, by resuming that server themselves.
    if (inst.organization.suspendedAt && job.payload.reason !== "admin") {
      await prisma.vpsInstance.updateMany({
        where: { id: inst.id, status: "SUSPENDED", suspendedReason: "billing" },
        data: { suspendedReason: "org" },
      });
      return { skipped: true, reason: "organization suspended" };
    }
    if (!inst.driverRef) {
      // Suspended before its VM was built: there is nothing to start, and nothing to pay for.
      await refundUnstartableServer(inst.id);
      await setStatus(inst, "ERROR", {
        suspendedReason: null,
        lastError: "This server has no virtual machine. Delete it and create a new one.",
      });
      await emitServerEvent("server.failed", inst.organizationId, inst.id, { operation: "resume" });
      return { status: "ERROR" };
    }
    // Never start a VM whose build did not finish (a bare template clone has no password, keys or
    // network). A build still queued finishes it first; one that gave up needs a reinstall.
    const built = await vmBuilt(inst.id);
    if (built === "pending") return { skipped: true, reason: "the server's build has not finished" };
    if (!built) {
      await refundUnstartableServer(inst.id);
      await setStatus(inst, "ERROR", {
        suspendedReason: null,
        lastError:
          "This server's setup did not finish before it was suspended. Reinstall it, or delete it and create a new one.",
      });
      await emitServerEvent("server.failed", inst.organizationId, inst.id, { operation: "resume" });
      return { status: "ERROR" };
    }
    // The suspension may have interrupted a build before its firewall was pushed: push it first.
    await pushFirewall(driver, inst.driverRef, inst);
    await driver.startVm(inst.driverRef);
    const resumed = await setStatus(inst, "RUNNING", { suspendedReason: null }, ["SUSPENDED"]);
    if (resumed) {
      await emitServerEvent("server.resumed", inst.organizationId, inst.id);
      await applyNetworkAfterStart(inst);
    }
    await notify({
      organizationId: inst.organizationId,
      type: "vps.resumed",
      title: `${inst.name} is running again`,
      body: `The server was suspended and has been started again. It is paid until ${formatLifecycleDate(inst.billedThrough)}.`,
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-resumed:${inst.id}:${job.id}`,
      email: { audience: "billing", actionLabel: "Open server" },
    });
    return { status: "RUNNING" };
  },

  async "instance.delete"(job) {
    const { inst, driver } = await load(job, { allowGone: true });
    if (inst.deletedAt) return { skipped: true };
    // A server whose build failed may still have a VM nobody recorded (the worker died right after
    // the clone). Look for it so it does not keep running with an address that goes back to the pool.
    let ref = inst.driverRef;
    let vmGone = true;
    if (!ref) {
      try {
        ref = await driver.findVm(inst.id, inst.hostname);
      } catch (e) {
        // Retry while the hypervisor is unreachable; on the last attempt delete the record anyway.
        if (job.attempts < job.maxAttempts) throw e;
        vmGone = false;
      }
    }
    if (ref) {
      // Backups live on backup storage, outside the VM: remove them before the VM itself.
      const backups = await prisma.vpsSnapshot.findMany({
        where: { instanceId: inst.id, kind: "BACKUP", driverRef: { not: null } },
      });
      for (const b of backups) await driver.deleteBackup(ref, b.driverRef!).catch(() => {});
      await driver.deleteVm(ref, inst.id);
    }
    // The event names the address the server had: it is released below.
    const before = await serverEventServer(inst.id).catch(() => null);
    await prisma.$transaction([
      // A job that was running when the delete was requested, and was queued again for a retry
      // after it, must not run: the VM id is free and the next clone on the node may get it.
      // Any root password such a job carried goes with it.
      prisma.$executeRaw`
        UPDATE "VpsJob" SET status = 'FAILED', error = 'Cancelled: server deleted', "finishedAt" = now(),
          payload = payload - 'rootPasswordEnc'
        WHERE "instanceId" = ${inst.id}::uuid AND status = 'QUEUED'`,
      prisma.vpsSnapshot.deleteMany({ where: { instanceId: inst.id } }),
      // Its addresses are free at once (takeFreeIps hands out the one released longest ago first).
      // If nobody could check that no VM is left, they rest for a day.
      prisma.vpsIpAddress.updateMany({
        where: { instanceId: inst.id },
        data: { status: vmGone ? "FREE" : "QUARANTINE", ...UNASSIGNED_IP, releasedAt: new Date() },
      }),
      closeIpHoldings(prisma, inst.id),
      prisma.vpsInstance.update({
        where: { id: inst.id },
        // The ISO it had in its drive is no longer held by it (so the ISO can be removed).
        data: { status: "DELETED", deletedAt: new Date(), driverRef: null, isoId: null },
      }),
    ]);
    const reason = job.payload.reason;
    const expired = reason === "suspended_expired";
    const days = Number(job.payload.suspendedDays) || null;
    await notify({
      organizationId: inst.organizationId,
      type: "vps.deleted",
      title: `${inst.name} was deleted`,
      body: expired
        ? `The server had been suspended${days ? ` for ${deletionDelayText(days)}` : ""} because its renewal was not paid, so it was deleted as announced, together with its disk, snapshots and backups. Its IP addresses are released and nothing more is charged for it.`
        : "The server, its disk, snapshots and backups were removed and it does not renew any more. Its IP addresses are released.",
      link: "/dashboard/vps",
      dedupeKey: `vps-deleted:${inst.id}`,
      email: { audience: expired ? "billing" : "admins", actionLabel: "View servers" },
    });
    await emitServerEvent(
      "server.deleted",
      inst.organizationId,
      inst.id,
      { reason: expired ? "suspended_expired" : reason === "staff" ? "staff" : "requested" },
      before ? { ...before, status: "deleted" } : null,
    );
    return { deleted: true };
  },

  async "instance.resize"(job) {
    const { inst, driver } = await load(job);
    // The server row already holds the new size (reserved when the resize was requested, so no
    // order could take that headroom); the plan and price change only once the VM has it.
    const { to } = job.payload as Partial<ResizePayload>;
    // The new plan's disk and network limits come with its size (a custom size: its profile plan's).
    if (inst.driverRef)
      await driver.resizeVm(
        inst.driverRef,
        { vcpu: inst.vcpu, ramMb: inst.ramMb, diskGb: inst.diskGb },
        to
          ? withTrafficLimit(await limitsOfPlan(to.planId ?? to.limitsPlanId), inst.traffic)
          : limitsOfInstance(inst),
      );
    if (to && !job.payload.applied) {
      await applyResizePrice(job, inst.id, to);
      const from = (job.payload as Partial<ResizePayload>).from;
      const previous = from?.planId
        ? await prisma.vpsPlan.findUnique({ where: { id: from.planId }, select: { slug: true } })
        : null;
      await emitServerEvent("server.resized", inst.organizationId, inst.id, {
        previous: from
          ? {
              plan: previous?.slug ?? null,
              custom: from.planId === null,
              vcpu: from.vcpu,
              memory_mb: from.ramMb,
              disk_gb: from.diskGb,
            }
          : null,
      });
    }
    return { vcpu: inst.vcpu, ramMb: inst.ramMb, diskGb: inst.diskGb };
  },

  async "snapshot.create"(job) {
    const { inst, driver } = await load(job);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap || snap.status !== "CREATING") return { skipped: true };
    if (!inst.driverRef) throw new DriverError("The server has no VM.", false);
    // A retried backup (its worker died, or the wait timed out) first adopts what the earlier
    // attempt's vzdump made, waiting for it if it still runs, instead of starting a second one.
    const adopted =
      snap.kind === "BACKUP" && job.attempts > 1
        ? await driver.findBackup(inst.driverRef, snap.createdAt)
        : null;
    // Queued before the storage filled up: nothing new is written to a nearly full storage (an
    // archive an earlier attempt already made is still adopted above).
    if (!adopted && inst.nodeId) {
      const storage = await nodeStorageOf(inst.nodeId);
      if (snap.kind === "BACKUP" && storage.backup?.level === "CRITICAL")
        throw new DriverError(STORAGE_FULL_BACKUP_SKIPPED, false);
      if (snap.kind === "SNAPSHOT" && storage.vm?.level === "CRITICAL")
        throw new DriverError(STORAGE_FULL_SNAPSHOT, false);
    }
    const result =
      adopted ??
      (snap.kind === "BACKUP"
        ? await driver.createBackup(inst.driverRef)
        : await driver.createSnapshot(inst.driverRef, snap.id.slice(0, 8)));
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
    await emitCopyEvent(
      snap.kind === "BACKUP" ? "backup.completed" : "snapshot.completed",
      inst.organizationId,
      inst.id,
      { ...snap, sizeGb: result.sizeGb },
    );
    return { ref: result.ref, sizeGb: result.sizeGb };
  },

  async "snapshot.restore"(job) {
    const { inst, driver } = await load(job);
    await skipRestoreIfHeld(job, inst);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap?.driverRef || !inst.driverRef) throw new DriverError("Snapshot not found.", false);
    // A rollback brings back the snapshot's whole configuration, boot media included: it may name
    // an ISO that was attached when it was taken (and may be gone since), or drop today's rescue
    // image, and its CPU and memory. Roll back without starting, put back today's size, eject,
    // record that, then start. Every step can repeat, so a retry after a failure part-way converges.
    await driver.restoreSnapshot(inst.driverRef, snap.driverRef, { start: false });
    await restoreSize(driver, inst);
    await driver.setBootMedia(inst.driverRef, inst.id, null);
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { bootMode: "DISK", isoId: null } });
    await networkDiskReplaced(prisma, inst);
    await driver.startVm(inst.driverRef);
    await prisma.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "READY" } });
    await setStatus(inst, "RUNNING", { lastError: null }, ["RUNNING", "STOPPED"]);
    await applyNetworkAfterStart(inst);
    return { restored: snap.id };
  },

  async "backup.restore"(job) {
    const { inst, driver } = await load(job);
    await skipRestoreIfHeld(job, inst);
    const snap = await prisma.vpsSnapshot.findUnique({
      where: { id: String(job.payload.snapshotId ?? "") },
    });
    if (!snap?.driverRef || !inst.driverRef) throw new DriverError("Backup not found.", false);
    await driver.restoreBackup(inst.driverRef, snap.driverRef);
    await restoreSize(driver, inst);
    // The archive's configuration may name an ISO that was attached when it was taken (and may be
    // gone since): a restored server boots its restored disk.
    await driver.setBootMedia(inst.driverRef, inst.id, null);
    await prisma.vpsInstance.update({ where: { id: inst.id }, data: { bootMode: "DISK", isoId: null } });
    // The archive may carry an older firewall (or none with anti-spoofing): push today's before
    // the restored system can send a packet.
    await pushFirewall(driver, inst.driverRef, inst);
    await networkDiskReplaced(prisma, inst);
    await driver.startVm(inst.driverRef);
    // The disk is now the backup's: snapshots of the replaced disk no longer exist.
    await prisma.vpsSnapshot.deleteMany({ where: { instanceId: inst.id, kind: "SNAPSHOT" } });
    await prisma.vpsSnapshot.update({ where: { id: snap.id }, data: { status: "READY" } });
    await setStatus(inst, "RUNNING", { lastError: null }, ["RUNNING", "STOPPED"]);
    await applyNetworkAfterStart(inst);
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
    // load() skips a server that is being deleted: its VM id may already be another customer's.
    const { inst, driver } = await load(job);
    if (!inst.driverRef) return { skipped: true };
    return { rules: await pushFirewall(driver, inst.driverRef, inst) };
  },

  /**
   * Puts a server's extra IPv4 addresses in place, whatever changed: first the VM's allow-list at
   * the hypervisor, then the list inside the running guest. Reads everything fresh and may run any
   * number of times. Addresses the customer removed go back to the pool here, and only here: after
   * the allow-list no longer has them, and after the guest was asked to drop them.
   */
  async "network.apply"(job) {
    const { inst, driver } = await load(job);
    // Mid-rebuild: the new VM gets its allow-list from the build, and the rest after its first boot.
    if (!inst.driverRef) return { skipped: "server has no VM" };
    // Read before the push: an address removed later than this is left to its own job.
    const all = await prisma.vpsIpAddress.findMany({
      where: { instanceId: inst.id, isPrimary: false },
      select: { id: true, address: true, releasedAt: true },
    });
    const extra = all.filter((i) => !i.releasedAt);
    const removed = all.filter((i) => i.releasedAt);
    const last = job.attempts >= job.maxAttempts;
    await pushFirewall(driver, inst.driverRef, inst);
    const release = () =>
      prisma.$transaction([
        prisma.vpsIpAddress.updateMany({
          where: { id: { in: removed.map((i) => i.id) }, instanceId: inst.id, isPrimary: false, releasedAt: { not: null } },
          data: { status: "FREE", ...UNASSIGNED_IP, releasedAt: new Date() },
        }),
        closeIpHoldings(prisma, inst.id, removed.map((i) => i.address)),
      ]);
    let outcome: GuestNetworkOutcome;
    try {
      outcome = await applyGuestNetwork(inst, driver, inst.driverRef, extra.map((i) => i.address));
    } catch (e) {
      // The allow-list alone already keeps the server off the address.
      if (last || (e instanceof DriverError && !e.retryable)) await release();
      throw e;
    }
    await release();
    // The server may only just have started: ask again in a while.
    if (outcome.retry && !last) throw new DriverError(outcome.note ?? "The server did not answer yet.");
    const ids = { in: extra.map((i) => i.id) };
    await prisma.vpsIpAddress.updateMany({
      // An address set up earlier still is, whatever went wrong this time.
      where: { id: ids, instanceId: inst.id, ...(outcome.applied ? {} : { configuredAt: null }) },
      data: outcome.applied ? { configuredAt: new Date(), configNote: null } : { configNote: outcome.note },
    });
    // Only the change this run saw: a newer one has its own job.
    if (outcome.finished)
      await prisma.vpsInstance.updateMany({
        where: { id: inst.id, networkPendingAt: inst.networkPendingAt },
        data: { networkPendingAt: null },
      });
    return {
      extra: extra.length,
      released: removed.length,
      applied: outcome.applied,
      ...(outcome.note ? { note: outcome.note } : {}),
      simulated: driver.simulated,
    };
  },

  /**
   * Boot from ISO, rescue mode and back to the disk (iso.ts): stop the server (gracefully, cut
   * after 90 seconds), put the ISO in the cdrom drive ahead of the disk or eject it, and start it.
   * Every step is safe to repeat. The new mode is recorded once the server runs with it.
   */
  async "instance.boot_media"(job) {
    const { inst, driver } = await load(job);
    const p = job.payload as unknown as BootMediaPayload;
    if (!inst.driverRef) throw new DriverError("The server has no VM yet.", false);
    // Queued before a suspension: it would start the server again.
    if (inst.status === "SUSPENDED") throw new JobSkipped("server is suspended");
    if (inst.organization.suspendedAt) throw new JobSkipped("organization suspended");
    if (inst.status !== "RUNNING" && inst.status !== "STOPPED") throw new JobSkipped(`server is ${inst.status}`);
    let media: BootMedia = null;
    let iso: { id: string; name: string } | null = null;
    if (p.mode !== "DISK") {
      const row = p.isoId
        ? await prisma.vpsIso.findUnique({ where: { id: p.isoId }, select: { id: true, name: true, family: true } })
        : null;
      if (!row) throw new DriverError("The ISO no longer exists.", false);
      iso = row;
      media = {
        isoVolid: await isoVolidOn(inst.nodeId, row.id, row.name),
        first: "cdrom",
        // A Windows ISO gets the VirtIO drivers ISO beside it; any other ISO empties that drive.
        ...(row.family === "windows" ? { driversVolid: await driversVolidOn(inst.nodeId) } : {}),
      };
    }
    await driver.stopVm(inst.driverRef);
    await driver.setBootMedia(inst.driverRef, inst.id, media);
    await driver.startVm(inst.driverRef);
    const from = inst.bootMode;
    await prisma.vpsInstance.update({
      where: { id: inst.id },
      data: { bootMode: p.mode, isoId: iso?.id ?? null, lastError: null },
    });
    await setStatus(inst, "RUNNING", { lastError: null }, ["RUNNING", "STOPPED"]);
    if (p.mode === "DISK") await applyNetworkAfterStart(inst);
    // Rescue mode gives whoever is at the console the server's disk: the organization's admins
    // hear about it whoever started it (staff included).
    if (p.mode === "RESCUE" || from === "RESCUE") {
      const entering = p.mode === "RESCUE";
      const byStaff = p.by === "admin";
      await notify({
        organizationId: inst.organizationId,
        type: entering ? "vps.rescue_entered" : "vps.rescue_exited",
        title: entering ? `${inst.name} is in rescue mode` : `${inst.name} left rescue mode`,
        body: entering
          ? `${byStaff ? "INRENT staff started" : "Someone on your team started"} ${inst.name} from the rescue system (${iso?.name ?? "rescue ISO"}) with its disk attached. Open the Screen console on the server page to use it, and exit rescue mode there when you are done.`
          : `${inst.name} was restarted from its own disk${byStaff ? " by INRENT staff" : ""}.`,
        link: `/dashboard/vps/${inst.id}`,
        dedupeKey: `vps-rescue:${inst.id}:${job.id}`,
        email: {
          audience: "admins",
          actionLabel: "Open server",
          ...(entering
            ? { note: "If nobody on your team did this, exit rescue mode, reset the server's passwords and review who has access to the workspace." }
            : {}),
        },
      });
    }
    return { mode: p.mode, iso: iso?.name ?? null, simulated: driver.simulated };
  },

  /** Downloads an ISO to one node's ISO storage (iso.ts). Safe to repeat (downloadIso). */
  async "iso.download"(job) {
    const isoId = String(job.payload.isoId ?? "");
    const nodeId = String(job.payload.nodeId ?? "");
    const copy = await prisma.vpsNodeIso.findUnique({
      where: { nodeId_isoId: { nodeId, isoId } },
      include: { iso: true, node: true },
    });
    if (!copy || copy.status !== "DOWNLOADING") return { skipped: copy ? `copy is ${copy.status}` : "ISO removed" };
    // A customer's address is followed again right before the download (it may redirect elsewhere
    // by now), and the hypervisor gets where it ends. Library addresses are staff's.
    let url = copy.iso.url;
    let expectedBytes: number | null = null;
    if (copy.iso.organizationId) {
      try {
        ({ url, sizeBytes: expectedBytes } = await resolveIsoUrl(copy.iso.url));
      } catch (e) {
        if (e instanceof IsoUrlError) throw new DriverError(e.message, e.retryable);
        throw e;
      }
      if (!copy.iso.checksum) throw new DriverError("A customer ISO needs a checksum.", false);
    }
    // The cap again, on the size reported now: the address may serve a larger file than when the
    // ISO was added, and the hypervisor would write all of it before the size check after the
    // download (the driver also refuses a reported size over the cap before downloading).
    const maxBytes = copy.iso.organizationId ? CUSTOMER_ISO_MAX_BYTES : LIBRARY_ISO_MAX_BYTES;
    if (expectedBytes !== null && expectedBytes > maxBytes)
      throw new DriverError(
        `The ISO is now ${formatIsoSize(expectedBytes)}, more than the ${formatIsoSize(maxBytes)} allowed.`,
        false,
      );
    const file = await driverFor(copy.node).downloadIso({
      url,
      fileName: copy.iso.fileName,
      checksum: copy.iso.checksum || undefined,
      checksumAlgorithm: (copy.iso.checksumAlgorithm || undefined) as IsoChecksumAlgorithm | undefined,
      maxBytes,
      expectedBytes,
    });
    const done = await prisma.vpsNodeIso.updateMany({
      where: { nodeId, isoId, status: "DOWNLOADING" },
      data: { status: "READY", volid: file.volid, sizeBytes: BigInt(file.sizeBytes), error: null },
    });
    if (!done.count) {
      // Removed while it downloaded: the delete job found no file yet, so remove it here.
      await driverFor(copy.node).deleteIso(file.volid).catch(() => undefined);
      return { skipped: "removed while downloading" };
    }
    return { volid: file.volid, sizeBytes: file.sizeBytes, simulated: copy.node.driver === "SIMULATOR" };
  },

  /** Removes an ISO's copy from one node; the ISO row goes with its last copy. */
  async "iso.delete"(job) {
    const isoId = String(job.payload.isoId ?? "");
    const nodeId = String(job.payload.nodeId ?? "");
    const copy = await prisma.vpsNodeIso.findUnique({
      where: { nodeId_isoId: { nodeId, isoId } },
      include: { node: true },
    });
    if (copy?.volid) await driverFor(copy.node).deleteIso(copy.volid);
    if (copy) await prisma.vpsNodeIso.delete({ where: { nodeId_isoId: { nodeId, isoId } } });
    const left = await prisma.vpsNodeIso.count({ where: { isoId } });
    if (!left) await prisma.vpsIso.deleteMany({ where: { id: isoId, instances: { none: {} } } });
    return { deleted: copy?.volid ?? null };
  },
};

/**
 * A restore starts the server, so it never runs for a suspended server or organization (it was
 * queued, or retrying, before the suspension). The copy goes back to READY to be restored later.
 */
async function skipRestoreIfHeld(job: VpsJobRow, inst: Loaded): Promise<void> {
  const why =
    inst.status === "SUSPENDED"
      ? "server is suspended"
      : inst.organization.suspendedAt
        ? "organization suspended"
        : null;
  if (!why) return;
  await prisma.vpsSnapshot.updateMany({
    where: { id: String(job.payload.snapshotId ?? ""), status: "RESTORING" },
    data: { status: "READY" },
  });
  await prisma.vpsInstance.update({
    where: { id: inst.id },
    data: { lastError: "The restore was cancelled because the server was suspended." },
  });
  throw new JobSkipped(why);
}

interface GuestNetworkOutcome {
  /** The guest holds exactly the wanted addresses. */
  applied: boolean;
  /** Nothing more to do for this change; otherwise it is tried again at the next start (ipPool.ts). */
  finished: boolean;
  /** Asking again in a minute may help. */
  retry?: boolean;
  /** For the customer, on every address that is not set up. */
  note: string | null;
}

const TRIES_AGAIN = "INRENT tries again every hour for a day, and whenever the server starts. You can also add it by hand.";

/** The guest's half of network.apply: what can be done inside the server now, and what it answered. */
async function applyGuestNetwork(
  inst: Loaded,
  driver: VirtDriver,
  ref: string,
  extra: string[],
): Promise<GuestNetworkOutcome> {
  const later = (note: string | null) => ({ applied: false, finished: false, note });
  const byHand = (why: string) => ({ applied: false, finished: true, note: `${why}, so add this address inside it by hand.` });
  // First-boot setup still writes the network configuration: the first-boot watch queues this again.
  if (inst.guestSetupStartedAt || inst.status === "PROVISIONING" || inst.status === "REINSTALLING") return later(null);
  if (!inst.image) return byHand("You installed this server's system yourself");
  if (inst.status !== "RUNNING" || !(await driver.vmRunning(ref)))
    return later("The server is off. This address is set up when it starts.");
  // The system that would answer is not the server's own.
  if (inst.bootMode !== "DISK")
    return later("The server runs from an ISO or the rescue system. This address is set up when it starts from its own disk again.");
  const result = await driver.setGuestAddresses(ref, inst.id, guestOsOf(inst.image), extra);
  switch (result.state) {
    case "applied":
      return { applied: true, finished: true, note: null };
    case "unsupported":
      return byHand("INRENT cannot run commands inside this server");
    case "no_agent":
      return {
        ...later(`The server's guest agent (qemu-guest-agent) did not answer, so this address is not set up inside the server yet. ${TRIES_AGAIN}`),
        retry: true,
      };
    case "failed":
      return {
        ...later(`This address could not be set up inside the server (${result.detail.replace(/\.$/, "")}). ${TRIES_AGAIN}`),
        retry: true,
      };
  }
}

/** A server in one of these states has been built. */
const BUILT: VpsInstanceStatus[] = ["RUNNING", "STOPPED", "REINSTALLING"];

/** What to do when a job has used all its attempts. */
export async function onVpsJobExhausted(job: VpsJobRow, error: string): Promise<void> {
  // A password that was never applied must not stay in the job, even encrypted.
  await scrub(job);
  if (job.kind === "iso.download" || job.kind === "iso.delete") {
    // The copy keeps its state for staff (a failed download can be retried, a failed delete stays
    // "removing" with its error, and is retried by deleting the ISO again).
    const where = { nodeId: String(job.payload.nodeId ?? ""), isoId: String(job.payload.isoId ?? "") };
    await prisma.vpsNodeIso.updateMany({
      where: { ...where, status: job.kind === "iso.download" ? "DOWNLOADING" : "DELETING" },
      data: {
        ...(job.kind === "iso.download" ? { status: "FAILED" as const } : {}),
        error: error.slice(0, 500),
      },
    });
    return;
  }
  if (!job.instanceId) return;
  // A failed password reset changes nothing on the server; the job's error says why.
  if (job.kind === "instance.password") return;
  // The hypervisor did not take the change: the janitor queues it again, and the server runs on.
  if (job.kind === "network.apply") return;
  const inst = await prisma.vpsInstance.findUnique({
    where: { id: job.instanceId },
    select: { id: true, name: true, status: true, organizationId: true, driverRef: true },
  });
  if (!inst) return;
  const message = error.slice(0, 500);
  // The progress bar shows the step the build stopped at.
  if (job.kind === "instance.reinstall" || (job.kind === "instance.provision" && !BUILT.includes(inst.status)))
    await failProvision(inst.id).catch(() => undefined);
  if (job.kind === "instance.provision") {
    // The customer never got a server: the whole order is refunded and its coupon given back, in one
    // transaction with the status. Release the addresses only when no VM was made: a half-built VM
    // is configured with them, and handing one to another customer would put two machines on one
    // IP. They are then released when this server is deleted.
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${inst.id}::uuid FOR UPDATE`;
      const { status, driverRef } = await tx.vpsInstance.findUniqueOrThrow({
        where: { id: inst.id },
        select: { status: true, driverRef: true },
      });
      if (status === "DELETING" || status === "DELETED") return "deleting";
      if (status !== "PROVISIONING" && status !== "SUSPENDED" && status !== "ERROR") {
        // The build had finished and its worker died before the job closed: the customer has the
        // server. Record the build as done (later resumes and refunds look at it).
        await tx.vpsJob.updateMany({
          where: { id: job.id, status: "FAILED" },
          data: { status: "DONE", error: null, result: { ref: driverRef } },
        });
        return "built";
      }
      await refundUnbuiltServer(tx, inst.id);
      await tx.vpsInstance.update({ where: { id: inst.id }, data: { status: "ERROR", lastError: message } });
      if (!driverRef) {
        await tx.vpsIpAddress.updateMany({
          where: { instanceId: inst.id },
          data: { status: "FREE", ...UNASSIGNED_IP, releasedAt: new Date() },
        });
        await closeIpHoldings(tx, inst.id);
      }
      return "failed";
    });
    if (outcome !== "failed") return;
    await notify({
      organizationId: inst.organizationId,
      type: "vps.failed",
      title: `${inst.name} could not be created`,
      body: "The server could not be built, so its price was refunded to your wallet in full. Delete it and order again, or contact support.",
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-failed:${inst.id}`,
      email: { audience: "admins", actionLabel: "Open server" },
    });
    await emitServerEvent("server.failed", inst.organizationId, inst.id, { operation: "provision" });
    const held = await prisma.vpsIpAddress.count({ where: { instanceId: inst.id } });
    if (held)
      await emailVpsStaff(`vps-build-failed:${job.id}`, {
        subject: `[INRENT FAILED] ${inst.name} could not be built and still holds ${held} public IP address${held === 1 ? "" : "es"}`,
        title: `${inst.name} could not be built`,
        intro: `The order was refunded, but the half-built machine keeps ${held} public IP address${held === 1 ? "" : "es"} until the server is deleted. Delete it in Cloud VPS once you have looked at the error.`,
        body: message,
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
    if (job.kind === "snapshot.create" && snap?.kind === "BACKUP")
      await emitCopyEvent("backup.failed", inst.organizationId, inst.id, snap);
    return;
  }
  if (job.kind === "instance.resize") {
    // First what it charged (nothing when it was applied after all).
    await refundFailedResize(job.id);
    const { from, to, applied } = job.payload as Partial<ResizePayload>;
    const row = await prisma.vpsInstance.findUnique({
      where: { id: inst.id },
      select: {
        planId: true,
        driverRef: true,
        node: true,
        traffic: { select: { month: true, slowedAt: true } },
      },
    });
    // The handler got through the VM and the price switch, and its worker died before the job
    // closed: the resize is done. Rolling back now would leave the old size at the new price.
    // `applied` is written with the price switch; jobs queued before it existed are recognised by
    // the plan having changed (never for a custom size, which has no plan on either side).
    const done =
      applied === true ||
      (to?.planId != null && row?.planId === to.planId && from?.planId !== to.planId);
    if (done) {
      await prisma.vpsInstance.update({ where: { id: inst.id }, data: { lastError: null } });
      return;
    }
    const failed = `Resize${to ? ` to ${to.planName}` : ""} failed`;
    if (!from) {
      await prisma.vpsInstance.update({
        where: { id: inst.id },
        data: { lastError: `${failed}: ${message}`.slice(0, 500) },
      });
      return;
    }
    // The VM may already have the new CPU and memory (a later step failed). Put the old ones back
    // before giving the reservation back: otherwise the customer runs the bigger size at the old
    // price and the node's capacity is undercounted. A disk that grew cannot shrink.
    let actualDiskGb = from.diskGb;
    if (row?.driverRef && row.node) {
      try {
        const actual = await driverFor(row.node).resizeVm(
          row.driverRef,
          { vcpu: from.vcpu, ramMb: from.ramMb, diskGb: from.diskGb },
          // The old plan's limits go back with its size (a custom size: its profile plan's).
          withTrafficLimit(await limitsOfPlan(from.planId ?? from.limitsPlanId), row.traffic),
        );
        actualDiskGb = Math.max(from.diskGb, actual.diskGb);
      } catch (e) {
        // Keep the new size reserved (the node's capacity stays right) at the old price, and
        // leave it to staff to finish or undo the resize.
        const why = e instanceof Error ? e.message : String(e);
        console.error(
          `[vps] Resize of server ${inst.id} partly applied and could not be undone; it needs staff: ${why}`,
        );
        await recordAudit({
          organizationId: inst.organizationId,
          actorType: "SYSTEM",
          action: "vps.resize_partial",
          targetType: "vps_instance",
          targetId: inst.id,
          metadata: {
            from,
            to: to ?? null,
            error: message,
            undoError: why.slice(0, 500),
          } as unknown as Prisma.InputJsonValue,
        }).catch(() => undefined);
        await prisma.vpsInstance.update({
          where: { id: inst.id },
          data: {
            lastError:
              `${failed} part-way and could not be undone. Your price has not changed and anything charged for it was refunded; INRENT staff need to finish or undo the resize, so contact support before starting the server: ${message}`.slice(
                0,
                500,
              ),
          },
        });
        return;
      }
    }
    // The new size was only reserved: give it back and keep the old size and price.
    await prisma.vpsInstance.update({
      where: { id: inst.id },
      data: {
        vcpu: from.vcpu,
        ramMb: from.ramMb,
        diskGb: actualDiskGb,
        lastError: `${failed}, so the server keeps its previous size and price: ${message}`.slice(
          0,
          500,
        ),
      },
    });
    return;
  }
  if (job.kind === "instance.boot_media") {
    // The server may have been stopped and not started again: show it as it is.
    const row = await prisma.vpsInstance.findUnique({
      where: { id: inst.id },
      select: { status: true, driverRef: true, node: true },
    });
    if (row?.status === "RUNNING" && row.driverRef && row.node) {
      const running = await driverFor(row.node)
        .vmRunning(row.driverRef)
        .catch(() => true);
      if (!running) await setStatus({ id: inst.id, status: row.status }, "STOPPED", {}, ["RUNNING"]);
    }
    const mode = String((job.payload as Partial<BootMediaPayload>).mode ?? "");
    await prisma.vpsInstance.update({
      where: { id: inst.id },
      data: {
        lastError: `${mode === "RESCUE" ? "Starting rescue mode" : mode === "ISO" ? "Booting from the ISO" : "Booting from the disk"} failed: ${message}`.slice(0, 500),
      },
    });
    return;
  }
  if (job.kind === "instance.reinstall" || job.kind === "instance.delete") {
    // A reinstall that failed (or was cancelled) before the wipe: the disk is still the old one.
    await restoreImage(job, inst.id);
    await setStatus(inst, "ERROR", {
      lastError: job.kind === "instance.delete" ? `Delete failed: ${message}` : message,
    });
    if (job.kind === "instance.delete") {
      // Once a day for as long as it keeps failing (retryFailedDeletes).
      await emailVpsStaff(`vps-delete-failed:${job.id}:${new Date().toISOString().slice(0, 10)}`, {
        subject: `[INRENT FAILED] ${inst.name} could not be deleted`,
        title: `${inst.name} could not be deleted`,
        intro: "Its machine may still be running, and its disk and public IP addresses are not released. The delete is tried again every hour; check the machine it runs on.",
        body: message,
      });
      if (job.payload.requeued) return;
    }
    await emitServerEvent("server.failed", inst.organizationId, inst.id, {
      operation: job.kind === "instance.delete" ? "delete" : "reinstall",
    });
    return;
  }
  // A background re-push the customer did not ask for (a policy rollout, or staff changing the
  // SMTP setting) is not the customer's problem: the janitor queues it again, and its error stays
  // on the job.
  if (job.kind === "firewall.apply" && BACKGROUND_PUSH_REASONS.has(String(job.payload.reason)))
    return;
  await prisma.vpsInstance.update({ where: { id: inst.id }, data: { lastError: message } });
}

// ── Worker loop pieces ───────────────────────────────────────────────────────

/** Transaction-scoped advisory lock that serializes claims (see claimVpsJob). */
const CLAIM_LOCK = 0x76707363; // "vpsc"

/**
 * Claims the next due job: the highest priority first (VPS_JOB_PRIORITY), then the oldest runAt.
 * Jobs for one server run one at a time, and at most "vps.backup_concurrency_per_node" backup jobs
 * run at once on one node; anything else runs in parallel across any number of worker processes.
 *
 * Priority orders servers, not the jobs of one server: those keep the order they were asked in
 * (a snapshot taken before a reinstall must copy the old disk). The one exception is background
 * work (an automatic backup, a policy push), which a later customer action may overtake — except
 * a lifecycle delete, which nothing overtakes.
 *
 * Both limits count RUNNING jobs, which another worker may be claiming at the same moment. Claims
 * therefore take a transaction-scoped advisory lock: the next claim starts after the previous one
 * committed, and sees its RUNNING row. A claim is one short statement, so the lock is held for
 * milliseconds; FOR UPDATE SKIP LOCKED still keeps out rows another transaction holds.
 *
 * `minPriority` limits the claim to a lane and above: the worker keeps one slot for customer
 * actions (VPS_JOB_PRIORITY.INTERACTIVE), so they start at once even while every other slot is
 * busy with backups on different nodes.
 */
export async function claimVpsJob(
  opts: { minPriority?: number } = {},
): Promise<VpsJobRow | null> {
  const minPriority = opts.minPriority ?? 0;
  const { concurrencyPerNode } = await getVpsBackupPolicy();
  const [, rows] = await prisma.$transaction([
    prisma.$executeRaw`SELECT pg_advisory_xact_lock(${CLAIM_LOCK}::bigint)`,
    prisma.$queryRaw<VpsJobRow[]>`
      UPDATE "VpsJob" SET status = 'RUNNING', "lockedAt" = now(), attempts = attempts + 1
      WHERE id = (
        SELECT j.id FROM "VpsJob" j
        LEFT JOIN "VpsInstance" i ON i.id = j."instanceId"
        WHERE j.status = 'QUEUED' AND j."runAt" <= now() AND j.priority >= ${minPriority}
          AND NOT EXISTS (SELECT 1 FROM "VpsJob" r WHERE r."instanceId" = j."instanceId" AND r.status = 'RUNNING')
          AND NOT EXISTS (
            SELECT 1 FROM "VpsJob" e
            WHERE e."instanceId" = j."instanceId" AND e.status = 'QUEUED' AND e."runAt" <= now()
              AND (e."runAt", e."createdAt", e.id) < (j."runAt", j."createdAt", j.id)
              AND (e.priority >= j.priority OR e.priority > ${VPS_JOB_PRIORITY.BACKGROUND} OR e.kind = 'instance.delete'))
          AND (NOT j.backup OR i."nodeId" IS NULL OR (
            SELECT count(*) FROM "VpsJob" b JOIN "VpsInstance" bi ON bi.id = b."instanceId"
            WHERE b.status = 'RUNNING' AND b.backup AND bi."nodeId" = i."nodeId") < ${concurrencyPerNode})
        ORDER BY j.priority DESC, j."runAt", j."createdAt"
        FOR UPDATE OF j SKIP LOCKED LIMIT 1)
      RETURNING id::text, kind, "instanceId"::text AS "instanceId", "organizationId"::text AS "organizationId", payload, attempts, "maxAttempts"`,
  ]);
  return rows[0] ?? null;
}

/**
 * A running job refreshes `lockedAt` this often. Hypervisor tasks can legitimately take an hour
 * (a backup or restore of a large disk), so "stuck" means "no heartbeat", never "running long".
 */
export const VPS_JOB_HEARTBEAT_MS = 60_000;
/** A RUNNING job without a heartbeat for this long belongs to a worker that died. */
export const VPS_JOB_STALE_MS = 5 * 60_000;

export async function runVpsJob(
  job: VpsJobRow,
  log: (msg: string, extra?: Record<string, unknown>) => void = () => {},
): Promise<"done" | "retry" | "failed"> {
  const handler = vpsHandlers[job.kind];
  const started = Date.now();
  const heartbeat = setInterval(() => {
    prisma.vpsJob
      .updateMany({ where: { id: job.id, status: "RUNNING" }, data: { lockedAt: new Date() } })
      .catch(() => {}); // A missed beat is fine; five in a row hand the job to another worker.
  }, VPS_JOB_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await runHandler(job, handler, started, log);
  } finally {
    clearInterval(heartbeat);
  }
}

async function runHandler(
  job: VpsJobRow,
  handler: ((job: VpsJobRow) => Promise<unknown>) | undefined,
  started: number,
  log: (msg: string, extra?: Record<string, unknown>) => void,
): Promise<"done" | "retry" | "failed"> {
  try {
    if (!handler) throw new DriverError(`No handler for job kind "${job.kind}".`, false);
    let result: unknown;
    try {
      result = await handler(job);
    } catch (err) {
      if (!(err instanceof JobSkipped)) throw err;
      // Nothing to do any more; a password the job carried is not needed either.
      await scrub(job);
      result = { skipped: err.message };
    }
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
    // Postgres refuses a NUL in a text, and the text may come from a customer's server.
    const message = (err instanceof Error ? err.message : String(err)).replaceAll("\0", " ");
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

/**
 * Reads usage of every node and every running server through its driver: per node, one usage
 * call and one listing of all its VMs (vmUsageAll), whatever the number of servers.
 */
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
          // Storage levels (storage.ts) are read from these.
          diskTotalGb: usage.diskTotalGb ?? null,
          backupUsedGb: usage.backup?.usedGb ?? null,
          backupTotalGb: usage.backup?.totalGb ?? null,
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
      if (!running.length) continue;
      const usageByRef = await driver.vmUsageAll(
        running.map((i) => ({
          ref: i.driverRef!,
          size: { vcpu: i.vcpu, ramMb: i.ramMb, diskGb: i.diskGb },
        })),
      );
      const rows = running.flatMap((inst) => {
        const u = usageByRef.get(inst.driverRef!);
        if (!u || u.state !== "running") return [];
        return [
          {
            instanceId: inst.id,
            cpuPct: u.cpuPct,
            ramPct: u.ramPct,
            diskPct: u.diskPct,
            netInKbps: u.netInKbps,
            netOutKbps: u.netOutKbps,
            simulated: driver.simulated,
          },
        ];
      });
      if (rows.length) await prisma.vpsInstanceMetric.createMany({ data: rows });
      servers += rows.length;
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

/**
 * Jobs whose worker died (no heartbeat for VPS_JOB_STALE_MS) go back to the queue, or fail for good
 * once they have used their attempts, exactly like a job that threw. Runs every couple of minutes.
 */
export async function recoverStaleVpsJobs(
  now = new Date(),
): Promise<{ requeued: number; failed: number }> {
  const staleBefore = new Date(now.getTime() - VPS_JOB_STALE_MS);
  const stale = await prisma.vpsJob.findMany({
    where: { status: "RUNNING", lockedAt: { lt: staleBefore } },
    select: {
      id: true,
      kind: true,
      instanceId: true,
      organizationId: true,
      payload: true,
      attempts: true,
      maxAttempts: true,
    },
    take: 100,
  });
  let requeued = 0;
  let failed = 0;
  const error = "The worker running this job stopped responding.";
  for (const j of stale) {
    // Guarded on the same staleness, so a job whose heartbeat just came back is left alone.
    const where = { id: j.id, status: "RUNNING" as const, lockedAt: { lt: staleBefore } };
    if (j.attempts < j.maxAttempts) {
      const moved = await prisma.vpsJob.updateMany({
        where,
        data: { status: "QUEUED", runAt: now, error: `${error} Retrying.` },
      });
      requeued += moved.count;
      continue;
    }
    const moved = await prisma.vpsJob.updateMany({
      where,
      data: { status: "FAILED", finishedAt: now, error },
    });
    if (!moved.count) continue;
    failed++;
    await onVpsJobExhausted(
      { ...j, payload: (j.payload ?? {}) as Record<string, unknown> },
      error,
    ).catch(() => {});
  }
  await finishFailedJobs(now);
  return { requeued, failed };
}

/**
 * Jobs that failed for good but whose worker died before it dealt with the failure: a build whose
 * server still waits (the customer is owed the refund), and a resize that was not refunded.
 */
async function finishFailedJobs(now: Date): Promise<void> {
  const builds = await prisma.vpsJob.findMany({
    where: {
      kind: "instance.provision",
      status: "FAILED",
      finishedAt: { lt: new Date(now.getTime() - VPS_JOB_STALE_MS) },
      instance: { status: "PROVISIONING", deletedAt: null },
    },
    take: 50,
  });
  for (const j of builds)
    await onVpsJobExhausted(
      { ...j, payload: (j.payload ?? {}) as Record<string, unknown> },
      j.error ?? "The build failed.",
    ).catch((e) => console.error(`Could not finish the failed build ${j.id}: ${e instanceof Error ? e.message : String(e)}`));
  await sweepResizeRefunds();
}

/**
 * Queues deletes again that failed for good (the hypervisor did not answer for a minute): until one
 * works the machine runs unpaid, the disk is not erased as announced and the addresses are not free.
 * Only while the delete is the last thing anyone asked for: a customer may have reinstalled the
 * server since, to keep it.
 */
async function retryFailedDeletes(now: Date): Promise<void> {
  const failed = await prisma.vpsJob.findMany({
    where: {
      kind: "instance.delete",
      status: "FAILED",
      // Not one whose worker is still dealing with the failure.
      finishedAt: { lt: new Date(now.getTime() - VPS_JOB_STALE_MS) },
      instance: { status: { in: ["ERROR", "DELETING"] }, deletedAt: null },
    },
    distinct: ["instanceId"],
    orderBy: { createdAt: "desc" },
    select: { id: true, instanceId: true, createdAt: true, payload: true },
    take: 200,
  });
  for (const j of failed) {
    const instanceId = j.instanceId!;
    await prisma
      .$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${instanceId}::uuid FOR UPDATE`;
        const wanted = await tx.vpsInstance.count({
          where: { id: instanceId, status: { in: ["ERROR", "DELETING"] }, deletedAt: null },
        });
        const other = await tx.vpsJob.count({
          where: {
            instanceId,
            id: { not: j.id },
            OR: [
              busyVpsJobWhere,
              { createdAt: { gt: j.createdAt }, kind: { notIn: ["network.apply", "firewall.apply", "snapshot.delete"] } },
            ],
          },
        });
        if (!wanted || other) return;
        const moved = await tx.vpsJob.updateMany({
          where: { id: j.id, status: "FAILED" },
          data: {
            status: "QUEUED",
            attempts: 0,
            runAt: now,
            lockedAt: null,
            finishedAt: null,
            payload: { ...(j.payload as Prisma.JsonObject), requeued: true },
          },
        });
        if (moved.count) await tx.vpsInstance.update({ where: { id: instanceId }, data: { status: "DELETING" } });
      })
      .catch((e) => console.error(`Could not retry the delete of server ${instanceId}: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/**
 * Hourly clean-up: old metrics, the IP quarantine, stale jobs, failed deletes, unfinished extra IPs, the anti-spoofing backfill,
 * backups kept after backups were turned off, and expired customer ISOs.
 */
export async function vpsJanitor(): Promise<{
  backupsPurged: number;
  isosExpired: number;
}> {
  const now = Date.now();
  await prisma.vpsInstanceMetric.deleteMany({
    where: { ts: { lt: new Date(now - 8 * 86_400_000) } },
  });
  await prisma.vpsNodeMetric.deleteMany({ where: { ts: { lt: new Date(now - 31 * 86_400_000) } } });
  await prisma.vpsIpAddress.updateMany({
    where: { status: "QUARANTINE", releasedAt: { lt: new Date(now - 86_400_000) } },
    data: { status: "FREE" },
  });
  await recoverStaleVpsJobs(new Date(now));
  await retryFailedDeletes(new Date(now));
  await reconcileNetworks(new Date(now));
  await repairIpHoldings(new Date(now));
  await purgeAbuseData(new Date(now));
  await reconcileNetworkPolicy();
  const backupsPurged = await purgeBackupsTurnedOff(new Date(now));
  // Customer ISOs are kept CUSTOMER_ISO_TTL_DAYS days.
  const isosExpired = await expireCustomerIsos(new Date(now));
  return { backupsPurged, isosExpired };
}

/**
 * Data migrations that changed the network policy every server gets, oldest first: the
 * anti-spoofing rollout, then the outbound SMTP block. Each queued one firewall push per server
 * built before it.
 */
const NETWORK_POLICY_MIGRATIONS = [
  "20261128140000_vps_reapply_firewall",
  "20261129150000_vps_abuse_controls",
  // The SMTP block is now logged, for the abuse-monitoring collector.
  "20261213120000_vps_abuse_monitor",
];
/** Attempts per backfill push: the back-off doubles from 15 s, so about 8.5 hours of retrying. */
const NETWORK_POLICY_ATTEMPTS = 12;
/** Reasons on firewall pushes nobody asked for; their failures never reach the customer. */
const BACKGROUND_PUSH_REASONS = new Set(["anti-spoofing", "network-policy", "smtp-policy", "quarantine"]);
/** Statuses whose VM is settled enough to take a firewall push (not mid-build or reinstall). */
const PUSHABLE: VpsInstanceStatus[] = ["RUNNING", "STOPPED", "SUSPENDED", "ERROR"];

/**
 * Keeps network-policy pushes going until they have worked, for two kinds of change:
 * - A rollout (NETWORK_POLICY_MIGRATIONS): a server built before the latest one ran gets its
 *   firewall pushed again until one push queued after it succeeded. The migration's own jobs may
 *   all fail while a node is offline. Servers built after it had the policy pushed by their build.
 * - Staff changing an organization's SMTP setting (vpsNetworkPolicyAt): every server of that
 *   organization built before the change, until a push queued after the change succeeded. A
 *   server that was mid-build at that moment is caught on the next run, once it has settled.
 * - A server put into or taken out of abuse quarantine (VpsAbuseState.policyChangedAt), until a
 *   push queued after that succeeded.
 * `organizationId` limits it to one organization (right after staff change its setting).
 * Returns how many pushes were queued.
 */
export async function reconcileNetworkPolicy(
  opts: { organizationId?: string } = {},
): Promise<number> {
  const rows = await prisma.$queryRaw<{ started_at: Date }[]>`
    SELECT started_at FROM "_prisma_migrations"
    WHERE migration_name IN (${Prisma.join(NETWORK_POLICY_MIGRATIONS)}) AND finished_at IS NOT NULL
    ORDER BY started_at DESC LIMIT 1`.catch(() => []);
  const rollout = rows[0]?.started_at;
  // Organizations whose own policy change came after the rollout are checked against that date.
  const changed = await prisma.organization.findMany({
    where: {
      vpsNetworkPolicyAt: rollout ? { gt: rollout } : { not: null },
      ...(opts.organizationId ? { id: opts.organizationId } : {}),
    },
    select: { id: true, vpsNetworkPolicyAt: true },
  });
  const scopes: Array<{ since: Date; reason: string; where: Prisma.VpsInstanceWhereInput }> =
    changed.map((o) => ({
      since: o.vpsNetworkPolicyAt!,
      reason: "smtp-policy",
      where: { organizationId: o.id },
    }));
  // Quarantine changes come first: they are the most urgent push a server can have.
  const quarantine = await prisma.vpsAbuseState.findMany({
    where: {
      policyChangedAt: { not: null },
      ...(opts.organizationId ? { instance: { organizationId: opts.organizationId } } : {}),
    },
    select: { instanceId: true, policyChangedAt: true },
    // Newest first, so a recent change is never cut off by old ones.
    orderBy: { policyChangedAt: "desc" },
    take: 500,
  });
  for (const q of quarantine)
    scopes.push({
      since: q.policyChangedAt!,
      reason: "quarantine",
      where: { id: q.instanceId },
    });
  if (rollout)
    scopes.unshift({
      since: rollout,
      reason: "network-policy",
      where: {
        organizationId: {
          ...(opts.organizationId ? { equals: opts.organizationId } : {}),
          notIn: changed.map((o) => o.id),
        },
      },
    });

  let queued = 0;
  for (const scope of scopes) {
    const servers = await prisma.vpsInstance.findMany({
      where: {
        ...scope.where,
        deletedAt: null,
        driverRef: { not: null },
        status: { in: PUSHABLE },
        createdAt: { lt: scope.since },
        jobs: {
          none: {
            kind: "firewall.apply",
            // Only a push that can still read the current policy suppresses a new one: a QUEUED
            // job reads it when it runs, but a RUNNING one created before the change may already
            // have read the old policy. Re-queuing is safe — one job per server runs at a time.
            OR: [
              { status: "QUEUED" },
              { status: { in: ["RUNNING", "DONE"] }, createdAt: { gte: scope.since } },
            ],
          },
        },
      },
      select: { id: true, organizationId: true },
      take: 500,
    });
    if (!servers.length) continue;
    await prisma.vpsJob.createMany({
      data: servers.map((sv) => ({
        kind: "firewall.apply",
        instanceId: sv.id,
        organizationId: sv.organizationId,
        payload: { reason: scope.reason },
        maxAttempts: NETWORK_POLICY_ATTEMPTS,
        priority: scope.reason === "quarantine" ? VPS_JOB_PRIORITY.REQUESTED : VPS_JOB_PRIORITY.BACKGROUND,
      })),
    });
    queued += servers.length;
  }
  return queued;
}
