/**
 * The virtualisation abstraction.
 *
 * The control plane never talks to a hypervisor directly. It asks a VirtDriver, and each physical
 * server (a VpsNode row) names the driver that controls it:
 *
 *   PROXMOX    Calls the Proxmox VE REST API (KVM/QEMU guests cloned from cloud-init templates).
 *              Verified against a protocol-level fake in test/unit/vpsProxmox.test.ts; run it
 *              against real hardware before selling servers (docs/cloud-vps.md).
 *   SIMULATOR  Not real. Accepts every call, changes no machine and returns synthetic metrics, so
 *              order → provision → manage → bill can be built and tested without hardware.
 *              Everything it touches is flagged as simulated in the API and the UI.
 *
 * Another hypervisor (libvirt, OpenStack) means implementing this interface.
 */
import type { VpsDriver } from "@inrent/db";

export interface NodeRecord {
  id: string;
  name: string;
  driver: VpsDriver;
  apiUrl: string;
  /** Decrypted API token, or null when none is stored. Only ever held in memory. */
  token: string | null;
  driverConfig: Record<string, unknown>;
  cpuCores: number;
  cpuThreads: number;
  ramMb: number;
  diskGb: number;
}

export interface NodeInfo {
  cpuModel: string;
  cpuCores: number;
  cpuThreads: number;
  ramMb: number;
  diskGb: number;
  version: string;
}

export interface NodeUsage {
  cpuPct: number;
  ramUsedMb: number;
  diskUsedGb: number;
  load1: number;
}

export interface VmSpec {
  instanceId: string;
  hostname: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  dedicated: boolean;
  /** Driver-specific image handle. Proxmox: the template VMID. */
  templateRef: string;
  ip: { address: string; prefixLen: number; gateway: string | null } | null;
  sshKeys: string[];
  rootPassword: string;
}

export interface VmSize {
  vcpu: number;
  ramMb: number;
  diskGb: number;
}

export interface VmUsage {
  state: "running" | "stopped" | "unknown";
  cpuPct: number;
  ramPct: number;
  diskPct: number;
  netInKbps: number;
  netOutKbps: number;
}

export interface FirewallRule {
  direction: "in" | "out";
  action: "accept" | "drop";
  protocol: "tcp" | "udp" | "icmp" | "any";
  portRange: string;
  sourceCidr: string;
  note: string;
}

export type ConsoleAccess =
  | { kind: "vnc"; host: string; port: number; ticket: string; path: string }
  | { kind: "simulated"; lines: string[] }
  | { kind: "unavailable"; reason: string };

/**
 * Everything the console gateway needs to open a VM's serial console. Server-side only: it holds
 * the hypervisor credential and must never be sent to a browser.
 */
export type SerialConsole =
  | {
      kind: "proxmox-termproxy";
      /** wss:// URL of Proxmox's vncwebsocket for this console session. */
      url: string;
      headers: Record<string, string>;
      /** SHA-256 certificate fingerprint to pin (uppercase hex, no colons), if configured. */
      tlsFingerprint?: string;
      /** First message Proxmox expects on the socket: "<user>:<ticket>
". */
      authLine: string;
    }
  | { kind: "simulated"; hostname: string };

export interface VirtDriver {
  readonly kind: VpsDriver;
  /** True when no real machine is affected by this driver's calls. */
  readonly simulated: boolean;

  /** Reads the server's real hardware. Used when a node is registered and on demand. */
  discover(): Promise<NodeInfo>;
  usage(): Promise<NodeUsage>;

  createVm(spec: VmSpec): Promise<{ ref: string }>;
  startVm(ref: string): Promise<void>;
  /** Graceful shutdown; `force` cuts power. */
  stopVm(ref: string, force?: boolean): Promise<void>;
  rebootVm(ref: string): Promise<void>;
  deleteVm(ref: string): Promise<void>;
  /** Destroys the disk and builds the VM again from a template. Returns the (possibly new) ref. */
  reinstallVm(ref: string, spec: VmSpec): Promise<{ ref: string }>;
  /** Changes CPU, memory and disk. Disks only grow. CPU and memory apply at the next restart. */
  resizeVm(ref: string, size: VmSize): Promise<void>;
  vmUsage(ref: string, size: VmSize): Promise<VmUsage>;

  createSnapshot(ref: string, name: string): Promise<{ ref: string; sizeGb: number }>;
  restoreSnapshot(ref: string, snapshotRef: string): Promise<void>;
  deleteSnapshot(ref: string, snapshotRef: string): Promise<void>;
  createBackup(ref: string): Promise<{ ref: string; sizeGb: number }>;
  deleteBackup(ref: string, backupRef: string): Promise<void>;
  /** Replaces the VM's disks and configuration with a backup archive, then starts it. */
  restoreBackup(ref: string, backupRef: string): Promise<void>;

  applyFirewall(ref: string, enabled: boolean, rules: FirewallRule[]): Promise<void>;
  console(ref: string): Promise<ConsoleAccess>;
  /** Opens a serial-console session (VMs need `serial0: socket`, which INRENT templates have). */
  serialConsole(ref: string, hostname: string): Promise<SerialConsole>;
}

export class DriverError extends Error {
  constructor(
    message: string,
    /** True when retrying later could succeed (network blip, hypervisor busy). */
    readonly retryable = true,
  ) {
    super(message);
    this.name = "DriverError";
  }
}

export const round1 = (n: number) => Math.round(n * 10) / 10;
