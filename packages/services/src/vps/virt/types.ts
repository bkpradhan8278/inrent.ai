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
import type { VpsGuestOs, VpsPlanLimits } from "@inrent/core";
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
  /**
   * Whether the hypervisor enforces per-VM firewalls at all (Proxmox: the datacenter firewall).
   * When false, customer firewall rules and IP/MAC anti-spoofing are stored but not enforced.
   * Undefined when the driver cannot tell.
   */
  firewallEnforced?: boolean;
  /**
   * The storage backups are written to, as the hypervisor describes it (Proxmox: its storage
   * type and whether it is shared). Undefined when the driver cannot tell.
   */
  backupStorage?: { type: string; shared: boolean };
  /**
   * The VM disk storage as the hypervisor describes it (Proxmox: its type, whether it is active
   * and which content it holds). Undefined when the driver cannot tell.
   */
  vmStorage?: { type: string; active: boolean; content: string[] };
}

export interface NodeUsage {
  cpuPct: number;
  ramUsedMb: number;
  /** Used GB of the VM disk storage. */
  diskUsedGb: number;
  /** Size of the VM disk storage in GB; undefined when the driver cannot tell. */
  diskTotalGb?: number;
  /** Used/total GB of the backup storage; null or undefined when it could not be read. */
  backup?: { usedGb: number; totalGb: number } | null;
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
  /**
   * The guest OS. "windows": the template runs Cloudbase-Init (citype configdrive2), the user is
   * Administrator, SSH keys do not apply and the hypervisor stores the password in plain text
   * until forgetCloudInitPassword. Omitted means "linux".
   */
  os?: VpsGuestOs;
  /** The login the password is for: "root" on Linux, "Administrator" on Windows. Default "root". */
  user?: string;
  rootPassword: string;
  /**
   * The plan's disk and network limits. Null fields mean unlimited (the network falls back to the
   * node's own rate, if it has one). Omitted: the VM's limits are left as they are.
   */
  limits?: VmLimits;
  /**
   * A blank server: no template and no cloud-init. createBlankVm makes an empty disk of `diskGb`
   * and puts this ISO (a volume from downloadIso) in the cdrom drive, booting the disk first so the
   * VM falls through to the installer while the disk is empty and boots the installed system once
   * there is one. The customer sets the password and the network in the installer.
   *
   * `driversVolid`: the VirtIO drivers ISO (virtio-win), put in a second cdrom drive. Required for
   * a Windows ISO (`windows`): Windows' installer has no driver for the virtio-scsi disk or the
   * virtio network card, and loads them from that drive ("Load driver").
   */
  blank?: { isoVolid: string; windows?: boolean; driversVolid?: string };
}

/** An ISO to download onto a node's ISO storage (Proxmox: storage "local", content iso). */
export interface IsoDownload {
  url: string;
  /** File name on the storage; [A-Za-z0-9._-] ending in .iso (isoFileName in @inrent/core). */
  fileName: string;
  /** Lower-case hex digest the hypervisor verifies before keeping the file. */
  checksum?: string;
  checksumAlgorithm?: "sha256" | "sha512";
  /** Refuse (and remove) a file larger than this many bytes. */
  maxBytes?: number;
  /**
   * How large the file is expected to be (the size its server reported; the driver asks the
   * hypervisor when it is not given). Over maxBytes, the download is refused before it starts. The
   * free space on the ISO storage must hold the larger of it and maxBytes, plus the reserve.
   */
  expectedBytes?: number | null;
}

/** An ISO file on a node's ISO storage. */
export interface IsoFile {
  /** The hypervisor's volume id, e.g. "local:iso/inrent-lib-….iso". */
  volid: string;
  sizeBytes: number;
}

/**
 * What a VM's cdrom drive holds and what it boots first: `null` ejects the ISO and boots the disk.
 * "cdrom" boots the ISO before the disk (boot from ISO, rescue); "disk" boots the disk and falls
 * through to the ISO when the disk has no boot loader (a blank server). `driversVolid` puts the
 * VirtIO drivers ISO in the second cdrom drive (a Windows ISO); without it, and on `null`, that
 * drive is emptied too.
 */
export type BootMedia = { isoVolid: string; first: "cdrom" | "disk"; driversVolid?: string } | null;

/** Per-VM disk and network limits, from the server's plan. */
export type VmLimits = VpsPlanLimits;

