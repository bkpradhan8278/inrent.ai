import {
  CUSTOM_OS_IMAGE,
  DEFAULT_PROVISION_MS,
  GUEST_AGENT_GRACE_MS,
  guestOsOf,
  PROVISION_STAGES,
  setupCheckIntervalMs,
  setupTimeoutMs,
  typicalProvisionMs,
  type ProvisionStage,
  type ProvisionTrack,
  type SetupOutcome,
  type VpsGuestOs,
} from "@inrent/core";
import { prisma, type Prisma, type TransactionClient } from "@inrent/db";
import { notify } from "../notifications";
import { emitServerEvent } from "./events";
import { applyNetworkAfterStart } from "./ipPool";
import { driverFor, type GuestSetupState } from "./virt";
import { WINDOWS_FORGET_MAX_MS } from "./windows";

/**
 * Build progress for Cloud VPS servers (see packages/core/src/vpsProvision.ts for the steps) and
 * the first-boot watch that ends a build.
 *
 * A build is a new server or a reinstall. The order (or the reinstall request) starts it at
 * QUEUED, with an estimate of each step from recent builds on the node. The build job advances it
 * (PREPARING_DISK, CONFIGURING, STARTING) and, once the VM runs, moves it to FIRST_BOOT together
 * with the RUNNING status (billing starts there, as before). checkGuestSetup then asks the guest,
 * through the hypervisor's guest agent, whether its first-boot setup finished, and moves the build
 * to READY; only then do the server.ready webhook and the "is ready" notice go out, once per build.
 */

/** The track stored on a server, or null when the column is empty or unreadable. */
export function trackOf(value: unknown): ProvisionTrack | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const t = value as Partial<ProvisionTrack>;
  if (!t.at || typeof t.at !== "object" || !t.typicalMs || typeof t.typicalMs !== "object") return null;
  return t as ProvisionTrack;
}

const HISTORY_TAKE = 20;
const HISTORY_TTL_MS = 60_000;
const historyCache = new Map<string, { at: number; value: { typicalMs: ProvisionTrack["typicalMs"]; samples: number } }>();

/**
 * Expected step durations for a build on this node: the median over its recent builds of the same
 * OS whose first boot was confirmed (deleted servers count too), or INRENT's defaults.
 */
export async function typicalForNode(
  nodeId: string | null,
  os: VpsGuestOs,
  db: TransactionClient = prisma,
): Promise<{ typicalMs: ProvisionTrack["typicalMs"]; samples: number }> {
  if (!nodeId) return { typicalMs: { ...DEFAULT_PROVISION_MS[os] }, samples: 0 };
  const key = `${nodeId}:${os}`;
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.value;
  const windows = { family: { equals: "windows", mode: "insensitive" as const } };
  const rows = await db.vpsInstance.findMany({
    where: {
      nodeId,
      provisionStage: "READY",
      provisionStartedAt: { not: null },
      image: os === "windows" ? windows : { NOT: windows },
    },
    orderBy: { provisionStartedAt: "desc" },
    take: HISTORY_TAKE,
    select: { provision: true },
  });
  const history = rows
    .map((r) => trackOf(r.provision))
    .filter(
      (t): t is ProvisionTrack =>
        Boolean(t) && !t!.failedAt && (t!.setupOutcome === "complete" || t!.setupOutcome === "errors"),
    )
    .map((t) => t.at);
  const value = typicalProvisionMs(os, history);
  historyCache.set(key, { at: Date.now(), value });
  return value;
}

/** Forgets the cached build timings (tests). */
export function clearProvisionHistoryCache(): void {
  historyCache.clear();
}

/**
 * The columns a build starts with: QUEUED now, with its estimate. A blank server (installed from
 * an ISO) has no first boot to watch, so that step takes no time in its estimate.
 */
export async function startProvisionData(
  opts: { nodeId: string | null; os: VpsGuestOs; kind: ProvisionTrack["kind"]; blank?: boolean },
  db: TransactionClient = prisma,
  now = new Date(),
): Promise<{ provisionStage: "QUEUED"; provisionStartedAt: Date; provision: Prisma.InputJsonValue }> {
  const typical = await typicalForNode(opts.nodeId, opts.os, db);
  const samples = typical.samples;
  const typicalMs = opts.blank ? { ...typical.typicalMs, FIRST_BOOT: 0 } : typical.typicalMs;
  const track: ProvisionTrack = { at: { QUEUED: now.toISOString() }, typicalMs, samples, kind: opts.kind };
  return { provisionStage: "QUEUED", provisionStartedAt: now, provision: track as unknown as Prisma.InputJsonValue };
}

