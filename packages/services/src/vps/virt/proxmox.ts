import http from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import { isoStorageProblem, type VpsGuestOs } from "@inrent/core";
import {
  DEFAULT_NETWORK_POLICY,
  DriverError,
  round1 as round,
  type BootMedia,
  type FirewallRule,
  type GuestNetworkResult,
  type GuestSetupState,
  type IsoDownload,
  type IsoFile,
  type NetworkPolicy,
  type NodeInfo,
  type NodeRecord,
  type NodeUsage,
  type SerialConsole,
  type VirtDriver,
  type VmLimits,
  type VmSize,
  type VmSpec,
  type VmUsage,
  type VncConsole,
} from "./types";
import { guestCommand, windowsSetupDoneCommand } from "./guestNetwork";

/**
 * Connections to pinned Proxmox APIs. TLS session resumption is OFF: on a resumed session Node
 * does not expose the peer certificate (getPeerCertificate() returns {}), so the fingerprint
 * check below could not run. Every new connection therefore does a full, verifiable handshake;
 * kept-alive sockets were verified when they were opened.
 */
const PINNED_AGENT = new https.Agent({ keepAlive: true, maxCachedSessions: 0 });

type GuestFs = { mountpoint: string; "used-bytes"?: number; "total-bytes"?: number };

/** Used share of the system disk from the guest agent: "/" on Linux, "C:\" on Windows. */
export function systemDiskPct(fs: GuestFs[] | undefined): number {
  const list = fs ?? [];
  const root =
    list.find((f) => f.mountpoint === "/") ??
    list.find((f) => /^c:\\?$/i.test(f.mountpoint)) ??
    list.find((f) => /^[a-z]:\\?$/i.test(f.mountpoint));
  return root?.["total-bytes"] ? ((root["used-bytes"] ?? 0) / root["total-bytes"]) * 100 : 0;
}

/**
 * Memory in use as a share of the plan. Without the balloon device Proxmox reports the QEMU
 * process's host memory, which includes QEMU's own overhead and, once a guest has touched all of
 * its RAM (Windows does at boot), can exceed the VM's size: cap it at 100.
 */
export function memPct(mem: number, maxmem: number): number {
  return maxmem > 0 ? Math.min(100, (mem / maxmem) * 100) : 0;
}

/** What the guest's balloon driver last reported, as Proxmox passes it on (bytes). */
type BalloonInfo = { total_mem?: number; free_mem?: number };

/**
 * Memory in use as the guest sees it. INRENT gives every VM the balloon device without
 * ballooning (balloon = memory), so the guest's driver reports its own total and free memory and
 * Proxmox passes them on as `ballooninfo` (in status/current, and in the node listing with
 * full=1). Windows' figure then matches Task Manager; on Linux the page cache counts as used (the
 * driver reports MemFree, not MemAvailable), as on Proxmox's own graphs. A VM without the device
 * (built before it, until its next stop/start) or whose driver has not reported yet has no such
 * figures: fall back to the host's view, capped (memPct).
 */
export function guestMemPct(v: { mem?: number; maxmem?: number; ballooninfo?: BalloonInfo }): number {
  const total = Number(v.ballooninfo?.total_mem ?? 0);
  const free = v.ballooninfo?.free_mem;
  if (total > 0 && typeof free === "number")
    return Math.min(100, Math.max(0, ((total - free) / total) * 100));
  return memPct(Number(v.mem ?? 0), Number(v.maxmem ?? 0));
}

/**
 * Proxmox VE driver (KVM/QEMU guests, cloud-init templates).
 *
 * Node configuration (`VpsNode.driverConfig`):
 *   pveNode          Proxmox node name, e.g. "pve1"                         (required)
 *   storage          Storage for VM disks, e.g. "local-zfs"                 (required)
 *   bridge           Network bridge, default "vmbr0"
 *   backupStorage    Storage for vzdump backups, default = storage
 *   isoStorage       Storage for ISOs (content "iso"), default "local"
 *   tlsFingerprint   SHA-256 fingerprint of the API certificate. Proxmox ships a self-signed
 *                    certificate; pin it here instead of disabling verification.
 *   nameservers      Space-separated resolvers for guests, default "1.1.1.1 8.8.8.8"
 *   rateMbps         Per-VM network rate limit in megabits per second (optional; a plan's own
 *                    netRateMbps takes precedence)
 *
 * Credentials (`VpsNode.credentialsEnc`, AES-256-GCM, opened by the caller): an API token
 * in the form user@realm!tokenid=uuid
 * Use a dedicated token with the PVEVMAdmin, PVEDatastoreUser and PVESDNUser roles — not root.
 * ISOs (download-url, query-url-metadata, deleting an ISO) also need Datastore.AllocateTemplate and
 * Sys.AccessNetwork (Proxmox VE 8.1+; the alternative, Sys.Modify on /, is far broader). See
 * docs/cloud-vps.md for the exact pveum commands.
 */
interface PveConfig {
  pveNode: string;
  storage: string;
  bridge: string;
  backupStorage: string;
  isoStorage: string;
  tlsFingerprint?: string;
  nameservers: string;
  rateMbps?: number;
}

/** An array is sent as the same key repeated, which is how Proxmox takes list parameters. */
type Form = Record<string, string | number | boolean | string[] | undefined>;

export class ProxmoxDriver implements VirtDriver {
  readonly kind = "PROXMOX" as const;
  readonly simulated = false;
  private cfg: PveConfig;
  private token: string;
  private base: URL;