export interface VmSize {
  vcpu: number;
  ramMb: number;
  diskGb: number;
}

/** What a guest says about its first-boot setup (see VirtDriver.guestSetupState). */
export type GuestSetupState = "pending" | "complete" | "errors" | "no_agent" | "unobservable";

export interface VmUsage {
  state: "running" | "stopped" | "unknown";
  cpuPct: number;
  /**
   * Memory in use, 0–100. Proxmox: the guest's own figure from its balloon driver when the VM has
   * the device (every VM built or resized since it was added), else the host's view, capped.
   */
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

/** INRENT's network policy for one server, on top of the customer's firewall rules. */
export interface NetworkPolicy {
  /** Allow outbound TCP port 25. Off (blocked) unless staff opened it for the organization. */
  allowOutboundSmtp: boolean;
  /**
   * Abuse quarantine (staff, or automatic on a scan or flood): every new outbound connection is
   * dropped. Replies and inbound keep working, so the customer can still log in and fix it.
   */
  quarantined?: boolean;
}

/** The policy a server gets when nothing says otherwise: port 25 blocked. */
export const DEFAULT_NETWORK_POLICY: NetworkPolicy = { allowOutboundSmtp: false };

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
      /**
       * Whether the VM is still running the same process this session attached to. Proxmox's
       * termproxy keeps the websocket open when the VM's QEMU process ends (a restart or shutdown
       * from the hypervisor), so the terminal would freeze; the gateway asks this now and then
       * and ends the session when it answers false. Throws when the hypervisor cannot be asked.
       */
      sameVm?: () => Promise<boolean>;
    }
  | { kind: "simulated"; hostname: string };

/**
 * Everything the console gateway needs to open a VM's graphical (VNC) console. Server-side only:
 * it holds the hypervisor credential and the VNC password, and must never be sent to a browser.
 * The gateway answers the VNC password challenge itself, so the browser never sees the password.
 */
export type VncConsole =
  | {
      kind: "proxmox-vnc";
      /** wss:// URL of Proxmox's vncwebsocket for this display session. */
      url: string;
      headers: Record<string, string>;
      /** SHA-256 certificate fingerprint to pin (uppercase hex, no colons), if configured. */
      tlsFingerprint?: string;
      /** One-time VNC password (8 printable characters) generated by Proxmox for this session. */
      password: string;
    }
  | { kind: "simulated" };

export interface VirtDriver {
  readonly kind: VpsDriver;
  /** True when no real machine is affected by this driver's calls. */
  readonly simulated: boolean;

  /** Reads the server's real hardware. Used when a node is registered and on demand. */
  discover(): Promise<NodeInfo>;
  usage(): Promise<NodeUsage>;

  /*
   * Building a VM is split into steps so the job handler can record the VM's ref the moment it
   * exists (cloneVm), before anything else can fail. A retried job then finishes that VM instead of
   * creating a second one with the same IP address:
   *
   *   findVm (retries only) → cloneVm → record ref → configureVm → applyFirewall → startVm
   */