/**
 * Moves a build to `stage`. A step keeps the time it was first entered (a retried step still
 * counts from its first attempt); moving back (a retry that starts the disk again) forgets the
 * later steps' times. A server built before steps were recorded gets a track from here on.
 */
export async function advanceProvision(
  instanceId: string,
  stage: ProvisionStage,
  extra: { outcome?: SetupOutcome } = {},
  now = new Date(),
): Promise<void> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: {
      provision: true,
      provisionStage: true,
      provisionStartedAt: true,
      nodeId: true,
      deletedAt: true,
      image: { select: { family: true } },
    },
  });
  if (!row || row.deletedAt) return;
  let track = trackOf(row.provision);
  let startedAt = row.provisionStartedAt;
  if (!track || !startedAt) {
    const fresh = await startProvisionData(
      { nodeId: row.nodeId, os: guestOsOf(row.image), kind: "create" },
      prisma,
      now,
    );
    track = fresh.provision as unknown as ProvisionTrack;
    startedAt = fresh.provisionStartedAt;
  }
  track = nextTrack(track, stage, now);
  if (extra.outcome) track.setupOutcome = extra.outcome;
  await prisma.vpsInstance.update({
    where: { id: instanceId },
    data: {
      provisionStage: stage,
      provisionStartedAt: startedAt,
      provision: track as unknown as Prisma.InputJsonValue,
    },
  });
}

/** `track` with `stage` entered at `now` (see advanceProvision). */
export function nextTrack(track: ProvisionTrack, stage: ProvisionStage, now: Date): ProvisionTrack {
  const index = PROVISION_STAGES.indexOf(stage);
  const at: ProvisionTrack["at"] = {};
  for (const s of PROVISION_STAGES.slice(0, index + 1)) if (track.at[s]) at[s] = track.at[s];
  at[stage] ??= now.toISOString();
  const next: ProvisionTrack = { ...track, at };
  delete next.failedAt;
  return next;
}

/**
 * The columns that move a build to FIRST_BOOT and start the first-boot watch, written together
 * with the RUNNING status in one update: the watch (checkGuestSetup) only sees the row once
 * guestSetupStartedAt is set, so it can never finish the build before the step is recorded.
 */
export async function firstBootData(
  inst: { id: string; nodeId: string | null; os: VpsGuestOs; kind: ProvisionTrack["kind"] },
  now = new Date(),
): Promise<{
  guestSetupStartedAt: Date;
  guestSetupNote: null;
  provisionStage: "FIRST_BOOT";
  provisionStartedAt: Date;
  provision: Prisma.InputJsonValue;
}> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: inst.id },
    select: { provision: true, provisionStartedAt: true },
  });
  const base =
    (row?.provisionStartedAt ? trackOf(row.provision) : null) ??
    ((await startProvisionData({ nodeId: inst.nodeId, os: inst.os, kind: inst.kind }, prisma, now))
      .provision as unknown as ProvisionTrack);
  const track = nextTrack(base, "FIRST_BOOT", now);
  delete track.agentSeenAt; // A new boot: its guest agent has not answered yet.
  return {
    guestSetupStartedAt: now,
    guestSetupNote: null,
    provisionStage: "FIRST_BOOT",
    provisionStartedAt: row?.provisionStartedAt ?? now,
    provision: track as unknown as Prisma.InputJsonValue,
  };
}

/**
 * The columns that end a blank server's build: nothing of INRENT's runs inside a server installed
 * from an ISO, so there is no first boot to watch. Once its VM runs the installer, the build is
 * READY (no setup outcome, so it never counts towards the node's typical build times).
 */
export async function blankReadyData(
  inst: { id: string; nodeId: string | null },
  now = new Date(),
): Promise<{
  guestSetupStartedAt: null;
  guestSetupNote: null;
  provisionStage: "READY";
  provisionStartedAt: Date;
  provision: Prisma.InputJsonValue;
}> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: inst.id },
    select: { provision: true, provisionStartedAt: true },
  });
  const base =
    (row?.provisionStartedAt ? trackOf(row.provision) : null) ??
    ((await startProvisionData({ nodeId: inst.nodeId, os: "linux", kind: "create", blank: true }, prisma, now))
      .provision as unknown as ProvisionTrack);
  return {
    guestSetupStartedAt: null,
    guestSetupNote: null,
    provisionStage: "READY",
    provisionStartedAt: row?.provisionStartedAt ?? now,
    provision: nextTrack(base, "READY", now) as unknown as Prisma.InputJsonValue,
  };
}