  constructor(node: NodeRecord) {
    const c = node.driverConfig as Partial<PveConfig>;
    if (!node.apiUrl) throw new DriverError(`Node ${node.name}: API URL is not set.`, false);
    if (!c.pveNode || !c.storage)
      throw new DriverError(`Node ${node.name}: pveNode and storage must be configured.`, false);
    if (!node.token) throw new DriverError(`Node ${node.name}: no API token stored.`, false);
    this.cfg = {
      pveNode: c.pveNode,
      storage: c.storage,
      bridge: c.bridge || "vmbr0",
      backupStorage: c.backupStorage || c.storage,
      isoStorage: c.isoStorage || "local",
      tlsFingerprint: c.tlsFingerprint?.replace(/[^0-9a-f]/gi, "").toUpperCase() || undefined,
      nameservers: c.nameservers || "1.1.1.1 8.8.8.8",
      rateMbps: c.rateMbps,
    };
    this.token = node.token;
    this.base = new URL(node.apiUrl.replace(/\/+$/, ""));
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────────

  private request<T>(method: string, path: string, form?: Form): Promise<T> {
    const body = form
      ? Object.entries(form)
          .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((one) => [k, one] as const))
          .filter(([, v]) => v !== undefined)
          .map(
            ([k, v]) =>
              `${encodeURIComponent(k)}=${encodeURIComponent(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number))}`,
          )
          .join("&")
      : undefined;
    const isHttps = this.base.protocol === "https:";
    const pin = this.cfg.tlsFingerprint;

    return new Promise<T>((resolve, reject) => {
      const req = (isHttps ? https : http).request(
        {
          protocol: this.base.protocol,
          hostname: this.base.hostname,
          port: this.base.port || (isHttps ? 8006 : 80),
          path: `/api2/json${path}`,
          method,
          timeout: 30_000,
          headers: {
            authorization: `PVEAPIToken=${this.token}`,
            accept: "application/json",
            ...(body !== undefined
              ? {
                  "content-type": "application/x-www-form-urlencoded",
                  "content-length": Buffer.byteLength(body),
                }
              : {}),
          },
          // With a pinned fingerprint we verify the certificate ourselves, below.
          ...(isHttps && pin ? { rejectUnauthorized: false, agent: PINNED_AGENT } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              try {
                resolve((text ? JSON.parse(text).data : null) as T);
              } catch {
                reject(
                  new DriverError(`Proxmox returned a non-JSON response for ${method} ${path}.`),
                );
              }
              return;
            }
            let detail = res.statusMessage ?? "";
            try {
              const parsed = JSON.parse(text);
              detail = parsed.errors ? JSON.stringify(parsed.errors) : parsed.message || detail;
            } catch {
              /* keep status text */
            }
            // 4xx means the request itself is wrong; retrying will not help.
            reject(
              new DriverError(
                `Proxmox ${method} ${path} failed: ${status} ${detail}`.trim(),
                status >= 500 || status === 0,
              ),
            );
          });
        },
      );
      if (isHttps && pin) {
        req.on("socket", (socket) => {
          socket.on("secureConnect", () => {
            const actual = (socket as TLSSocket)
              .getPeerCertificate()
              .fingerprint256?.replace(/:/g, "")
              .toUpperCase();
            if (actual !== pin)
              req.destroy(
                new DriverError(
                  "Proxmox TLS certificate does not match the pinned fingerprint.",
                  false,
                ),
              );
          });
        });
      }
      req.on("timeout", () => req.destroy(new DriverError(`Proxmox ${method} ${path} timed out.`)));
      req.on("error", (err) =>
        reject(
          err instanceof DriverError
            ? err
            : new DriverError(`Cannot reach Proxmox at ${this.base.host}: ${err.message}`),
        ),
      );
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  private get n() {
    return `/nodes/${encodeURIComponent(this.cfg.pveNode)}`;
  }

  /** Proxmox runs long operations as tasks and returns a UPID. Wait for it to finish. */
  private async task(upid: string | null, what: string, timeoutMs = 600_000): Promise<void> {
    if (!upid || !String(upid).startsWith("UPID:")) return;
    const deadline = Date.now() + timeoutMs;
    const interval = Number(process.env.PVE_POLL_MS ?? 1500);
    while (Date.now() < deadline) {
      const s = await this.request<{ status: string; exitstatus?: string }>(
        "GET",
        `${this.n}/tasks/${encodeURIComponent(upid)}/status`,
      );
      if (s.status === "stopped") {
        if (s.exitstatus === "OK") return;
        throw new DriverError(
          `${what} failed on the hypervisor: ${s.exitstatus ?? "unknown error"}`,
        );
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new DriverError(`${what} did not finish within ${Math.round(timeoutMs / 1000)}s.`);
  }

  // ── Node ─────────────────────────────────────────────────────────────────────

  async discover(): Promise<NodeInfo> {
    const [status, version, storage, firewall, backups] = await Promise.all([
      this.request<{
        cpuinfo: { model: string; cpus: number; cores: number; sockets: number };
        memory: { total: number };
      }>("GET", `${this.n}/status`),
      this.request<{ version: string }>("GET", "/version"),
      // Fails when the storage does not exist on this node, which proves a new VM disk storage
      // before it is saved (updateVpsNode).
      this.request<{
        total: number;
        type?: string;
        active?: number | string;
        content?: string;
      }>("GET", `${this.n}/storage/${encodeURIComponent(this.cfg.storage)}/status`),
      // VM firewalls (customer rules and anti-spoofing) are only enforced when the datacenter
      // firewall is on. Needs Sys.Audit, which the INRENT role has; unknown if the read fails.
      this.request<{ enable?: number | string }>("GET", "/cluster/firewall/options").catch(
        () => null,
      ),
      // Where backups go (type, shared), to tell whether they sit on this host's own disks.
      // The node's storage status: needs Datastore.Audit, which the INRENT role has. (The cluster
      // storage config, GET /storage/{id}, needs Datastore.Allocate and fails with 403 for INRENT.)
      // Unknown if the read fails.
      this.request<{ type?: string; shared?: number | string }>(
        "GET",
        `${this.n}/storage/${encodeURIComponent(this.cfg.backupStorage)}/status`,
      ).catch(() => null),
    ]);
    return {
      cpuModel: status.cpuinfo.model,
      // Proxmox reports `cores` as the total physical cores across all sockets (verified on a 2× Xeon Gold 6138: cores 40, sockets 2, cpus 80).
      cpuCores: status.cpuinfo.cores,
      cpuThreads: status.cpuinfo.cpus,
      ramMb: Math.floor(status.memory.total / 1024 / 1024),
      diskGb: Math.floor(storage.total / 1024 ** 3),
      version: `Proxmox VE ${version.version}`,
      firewallEnforced: firewall ? Number(firewall.enable ?? 0) === 1 : undefined,
      backupStorage: backups?.type
        ? { type: backups.type, shared: Number(backups.shared ?? 0) === 1 }
        : undefined,
      vmStorage: storage.type
        ? {
            type: storage.type,
            // Proxmox omits `active` on some storage types; only an explicit 0 means inactive.
            active: storage.active === undefined || Number(storage.active) === 1,
            content: String(storage.content ?? "")
              .split(",")
              .map((c) => c.trim())
              .filter(Boolean),
          }
        : undefined,
    };
  }

  async usage(): Promise<NodeUsage> {
    const [status, storage, backups] = await Promise.all([
      this.request<{ cpu: number; memory: { used: number }; loadavg: string[] }>(
        "GET",
        `${this.n}/status`,
      ),
      this.request<{ used: number; total?: number }>(
        "GET",
        `${this.n}/storage/${encodeURIComponent(this.cfg.storage)}/status`,
      ),
      // The backup storage, for its fill level (storage levels and alerts). Unknown if the read
      // fails: a backup storage that cannot be read never stops the node's metrics.
      this.request<{ used?: number; total?: number }>(
        "GET",
        `${this.n}/storage/${encodeURIComponent(this.cfg.backupStorage)}/status`,
      ).catch(() => null),
    ]);
    const gb = (bytes: unknown) => Math.round(Number(bytes) / 1024 ** 3);
    const total = Number(storage.total);
    const backupUsed = Number(backups?.used);
    const backupTotal = Number(backups?.total);
    return {
      cpuPct: round(status.cpu * 100),
      ramUsedMb: Math.round(status.memory.used / 1024 / 1024),
      diskUsedGb: gb(storage.used),
      ...(Number.isFinite(total) && total > 0 ? { diskTotalGb: gb(total) } : {}),
      backup:
        Number.isFinite(backupUsed) && Number.isFinite(backupTotal) && backupTotal > 0
          ? { usedGb: gb(backupUsed), totalGb: gb(backupTotal) }
          : null,
      load1: Number(status.loadavg?.[0] ?? 0),
    };
  }

  // ── VM lifecycle ─────────────────────────────────────────────────────────────

  /** Clone, configure and start in one call. Tooling and tests only: job handlers use the steps. */
  async createVm(spec: VmSpec): Promise<{ ref: string }> {
    const { ref } = await this.cloneVm(spec);
    await this.configureVm(ref, spec);
    await this.startVm(ref);
    return { ref };
  }

  /** The marker written into the description of every VM INRENT creates. */
  private static tag(instanceId: string) {
    return `inrent:${instanceId}`;
  }

  /** Errors Proxmox gives for a VMID that does not exist (any more). */
  private static missing(err: unknown) {
    return err instanceof DriverError && / 404 | 500 .*does not exist/i.test(err.message);
  }

  /** The VM's configuration, or null when the VM does not exist. */
  private async vmConfig(ref: string): Promise<Record<string, string> | null> {
    return this.request<Record<string, string>>("GET", `${this.n}/qemu/${ref}/config`).catch(
      (err: unknown) => {
        if (ProxmoxDriver.missing(err)) return null;
        throw err;
      },
    );
  }

  /**
   * Refuses to touch a VM that is not this server's. Proxmox hands out the lowest free VMID, so an
   * id freed by a delete is soon another customer's VM; a late retry must not reach it.
   */
  private async assertOwned(ref: string, instanceId: string): Promise<void> {
    const cfg = await this.vmConfig(ref);
    if (!cfg) throw new DriverError(`VM ${ref} no longer exists.`, false);
    if (!String(cfg.description ?? "").includes(ProxmoxDriver.tag(instanceId)))
      throw new DriverError(`VM ${ref} belongs to another server; nothing was changed.`, false);
  }

  async findVm(instanceId: string, hostname: string): Promise<string | null> {
    const vms = await this.request<{ vmid: number | string; name?: string; template?: number }[]>(
      "GET",
      `${this.n}/qemu`,
    );
    // The clone names the VM after the hostname; confirm the instance marker in its description.
    for (const vm of vms.filter((v) => !v.template && v.name === hostname)) {
      const cfg = await this.request<{ description?: string }>(
        "GET",
        `${this.n}/qemu/${vm.vmid}/config`,
      ).catch(() => null);
      if ((cfg?.description ?? "").includes(ProxmoxDriver.tag(instanceId))) return String(vm.vmid);
    }
    return null;
  }

  async cloneVm(spec: VmSpec): Promise<{ ref: string }> {
    const template = Number(spec.templateRef);
    if (!Number.isInteger(template) || template <= 0)
      throw new DriverError(
        `No Proxmox template is mapped for this image on this node (got "${spec.templateRef}").`,
        false,
      );
    // /cluster/nextid does not reserve the id: another clone (another worker, or someone in the
    // Proxmox UI) can take it first. That shows as "already exists"; ask for a new id and go again.
    for (let attempt = 1; ; attempt++) {
      const vmid = Number(await this.request<string | number>("GET", "/cluster/nextid"));
      try {
        await this.task(
          await this.request<string>("POST", `${this.n}/qemu/${template}/clone`, {
            newid: vmid,
            name: spec.hostname,
            full: 1,
            storage: this.cfg.storage,
            description: ProxmoxDriver.tag(spec.instanceId),
          }),
          "Cloning the image",
          // A full clone copies the whole disk; large templates on busy storage take a while.
          1_800_000,
        );
        return { ref: String(vmid) };
      } catch (e) {
        if (attempt < 5 && e instanceof DriverError && /already exists/i.test(e.message)) continue;
        throw e;
      }
    }
  }

  /**
   * The cdrom drive INRENT puts ISOs in. Every INRENT template keeps cloud-init on ide2 and leaves
   * ide0 free (the Windows builder removes its install media from ide0, ide1 and ide3).
   */
  static readonly ISO_DRIVE = "ide0";

  /**
   * The second cdrom drive: the VirtIO drivers ISO (virtio-win) beside a Windows ISO, where the
   * Windows installer loads the virtio-scsi and network drivers from (the same drive INRENT's
   * Windows template builder uses for it). Free on every INRENT template and on blank servers.
   */
  static readonly DRIVERS_DRIVE = "ide1";

  /** Whether a drive line is a cdrom INRENT may change (never a cloud-init drive or a disk). */
  private static isInrentCdrom(line: string): boolean {
    return /(^|,)media=cdrom(,|$)/.test(line) && !/cloudinit/.test(line);
  }

  /**
   * The creation form of a blank server's VM (static so it can be tested): the same hardware as
   * INRENT's templates (host CPU, virtio-scsi-single, virtio NIC with the firewall flag, serial0
   * for the Text console, guest agent device), an empty disk of the plan's size with its limits,
   * and the ISO in the cdrom drive. The disk boots first: while it is empty the BIOS falls through
   * to the installer, and once an OS is installed the server boots it, whether or not the ISO was
   * ejected. No cloud-init drive: the customer sets the password and network in the installer.
   *
   * A Windows ISO also gets the VirtIO drivers ISO in the second cdrom drive (not in the boot
   * order): Windows' installer cannot see the virtio-scsi disk without it. Refused without one,
   * rather than creating a server whose installer finds no disk.
   */
  static blankForm(spec: VmSpec, vmid: number, storage: string, net0: string): Form {
    if (!spec.blank) throw new DriverError("Not a blank server.", false);
    if (spec.blank.windows && !spec.blank.driversVolid)
      throw new DriverError(
        "A Windows ISO needs the VirtIO drivers ISO (virtio-win) beside it: Windows' installer cannot see the server's disk without it. Mark one in Admin -> Cloud VPS -> Images.",
        false,
      );
    const drive = ProxmoxDriver.ISO_DRIVE;
    return {
      vmid,
      name: spec.hostname,
      description: ProxmoxDriver.tag(spec.instanceId),
      ostype: spec.blank.windows ? "win11" : "l26",
      cores: spec.vcpu,
      memory: spec.ramMb,
      // The balloon device without ballooning, as in configForm (real memory figures in the chart).
      balloon: spec.ramMb,
      cpu: "host",
      cpuunits: spec.dedicated ? 4096 : 1024,
      onboot: 1,
      scsihw: "virtio-scsi-single",
      scsi0: ProxmoxDriver.diskLine(`${storage}:${spec.diskGb},discard=on,ssd=1`, {
        diskReadIops: null,
        diskWriteIops: null,
        diskReadMBps: null,
        diskWriteMBps: null,
        netRateMbps: null,
        ...spec.limits,
      }),
      net0,
      [drive]: `${spec.blank.isoVolid},media=cdrom`,
      ...(spec.blank.driversVolid
        ? { [ProxmoxDriver.DRIVERS_DRIVE]: `${spec.blank.driversVolid},media=cdrom` }
        : {}),
      boot: `order=scsi0;${drive}`,
      serial0: "socket",
      agent: "enabled=1",
    };
  }

  /**
   * The configuration write that puts an ISO in the cdrom drive (or ejects it) and sets the boot
   * order (static so it can be tested). `current` is the drive's line now, if any; `drivers` the
   * second cdrom drive's (the VirtIO drivers ISO). The drivers drive is filled when `media` names a
   * drivers ISO and emptied otherwise (eject, or an ISO that needs none); a drive there that is not
   * a cdrom INRENT may change is refused when it must be filled and otherwise left alone.
   */
  static bootMediaForm(current: string | undefined, media: BootMedia, drivers?: string): Form {
    const drive = ProxmoxDriver.ISO_DRIVE;
    const second = ProxmoxDriver.DRIVERS_DRIVE;
    const refuse = (d: string, line: string) =>
      new DriverError(
        `The VM's ${d} is not a cdrom drive INRENT can use (${line.split(",")[0]}); nothing was changed.`,
        false,
      );
    if (current && !ProxmoxDriver.isInrentCdrom(current)) throw refuse(drive, current);
    if (media?.driversVolid && drivers && !ProxmoxDriver.isInrentCdrom(drivers)) throw refuse(second, drivers);
    const remove = [
      ...(!media && current ? [drive] : []),
      ...(!media?.driversVolid && drivers && ProxmoxDriver.isInrentCdrom(drivers) ? [second] : []),
    ];
    if (!media) return { ...(remove.length ? { delete: remove.join(",") } : {}), boot: "order=scsi0" };
    return {
      [drive]: `${media.isoVolid},media=cdrom`,
      ...(media.driversVolid ? { [second]: `${media.driversVolid},media=cdrom` } : {}),
      ...(remove.length ? { delete: remove.join(",") } : {}),
      boot: media.first === "cdrom" ? `order=${drive};scsi0` : `order=scsi0;${drive}`,
    };
  }

  /**
   * The net0 line INRENT wants: virtio on the node's bridge with the firewall on, rate-limited to
   * the plan's rate (or the node's, when the plan has none).
   *
   * Keeps the NIC's MAC address. A net0 without one makes Proxmox generate a new MAC on every
   * write, and cloud-init pinned the guest's network configuration to the old one: a repeated
   * configure (or a resize) would leave the server without network.
   */
  private netLine(currentNet0: string | undefined, limits?: VmLimits): string {
    const mac =
      /(?:virtio|e1000|e1000e|vmxnet3|rtl8139)=([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/.exec(
        currentNet0 ?? "",
      )?.[1];
    const mbps = limits?.netRateMbps ?? this.cfg.rateMbps;
    return [
      mac ? `virtio=${mac}` : "virtio",
      `bridge=${this.cfg.bridge}`,
      "firewall=1",
      // Proxmox's rate is in megabytes per second.
      mbps ? `rate=${round(mbps / 8)}` : "",
    ]
      .filter(Boolean)
      .join(",");
  }

  /** Disk throttle options INRENT manages on scsi0; every other option on the line is kept. */
  private static readonly DISK_LIMIT_KEYS = ["iops_rd", "iops_wr", "mbps_rd", "mbps_wr"];

  /**
   * The scsi0 line with the plan's disk limits: same volume and options, throttles replaced
   * (removed where the plan has no limit). Proxmox applies throttles without touching the data.
   */
  static diskLine(current: string, limits: VmLimits): string {
    const [volume, ...options] = current.split(",");
    const kept = options.filter(
      (o) => !ProxmoxDriver.DISK_LIMIT_KEYS.includes(o.split("=")[0] ?? ""),
    );
    const set: Array<[string, number | null]> = [
      ["iops_rd", limits.diskReadIops],
      ["iops_wr", limits.diskWriteIops],
      ["mbps_rd", limits.diskReadMBps],
      ["mbps_wr", limits.diskWriteMBps],
    ];
    return [volume, ...kept, ...set.filter(([, v]) => v).map(([k, v]) => `${k}=${v}`)].join(",");
  }

  /** The scsi0 form field for `limits`, or nothing when the line would not change. */
  private static diskLimitField(
    cfg: { scsi0?: string },
    limits: VmLimits | undefined,
  ): { scsi0?: string } {
    if (!limits || !cfg.scsi0) return {};
    const line = ProxmoxDriver.diskLine(cfg.scsi0, limits);
    return line === cfg.scsi0 ? {} : { scsi0: line };
  }

  /**
   * The configuration write for a server: size, network, disk limits and cloud-init. Static so
   * the exact form can be tested. Linux and Windows differ only in cloud-init:
   *   Linux    ciuser root, password (Proxmox hashes it), SSH keys, NoCloud
   *   Windows  ciuser Administrator, password in plain text (Cloudbase-Init cannot use a hash;
   *            removed again by forgetCloudInitPassword once applied), no SSH keys, citype
   *            configdrive2 (what Cloudbase-Init reads), ostype win11 (Proxmox's type for Windows
   *            11 / Server 2022 / 2025, which also turns on the Hyper-V enlightenments). No serial
   *            port is needed: Windows uses the Screen console.
   * Network card (MAC kept), firewall flag, disk throttles and CPU weight are the same for both.
   */
  static configForm(
    current: { scsi0?: string },
    spec: VmSpec,
    net0: string,
    nameservers: string,
  ): Form {
    const windows = spec.os === "windows";
    return {
      cores: spec.vcpu,
      memory: spec.ramMb,
      // The balloon device without ballooning: its minimum is the whole memory, so nothing is
      // ever taken from the guest, but its driver reports the guest's real usage (guestMemPct).
      balloon: spec.ramMb,
      // Dedicated plans get the highest scheduler weight; the scheduler never overcommits their cores.
      cpuunits: spec.dedicated ? 4096 : 1024,
      onboot: 1,
      net0,
      // The plan's disk throttles; the volume and its other options stay as they are.
      ...ProxmoxDriver.diskLimitField(current, spec.limits),
      ...(windows ? { ostype: "win11", citype: "configdrive2" } : {}),
      ciuser: spec.user ?? (windows ? "Administrator" : "root"),
      cipassword: spec.rootPassword,
      // Proxmox requires the key list to be URL-encoded inside the form value (so it is encoded twice on the wire).
      // Windows: SSH keys do not apply (Administrator logs in with the password, over RDP).
      sshkeys:
        !windows && spec.sshKeys.length ? encodeURIComponent(spec.sshKeys.join("\n")) : undefined,
      ipconfig0: spec.ip
        ? `ip=${spec.ip.address}/${spec.ip.prefixLen}${spec.ip.gateway ? `,gw=${spec.ip.gateway}` : ""}`
        : "ip=dhcp",
      nameserver: nameservers,
      // No full package upgrade at first boot. Proxmox's cloud-init user-data otherwise carries
      // package_upgrade: true, so every new server spent minutes upgrading packages (kernel
      // included) before it was ready. So a template must already carry its updates and
      // automatic security updates: templates from infrastructure/proxmox/build-template.sh
      // do; any template built another way (e.g. 9001, or the old manual guest-agent-only
      // steps) should be rebuilt with that script. (Windows ignores it: Cloudbase-Init does not
      // read this part of the user data, and Windows templates carry their updates.)
      ciupgrade: 0,
    };
  }

  async createBlankVm(spec: VmSpec): Promise<{ ref: string }> {
    if (!spec.blank) throw new DriverError("Not a blank server.", false);
    // As for a clone: /cluster/nextid does not reserve the id, so a race shows as "already exists".
    for (let attempt = 1; ; attempt++) {
      const vmid = Number(await this.request<string | number>("GET", "/cluster/nextid"));
      try {
        await this.task(
          await this.request<string>(
            "POST",
            `${this.n}/qemu`,
            ProxmoxDriver.blankForm(spec, vmid, this.cfg.storage, this.netLine(undefined, spec.limits)),
          ),
          "Creating the VM",
        );
        return { ref: String(vmid) };
      } catch (e) {
        if (attempt < 5 && e instanceof DriverError && /already exists/i.test(e.message)) continue;
        throw e;
      }
    }
  }

  async configureVm(ref: string, spec: VmSpec): Promise<void> {
    const vm = `${this.n}/qemu/${ref}`;
    const current = await this.request<Record<string, string>>("GET", `${vm}/config`);
    await this.task(
      await this.request<string | null>(
        "POST",
        `${vm}/config`,
        ProxmoxDriver.configForm(
          current,
          spec,
          this.netLine(current.net0, spec.limits),
          this.cfg.nameservers,
        ),
      ),
      "Configuring the VM",
    );
    // The config write above changes at most scsi0's throttles, never its size, so the size in the
    // configuration read first still holds.
    await this.growDisk(ref, spec.diskGb, current);
  }

  /** Size of scsi0 in GB, as its configuration line states it. */
  private static diskGbOf(cfg: { scsi0?: string }): number {
    const m = /size=(\d+(?:\.\d+)?)([KMGT])?/.exec(cfg.scsi0 ?? "");
    if (!m) return 0;
    const factor = { K: 1 / 1024 ** 2, M: 1 / 1024, G: 1, T: 1024 }[m[2] ?? "G"] ?? 1;
    return Math.floor(Number(m[1]) * factor);
  }

  /** Grows scsi0 to `diskGb`. Disks never shrink, so a smaller or equal size does nothing. */
  private async growDisk(ref: string, diskGb: number, cfg?: { scsi0?: string }): Promise<void> {
    const vm = `${this.n}/qemu/${ref}`;
    const current = ProxmoxDriver.diskGbOf(
      cfg ?? (await this.request<{ scsi0?: string }>("GET", `${vm}/config`)),
    );
    if (diskGb > current)
      await this.task(
        await this.request<string | null>("PUT", `${vm}/resize`, {
          disk: "scsi0",
          size: `${diskGb}G`,
        }),
        "Resizing the disk",
      );
  }

  async vmRunning(ref: string): Promise<boolean> {
    const state = await this.request<{ status: string }>(
      "GET",
      `${this.n}/qemu/${ref}/status/current`,
    );
    return state.status === "running";
  }

  async startVm(ref: string): Promise<void> {
    // Idempotent: a retried job may find the VM already running, and Proxmox fails a second start.
    // A lock a task that just finished (a rollback) still holds for a moment is waited out first.
    for (let attempt = 0; ; attempt++) {
      const state = await this.request<{ status: string; lock?: string }>(
        "GET",
        `${this.n}/qemu/${ref}/status/current`,
      );
      if (state.status === "running") return;
      if (!state.lock || attempt >= 9) break;
      await new Promise((r) => setTimeout(r, Number(process.env.PVE_POLL_MS ?? 1500)));
    }
    await this.task(
      await this.request<string>("POST", `${this.n}/qemu/${ref}/status/start`),
      "Start",
    );
  }

  async stopVm(ref: string, force = false): Promise<void> {
    // Idempotent: a suspension stops whatever VM a server has, which may already be off or gone.
    const state = await this.request<{ status: string }>(
      "GET",
      `${this.n}/qemu/${ref}/status/current`,
    ).catch((err: unknown) => {
      if (ProxmoxDriver.missing(err)) return null;
      throw err;
    });
    if (!state || state.status === "stopped") return;
    await this.powerOff(ref, force);
  }

  private async powerOff(ref: string, force: boolean): Promise<void> {
    await this.task(
      force
        ? await this.request<string>("POST", `${this.n}/qemu/${ref}/status/stop`)
        : await this.request<string>("POST", `${this.n}/qemu/${ref}/status/shutdown`, {
            timeout: 90,
            forceStop: 1,
          }),
      "Stop",
    );
  }

  async rebootVm(ref: string): Promise<void> {
    await this.task(
      await this.request<string>("POST", `${this.n}/qemu/${ref}/status/reboot`, { timeout: 90 }),
      "Reboot",
    );
  }

  async deleteVm(ref: string, instanceId: string): Promise<void> {
    // Already gone: deleting is idempotent.
    const cfg = await this.vmConfig(ref);
    if (!cfg) return;
    // A retried delete may find the VMID reused by the next clone (Proxmox hands out the lowest
    // free id), possibly another customer's server. Ours is gone; leave theirs alone.
    if (!String(cfg.description ?? "").includes(ProxmoxDriver.tag(instanceId))) {
      console.warn(
        `Proxmox VM ${ref} is not tagged for server ${instanceId}; treating that server's VM as already deleted.`,
      );
      return;
    }
    const state = await this.request<{ status: string }>(
      "GET",
      `${this.n}/qemu/${ref}/status/current`,
    ).catch((err: unknown) => {
      if (ProxmoxDriver.missing(err)) return null;
      throw err;
    });
    if (!state) return;
    if (state.status !== "stopped") await this.powerOff(ref, true);
    await this.task(
      await this.request<string>(
        "DELETE",
        `${this.n}/qemu/${ref}?purge=1&destroy-unreferenced-disks=1`,
      ),
      "Delete",
    );
  }

  async resizeVm(ref: string, spec: VmSize, limits?: VmLimits): Promise<VmSize> {
    const vm = `${this.n}/qemu/${ref}`;
    // The disk first: it is the step that usually fails (storage full or locked), and failing
    // there leaves CPU and memory as they were.
    await this.growDisk(ref, spec.diskGb);
    // The new plan's limits go in the same write as CPU and memory, read after the disk grew so
    // the scsi0 line carries its new size. net0 keeps its MAC address (netLine).
    const before = limits
      ? await this.request<{ scsi0?: string; net0?: string }>("GET", `${vm}/config`)
      : null;
    await this.task(
      await this.request<string | null>("POST", `${vm}/config`, {
        cores: spec.vcpu,
        memory: spec.ramMb,
        // Kept equal to memory (see configForm). A server built before the balloon device was
        // used gets it here too; the device itself appears at the VM's next stop and start.
        balloon: spec.ramMb,
        ...(before
          ? {
              ...(before.net0 && this.netLine(before.net0, limits) !== before.net0
                ? { net0: this.netLine(before.net0, limits) }
                : {}),
              ...ProxmoxDriver.diskLimitField(before, limits),
            }
          : {}),
      }),
      "Reconfiguring the VM",
    );
    const cfg = await this.request<{ cores?: string | number; memory?: string | number; scsi0?: string }>(
      "GET",
      `${vm}/config`,
    );
    return {
      vcpu: Number(cfg.cores ?? spec.vcpu),
      ramMb: Number(cfg.memory ?? spec.ramMb),
      diskGb: ProxmoxDriver.diskGbOf(cfg),
    };
  }

  async vmUsage(ref: string): Promise<VmUsage> {
    const cur = await this.request<{
      status: string;
      cpu: number;
      mem: number;
      maxmem: number;
      ballooninfo?: BalloonInfo;
      disk: number;
      maxdisk: number;
    }>("GET", `${this.n}/qemu/${ref}/status/current`);
    if (cur.status !== "running")
      return { state: "stopped", cpuPct: 0, ramPct: 0, diskPct: 0, netInKbps: 0, netOutKbps: 0 };
    // Network rates come from the RRD (bytes per second, averaged); status/current only has lifetime counters.
    const rrd = await this.request<{ netin?: number; netout?: number }[]>(
      "GET",
      `${this.n}/qemu/${ref}/rrddata?timeframe=hour&cf=AVERAGE`,
    ).catch(() => []);
    const last = [...rrd].reverse().find((p) => typeof p.netin === "number");
    // Real disk usage is only known through the QEMU guest agent; without it Proxmox reports 0.
    let diskPct = cur.maxdisk > 0 && cur.disk > 0 ? (cur.disk / cur.maxdisk) * 100 : 0;
    if (!diskPct) {
      const fs = await this.request<{ result?: GuestFs[] }>(
        "GET",
        `${this.n}/qemu/${ref}/agent/get-fsinfo`,
      ).catch(() => null);
      diskPct = systemDiskPct(fs?.result);
    }
    return {
      state: "running",
      cpuPct: round(Math.min(100, cur.cpu * 100)),
      ramPct: round(guestMemPct(cur)),
      diskPct: round(diskPct),
      netInKbps: round(((last?.netin ?? 0) * 8) / 1000),
      netOutKbps: round(((last?.netout ?? 0) * 8) / 1000),
    };
  }

  /**
   * Lifetime network byte counters of each VM at the previous bulk pass, keyed by node and VMID,
   * to turn them into rates. Kept per worker process: the first pass after a start reports no
   * rate for a VM (it is left out), and a VM restarted since (counters went down) is left out once.
   */
  private static readonly netSamples = new Map<string, { at: number; netin: number; netout: number }>();
  /** Guest disk usage from the QEMU agent, refreshed at most every DISK_REFRESH_MS per VM. */
  private static readonly diskSamples = new Map<string, { at: number; pct: number }>();
  static readonly DISK_REFRESH_MS = 10 * 60_000;
  /** Guest-agent disk reads per bulk pass, so a pass stays a handful of calls at any size. */
  static readonly DISK_READS_PER_PASS = 10;

  async vmUsageAll(vms: Array<{ ref: string; size: VmSize }>): Promise<Map<string, VmUsage>> {
    const out = new Map<string, VmUsage>();
    if (!vms.length) return out;
    // One call lists every VM on the node with its status, CPU, memory, disk and net counters.
    // full=1 adds what each guest's balloon driver reports (ballooninfo); without it the listing's
    // mem is the QEMU process's host memory even for a VM with the balloon device.
    const list = await this.request<
      Array<{
        vmid: number | string;
        status: string;
        cpu?: number;
        mem?: number;
        maxmem?: number;
        ballooninfo?: BalloonInfo;
        disk?: number;
        maxdisk?: number;
        netin?: number;
        netout?: number;
      }>
    >("GET", `${this.n}/qemu?full=1`);
    const byId = new Map(list.map((v) => [String(v.vmid), v]));
    const now = Date.now();
    let diskReads = 0;
    const stopped: VmUsage = { state: "stopped", cpuPct: 0, ramPct: 0, diskPct: 0, netInKbps: 0, netOutKbps: 0 };
    for (const { ref } of vms) {
      const key = `${this.base.host}/${this.cfg.pveNode}/${ref}`;
      const v = byId.get(ref);
      if (!v || v.status !== "running") {
        ProxmoxDriver.netSamples.delete(key);
        out.set(ref, v ? stopped : { ...stopped, state: "unknown" });
        continue;
      }
      const netin = Number(v.netin ?? 0);
      const netout = Number(v.netout ?? 0);
      const prev = ProxmoxDriver.netSamples.get(key);
      ProxmoxDriver.netSamples.set(key, { at: now, netin, netout });
      const seconds = prev ? (now - prev.at) / 1000 : 0;
      if (!prev || seconds <= 0 || netin < prev.netin || netout < prev.netout) continue;

      const maxdisk = Number(v.maxdisk ?? 0);
      const used = Number(v.disk ?? 0);
      // Real disk usage is only known through the QEMU guest agent; without it Proxmox reports 0.
      let diskPct = maxdisk > 0 && used > 0 ? (used / maxdisk) * 100 : 0;
      if (!diskPct) {
        const cached = ProxmoxDriver.diskSamples.get(key);
        if (cached && now - cached.at < ProxmoxDriver.DISK_REFRESH_MS) diskPct = cached.pct;
        else if (diskReads < ProxmoxDriver.DISK_READS_PER_PASS) {
          diskReads++;
          const fs = await this.request<{ result?: GuestFs[] }>(
            "GET",
            `${this.n}/qemu/${ref}/agent/get-fsinfo`,
          ).catch(() => null);
          diskPct = systemDiskPct(fs?.result);
          ProxmoxDriver.diskSamples.set(key, { at: now, pct: diskPct });
        } else diskPct = cached?.pct ?? 0;
      }
      out.set(ref, {
        state: "running",
        cpuPct: round(Math.min(100, Number(v.cpu ?? 0) * 100)),
        ramPct: round(guestMemPct(v)),
        diskPct: round(diskPct),
        netInKbps: round(((netin - prev.netin) * 8) / 1000 / seconds),
        netOutKbps: round(((netout - prev.netout) * 8) / 1000 / seconds),
      });
    }
    return out;
  }

  async vmTraffic(): Promise<Map<string, { inBytes: bigint; outBytes: bigint }>> {
    const list = await this.request<
      Array<{ vmid: number | string; status: string; netin?: number; netout?: number }>
    >("GET", `${this.n}/qemu`);
    const bytes = (v: number | undefined) => BigInt(Math.trunc(Number(v ?? 0)));
    return new Map(
      list
        .filter((v) => v.status === "running")
        .map((v) => [String(v.vmid), { inBytes: bytes(v.netin), outBytes: bytes(v.netout) }]),
    );
  }

  async setNetRate(ref: string, instanceId: string, mbps: number | null): Promise<void> {
    await this.assertOwned(ref, instanceId);
    const vm = `${this.n}/qemu/${ref}`;
    const { net0 } = await this.request<{ net0?: string }>("GET", `${vm}/config`);
    if (!net0) return;
    const want = mbps ?? this.cfg.rateMbps;
    const rate = want ? `rate=${round(want / 8)}` : undefined;
    const options = net0.split(",");
    if (options.find((o) => o.startsWith("rate=")) === rate) return;
    const kept = options.filter((o) => !o.startsWith("rate="));
    // Proxmox changes the rate of a running VM in place (the link stays up).
    await this.task(
      await this.request<string | null>("POST", `${vm}/config`, {
        net0: [...kept, ...(rate ? [rate] : [])].join(","),
      }),
      "Changing the network speed",
    );
  }

  // ── Snapshots and backups ────────────────────────────────────────────────────

  async createSnapshot(ref: string, name: string): Promise<{ ref: string; sizeGb: number }> {
    const snapname = `s${name.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`.slice(0, 40);
    await this.task(
      await this.request<string>("POST", `${this.n}/qemu/${ref}/snapshot`, {
        snapname,
        description: name,
      }),
      "Snapshot",
    );
    // ZFS/LVM-thin snapshots are copy-on-write; Proxmox does not report their size through the API.
    return { ref: snapname, sizeGb: 0 };
  }

  async restoreSnapshot(ref: string, snapshotRef: string, opts?: { start?: boolean }): Promise<void> {
    // Rolling back a disk-only snapshot leaves the VM stopped. Unless the caller starts it itself
    // (after fixing up the restored configuration), ask Proxmox to start it as part of the rollback,
    // then make sure it really runs (a start racing the rollback lock used to fail silently).
    const start = opts?.start !== false;
    await this.task(
      await this.request<string>(
        "POST",
        `${this.n}/qemu/${ref}/snapshot/${encodeURIComponent(snapshotRef)}/rollback`,
        start ? { start: 1 } : undefined,
      ),
      "Rollback",
    );
    if (start) await this.ensureRunning(ref);
    // A rollback brings back the snapshot's configuration. If the VM is running now, Proxmox keeps
    // this pending until its next stop and start (the device cannot be added to a running VM); a
    // caller that starts the VM itself (start: false) gets it applied at that start.
    await this.keepBalloon(ref);
  }

  /**
   * Puts the balloon minimum back to the VM's memory after a restore brought back an older
   * configuration (a backup or snapshot taken before INRENT used the device has `balloon: 0`).
   * Only the RAM chart depends on it, so a failure is logged and never fails the restore.
   */
  private async keepBalloon(ref: string): Promise<void> {
    try {
      const cfg = await this.vmConfig(ref);
      const memory = Number(cfg?.memory ?? 0);
      if (!cfg || !memory || Number(cfg.balloon ?? 0) === memory) return;
      await this.task(
        await this.request<string | null>("POST", `${this.n}/qemu/${ref}/config`, {
          balloon: memory,
        }),
        "Reconfiguring the VM",
      );
    } catch (err) {
      console.warn(`Could not set the balloon minimum of Proxmox VM ${ref} to its memory:`, err);
    }
  }

  /** Starts the VM if it is not running, retrying while Proxmox still holds a lock on it. */
  private async ensureRunning(ref: string): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const s = await this.request<{ status: string; lock?: string }>("GET", `${this.n}/qemu/${ref}/status/current`);
      if (s.status === "running") return;
      if (!s.lock) {
        try {
          await this.startVm(ref);
          return;
        } catch (e) {
          if (attempt === 9) throw e;
        }
      }
      await new Promise((r) => setTimeout(r, Number(process.env.PVE_POLL_MS ?? 1500)));
    }
    throw new DriverError("The server did not start after the restore.");
  }

  async deleteSnapshot(ref: string, snapshotRef: string): Promise<void> {
    await this.task(
      await this.request<string>(
        "DELETE",
        `${this.n}/qemu/${ref}/snapshot/${encodeURIComponent(snapshotRef)}`,
      ),
      "Delete snapshot",
    );
  }

  async createBackup(ref: string): Promise<{ ref: string; sizeGb: number }> {
    await this.task(
      await this.request<string>("POST", `${this.n}/vzdump`, {
        vmid: ref,
        storage: this.cfg.backupStorage,
        mode: "snapshot",
        compress: "zstd",
      }),
      "Backup",
      3_600_000,
    );
    const content = await this.request<{ volid: string; size: number; ctime: number }[]>(
      "GET",
      `${this.n}/storage/${encodeURIComponent(this.cfg.backupStorage)}/content?content=backup&vmid=${ref}`,
    );
    const newest = content.sort((a, b) => b.ctime - a.ctime)[0];
    if (!newest)
      throw new DriverError("Backup finished but no archive was found on the backup storage.");
    return { ref: newest.volid, sizeGb: round(newest.size / 1024 ** 3) };
  }

  async findBackup(ref: string, since: Date): Promise<{ ref: string; sizeGb: number } | null> {
    // A vzdump an earlier attempt started keeps running after its worker died: wait for it rather
    // than start a second one (which would fail on the VM's backup lock, or make a second archive).
    const active = await this.request<{ upid: string; type?: string }[]>(
      "GET",
      `${this.n}/tasks?vmid=${encodeURIComponent(ref)}&typefilter=vzdump&source=active`,
    );
    for (const t of active.filter((t) => !t.type || t.type === "vzdump"))
      await this.task(t.upid, "Backup", 3_600_000);
    const content = await this.request<{ volid: string; size: number; ctime: number }[]>(
      "GET",
      `${this.n}/storage/${encodeURIComponent(this.cfg.backupStorage)}/content?content=backup&vmid=${ref}`,
    );
    // Two minutes of slack for a clock difference between INRENT and the hypervisor.
    const after = Math.floor(since.getTime() / 1000) - 120;
    const newest = content.filter((c) => c.ctime >= after).sort((a, b) => b.ctime - a.ctime)[0];
    return newest ? { ref: newest.volid, sizeGb: round(newest.size / 1024 ** 3) } : null;
  }

  async restoreBackup(ref: string, backupRef: string): Promise<void> {
    // qmrestore over the existing VMID: stop it and restore the archive in place (force). The VM
    // stays off: the archive can carry an older firewall, so the caller re-applies it first.
    const state = await this.request<{ status: string }>(
      "GET",
      `${this.n}/qemu/${ref}/status/current`,
    );
    if (state.status !== "stopped") await this.stopVm(ref, true);
    await this.task(
      await this.request<string>("POST", `${this.n}/qemu`, {
        vmid: Number(ref),
        archive: backupRef,
        force: 1,
        storage: this.cfg.storage,
      }),
      "Restore from backup",
      3_600_000,
    );
    // The archive's configuration came back with it; the VM is off, so the device appears when
    // the caller starts it.
    await this.keepBalloon(ref);
  }

  async deleteBackup(_ref: string, backupRef: string): Promise<void> {
    await this.task(
      await this.request<string | null>(
        "DELETE",
        `${this.n}/storage/${encodeURIComponent(this.cfg.backupStorage)}/content/${encodeURIComponent(backupRef)}`,
      ),
      "Delete backup",
    );
  }

  // ── Firewall ─────────────────────────────────────────────────────────────────

  /** Proxmox's per-interface anti-spoofing set: with ipfilter on, net0 may only send from these. */
  static readonly IPFILTER_SET = "ipfilter-net0";
  /** Comment on the INRENT rule that drops outbound SMTP (customers cannot edit or remove it). */
  static readonly SMTP_BLOCK_COMMENT = "INRENT: outbound SMTP (TCP 25) blocked, ask support to open it";

  /** Comment on the INRENT rule that drops all new outbound connections of a quarantined server. */
  static readonly QUARANTINE_COMMENT = "INRENT: quarantine, outbound blocked (abuse), ask support";

  /**
   * INRENT's own rules, which sit above the customer's in the VM firewall. Both are logged ("info"),
   * so their drops reach pve-firewall.log, where the abuse-monitoring collector counts them.
   */
  static policyRules(policy: NetworkPolicy): Record<string, string | number>[] {
    const rules: Record<string, string | number>[] = [];
    if (policy.quarantined)
      rules.push({ type: "out", action: "DROP", enable: 1, log: "info", comment: ProxmoxDriver.QUARANTINE_COMMENT });
    if (!policy.allowOutboundSmtp)
      rules.push({
        type: "out",
        action: "DROP",
        enable: 1,
        proto: "tcp",
        dport: "25",
        log: "info",
        comment: ProxmoxDriver.SMTP_BLOCK_COMMENT,
      });
    return rules;
  }

  async applyFirewall(
    ref: string,
    enabled: boolean,
    rules: FirewallRule[],
    addresses: string[],
    instanceId: string,
    policy: NetworkPolicy = DEFAULT_NETWORK_POLICY,
  ): Promise<void> {
    // With ipfilter on, an empty set lets the VM send nothing but link-local traffic. A server
    // always has an address; none means it is being deleted, so its VM id may be someone else's.
    if (!addresses.length)
      throw new DriverError("The server has no IP address; the firewall was not changed.", false);
    await this.assertOwned(ref, instanceId);
    const fw = `${this.n}/qemu/${ref}/firewall`;
    await this.syncIpFilter(fw, addresses);

    // The whole list is rewritten on every push, so pushing the same inputs again leaves the same
    // rules. INRENT's policy rules go in first, at the top (inserted at position 0, last-first to
    // keep their order), then the customer's allow-list under them (at position managed.length), and
    // only then are the previous rules, now below both, removed. At no point is the list empty
    // while inbound is default-deny, and a block that was in force stays in force: the old rules,
    // including the old block, are only removed once the new ones are in.
    const existing = await this.request<{ pos: number }[]>("GET", `${fw}/rules`);
    const managed = ProxmoxDriver.policyRules(policy);
    for (const rule of [...managed].reverse())
      await this.request("POST", `${fw}/rules`, { ...rule, pos: 0 });
    for (const rule of [...rules].reverse()) {
      await this.request("POST", `${fw}/rules`, {
        type: rule.direction,
        action: rule.action === "accept" ? "ACCEPT" : "DROP",
        enable: 1,
        pos: managed.length,
        proto: rule.protocol === "any" ? undefined : rule.protocol,
        dport:
          rule.protocol === "tcp" || rule.protocol === "udp"
            ? rule.portRange || undefined
            : undefined,
        source:
          rule.direction === "in" && rule.sourceCidr !== "0.0.0.0/0" ? rule.sourceCidr : undefined,
        comment: rule.note.slice(0, 120) || undefined,
      });
    }
    // The old rules now sit at positions managed.length + rules.length …; positions shift as rules
    // are removed, so delete from the end.
    const kept = managed.length + rules.length;
    for (let pos = kept + existing.length - 1; pos >= kept; pos--)
      await this.request("DELETE", `${fw}/rules/${pos}`);

    // The VM firewall is never switched off: that would also switch off anti-spoofing and the SMTP
    // block. A customer who "turns the firewall off" gets an accept-all inbound policy instead.
    await this.request("PUT", `${fw}/options`, {
      enable: 1,
      ipfilter: 1,
      macfilter: 1,
      policy_in: enabled ? "DROP" : "ACCEPT",
      policy_out: "ACCEPT",
    });
  }

  /** Makes the ipfilter-net0 IP set contain exactly `addresses` (adding before removing). */
  private async syncIpFilter(fw: string, addresses: string[]): Promise<void> {
    const set = ProxmoxDriver.IPFILTER_SET;
    const sets = await this.request<{ name: string }[]>("GET", `${fw}/ipset`);
    if (!sets.some((s) => s.name === set))
      await this.request("POST", `${fw}/ipset`, {
        name: set,
        comment: "INRENT: addresses this server may send from",
      });
    const bare = (cidr: string) => cidr.replace(/\/32$/, "");
    const want = new Set(addresses.map(bare));
    const have = (await this.request<{ cidr: string }[]>("GET", `${fw}/ipset/${set}`)).map((e) =>
      bare(e.cidr),
    );
    for (const ip of want) if (!have.includes(ip)) await this.request("POST", `${fw}/ipset/${set}`, { cidr: ip });
    for (const ip of have)
      if (!want.has(ip)) await this.request("DELETE", `${fw}/ipset/${set}/${encodeURIComponent(ip)}`);
  }

  // ── ISOs and boot media ──────────────────────────────────────────────────────

  private isoVolid(fileName: string): string {
    return `${this.cfg.isoStorage}:iso/${fileName}`;
  }

  private async isoOnStorage(volid: string): Promise<{ volid: string; size: number } | null> {
    const list = await this.request<{ volid: string; size: number }[]>(
      "GET",
      `${this.n}/storage/${encodeURIComponent(this.cfg.isoStorage)}/content?content=iso`,
    );
    return list.find((c) => c.volid === volid) ?? null;
  }

  async isoUrlSize(url: string): Promise<number | null> {
    // Needs the same rights as download-url; without them the size is simply unknown here, and
    // downloadIso still enforces the limit once the file is on the storage.
    const meta = await this.request<{ size?: number | string } | null>(
      "GET",
      `${this.n}/query-url-metadata?url=${encodeURIComponent(url)}&verify-certificates=1`,
    ).catch(() => null);
    const size = Number(meta?.size);
    return Number.isFinite(size) && size > 0 ? size : null;
  }

  async isoStorageFree(): Promise<{ avail: number; total: number } | null> {
    const s = await this.request<{ avail?: number | string; total?: number | string } | null>(
      "GET",
      `${this.n}/storage/${encodeURIComponent(this.cfg.isoStorage)}/status`,
    );
    const avail = Number(s?.avail);
    const total = Number(s?.total);
    return Number.isFinite(avail) && Number.isFinite(total) && total > 0 ? { avail, total } : null;
  }

  async downloadIso(iso: IsoDownload): Promise<IsoFile> {
    if (!/^[A-Za-z0-9._-]+\.iso$/.test(iso.fileName))
      throw new DriverError(`"${iso.fileName}" is not a valid ISO file name.`, false);
    const volid = this.isoVolid(iso.fileName);
    let file = await this.isoOnStorage(volid);
    if (!file) {
      // An earlier attempt's download may still run on the hypervisor (its worker died): wait for
      // it instead of starting a second one into the same file.
      const active = await this.request<{ upid: string; type?: string; id?: string }[]>(
        "GET",
        `${this.n}/tasks?typefilter=download&source=active`,
      ).catch(() => []);
      for (const t of active.filter((t) => (!t.type || t.type === "download") && String(t.upid).includes(iso.fileName)))
        await this.task(t.upid, "Downloading the ISO", ProxmoxDriver.ISO_DOWNLOAD_MS).catch(() => undefined);
      file = await this.isoOnStorage(volid);
    }
    if (!file) {
      // The ISO storage is usually the hypervisor's root filesystem: never let a download fill it.
      // A file reported over the cap is refused before a byte is written. Room is checked for the
      // worst case (the cap) rather than the reported size, which the file's server may understate.
      const reported = iso.expectedBytes ?? (await this.isoUrlSize(iso.url));
      if (iso.maxBytes && reported && reported > iso.maxBytes)
        throw new DriverError(
          `The ISO is ${Math.round(reported / 1024 ** 2)} MB, more than the ${Math.round(iso.maxBytes / 1024 ** 2)} MB allowed; it was not downloaded.`,
          false,
        );
      const free = await this.isoStorageFree();
      const expected = Math.max(reported ?? 0, iso.maxBytes ?? 0);
      const problem = free ? isoStorageProblem(free, expected) : null;
      if (problem) throw new DriverError(problem, false);
      try {
        await this.task(
          await this.request<string>(
            "POST",
            `${this.n}/storage/${encodeURIComponent(this.cfg.isoStorage)}/download-url`,
            {
              content: "iso",
              filename: iso.fileName,
              url: iso.url,
              checksum: iso.checksum || undefined,
              "checksum-algorithm": iso.checksum ? iso.checksumAlgorithm : undefined,
              "verify-certificates": 1,
            },
          ),
          "Downloading the ISO",
          ProxmoxDriver.ISO_DOWNLOAD_MS,
        );
      } catch (e) {
        throw ProxmoxDriver.downloadFailure(e);
      }
      file = await this.isoOnStorage(volid);
      if (!file) throw new DriverError("The download finished, but the ISO is not on the storage.");
    }
    if (iso.maxBytes && file.size > iso.maxBytes) {
      await this.deleteIso(volid).catch(() => undefined);
      throw new DriverError(
        `The ISO is ${Math.round(file.size / 1024 ** 2)} MB, more than the ${Math.round(iso.maxBytes / 1024 ** 2)} MB allowed; it was removed.`,
        false,
      );
    }
    return { volid, sizeBytes: Number(file.size) };
  }

  /** How long one ISO download may take on the hypervisor. */
  static readonly ISO_DOWNLOAD_MS = 3 * 3_600_000;

  /**
   * A failed download-url → a DriverError that is only retried when trying again could help: a
   * checksum mismatch, a missing file or a refused certificate will fail the same way again.
   */
  static downloadFailure(e: unknown): unknown {
    if (!(e instanceof DriverError)) return e;
    if (/checksum|mismatch/i.test(e.message))
      return new DriverError(`The downloaded file does not match the checksum: ${e.message}`, false);
    if (/\b(403|404|410)\b|not found|certificate|ssl|tls/i.test(e.message) || / failed: 4\d\d\b/.test(e.message))
      return new DriverError(e.message, false);
    return e;
  }

  async deleteIso(volid: string): Promise<void> {
    const storage = volid.split(":")[0] || this.cfg.isoStorage;
    try {
      await this.task(
        await this.request<string | null>(
          "DELETE",
          `${this.n}/storage/${encodeURIComponent(storage)}/content/${encodeURIComponent(volid)}`,
        ),
        "Deleting the ISO",
      );
    } catch (e) {
      // Already gone: deleting is idempotent.
      if (e instanceof DriverError && /does not exist|not found|no such|\b404\b/i.test(e.message)) return;
      throw e;
    }
  }

  async setBootMedia(ref: string, instanceId: string, media: BootMedia): Promise<void> {
    const cfg = await this.vmConfig(ref);
    if (!cfg) throw new DriverError(`VM ${ref} no longer exists.`, false);
    if (!String(cfg.description ?? "").includes(ProxmoxDriver.tag(instanceId)))
      throw new DriverError(`VM ${ref} belongs to another server; nothing was changed.`, false);
    const { boot, delete: remove, ...set } = ProxmoxDriver.bootMediaForm(
      cfg[ProxmoxDriver.ISO_DRIVE],
      media,
      cfg[ProxmoxDriver.DRIVERS_DRIVE],
    );
    // Only the drives that change. Proxmox reports a drive with its size added
    // ("…,media=cdrom,size=1400768K"): compare the volume.
    const volume = (line: unknown) => (typeof line === "string" ? line.split(",")[0] : undefined);
    const drive: Form = Object.fromEntries(
      Object.entries(set).filter(([d, line]) => volume(line) !== volume(cfg[d])),
    );
    if (remove) drive.delete = remove;
    const driveChanged = Object.keys(drive).length > 0;
    // Two writes, the drives first: Proxmox appends a cdrom drive it adds to the boot order as it
    // was before the write, overriding a `boot` sent in the same request (the server would boot
    // its disk instead of the rescue system).
    if (driveChanged)
      await this.task(
        await this.request<string | null>("POST", `${this.n}/qemu/${ref}/config`, drive),
        media ? "Attaching the ISO" : "Ejecting the ISO",
      );
    // Nothing else to change on a retry after both writes went through.
    if (!driveChanged && cfg.boot === boot) return;
    await this.task(
      await this.request<string | null>("POST", `${this.n}/qemu/${ref}/config`, { boot }),
      "Setting the boot order",
    );
  }

  // ── Console ──────────────────────────────────────────────────────────────────

  private get wsBase() {
    const port = this.base.port || (this.base.protocol === "https:" ? "8006" : "80");
    return `${this.base.protocol === "https:" ? "wss:" : "ws:"}//${this.base.hostname}:${port}`;
  }

  async vncConsole(ref: string): Promise<VncConsole> {
    // generate-password: Proxmox sets a random 8-character VNC password for this session instead of
    // using the ticket (VNC authentication only reads 8 characters, and every ticket starts alike).
    const proxy = await this.request<{ ticket: string; port: number | string; password?: string }>(
      "POST",
      `${this.n}/qemu/${ref}/vncproxy`,
      { websocket: 1, "generate-password": 1 },
    );
    if (!proxy.password)
      throw new DriverError(
        "This Proxmox version does not generate VNC passwords (vncproxy generate-password). Update Proxmox VE.",
        false,
      );
    return {
      kind: "proxmox-vnc",
      url: `${this.wsBase}/api2/json${this.n}/qemu/${ref}/vncwebsocket?port=${proxy.port}&vncticket=${encodeURIComponent(proxy.ticket)}`,
      headers: { authorization: `PVEAPIToken=${this.token}` },
      tlsFingerprint: this.cfg.tlsFingerprint,
      password: proxy.password,
    };
  }

  async serialConsole(ref: string): Promise<SerialConsole> {
    // The QEMU process this session attaches to: a restart from Proxmox starts a new one (new pid),
    // and termproxy stays connected to the old, dead serial port.
    const current = () =>
      this.request<{ status: string; pid?: number | string }>("GET", `${this.n}/qemu/${ref}/status/current`);
    const at = await current();
    const sameVm = async () => {
      const now = await current();
      return now.status === "running" && (at.pid === undefined || String(now.pid) === String(at.pid));
    };
    // termproxy attaches to the VM's serial0 socket and returns a one-time ticket for the websocket.
    const tp = await this.request<{ port: number | string; ticket: string; user: string }>(
      "POST",
      `${this.n}/qemu/${ref}/termproxy`,
      { serial: "serial0" },
    );
    return {
      kind: "proxmox-termproxy",
      url: `${this.wsBase}/api2/json${this.n}/qemu/${ref}/vncwebsocket?port=${tp.port}&vncticket=${encodeURIComponent(tp.ticket)}`,
      headers: { authorization: `PVEAPIToken=${this.token}` },
      tlsFingerprint: this.cfg.tlsFingerprint,
      authLine: `${tp.user}:${tp.ticket}
`,
      sameVm,
    };
  }

  // ── Guest ────────────────────────────────────────────────────────────────────

  async setPassword(ref: string, user: string, password: string): Promise<void> {
    try {
      // The guest agent runs chpasswd inside the VM. Proxmox answers 500 when no agent responds.
      await this.request<unknown>("POST", `${this.n}/qemu/${ref}/agent/set-user-password`, {
        username: user,
        password,
      });
    } catch (e) {
      if (!(e instanceof DriverError)) throw e;
      // The VM has no agent device at all: no retry will help.
      const how = user === "Administrator" ? "in Windows (Ctrl+Alt+Del, Change a password)" : "with passwd";
      if (/no qemu guest agent configured/i.test(e.message))
        throw new DriverError(
          `The password was not changed: this server has no QEMU guest agent, which INRENT needs to change a password inside the server. Log in and change it ${how}.`,
          false,
        );
      // The agent device exists but nothing answered. A server that has just started or restarted
      // answers once its system has booted, so this is retried; an image without the agent never
      // answers, which only becomes clear after the retries.
      if (/guest agent is not running|got timeout|guest agent/i.test(e.message))
        throw new DriverError(
          `The password was not changed: the server's QEMU guest agent did not answer. If the server has just started or restarted, wait a minute and reset the password again. If it keeps happening, the server's image may not include the guest agent; log in and change the password ${how}.`,
          true,
        );
      throw e;
    }
  }

  /** Where Cloudbase-Init's last local script (90-inrent-ready.ps1) writes "ready ...". */
  static readonly WINDOWS_READY_MARKER = "C:\\ProgramData\\INRENT\\setup-complete.txt";

  /**
   * Written by cloud-init when its last stage (modules:final) is done, with any errors it hit.
   * /run is a tmpfs, so a file there was written by this boot, never left over from the template.
   */
  static readonly LINUX_RESULT_FILE = "/run/cloud-init/result.json";

  async guestSetupState(ref: string, _since: Date, os: VpsGuestOs = "linux"): Promise<GuestSetupState> {
    // agent/file-read needs VM.GuestAgent.FileRead (or .Unrestricted, which the INRENT role has).
    const read = (file: string) =>
      this.request<{ content?: string }>(
        "GET",
        `${this.n}/qemu/${ref}/agent/file-read?file=${encodeURIComponent(file)}`,
      );
    if (os === "windows") {
      // Any failure (no agent yet, no file yet, VM busy) means "not yet".
      const file = await read(ProxmoxDriver.WINDOWS_READY_MARKER).catch(() => null);
      return /^\s*ready\b/.test(file?.content ?? "") ? "complete" : "pending";
    }
    try {
      const file = await read(ProxmoxDriver.LINUX_RESULT_FILE);
      return ProxmoxDriver.cloudInitResult(file?.content ?? "");
    } catch (e) {
      return ProxmoxDriver.guestReadFailure(e);
    }
  }

  /** cloud-init's result.json → "complete", or "errors" when it lists any. */
  static cloudInitResult(content: string): "complete" | "errors" {
    try {
      const v1 = (JSON.parse(content) as { v1?: { errors?: unknown[] } }).v1;
      return Array.isArray(v1?.errors) && v1.errors.length ? "errors" : "complete";
    } catch {
      // The file exists, so cloud-init finished; a partial read (Proxmox truncates large files)
      // does not change that.
      return "complete";
    }
  }

  /**
   * What a failed agent/file-read says about the guest. Failures of the hypervisor itself (cannot
   * connect, timed out) are thrown again: they say nothing about the guest.
   */
  static guestReadFailure(e: unknown): Exclude<GuestSetupState, "complete" | "errors"> {
    const message = e instanceof Error ? e.message : String(e);
    if (!(e instanceof DriverError) || !/ failed: \d{3}\b/.test(message)) throw e;
    // The VM has no agent device, or the token may not use it: nothing to ask, ever.
    if (/no qemu guest agent configured|permission check failed| failed: 403\b/i.test(message))
      return "unobservable";
    // The agent answered but refuses file reads (RHEL's qemu-ga blocks guest-file-* by default).
    if (/has been disabled|not allowed|blocked|blacklist/i.test(message)) return "unobservable";
    // The agent answered: the file is not there yet.
    if (/no such file|failed to open|cannot open|can't open|does not exist|cannot find/i.test(message)) return "pending";
    // Not running, timed out, VM still booting (or not running at all).
    return "no_agent";
  }

  /** How long the script in the guest may take (PowerShell starts slowly on a small server). */
  private static readonly GUEST_COMMAND_MS = { linux: 60_000, windows: 120_000 };

  async setGuestAddresses(
    ref: string,
    instanceId: string,
    os: VpsGuestOs,
    extra: string[],
  ): Promise<GuestNetworkResult> {
    const command = guestCommand(os, extra);
    await this.assertOwned(ref, instanceId);
    return this.runInGuest(ref, command, ProxmoxDriver.GUEST_COMMAND_MS[os]);
  }

  /** Runs a command as root/SYSTEM through the guest agent and waits for it. */
  private async runInGuest(
    ref: string,
    { command, input }: { command: string[]; input?: string },
    timeoutMs: number,
  ): Promise<GuestNetworkResult> {
    const agent = `${this.n}/qemu/${ref}/agent`;
    // What a failed call says about the guest; a failure of the hypervisor itself is thrown again.
    const refused = (e: unknown): GuestNetworkResult => {
      // Proxmox did not accept the request itself: a fault of INRENT's, not of the guest.
      if (e instanceof DriverError && / failed: 400\b/.test(e.message)) throw e;
      const state = ProxmoxDriver.guestReadFailure(e);
      if (state === "unobservable") return { state: "unsupported" };
      // The agent answered, but could not run the command, or no longer knows it (it restarted).
      return state === "pending" ? { state: "failed", detail: "the command could not be run" } : { state: "no_agent" };
    };
    let pid: number;
    try {
      const started = await this.request<{ pid: number }>("POST", `${agent}/exec`, { command, "input-data": input });
      pid = started.pid;
    } catch (e) {
      return refused(e);
    }
    const deadline = Date.now() + timeoutMs;
    const interval = Number(process.env.PVE_POLL_MS ?? 1500);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, interval));
      let s: { exited?: number | boolean; exitcode?: number; signal?: number; "err-data"?: string };
      try {
        s = await this.request("GET", `${agent}/exec-status?pid=${encodeURIComponent(pid)}`);
      } catch (e) {
        return refused(e);
      }
      if (!s.exited) continue;
      if (s.exitcode === 0) return { state: "applied" };
      // The customer's server wrote all of this: no control characters (Postgres refuses a NUL).
      const clean = (l: string) => l.trim().slice(0, 200).replace(/[\p{Cc}\p{Cs}]/gu, " ").trim();
      const detail = String(s["err-data"] ?? "").split(/\r?\n/).map(clean).filter(Boolean).at(-1);
      return { state: "failed", detail: detail ?? `exit code ${Number.isInteger(s.exitcode) ? s.exitcode : "unknown"}` };
    }
    return { state: "failed", detail: "the server did not answer in time" };
  }

  async forgetCloudInitPassword(ref: string): Promise<void> {
    const cfg = await this.vmConfig(ref);
    if (!cfg || cfg.cipassword === undefined) return;
    // First inside Windows: without this, the next start would set a random password.
    const done = await this.runInGuest(ref, { command: windowsSetupDoneCommand() }, ProxmoxDriver.GUEST_COMMAND_MS.windows);
    if (done.state !== "applied")
      throw new DriverError(`Cloudbase-Init could not be told that setup is done (${done.state === "failed" ? done.detail : done.state}).`);
    await this.task(
      await this.request<string | null>("POST", `${this.n}/qemu/${ref}/config`, {
        delete: "cipassword",
      }),
      "Removing the cloud-init password",
    );
  }
}