  /**
   * Finds a VM an earlier attempt created for this server but did not record (the worker died
   * between the clone and the database write). Returns its ref, or null.
   */
  findVm(instanceId: string, hostname: string): Promise<string | null>;
  /** Creates a stopped VM from the image template, tagged with the instance id. */
  cloneVm(spec: VmSpec): Promise<{ ref: string }>;
  /**
   * Creates a stopped, tagged VM for a blank server (spec.blank): an empty disk of the plan's size,
   * the plan's CPU, memory and limits, the network card (no cloud-init drive) and the ISO in the
   * cdrom drive. Used instead of cloneVm + configureVm.
   */
  createBlankVm(spec: VmSpec): Promise<{ ref: string }>;
  /**
   * Applies size, cloud-init (user, password, keys, network) and grows the disk. Safe to repeat on
   * a stopped VM: the network card keeps its MAC address, so the guest's network configuration
   * (pinned to that MAC by cloud-init) still matches. Callers skip it while the VM runs.
   */
  configureVm(ref: string, spec: VmSpec): Promise<void>;
  /** True when the VM is running. */
  vmRunning(ref: string): Promise<boolean>;
  /** Starts the VM. Does nothing when it is already running. */
  startVm(ref: string): Promise<void>;
  /** Graceful shutdown; `force` cuts power. Does nothing when the VM is stopped or gone. */
  stopVm(ref: string, force?: boolean): Promise<void>;
  rebootVm(ref: string): Promise<void>;
  /**
   * Removes the VM and its disks. Does nothing when it no longer exists, or when the ref now
   * belongs to a VM that is not this server's (hypervisors reuse freed VM ids).
   */
  deleteVm(ref: string, instanceId: string): Promise<void>;
  /**
   * Changes CPU, memory and disk, and the plan's disk and network limits when `limits` is given.
   * Disks only grow. CPU and memory apply at the next restart. Proxmox: the balloon device's
   * minimum follows memory (no ballooning; it is there for usage figures). Returns the size the VM
   * has afterwards (a disk that was larger before stays larger).
   */
  resizeVm(ref: string, size: VmSize, limits?: VmLimits): Promise<VmSize>;
  vmUsage(ref: string, size: VmSize): Promise<VmUsage>;
  /**
   * Usage of many VMs on this node in one pass (Proxmox: one /nodes/{node}/qemu listing instead
   * of calls per VM). Keyed by ref. A VM may be missing from the result when there is nothing
   * trustworthy to report yet (its first sample, or its counters just reset): skip it this pass.
   */
  vmUsageAll(vms: Array<{ ref: string; size: VmSize }>): Promise<Map<string, VmUsage>>;
  /**
   * Network bytes of every running VM on this node since it last started, keyed by ref (one call).
   * A stopped VM is missing.
   */
  vmTraffic(): Promise<Map<string, { inBytes: bigint; outBytes: bigint }>>;
  /**
   * Sets a VM's network speed in Mbit/s, live, without touching anything else; null = the node's
   * own rate, if it has one. Writes nothing when the VM already has it. Refuses (not retryable)
   * when the VM is not `instanceId`'s.
   */
  setNetRate(ref: string, instanceId: string, mbps: number | null): Promise<void>;

  createSnapshot(ref: string, name: string): Promise<{ ref: string; sizeGb: number }>;
  /**
   * Rolls the VM back to a snapshot (its disk and its configuration, boot media included). The VM
   * is started afterwards unless `start` is false: then the caller fixes the configuration up and
   * starts it with startVm.
   */
  restoreSnapshot(ref: string, snapshotRef: string, opts?: { start?: boolean }): Promise<void>;
  deleteSnapshot(ref: string, snapshotRef: string): Promise<void>;
  createBackup(ref: string): Promise<{ ref: string; sizeGb: number }>;
  /**
   * For a retried backup: waits for a backup of this VM that is still running on the hypervisor
   * (an earlier attempt's), then returns the newest archive made at or after `since`, or null when
   * there is none and a new backup must be taken.
   */
  findBackup(ref: string, since: Date): Promise<{ ref: string; sizeGb: number } | null>;
  deleteBackup(ref: string, backupRef: string): Promise<void>;
  /**
   * Replaces the VM's disks and configuration with a backup archive. Leaves it stopped: the caller
   * re-applies the firewall (the archive may carry an older one) and then starts it.
   */
  restoreBackup(ref: string, backupRef: string): Promise<void>;