/** The "is ready" notice of a blank server: it is booting the installer, which runs in the Screen console. */
export async function sendInstallerNotice(
  inst: { id: string; name: string; organizationId: string; ips: Array<{ address: string; prefixLen: number; gateway: string | null }> },
  o: { isoName: string; nameservers: string[]; simulated: boolean },
): Promise<void> {
  const ip = inst.ips[0];
  await notify({
    organizationId: inst.organizationId,
    type: "vps.ready",
    title: `${inst.name} is booting ${o.isoName}`,
    body: `Your server started from ${o.isoName}. Open the Screen console on the server page to run the installer; you set the password there. Billing started when it was switched on.${o.simulated ? " (Simulated server — no real machine.)" : ""}`,
    link: `/dashboard/vps/${inst.id}/console?view=screen`,
    dedupeKey: `vps-ready:${inst.id}:installer`,
    email: {
      audience: "admins",
      subject: `Your server ${inst.name} is ready to install`,
      lines: [
        `The server started from ${o.isoName} with an empty disk. Open the Screen console on the server page to run the installer.`,
        ...(ip
          ? [
              `Network settings for the installer (there is no DHCP): address ${ip.address}/${ip.prefixLen}${ip.gateway ? `, gateway ${ip.gateway}` : ""}, name servers ${o.nameservers.join(", ")}.`,
            ]
          : []),
        "INRENT does not set a password on this server: you choose the login in the installer.",
      ],
      actionLabel: "Open the Screen console",
    },
  });
}

/** Records that a build gave up at its current step (the job used all its attempts). */
export async function failProvision(instanceId: string, now = new Date()): Promise<void> {
  const row = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: { provision: true, provisionStage: true },
  });
  const track = trackOf(row?.provision);
  if (!row || !track || !row.provisionStage || row.provisionStage === "READY") return;
  await prisma.vpsInstance.update({
    where: { id: instanceId },
    data: { provision: { ...track, failedAt: now.toISOString() } as unknown as Prisma.InputJsonValue },
  });
}

// ── First boot ───────────────────────────────────────────────────────────────

/** When each server was last asked about its first boot, for the back-off (per worker process). */
const lastChecked = new Map<string, number>();
/** Failed attempts to remove a Windows cloud-init password, per server (first failure, count). */
const forgetFailures = new Map<string, { first: number; count: number }>();
/**
 * Servers whose guest agent answered during the current first boot (server → that boot's start,
 * ISO). Also kept as agentSeenAt in the track, so it survives a worker restart.
 */
const agentAnswered = new Map<string, string>();

/** What the server page says about a first boot INRENT could not confirm (null when it could). */
export function setupNote(os: VpsGuestOs, outcome: SetupOutcome): string | null {
  const minutes = Math.round(setupTimeoutMs(os) / 60_000);
  switch (outcome) {
    case "complete":
      return null;
    case "errors":
      return "cloud-init reported errors during the first boot, so part of the setup may not have been applied. Check /var/log/cloud-init.log on the server.";
    case "unobservable":
      return "INRENT cannot check this image's first-boot setup from outside, so it may still be finishing. If you cannot log in yet, wait a minute and try again.";
    case "no_agent":
      return "The server's guest agent did not answer, so INRENT could not confirm that the first-boot setup finished. If you cannot log in, open the console to check.";
    case "timeout":
      return os === "windows"
        ? `Windows did not confirm that its first-boot setup finished within ${minutes} minutes. It may still be finishing: open the Screen console to check, and restart the server if it is stuck.`
        : `The first-boot setup did not confirm that it finished within ${minutes} minutes. It may still be running: open the console to check, and restart the server if it is stuck.`;
    case "interrupted":
      return "The server was switched off before INRENT could confirm that its first-boot setup finished. Open the console after starting it to check.";
  }
}

/**
 * A guest's answer → how the first boot ended, or null while it is still running. `answered`: the
 * guest agent answered earlier in this boot, so a missed answer (a timeout, a guest reboot) is
 * asked again rather than taken as no agent; the OS's setup timeout still ends the watch.
 */
