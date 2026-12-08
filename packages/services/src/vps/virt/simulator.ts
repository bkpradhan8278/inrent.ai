import { createHash } from "node:crypto";
import { isoStorageProblem, type VpsGuestOs } from "@inrent/core";
import { prisma } from "@inrent/db";
import {
  DriverError,
  type BootMedia,
  type GuestNetworkResult,
  type GuestSetupState,
  type IsoDownload,
  type IsoFile,
  round1 as round,
  type SerialConsole,
  type FirewallRule,
  type NetworkPolicy,
  type NodeInfo,
  type NodeRecord,
  type NodeUsage,
  type VirtDriver,
  type VmSize,
  type VmSpec,
  type VmUsage,
  type VncConsole,
} from "./types";

/**
 * SIMULATOR — no real machine is created, started, stopped or destroyed by this driver.
 *
 * It lets the control plane be exercised end to end without hardware. Calls take a realistic
 * amount of time, state transitions follow the same rules as a real hypervisor, and metrics are
 * a deterministic function of the VM id and the clock (stable charts, not random noise). Rows
 * written from this driver carry `simulated = true` and the UI labels them.
 */
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const speed = () => Math.max(0.01, Number(process.env.SIMULATOR_SPEED ?? 1));

/** Stable pseudo-random number in [0, 1) for a string. */
function unit(seed: string): number {
  return createHash("sha1").update(seed).digest().readUInt32BE(0) / 2 ** 32;
}

/** Smooth value in [0, 1): interpolates between per-bucket pseudo-random points. */
function wave(seed: string, t: number, periodSeconds: number): number {
  const x = t / 1000 / periodSeconds;
  const i = Math.floor(x);
  const f = x - i;
  const a = unit(`${seed}:${i}`);
  const b = unit(`${seed}:${i + 1}`);
  const s = f * f * (3 - 2 * f);
  return a + (b - a) * s;
}

export class SimulatorDriver implements VirtDriver {
  readonly kind = "SIMULATOR" as const;
  readonly simulated = true;

  constructor(private node: NodeRecord) {}

  async discover(): Promise<NodeInfo> {
    // A simulated node has no hardware to read: it reports the specification it was registered with.
    const cfg = this.node.driverConfig as { cpuModel?: string };
    return {
      cpuModel: cfg.cpuModel ?? "Simulated CPU",
      cpuCores: this.node.cpuCores,
      cpuThreads: this.node.cpuThreads || this.node.cpuCores,
      ramMb: this.node.ramMb,
      diskGb: this.node.diskGb,
      version: "simulator",
    };
  }

  async usage(): Promise<NodeUsage> {
    const alloc = await prisma.vpsInstance.aggregate({
      where: { nodeId: this.node.id, deletedAt: null, status: "RUNNING" },
      _sum: { ramMb: true, diskGb: true, vcpu: true },
    });
    const ram = alloc._sum.ramMb ?? 0;
    const disk = alloc._sum.diskGb ?? 0;
    const vcpu = alloc._sum.vcpu ?? 0;
    const now = Date.now();
    const busy = 0.25 + 0.5 * wave(`node:${this.node.id}`, now, 600);
    const threads = Math.max(1, this.node.cpuThreads || this.node.cpuCores);
    const cpuPct = Math.min(96, 1.5 + (vcpu / threads) * 100 * busy * 0.35);
    // Backups: what the node's ready backups add up to, on a pretend 1.2 TB backup disk.
    const backups = await prisma.vpsSnapshot.aggregate({
      where: { kind: "BACKUP", status: "READY", instance: { nodeId: this.node.id } },
      _sum: { sizeGb: true },
    });
    return {
      cpuPct: round(cpuPct),
      ramUsedMb: Math.round(2048 + ram * (0.45 + 0.2 * wave(`noderam:${this.node.id}`, now, 1800))),
      diskUsedGb: Math.round(12 + disk * 0.3),
      diskTotalGb: this.node.diskGb,
      backup: { usedGb: Math.round(2 + (backups._sum.sizeGb ?? 0)), totalGb: 1117 },
      load1: round((cpuPct / 100) * threads),
    };
  }

  async findVm(): Promise<string | null> {
    // Nothing is ever left half-made on a machine that does not exist.
    return null;
  }

