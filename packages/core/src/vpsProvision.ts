import { WINDOWS_SETUP_TIMEOUT_MS, type VpsGuestOs } from "./vpsWindows";

/**
 * The steps a Cloud VPS server goes through while it is built (a new server, or a reinstall), shared
 * by the worker (which advances them), the console (the progress bar) and the public API.
 *
 *   QUEUED          the build job waits for a worker
 *   PREPARING_DISK  the template is cloned into the server's disk (a reinstall first wipes the old one)
 *   CONFIGURING     size, network, cloud-init and the firewall are written to the VM
 *   STARTING        the VM is powered on
 *   FIRST_BOOT      the system inside runs its first-boot setup (cloud-init on Linux, sysprep and
 *                   Cloudbase-Init on Windows); the server is RUNNING and billed from here, as before
 *   READY           first-boot setup finished, or INRENT stopped waiting for it (see setupOutcome)
 *
 * Pure: the database side lives in packages/services/src/vps/provision.ts.
 */
export const PROVISION_STAGES = [
  "QUEUED",
  "PREPARING_DISK",
  "CONFIGURING",
  "STARTING",
  "FIRST_BOOT",
  "READY",
] as const;
export type ProvisionStage = (typeof PROVISION_STAGES)[number];
/** The stages that take time (READY is where the build ends). */
export type ProvisionWorkStage = Exclude<ProvisionStage, "READY">;
const WORK_STAGES = PROVISION_STAGES.filter((s): s is ProvisionWorkStage => s !== "READY");

export const PROVISION_STAGE_LABEL: Record<ProvisionStage, string> = {
  QUEUED: "Queued",
  PREPARING_DISK: "Preparing disk",
  CONFIGURING: "Configuring",
  STARTING: "Starting",
  FIRST_BOOT: "First-boot setup",
  READY: "Ready",
};

/** One line on what each step does, for the progress bar. */
export function provisionStageDetail(
  stage: ProvisionStage,
  os: VpsGuestOs,
  kind: "create" | "reinstall" = "create",
): string {
  switch (stage) {
    case "QUEUED":
      return "Waiting for a free worker.";
    case "PREPARING_DISK":
      return kind === "reinstall"
        ? "Erasing the old disk and copying the new image onto it."
        : "Copying the image onto the server's disk.";
    case "CONFIGURING":
      return "Setting the size, network, login and firewall.";
    case "STARTING":
      return "Powering the server on.";
    case "FIRST_BOOT":
      return os === "windows"
        ? "Windows applies the network, extends the disk, sets the Administrator password and restarts once."
        : "cloud-init sets the network, hostname, root password and SSH keys inside the server.";
    case "READY":
      return "The server is ready to use.";
  }
}

/** How a build's first-boot setup ended. */
export type SetupOutcome =
  /** The guest confirmed it finished. */
  | "complete"
  /** It finished, but cloud-init reported errors. */
  | "errors"
  /** INRENT cannot look inside this image (no guest agent, or the agent refuses the check). */
  | "unobservable"
  /** The guest agent never answered within GUEST_AGENT_GRACE_MS. */
  | "no_agent"
  /** No answer within the OS's setup timeout. */
  | "timeout"
  /** The server was powered off or left running before setup could be confirmed. */
  | "interrupted";

/** What the provision column holds: when each step started and the estimate made at the start. */
export interface ProvisionTrack {
  /** When each stage was entered (ISO). */
  at: Partial<Record<ProvisionStage, string>>;
  /** Expected duration of each step (ms), from recent builds on the node or the defaults. */
  typicalMs: Record<ProvisionWorkStage, number>;
  /** How many recent builds the estimate comes from (0 = INRENT's defaults). */
  samples: number;
  /** "create" or "reinstall". */
  kind: "create" | "reinstall";
  /** When the build gave up (ISO); the step it stopped at is the stage at that moment. */
  failedAt?: string;
  setupOutcome?: SetupOutcome;
  /** When the guest agent first answered during this first boot (ISO); from then on a missed answer is retried, not taken as no agent. */
  agentSeenAt?: string;
}

/** Linux first boot: how long INRENT waits for cloud-init before showing the server as ready anyway. */
export const LINUX_SETUP_TIMEOUT_MS = 15 * 60_000;
/** How long INRENT waits for a first boot to confirm it finished (Linux 15 min, Windows 25 min). */
export function setupTimeoutMs(os: VpsGuestOs): number {
  return os === "windows" ? WINDOWS_SETUP_TIMEOUT_MS : LINUX_SETUP_TIMEOUT_MS;
}
/** A guest agent that has not answered this long after start is taken as missing. */
export const GUEST_AGENT_GRACE_MS = 5 * 60_000;

/**
 * Typical step durations when there is no history on the node, measured on INRENT's Proxmox node
 * (lvmthin storage) in November 2026: an Ubuntu 24.04 server booted in about 20 seconds and
 * cloud-init finished about 70 seconds later. Windows clones a 40 GB disk and runs sysprep.
 */
export const DEFAULT_PROVISION_MS: Record<VpsGuestOs, Record<ProvisionWorkStage, number>> = {
  linux: { QUEUED: 3_000, PREPARING_DISK: 15_000, CONFIGURING: 6_000, STARTING: 4_000, FIRST_BOOT: 90_000 },
  windows: { QUEUED: 3_000, PREPARING_DISK: 140_000, CONFIGURING: 15_000, STARTING: 10_000, FIRST_BOOT: 420_000 },
};