function outcomeOf(state: GuestSetupState | null, ageMs: number, answered: boolean): SetupOutcome | null {
  switch (state) {
    case "complete":
    case "errors":
    case "unobservable":
      return state;
    case "no_agent":
      return !answered && ageMs > GUEST_AGENT_GRACE_MS ? "no_agent" : null;
    default:
      return null;
  }
}

/**
 * Watches servers finishing their first boot. Run by the worker every 10 seconds; each server is
 * asked at most every setupCheckIntervalMs (10 s at first, backing off to 30 s), so a slow
 * first boot never holds a job slot. A server is ready when its guest says so (Linux: cloud-init's
 * result file; Windows: Cloudbase-Init's marker), when INRENT cannot look inside it, or after the
 * OS's timeout (LINUX_SETUP_TIMEOUT_MS, WINDOWS_SETUP_TIMEOUT_MS), with a note saying so.
 *
 * Windows: before a server leaves the watch, its Administrator password is removed from the
 * hypervisor configuration (Proxmox keeps a Windows cloud-init password in plain text); a failure
 * keeps it in the watch, retried on every tick, for up to WINDOWS_FORGET_MAX_MS from the first
 * failed attempt.
 *
 * The server.ready webhook and the "is ready" notice go out here, once per build: the row moves out
 * of the watch only where its setup start still matches.
 */