  async cloneVm(spec: VmSpec): Promise<{ ref: string }> {
    await delay(2500 / speed());
    return { ref: `sim-${spec.instanceId.slice(0, 8)}` };
  }

  async createBlankVm(spec: VmSpec): Promise<{ ref: string }> {
    // Same refusals as the Proxmox driver: not a blank server, or a Windows ISO without the
    // VirtIO drivers ISO.
    if (!spec.blank) throw new DriverError("Not a blank server.", false);
    if (spec.blank.windows && !spec.blank.driversVolid)
      throw new DriverError("A Windows ISO needs the VirtIO drivers ISO (virtio-win) beside it.", false);
    await delay(1500 / speed());
    return { ref: `sim-${spec.instanceId.slice(0, 8)}` };
  }

  async configureVm(): Promise<void> {
    await delay(1000 / speed());
  }

  async vmRunning(): Promise<boolean> {
    // No machine keeps state here: a VM is never "already running" when a build looks.
    return false;
  }

  async startVm(): Promise<void> {
    await delay(1500 / speed());
  }

  async stopVm(_ref: string, force?: boolean): Promise<void> {
    await delay((force ? 300 : 2000) / speed());
  }

  async rebootVm(): Promise<void> {
    await delay(3000 / speed());
  }

  async deleteVm(_ref: string, _instanceId: string): Promise<void> {
    await delay(1200 / speed());
  }

  async resizeVm(_ref: string, size: VmSize): Promise<VmSize> {
    await delay(1500 / speed());
    return { ...size };
  }

  async vmUsage(ref: string, _size: VmSize): Promise<VmUsage> {
    const now = Date.now();
    const base = 4 + 30 * unit(`${ref}:base`);
    const cpu = base + 35 * wave(`${ref}:cpu`, now, 240) ** 2 + 6 * wave(`${ref}:cpu2`, now, 30);
    const ram = 28 + 30 * unit(`${ref}:rambase`) + 12 * wave(`${ref}:ram`, now, 1800);
    const ageDays = (now % (86_400_000 * 365)) / 86_400_000;
    const disk = Math.min(92, 9 + 22 * unit(`${ref}:disk`) + (ageDays % 60) * 0.15);
    const traffic = wave(`${ref}:net`, now, 120);
    return {
      state: "running",
      cpuPct: round(Math.min(100, cpu)),
      ramPct: round(Math.min(98, ram)),
      diskPct: round(disk),
      netInKbps: round(40 + 2400 * traffic ** 3),
      netOutKbps: round(60 + 5200 * traffic ** 3),
    };
  }

  async vmUsageAll(vms: Array<{ ref: string; size: VmSize }>): Promise<Map<string, VmUsage>> {
    const out = new Map<string, VmUsage>();
    for (const vm of vms) out.set(vm.ref, await this.vmUsage(vm.ref, vm.size));
    return out;
  }

  /** No counters: simulated servers never use up their transfer. */
  async vmTraffic(): Promise<Map<string, { inBytes: bigint; outBytes: bigint }>> {
    return new Map();
  }

  async setNetRate(): Promise<void> {}

  async createSnapshot(ref: string, name: string): Promise<{ ref: string; sizeGb: number }> {
    await delay(2500 / speed());
    return { ref: `${ref}@${name}`, sizeGb: round(1.5 + 6 * unit(`${ref}:${name}`)) };
  }

  async restoreSnapshot(_ref: string, _snapshotRef: string, _opts?: { start?: boolean }): Promise<void> {
    await delay(3000 / speed());
  }

  async deleteSnapshot(): Promise<void> {
    await delay(600 / speed());
  }

  async createBackup(ref: string): Promise<{ ref: string; sizeGb: number }> {
    await delay(4000 / speed());
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
    return { ref: `backup/${ref}-${stamp}`, sizeGb: round(2 + 8 * unit(`${ref}:${stamp}`)) };
  }

  async findBackup(_ref: string, _since: Date): Promise<{ ref: string; sizeGb: number } | null> {
    // No archive outlives a simulated attempt: a retry always takes the backup again.
    return null;
  }

  async restoreBackup(): Promise<void> {
    await delay(5000 / speed());
  }

  async deleteBackup(): Promise<void> {
    await delay(600 / speed());
  }