  /**
   * Pushes the server's network policy:
   * - Anti-spoofing, always on whatever the customer chooses: the VM may only send from its own
   *   MAC and from `addresses` (its assigned public IPs), so it cannot take over another
   *   customer's address on the shared bridge.
   * - The customer's inbound allow-list. `enabled = false` means "accept all inbound", not
   *   "firewall off": the hypervisor firewall stays on so anti-spoofing keeps working.
   * - INRENT's own outbound policy, above the customer's rules and also enforced when they turn
   *   their rules off: outbound TCP port 25 (SMTP) is dropped unless `policy.allowOutboundSmtp`
   *   (staff open it per organization on request). Omitted means DEFAULT_NETWORK_POLICY.
   * Repeating a push with the same inputs leaves the same rules. Refuses (not retryable) when the
   * VM is not `instanceId`'s, or when `addresses` is empty: an empty anti-spoofing set cuts the VM
   * off the network.
   */
  applyFirewall(
    ref: string,
    enabled: boolean,
    rules: FirewallRule[],
    addresses: string[],
    instanceId: string,
    policy?: NetworkPolicy,
  ): Promise<void>;
  /**
   * ISOs. Library and customer ISOs live on each node's ISO storage under INRENT's own file names.
   *
   * isoUrlSize asks the hypervisor how large the file at `url` is (Proxmox: query-url-metadata),
   * or null when the server does not say. downloadIso has the hypervisor download the file and
   * verify its checksum; it is safe to repeat: a file already on the storage is kept (it was
   * verified when it was downloaded), and a download an earlier attempt started that is still
   * running is waited for. deleteIso removes the file and does nothing when it is gone.
   */
  isoUrlSize(url: string): Promise<number | null>;
  /**
   * Free and total bytes on the node's ISO storage, or null when the hypervisor does not say.
   * downloadIso refuses (not retryable) a download that would leave less than the reserve
   * (isoStorageProblem in @inrent/core) free.
   */
  isoStorageFree(): Promise<{ avail: number; total: number } | null>;
  downloadIso(iso: IsoDownload): Promise<IsoFile>;
  deleteIso(volid: string): Promise<void>;
  /**
   * Puts an ISO in the VM's cdrom drive (or ejects it) and sets what boots first. Configuration
   * only: callers stop the VM first and start it after, so the new boot order applies. Refuses (not
   * retryable) a VM that is not `instanceId`'s. Safe to repeat.
   */
  setBootMedia(ref: string, instanceId: string, media: BootMedia): Promise<void>;
  /** Opens a graphical-console (VNC) session on the VM's display. */
  vncConsole(ref: string): Promise<VncConsole>;
  /** Opens a serial-console session (VMs need `serial0: socket`, which INRENT templates have). */
  serialConsole(ref: string, hostname: string): Promise<SerialConsole>;
  /**
   * Sets a user's password inside the running guest, without reinstalling. Needs the QEMU guest
   * agent in the image; without it this fails with a non-retryable DriverError.
   */
  setPassword(ref: string, user: string, password: string): Promise<void>;
  /**
   * Whether the guest's first-boot setup has finished. `since` is when the setup started (the
   * simulator uses it to pretend).
   * - Windows: "complete" once the guest agent answers and Cloudbase-Init wrote INRENT's marker
   *   (C:\ProgramData\INRENT\setup-complete.txt, from the template's
   *   LocalScripts\90-inrent-ready.ps1); "pending" before that or while the agent does not answer.
   * - Linux (the default): cloud-init writes /run/cloud-init/result.json when its last stage is
   *   done (in /run, so only this boot's run counts), read through the guest agent: "complete", or
   *   "errors" when cloud-init reported errors; "pending" while the agent answers but the file is
   *   not there yet; "no_agent" while the agent does not answer; "unobservable" when the VM has no
   *   agent or the agent refuses to read files (RHEL's default allow-list).
   * Throws a DriverError when the hypervisor itself cannot be reached.
   */
  guestSetupState(ref: string, since: Date, os?: VpsGuestOs): Promise<GuestSetupState>;
  /**
   * Makes the running guest hold exactly `extra` as its extra public IPv4 addresses (/32, never the
   * default source), through the guest agent (guestNetwork.ts). The primary address and anything
   * the customer set up are left alone; nothing is restarted. Safe to repeat. Not through
   * cloud-init: a change there makes the next start a first boot (new passwords, new host keys).
   * Refuses (not retryable) a VM that is not `instanceId`'s. Throws when the hypervisor itself
   * cannot be reached; what the guest answered is the result.
   */
  setGuestAddresses(ref: string, instanceId: string, os: VpsGuestOs, extra: string[]): Promise<GuestNetworkResult>;
  /**
   * Removes the cloud-init password from the hypervisor's VM configuration once the guest has
   * applied it. Proxmox keeps a Windows cloud-init password in plain text (Cloudbase-Init cannot
   * use a hash); the next start writes a cloud-init drive without it. Cloudbase-Init is first told,
   * inside the guest, not to run its first-boot setup again; throws, and keeps the password, while
   * the guest does not confirm that. Doing nothing is fine for a VM that no longer exists.
   */
  forgetCloudInitPassword(ref: string): Promise<void>;
}

/**
 * How setting up the extra addresses inside a guest ended: "no_agent" while the guest agent does not
 * answer (still booting, or not running), "unsupported" when it can never do it (no agent device,
 * or an agent that refuses to run commands), "failed" when the guest reported a problem.
 */
export type GuestNetworkResult =
  | { state: "applied" | "no_agent" | "unsupported" }
  | { state: "failed"; detail: string };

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