export async function checkGuestSetup(now = new Date()): Promise<{ ready: number; timedOut: number }> {
  const pending = await prisma.vpsInstance.findMany({
    where: { guestSetupStartedAt: { not: null }, deletedAt: null },
    include: {
      node: true,
      image: { select: { name: true, family: true, defaultUser: true } },
      ips: { where: { isPrimary: true }, take: 1 },
    },
    orderBy: { guestSetupStartedAt: "asc" },
    take: 100,
  });
  let ready = 0;
  let timedOut = 0;
  for (const inst of pending) {
    const started = inst.guestSetupStartedAt!;
    const os = guestOsOf(inst.image);
    const age = now.getTime() - started.getTime();
    const expired = age > setupTimeoutMs(os);
    let outcome: SetupOutcome | null = null;
    if (inst.status === "RUNNING" && inst.driverRef && inst.node) {
      const last = lastChecked.get(inst.id);
      if (!expired && last !== undefined && now.getTime() - last < setupCheckIntervalMs(age)) continue;
      let state: GuestSetupState | null = null;
      try {
        // Booted from an ISO or in rescue mode (iso.ts refuses both during the first boot; this
        // covers a row that got there anyway): the agent that would answer is not the server's own
        // system, so only the OS's timeout ends the watch.
        if (inst.bootMode === "DISK")
          state = await driverFor(inst.node).guestSetupState(inst.driverRef, started, os);
      } catch {
        state = null; // The hypervisor did not answer: ask again next time.
      }
      const bootKey = started.toISOString();
      if (state && state !== "no_agent" && agentAnswered.get(inst.id) !== bootKey) {
        agentAnswered.set(inst.id, bootKey);
        const seen = trackOf(inst.provision);
        if (seen && !seen.agentSeenAt) {
          seen.agentSeenAt = now.toISOString();
          await prisma.vpsInstance.updateMany({
            where: { id: inst.id, guestSetupStartedAt: started },
            data: { provision: seen as unknown as Prisma.InputJsonValue },
          });
        }
      }
      const answered =
        agentAnswered.get(inst.id) === bootKey || Boolean(trackOf(inst.provision)?.agentSeenAt);
      outcome = outcomeOf(state, age, answered);
      if (!outcome) lastChecked.set(inst.id, now.getTime());
    }
    if (!outcome && !expired) continue;
    outcome ??= inst.status === "RUNNING" ? "timeout" : "interrupted";

    if (os === "windows" && inst.driverRef && inst.node) {
      try {
        await driverFor(inst.node).forgetCloudInitPassword(inst.driverRef);
        forgetFailures.delete(inst.id);
      } catch (err) {
        const f = forgetFailures.get(inst.id) ?? { first: now.getTime(), count: 0 };
        f.count++;
        const message = err instanceof Error ? err.message : String(err);
        const elapsed = now.getTime() - f.first;
        if (elapsed < WINDOWS_FORGET_MAX_MS) {
          forgetFailures.set(inst.id, f);
          lastChecked.delete(inst.id); // Retry on the next tick, not after the back-off.
          console.error(
            `Could not remove the Windows password from the hypervisor config of server ${inst.id} (attempt ${f.count}, will retry): ${message}`,
          );
          continue;
        }
        forgetFailures.delete(inst.id);
        console.error(
          `Giving up removing the Windows password from the hypervisor config of server ${inst.id} after ${f.count} attempts over ${Math.round(elapsed / 60_000)} minutes; it may still be readable there: ${message}`,
        );
      }
    }

    const note = setupNote(os, outcome);
    const track = trackOf(inst.provision);
    const finished = track
      ? { ...nextTrack(track, "READY", now), setupOutcome: outcome }
      : null;
    const moved = await prisma.$transaction(async (tx) => {
      const done = await tx.vpsInstance.updateMany({
        where: { id: inst.id, guestSetupStartedAt: started },
        data: {
          guestSetupStartedAt: null,
          guestSetupNote: note,
          ...(finished
            ? { provisionStage: "READY", provision: finished as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });
      // Its extra addresses waited for the first boot. One that is off gets them when it starts.
      if (done.count && inst.status === "RUNNING") await applyNetworkAfterStart(inst, tx, 0);
      return done;
    });
    lastChecked.delete(inst.id);
    agentAnswered.delete(inst.id);
    if (!moved.count) continue;
    if (!finished) await advanceProvision(inst.id, "READY", { outcome }, now);
    if (outcome === "timeout" || outcome === "interrupted") timedOut++;
    else ready++;
    if (inst.status !== "RUNNING") continue;
    await emitServerEvent("server.ready", inst.organizationId, inst.id);
    await sendReadyNotice(inst, {
      os,
      outcome,
      note,
      reinstall: track?.kind === "reinstall",
      started,
      simulated: inst.node?.driver === "SIMULATOR",
    });
  }
  return { ready, timedOut };
}

async function sendReadyNotice(
  inst: {
    id: string;
    name: string;
    organizationId: string;
    image: { name: string; defaultUser: string } | null;
    ips: Array<{ address: string }>;
  },
  o: {
    os: VpsGuestOs;
    outcome: SetupOutcome;
    note: string | null;
    reinstall: boolean;
    started: Date;
    simulated: boolean;
  },
): Promise<void> {
  const ip = inst.ips[0]?.address;
  const on = ip ? ` on ${ip}` : "";
  const image = inst.image ?? CUSTOM_OS_IMAGE;
  const user = image.defaultUser || "root";
  // Only a guest that said so finished its setup; otherwise the note says what INRENT could not confirm.
  const confirmed = o.outcome === "complete" || o.outcome === "errors";
  const what = o.reinstall
    ? `The reinstall finished: ${inst.name} runs ${image.name}${on}.`
    : confirmed
      ? `Your server finished its first-boot setup and runs ${image.name}${on}.`
      : `Your server is running ${image.name}${on}.`;
  const body =
    o.os === "windows"
      ? confirmed
        ? `Windows finished setting up${on}. Connect with Remote Desktop as ${user}.`
        : `Windows is running${on}. Connect with Remote Desktop as ${user} once its setup has finished.`
      : `${what}${o.reinstall ? "" : " Billing started when it was switched on."}`;
  await notify({
    organizationId: inst.organizationId,
    type: "vps.ready",
    title: `${inst.name} is ready`,
    body: `${body}${o.note ? ` ${o.note}` : ""}${o.simulated ? " (Simulated server — no real machine.)" : ""}`,
    link: `/dashboard/vps/${inst.id}`,
    dedupeKey: `vps-ready:${inst.id}:${o.started.toISOString()}`,
    email: {
      audience: "admins",
      subject: `Your server ${inst.name} is ready`,
      lines:
        o.os === "windows"
          ? [
              ...(ip ? [`Remote Desktop: ${ip}, user ${user}`] : []),
              `Log in as ${user} with the password shown when the server was created. The server page has a Remote Desktop file and the browser Screen console.`,
            ]
          : [
              ...(ip ? [`Connect: ssh ${user}@${ip}`] : []),
              `Log in as ${user} with the password shown when the server was ${o.reinstall ? "reinstalled" : "created"}, or with your SSH key. You can also open the browser console from the server page.`,
            ],
      actionLabel: "Open server",
    },
  });
}