  async applyFirewall(
    _ref: string,
    _enabled: boolean,
    _rules: FirewallRule[],
    addresses: string[],
    _instanceId: string,
    _policy?: NetworkPolicy,
  ): Promise<void> {
    // Same refusal as the Proxmox driver, so the control plane sees the same outcomes: an empty
    // anti-spoofing set would cut a real VM off the network. There is no traffic to filter, so
    // the rules and the network policy (the port 25 block) are accepted and change nothing.
    if (!addresses.length)
      throw new DriverError("The server has no IP address; the firewall was not changed.", false);
    await delay(500 / speed());
  }

  /** A stable pretend size for an ISO (300 MB to 3 GB), derived from its URL. */
  static isoSize(url: string): number {
    return Math.round((300 + 2700 * unit(`iso:${url}`)) * 1024 ** 2);
  }

  async isoUrlSize(url: string): Promise<number | null> {
    await delay(200 / speed());
    return SimulatorDriver.isoSize(url);
  }

  /** A pretend ISO storage with plenty of room (tests override it). */
  async isoStorageFree(): Promise<{ avail: number; total: number } | null> {
    return { avail: 1024 ** 4, total: 2 * 1024 ** 4 };
  }

  async downloadIso(iso: IsoDownload): Promise<IsoFile> {
    // Same checks as the Proxmox driver; nothing is downloaded.
    if (!/^[A-Za-z0-9._-]+\.iso$/.test(iso.fileName))
      throw new DriverError(`"${iso.fileName}" is not a valid ISO file name.`, false);
    const reported = iso.expectedBytes ?? (await this.isoUrlSize(iso.url));
    if (iso.maxBytes && reported && reported > iso.maxBytes)
      throw new DriverError(
        `The ISO is ${Math.round(reported / 1024 ** 2)} MB, more than the ${Math.round(iso.maxBytes / 1024 ** 2)} MB allowed; it was not downloaded.`,
        false,
      );
    const free = await this.isoStorageFree();
    const problem = free ? isoStorageProblem(free, Math.max(reported ?? 0, iso.maxBytes ?? 0)) : null;
    if (problem) throw new DriverError(problem, false);
    await delay(3000 / speed());
    const size = SimulatorDriver.isoSize(iso.url);
    if (iso.maxBytes && size > iso.maxBytes)
      throw new DriverError(
        `The ISO is ${Math.round(size / 1024 ** 2)} MB, more than the ${Math.round(iso.maxBytes / 1024 ** 2)} MB allowed; it was removed.`,
        false,
      );
    return { volid: `sim:iso/${iso.fileName}`, sizeBytes: size };
  }

  async deleteIso(_volid: string): Promise<void> {
    await delay(300 / speed());
  }

  async setBootMedia(_ref: string, _instanceId: string, _media: BootMedia): Promise<void> {
    await delay(500 / speed());
  }

  async vncConsole(): Promise<VncConsole> {
    // There is no display to show; the console page explains that instead.
    return { kind: "simulated" };
  }

  async serialConsole(_ref: string, hostname: string): Promise<SerialConsole> {
    return { kind: "simulated", hostname };
  }

  async setPassword(_ref: string, _user: string, _password: string): Promise<void> {
    await delay(1500 / speed());
  }

  /** Pretends Windows' first boot takes a minute (scaled by SIMULATOR_SPEED). */
  static readonly WINDOWS_SETUP_MS = 60_000;
  /** Pretends cloud-init's first boot takes 20 seconds (scaled by SIMULATOR_SPEED). */
  static readonly LINUX_SETUP_MS = 20_000;

  async guestSetupState(_ref: string, since: Date, os: VpsGuestOs = "linux"): Promise<GuestSetupState> {
    const takes = os === "windows" ? SimulatorDriver.WINDOWS_SETUP_MS : SimulatorDriver.LINUX_SETUP_MS;
    return Date.now() - since.getTime() >= takes / speed() ? "complete" : "pending";
  }

  async setGuestAddresses(
    _ref: string,
    _instanceId: string,
    _os: VpsGuestOs,
    _extra: string[],
  ): Promise<GuestNetworkResult> {
    await delay(800 / speed());
    return { state: "applied" };
  }

  async forgetCloudInitPassword(): Promise<void> {
    // No hypervisor configuration holds a password here.
  }
}