/** Builds of the same OS on the same node needed before their timings replace the defaults. */
export const PROVISION_HISTORY_MIN = 3;

/** How long each step of a finished build took (ms), from its timestamps. */
export function stageDurations(
  at: Partial<Record<ProvisionStage, string>>,
): Partial<Record<ProvisionWorkStage, number>> {
  const out: Partial<Record<ProvisionWorkStage, number>> = {};
  for (let i = 0; i < WORK_STAGES.length; i++) {
    const stage = WORK_STAGES[i]!;
    const start = at[stage];
    // The next stage that was reached (a retry may skip one, e.g. a VM that was already running).
    const next = PROVISION_STAGES.slice(i + 1).map((s) => at[s]).find(Boolean);
    if (!start || !next) continue;
    const ms = Date.parse(next) - Date.parse(start);
    if (Number.isFinite(ms) && ms >= 0) out[stage] = ms;
  }
  return out;
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : Math.round((v[mid - 1]! + v[mid]!) / 2);
}

/**
 * The expected step durations for a new build: the median of each step over recent finished
 * builds (`history`, timestamps of builds that reached READY with a confirmed setup), or the
 * defaults while there are fewer than PROVISION_HISTORY_MIN of them.
 */
export function typicalProvisionMs(
  os: VpsGuestOs,
  history: Array<Partial<Record<ProvisionStage, string>>>,
): { typicalMs: Record<ProvisionWorkStage, number>; samples: number } {
  const defaults = DEFAULT_PROVISION_MS[os];
  const complete = history.map(stageDurations).filter((d) => WORK_STAGES.every((s) => d[s] !== undefined));
  if (complete.length < PROVISION_HISTORY_MIN) return { typicalMs: { ...defaults }, samples: 0 };
  const typicalMs = { ...defaults };
  for (const s of WORK_STAGES) typicalMs[s] = median(complete.map((d) => d[s]!));
  return { typicalMs, samples: complete.length };
}

export interface ProvisionStep {
  stage: ProvisionStage;
  label: string;
  state: "done" | "current" | "todo" | "failed";
}

export interface ProvisionProgress {
  steps: ProvisionStep[];
  /** 0-based index of the current (or failed) step. */
  index: number;
  /** 0-100, weighted by the typical duration of each step. */
  percent: number;
  elapsedMs: number;
  /** Estimated time left; null once the current step has run longer than usual (or at the end). */
  remainingMs: number | null;
  /** The current step has run well past its usual time. */
  slow: boolean;
  failed: boolean;
  done: boolean;
}

/**
 * Where a build stands, for the progress bar: which step is current, how far along it is (by the
 * typical time of each step) and an estimate of the time left. Honest by construction: the
 * estimate only counts down within a step's typical time; past it, `remainingMs` is null and
 * `slow` is set rather than inventing a number.
 */
export function provisionProgress(
  p: { stage: ProvisionStage; startedAt: string; track: ProvisionTrack; failed: boolean },
  now: number = Date.now(),
): ProvisionProgress {
  const index = PROVISION_STAGES.indexOf(p.stage);
  const done = p.stage === "READY";
  const steps: ProvisionStep[] = PROVISION_STAGES.map((stage, i) => ({
    stage,
    label: PROVISION_STAGE_LABEL[stage],
    state:
      i < index || (done && i === index)
        ? "done"
        : i === index
          ? p.failed
            ? "failed"
            : "current"
          : "todo",
  }));
  const startedMs = Date.parse(p.startedAt);
  const endMs = done
    ? Date.parse(p.track.at.READY ?? p.startedAt)
    : p.failed && p.track.failedAt
      ? Date.parse(p.track.failedAt)
      : now;
  const elapsedMs = Math.max(0, endMs - startedMs);
  if (done) return { steps, index, percent: 100, elapsedMs, remainingMs: 0, slow: false, failed: false, done };

  const typical = p.track.typicalMs;
  const total = WORK_STAGES.reduce((s, st) => s + typical[st], 0) || 1;
  const before = WORK_STAGES.slice(0, index).reduce((s, st) => s + typical[st], 0);
  const current = p.stage as ProvisionWorkStage;
  const stageStart = Date.parse(p.track.at[current] ?? p.startedAt);
  const inStage = Math.max(0, endMs - stageStart);
  const expected = typical[current];
  // Never show a step as finished before it is: it fills to 95 % of its share at most.
  const share = Math.min(inStage, expected * 0.95);
  const percent = Math.max(1, Math.min(99, Math.round(((before + share) / total) * 100)));
  const after = WORK_STAGES.slice(index + 1).reduce((s, st) => s + typical[st], 0);
  const slow = inStage > expected * 1.5 + 15_000;
  const remainingMs = p.failed || inStage > expected ? null : expected - inStage + after;
  return { steps, index, percent, elapsedMs, remainingMs, slow, failed: p.failed, done };
}

/** "45 s", "3 min", "1 h 5 min". */
export function formatDurationShort(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "0:42", "12:05": elapsed time on a running clock. */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * How long the worker waits before it asks a server again whether its first boot finished: every
 * 10 seconds at first, backing off to every 30 seconds (a sixth of the time it has been setting
 * up). One read of a small file through the guest agent per server, so the progress bar turns
 * Ready soon after the guest finished.
 */
export function setupCheckIntervalMs(ageMs: number): number {
  return Math.min(30_000, Math.max(10_000, Math.round(ageMs / 6)));
}

/** The API's name for a stage: "preparing_disk". */
export function provisionStageApi(stage: ProvisionStage): string {
  return stage.toLowerCase();
}
