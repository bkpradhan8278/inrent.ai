import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  clampVpsOvercommit,
  effectiveLicense,
  formatBackupWindow,
  isWindowsImage,
  planLimitsOf,
  planLimitsProblem,
  scheduledDeletionAt,
  VPS_MAX_ORG_OVERRIDE,
  VPS_PLAN_LIMIT_FIELDS,
  vpsCapacityShrinkProblem,
  vpsReserveProblem,
  type VpsNodeSizing,
  type VpsCustomSpec,
  type VpsPlanLimits,
} from "@inrent/core";
import { secretHint } from "@inrent/core/server";
import { prisma, Prisma, type VpsCategory, type VpsDriver, type VpsImageLicense } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { NotFoundError, ValidationError } from "../errors";
import { notify } from "../notifications";
import { aad, encrypt } from "../secrets";
import { neverBuilt, refundUnbuiltServer, releaseHeldServer, vpsResumeTopUps } from "./billing";
import { emitServerEvent } from "./events";
import {
  ConflictError,
  createInstance,
  instanceInclude,
  nodeCapacity,
  serializeInstance,
} from "./instances";
import { getCustomerIsoUrlsEnabled, listIsosAdmin } from "./iso";
import { onVpsJobExhausted, reconcileNetworkPolicy } from "./jobs";
import { getVpsBackupPolicy, vpsJobLane } from "./lanes";
import { getIpv4MonthlyCents } from "./ipPrice";
import { getSuspendedDeleteDays } from "./lifecycle";
import { getVpsCreateCaps, getVpsMaxSnapshots, MAX_SERVERS_PER_ORG, orgVpsLimits } from "./limits";
import { nodeStorageHealth } from "./storage";
import { driverFor, DriverError, simulatorAllowed, type NodeInfo } from "./virt";
import { windowsAdminStatus } from "./windows";

/**
 * Staff operations for Cloud VPS: regions, nodes (physical servers), IP pools, image templates,
 * plans and per-server interventions. Every function re-checks the platform permission.
 */

async function audit(
  adminId: string,
  action: string,
  targetType: string,
  targetId: string,
  metadata?: Prisma.InputJsonValue,
  organizationId?: string,
) {
  await recordAudit({
    organizationId: organizationId ?? null,
    actorType: "ADMIN",
    actorId: adminId,
    action,
    targetType,
    targetId,
    metadata,
  });
}

// ── Overview ─────────────────────────────────────────────────────────────────

export async function vpsAdminOverview(adminId: string) {
  await requireAdminPermission(adminId, "compute:read");
  const [
    regions,
    nodes,
    capacity,
    images,
    plans,
    ipCounts,
    mappings,
    instances,
    jobList,
    deleteDays,
    createCaps,
  ] = await Promise.all([
      prisma.vpsRegion.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.vpsNode.findMany({
        orderBy: { name: "asc" },
        include: { region: { select: { slug: true, name: true } } },
      }),
      nodeCapacity(),
      prisma.vpsImage.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.vpsPlan.findMany({
        orderBy: [{ sortOrder: "asc" }, { vcpu: "asc" }],
        include: { _count: { select: { instances: { where: { deletedAt: null } } } } },
      }),
      prisma.vpsIpAddress.groupBy({ by: ["regionId", "status"], _count: true }),
      prisma.vpsNodeImage.findMany(),
      prisma.vpsInstance.findMany({
        where: { deletedAt: null },
        include: { ...instanceInclude, organization: { select: { name: true, slug: true } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
      adminJobList(),
      getSuspendedDeleteDays(),
      getVpsCreateCaps(),
    ]);
  const [ipv4MonthlyCents, backupPolicy, storage, maxSnapshots] = await Promise.all([
    getIpv4MonthlyCents(),
    getVpsBackupPolicy(),
    nodeStorageHealth(prisma, nodes),
    getVpsMaxSnapshots(),
  ]);
  const windows = await windowsAdminStatus();
  const unpaid = new Set(instances.filter((i) => i.status === "SUSPENDED" && i.suspendedReason === "billing").map((i) => i.organizationId));
  const topUps = new Map((await Promise.all([...unpaid].map((id) => vpsResumeTopUps(id)))).flatMap((m) => [...m]));
  const [isos, customerIsoUrls] = await Promise.all([listIsosAdmin(adminId), getCustomerIsoUrlsEnabled()]);
  const imageFamily = new Map(images.map((i) => [i.id, i]));
  return {
    simulatorAllowed: simulatorAllowed(),
    /** The ISO library and customer ISOs, with each node's copy (iso.ts). */
    isos,
    /** Whether customers may add ISOs from their own URLs ("vps.customer_iso_urls"). */
    customerIsoUrls,
    /**
     * Windows Server: whether LICENSED templates are open to customers ("vps.windows.customer_enabled")
     * and how many templates of each licence are mapped. Evaluation templates are staff-only.
     */
    windows,
    /** Days after which servers suspended for billing are deleted (0 = never). */
    suspendedDeleteDays: deleteDays,
    /** Price of one public IPv4 a month, in paise ("vps.ipv4_monthly_cents"); null = not set. */
    ipv4MonthlyCents,
    /** Ordering caps: servers before the first payment, servers per rolling 24 hours. */
    createCaps: { ...createCaps, maxPerOrg: MAX_SERVERS_PER_ORG() },
    /** Snapshots one server may keep ("vps.max_snapshots"; 0 = off). */
    maxSnapshots,
    /** When automatic backups run ("HH:MM-HH:MM" IST) and how many may run at once per node. */
    backupPolicy: {
      window: formatBackupWindow(backupPolicy.window),
      concurrencyPerNode: backupPolicy.concurrencyPerNode,
    },
    regions: regions.map((r) => {
      const counts = ipCounts.filter((c) => c.regionId === r.id);
      const by = (s: string) => counts.find((c) => c.status === s)?._count ?? 0;
      return {
        id: r.id,
        slug: r.slug,
        name: r.name,
        city: r.city,
        country: r.country,
        enabled: r.enabled,
        ips: {
          free: by("FREE"),
          assigned: by("ASSIGNED"),
          reserved: by("RESERVED"),
          quarantine: by("QUARANTINE"),
        },
      };
    }),
    nodes: nodes.map((n) => {
      const cap = capacity.find((c) => c.id === n.id)!;
      return {
        id: n.id,
        name: n.name,
        region: n.region,
        driver: n.driver,
        apiUrl: n.apiUrl,
        credentialHint: n.credentialHint,
        driverConfig: n.driverConfig as Record<string, unknown>,
        status: n.status,
        accepting: n.accepting,
        cpuModel: n.cpuModel,
        cpuCores: n.cpuCores,
        cpuThreads: n.cpuThreads,
        ramMb: n.ramMb,
        diskGb: n.diskGb,
        cpuOvercommit: n.cpuOvercommit,
        ramOvercommit: n.ramOvercommit,
        reservedRamMb: n.reservedRamMb,
        reservedDiskGb: n.reservedDiskGb,
        lastSeenAt: n.lastSeenAt?.toISOString() ?? null,
        lastError: n.lastError,
        notes: n.notes,
        capacity: {
          cpu: cap.cpu,
          ramMb: cap.ramMb,
          diskGb: cap.diskGb,
          sold: cap.sold,
          instances: cap.instances,
        },
        /**
         * How full the VM disk storage and the backup storage are by the latest metric, with
         * their level (OK / WARNING / CRITICAL); null when there is no recent reading.
         */
        storage: (() => {
          const h = storage.get(n.id);
          return {
            measuredAt: h?.measuredAt?.toISOString() ?? null,
            vm: h?.vm ?? null,
            backup: h?.backup ?? null,
          };
        })(),
        templates: mappings
          .filter((m) => m.nodeId === n.id)
          .map((m) => {
            const img = imageFamily.get(m.imageId);
            return {
              imageId: m.imageId,
              templateRef: m.templateRef,
              /** NONE (Linux), EVALUATION (staff test servers only) or LICENSED (SPLA). */
              license: img ? effectiveLicense(img, m.license) : m.license,
            };
          }),
      };
    }),
    images: images.map((i) => ({
      id: i.id,
      slug: i.slug,
      name: i.name,
      family: i.family,
      version: i.version,
      minDiskGb: i.minDiskGb,
      minRamMb: i.minRamMb,
      defaultUser: i.defaultUser,
      windows: isWindowsImage(i),
      enabled: i.enabled,
    })),
    plans: plans.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      category: p.category,
      vcpu: p.vcpu,
      ramMb: p.ramMb,
      diskGb: p.diskGb,
      bandwidthGb: p.bandwidthGb,
      priceMonthlyCents: p.priceMonthlyCents,
      priceHourlyCents: p.priceHourlyCents,
      tagline: p.tagline,
      active: p.active,
      windowsLicenseMonthlyCents: p.windowsLicenseMonthlyCents,
      servers: p._count.instances,
      limits: planLimitsOf(p),
    })),
    instances: instances.map((i) => ({
      ...serializeInstance(i, { staff: true }),
      organization: i.organization,
      scheduledDeletionAt: scheduledDeletionAt(i, deleteDays)?.toISOString() ?? null,
      /** Suspended for billing: what the customer has to add so it starts. */
      resumeTopUpCents: topUps.get(i.id)?.cents ?? null,
    })),
    jobs: jobList.jobs,
    /** How many jobs the Jobs tab lists, and how many are queued or running in all. */
    jobCounts: {
      activeShown: ADMIN_ACTIVE_JOBS_SHOWN,
      finishedShown: ADMIN_FINISHED_JOBS_SHOWN,
      activeTotal: jobList.activeTotal,
    },
  };
}

/** Job kinds staff may run again after they failed: repeating them is safe and changes nothing else. */
const RETRYABLE_JOB_KINDS = new Set([
  "firewall.apply",
  "instance.power",
  "instance.suspend",
  "instance.unsuspend",
  "instance.delete",
  "snapshot.delete",
]);

/**
 * Why staff cannot cancel a queued job of this kind, or null when they can. A delete is never
 * cancelled: billing for the server has already stopped and its customer (or the lifecycle
 * policy) asked for it.
 */
function cancelBlocker(kind: string): string | null {
  return kind === "instance.delete"
    ? "A delete cannot be cancelled: billing for the server has stopped. Let it finish, or retry it if it fails."
    : null;
}

/**
 * Why a failed job cannot be retried, or null when it can. Only kinds that are safe to repeat,
 * and only the newest job of a server that still exists: an older failure would replay intent
 * that later actions replaced. Provisioning, reinstalls and password resets carried a one-time
 * root password that was wiped when they failed; resizes and restores were rolled back. The
 * customer starts those again themselves.
 */
function retryBlocker(
  job: { kind: string; status: string; instanceId: string | null },
  inst: { deletedAt: Date | null } | null,
  newest: boolean,
): string | null {
  if (job.status !== "FAILED") return "Only a failed job can be retried.";
  if (!RETRYABLE_JOB_KINDS.has(job.kind))
    return "This kind of job cannot be retried: it was rolled back, or used a one-time password. The customer can start it again.";
  if (!job.instanceId || !inst || inst.deletedAt) return "The server no longer exists.";
  if (!newest) return "The server has newer jobs: only its latest job can be retried.";
  return null;
}

/** Queued or running jobs the Jobs tab lists (highest lane first). */
const ADMIN_ACTIVE_JOBS_SHOWN = 100;
/** Finished jobs the Jobs tab lists (latest first). */
const ADMIN_FINISHED_JOBS_SHOWN = 40;

/**
 * The Jobs tab: up to 100 queued or running jobs (highest lane first), then the latest 40
 * finished ones, with the total of queued or running jobs so the page can say when it cut rows.
 */
async function adminJobList() {
  const include = {
    instance: { select: { name: true, deletedAt: true, node: { select: { name: true } } } },
  } satisfies Prisma.VpsJobInclude;
  const [active, recent, activeTotal] = await Promise.all([
    prisma.vpsJob.findMany({
      where: { status: { in: ["QUEUED", "RUNNING"] } },
      orderBy: [{ priority: "desc" }, { runAt: "asc" }],
      take: ADMIN_ACTIVE_JOBS_SHOWN,
      include,
    }),
    prisma.vpsJob.findMany({
      where: { status: { in: ["DONE", "FAILED"] } },
      orderBy: { createdAt: "desc" },
      take: ADMIN_FINISHED_JOBS_SHOWN,
      include,
    }),
    prisma.vpsJob.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } }),
  ]);
  const ids = [...new Set(recent.map((j) => j.instanceId).filter((v): v is string => !!v))];
  const newest = ids.length
    ? await prisma.vpsJob.findMany({
        where: { instanceId: { in: ids } },
        orderBy: [{ instanceId: "asc" }, { createdAt: "desc" }],
        distinct: ["instanceId"],
        select: { id: true },
      })
    : [];
  const newestIds = new Set(newest.map((j) => j.id));
  const jobs = [...active, ...recent].map((j) => ({
    id: j.id,
    kind: j.kind,
    status: j.status,
    lane: vpsJobLane(j.priority),
    priority: j.priority,
    backup: j.backup,
    attempts: j.attempts,
    maxAttempts: j.maxAttempts,
    error: j.error,
    // ISO downloads and removals belong to no server.
    server: j.instance?.name ?? (j.kind.startsWith("iso.") ? "ISO" : null),
    node: j.instance?.node?.name ?? null,
    createdAt: j.createdAt.toISOString(),
    runAt: j.runAt.toISOString(),
    canCancel: j.status === "QUEUED" && !cancelBlocker(j.kind),
    canRetry: !retryBlocker(j, j.instance, newestIds.has(j.id)),
  }));
  return { jobs, activeTotal };
}

export type VpsAdminOverview = Awaited<ReturnType<typeof vpsAdminOverview>>;

// ── Regions ──────────────────────────────────────────────────────────────────

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export async function createVpsRegion(
  adminId: string,
  input: { slug: string; name: string; city: string; country: string },
) {
  await requireAdminPermission(adminId, "compute:write");
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG.test(slug))
    throw new ValidationError(
      "Region slugs use lowercase letters, digits and hyphens, e.g. in-bom-1.",
    );
  if (!input.name.trim() || !input.city.trim())
    throw new ValidationError("Name and city are required.");
  try {
    const r = await prisma.vpsRegion.create({
      data: {
        slug,
        name: input.name.trim(),
        city: input.city.trim(),
        country: (input.country.trim() || "IN").toUpperCase().slice(0, 2),
      },
    });
    await audit(adminId, "vps.region_created", "vps_region", r.id, { slug });
    return r.id;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new ConflictError(`Region "${slug}" already exists.`);
    throw e;
  }
}

export async function setVpsRegionEnabled(adminId: string, id: string, enabled: boolean) {
  await requireAdminPermission(adminId, "compute:write");
  await prisma.vpsRegion.update({ where: { id }, data: { enabled } });
  await audit(adminId, enabled ? "vps.region_enabled" : "vps.region_disabled", "vps_region", id);
}

// ── Nodes ────────────────────────────────────────────────────────────────────

export interface NodeInput {
  name: string;
  regionId: string;
  driver: VpsDriver;
  apiUrl?: string;
  /** Proxmox API token, user@realm!tokenid=uuid. Stored encrypted, never shown again. */
  token?: string;
  pveNode?: string;
  storage?: string;
  bridge?: string;
  backupStorage?: string;
  tlsFingerprint?: string;
  nameservers?: string;
  /** Simulator only: the hardware it pretends to be. */
  cpuCores?: number;
  ramMb?: number;
  diskGb?: number;
  cpuOvercommit?: number;
  notes?: string;
}

function driverConfigFrom(input: NodeInput): Record<string, string> {
  const cfg: Record<string, string> = {};
  for (const k of [
    "pveNode",
    "storage",
    "bridge",
    "backupStorage",
    "tlsFingerprint",
    "nameservers",
  ] as const) {
    const v = input[k]?.trim();
    if (v) cfg[k] = v;
  }
  return cfg;
}

/** A backup on the pool that holds the disks it protects is lost with that pool. */
function backupStorageProblem(cfg: Record<string, unknown>): string | null {
  const storage = String(cfg.storage ?? "");
  const backups = String(cfg.backupStorage ?? "");
  if (!backups || backups === storage)
    return `Backups would be written to the same storage as the servers' disks (${storage || "unset"}), so a failed pool loses both. Set a separate backup storage, ideally a Proxmox Backup Server on other hardware.`;
  return null;
}

const FIREWALL_OFF =
  "The Proxmox datacenter firewall is off (or INRENT could not read it), so customer firewall rules and IP anti-spoofing are not enforced: one customer could take over another's IP address. Turn it on under Datacenter → Firewall → Options after allowing 8006 and 22 from your admin network (docs/cloud-vps.md, step 4.8).";

/** What makes a Proxmox node unsafe to sell from. Empty when it may accept orders. */
function nodeSafetyProblems(cfg: Record<string, unknown>, firewallEnforced: boolean | undefined) {
  return [backupStorageProblem(cfg), firewallEnforced === true ? null : FIREWALL_OFF].filter(
    (p): p is string => p !== null,
  );
}

/** Proxmox storage types that live on the host's own disks unless marked shared. */
const HOST_STORAGE_TYPES = ["dir", "lvm", "lvmthin", "zfspool", "btrfs"];

/**
 * A different storage ID is not a different failure domain: on a default install "local" (a
 * directory) and "local-lvm" (the thin pool) sit on the same boot disk. Uses the storage type
 * Proxmox reports; without it, flags the default "local" next to a "local-*" disk storage.
 */
export function backupStorageOnHost(
  cfg: Record<string, unknown>,
  info?: { type: string; shared: boolean } | null,
): boolean {
  const storage = String(cfg.storage ?? "");
  const backups = String(cfg.backupStorage ?? "");
  if (!backups || backups === storage) return false; // backupStorageProblem already refuses this.
  if (info?.type) return HOST_STORAGE_TYPES.includes(info.type) && !info.shared;
  return backups === "local" && storage.startsWith("local-");
}

/** Warnings that do not stop a node from accepting orders, but staff should act on. */
function nodeWarnings(
  cfg: Record<string, unknown>,
  info: { firewallEnforced?: boolean; backupStorage?: { type: string; shared: boolean } },
) {
  const onHost = backupStorageOnHost(cfg, info.backupStorage)
    ? `Backups go to ${String(cfg.backupStorage)}, which is on this host's own disks; a disk or host failure loses servers and backups together. Use a Proxmox Backup Server or network storage.`
    : null;
  return [...nodeSafetyProblems(cfg, info.firewallEnforced), ...(onHost ? [onHost] : [])];
}

/**
 * Registers a physical server. For Proxmox the connection is tested first and the hardware is
 * read from the machine itself, so capacity is never typed in by hand.
 */
export async function createVpsNode(adminId: string, input: NodeInput) {
  await requireAdminPermission(adminId, "compute:write");
  const name = input.name.trim().toLowerCase();
  if (!SLUG.test(name))
    throw new ValidationError(
      "Node names use lowercase letters, digits and hyphens, e.g. bom-pve-01.",
    );
  const region = await prisma.vpsRegion.findUnique({ where: { id: input.regionId } });
  if (!region) throw new NotFoundError("Region");
  if ((await prisma.vpsNode.count({ where: { name } })) > 0)
    throw new ConflictError(`A node called "${name}" already exists.`);
  const id = randomUUID();
  const cpuOvercommit = Math.min(8, Math.max(1, input.cpuOvercommit ?? 3));

  if (input.driver === "SIMULATOR") {
    if (!simulatorAllowed())
      throw new ValidationError("Simulator nodes are disabled in production.");
    const cpuCores = Math.max(1, Math.floor(input.cpuCores ?? 16));
    await prisma.vpsNode.create({
      data: {
        id,
        name,
        regionId: region.id,
        driver: "SIMULATOR",
        status: "ONLINE",
        cpuModel: `Simulated — ${cpuCores} cores`,
        cpuCores,
        cpuThreads: cpuCores,
        ramMb: Math.max(2048, Math.floor(input.ramMb ?? 65536)),
        diskGb: Math.max(100, Math.floor(input.diskGb ?? 1000)),
        cpuOvercommit,
        driverConfig: { cpuModel: `Simulated — ${cpuCores} cores` },
        notes: input.notes?.trim() || "SIMULATOR — no real machine.",
        lastSeenAt: new Date(),
      },
    });
    await audit(adminId, "vps.node_created", "vps_node", id, { name, driver: "SIMULATOR" });
    return { id };
  }

  const apiUrl = input.apiUrl?.trim() ?? "";
  if (!/^https?:\/\/[^\s/]+(:\d+)?\/?$/.test(apiUrl))
    throw new ValidationError("API URL looks like https://10.0.0.5:8006 (no path).");
  const token = input.token?.trim() ?? "";
  if (!/^[^@\s]+@[^!\s]+![^=\s]+=[0-9a-f-]{36}$/i.test(token))
    throw new ValidationError(
      "The API token looks like inrent@pve!control=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.",
    );
  const cfg = driverConfigFrom(input);
  if (!cfg.pveNode || !cfg.storage)
    throw new ValidationError("Proxmox node name and storage are required.");
  const backupProblem = backupStorageProblem(cfg);
  if (backupProblem) throw new ValidationError(backupProblem);
  if (apiUrl.startsWith("https://") && !cfg.tlsFingerprint)
    throw new ValidationError(
      "Pin the API certificate: paste its SHA-256 fingerprint (pvenode cert info).",
    );

  const credentialsEnc = encrypt(token, aad.vpsNode(id));
  const row = {
    id,
    name,
    driver: "PROXMOX" as const,
    apiUrl,
    credentialsEnc,
    driverConfig: cfg,
    cpuCores: 0,
    cpuThreads: 0,
    ramMb: 0,
    diskGb: 0,
  };
  let info;
  try {
    info = await driverFor(row).discover();
  } catch (e) {
    throw new ValidationError(
      `Could not connect to Proxmox: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  await prisma.vpsNode.create({
    data: {
      ...row,
      // Remembered for the admin page's backup badge; refreshed by every Test.
      driverConfig: { ...cfg, ...(info.backupStorage ? { backupStorageInfo: info.backupStorage } : {}) },
      regionId: region.id,
      credentialHint: secretHint(token),
      status: "ONLINE",
      accepting: false, // Accept orders only after templates are mapped and a test server worked.
      cpuModel: info.cpuModel,
      cpuCores: info.cpuCores,
      cpuThreads: info.cpuThreads,
      ramMb: info.ramMb,
      diskGb: info.diskGb,
      cpuOvercommit,
      notes: input.notes?.trim() ?? "",
      lastSeenAt: new Date(),
    },
  });
  await audit(adminId, "vps.node_created", "vps_node", id, {
    name,
    driver: "PROXMOX",
    version: info.version,
  });
  // The node starts without accepting orders; the safety problems must be fixed before it can.
  return { id, info, warnings: nodeWarnings(cfg, info) };
}

/** Re-reads a node's hardware and marks it online, or records why it cannot be reached. */
export async function testVpsNode(adminId: string, id: string) {
  await requireAdminPermission(adminId, "compute:write");
  const node = await prisma.vpsNode.findUnique({ where: { id } });
  if (!node) throw new NotFoundError("Node");
  try {
    const info = await driverFor(node).discover();
    const cfg = node.driverConfig as Record<string, unknown>;
    await prisma.vpsNode.update({
      where: { id },
      data: {
        ...(node.driver === "PROXMOX"
          ? {
              driverConfig: {
                ...cfg,
                backupStorageInfo: info.backupStorage ?? null,
              } as Prisma.InputJsonValue,
            }
          : {}),
        cpuModel: info.cpuModel,
        cpuCores: info.cpuCores,
        cpuThreads: info.cpuThreads,
        ramMb: info.ramMb,
        diskGb: info.diskGb,
        lastSeenAt: new Date(),
        lastError: null,
        ...(node.status === "MAINTENANCE" ? {} : { status: "ONLINE" }),
      },
    });
    const warnings = node.driver === "PROXMOX" ? nodeWarnings(cfg, info) : [];
    return { ok: true as const, info, warnings };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await prisma.vpsNode.update({
      where: { id },
      data: {
        lastError: message.slice(0, 500),
        ...(node.status === "MAINTENANCE"
          ? {}
          : { status: e instanceof DriverError && !e.retryable ? "ERROR" : "OFFLINE" }),
      },
    });
    return { ok: false as const, error: message };
  }
}

export async function updateVpsNode(
  adminId: string,
  id: string,
  input: {
    accepting?: boolean;
    maintenance?: boolean;
    /** Shared vCPUs sold per physical core (1-8, clamped). */
    cpuOvercommit?: number;
    /** RAM sold per MB left after the reserve (1-2, clamped). */
    ramOvercommit?: number;
    /** RAM kept out of sale for the host, the INRENT app VM and per-VM overhead (whole MB). */
    reservedRamMb?: number;
    /** Disk kept out of sale for the app VM, templates and thin-pool headroom (whole GB). */
    reservedDiskGb?: number;
    notes?: string;
    token?: string;
    /** Proxmox storage for vzdump backups; must differ from the VM disk storage. */
    backupStorage?: string;
    /**
     * Proxmox storage for customer VM disks (e.g. a new LVM-thin pool). Changes only while the
     * node is not accepting orders and has no live servers; the storage is read from the node
     * before it is saved, and the node's disk size becomes that storage's size.
     */
    storage?: string;
  },
) {
  await requireAdminPermission(adminId, "compute:write");
  const node = await prisma.vpsNode.findUnique({ where: { id } });
  if (!node) throw new NotFoundError("Node");
  const data: Prisma.VpsNodeUpdateInput = {};
  let cfg = node.driverConfig as Record<string, unknown>;
  // A new VM disk storage, proven by reading the node through it (below), or null.
  let storageChange: { from: string; to: string; info: NodeInfo } | null = null;
  if (input.storage !== undefined) {
    if (node.driver !== "PROXMOX")
      throw new ValidationError("Only Proxmox nodes have a VM disk storage setting.");
    const storage = input.storage.trim();
    if (!/^[a-zA-Z][\w.-]*$/.test(storage))
      throw new ValidationError("Enter the Proxmox storage ID, e.g. ssd-data or local-lvm.");
    const from = String(cfg.storage ?? "");
    if (storage !== from) {
      if (input.accepting ?? node.accepting)
        throw new ValidationError(
          "Turn off Accepting on this node first: its VM disk storage can only change while it takes no orders. Afterwards turn Accepting on and create a staff test server to check it.",
        );
      await assertNoLiveServers(prisma, id, from);
      const next = { ...cfg, storage };
      const problem = backupStorageProblem(next);
      if (problem) throw new ValidationError(problem);
      // Prove the storage before saving it: Proxmox must know it on this node, and its size
      // becomes the node's disk. Nothing is saved when this fails.
      let info: NodeInfo;
      try {
        info = await driverFor({ ...node, driverConfig: next as Prisma.JsonValue }).discover();
      } catch (e) {
        throw new ValidationError(
          `Could not read storage "${storage}" on the node: ${e instanceof Error ? e.message : String(e)}. Check the ID under Datacenter → Storage and that it is enabled on this node.`,
        );
      }
      if (info.vmStorage && !info.vmStorage.active)
        throw new ValidationError(
          `Proxmox reports storage "${storage}" as inactive on this node. Enable it (Datacenter → Storage) and try again.`,
        );
      if (info.vmStorage?.content.length && !info.vmStorage.content.includes("images"))
        throw new ValidationError(
          `Storage "${storage}" does not hold disk images (content: ${info.vmStorage.content.join(", ")}). Allow "Disk image" content on it, or use an LVM-thin pool.`,
        );
      if (!(info.diskGb >= 1))
        throw new ValidationError(`Proxmox reports no space on storage "${storage}".`);
      cfg = { ...next, backupStorageInfo: info.backupStorage ?? null };
      data.driverConfig = cfg as Prisma.InputJsonValue;
      storageChange = { from, to: storage, info };
    }
  }
  if (input.backupStorage !== undefined) {
    if (node.driver !== "PROXMOX")
      throw new ValidationError("Only Proxmox nodes have a backup storage.");
    const backupStorage = input.backupStorage.trim();
    if (!/^[a-zA-Z][\w.-]*$/.test(backupStorage))
      throw new ValidationError("Enter the Proxmox storage ID, e.g. pbs or backup-nfs.");
    // What the last Test learned about the old backup storage no longer applies.
    const { backupStorageInfo: _stale, ...rest } = cfg;
    cfg = { ...rest, backupStorage };
    const problem = backupStorageProblem(cfg);
    if (problem) throw new ValidationError(problem);
    data.driverConfig = cfg as Prisma.InputJsonValue;
  }
  if (input.accepting && !node.accepting && node.driver === "PROXMOX") {
    // Selling from a node that cannot enforce isolation or keep real backups is never allowed.
    let firewallEnforced: boolean | undefined;
    try {
      firewallEnforced = (await driverFor({ ...node, driverConfig: cfg as Prisma.JsonValue }).discover())
        .firewallEnforced;
    } catch (e) {
      throw new ValidationError(
        `Could not reach the node to check it: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const problems = nodeSafetyProblems(cfg, firewallEnforced);
    if (problems.length)
      throw new ValidationError(`This node cannot accept orders yet. ${problems.join(" ")}`);
  }
  if (input.accepting !== undefined) data.accepting = input.accepting;
  if (input.maintenance !== undefined) data.status = input.maintenance ? "MAINTENANCE" : "OFFLINE"; // The next metrics run brings it back online.
  const sizing: Partial<Pick<VpsNodeSizing, CapacityField>> = {};
  for (const [field, kind] of [
    ["cpuOvercommit", "cpu"],
    ["ramOvercommit", "ram"],
  ] as const) {
    const v = input[field];
    if (v === undefined) continue;
    const clamped = clampVpsOvercommit(kind, v);
    if (clamped === null)
      throw new ValidationError(
        field === "cpuOvercommit"
          ? "Shared vCPUs per core must be a number from 1 to 8."
          : "RAM overcommit must be a number from 1 to 2.",
      );
    sizing[field] = clamped;
  }
  for (const field of ["reservedRamMb", "reservedDiskGb"] as const) {
    const v = input[field];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v))
      throw new ValidationError(
        field === "reservedRamMb"
          ? "Reserved RAM must be a whole number of MB."
          : "Reserved disk must be a whole number of GB.",
      );
    sizing[field] = v;
  }
  if (input.notes !== undefined) data.notes = input.notes.slice(0, 1000);
  if (input.token) {
    if (node.driver !== "PROXMOX")
      throw new ValidationError("Only Proxmox nodes have an API token.");
    data.credentialsEnc = encrypt(input.token.trim(), aad.vpsNode(id));
    data.credentialHint = secretHint(input.token.trim());
  }
  // Capacity is checked and saved with the node locked, the way orders and resizes take it
  // (instances.ts pickNode, manage.ts resize): a concurrent order cannot slip in between.
  const { capacityChanges, diskGbChange } = await prisma.$transaction(async (tx) => {
    const changes: Partial<Record<CapacityField, { from: number; to: number }>> = {};
    let diskGbChange: { from: number; to: number } | null = null;
    if (Object.keys(sizing).length || storageChange) {
      await tx.$queryRaw`SELECT id FROM "VpsNode" WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.vpsNode.findUnique({ where: { id } });
      if (!current) throw new NotFoundError("Node");
      const hw = storageChange?.info;
      if (storageChange) {
        // Again under the lock, so an order or a staff toggle cannot slip in since the check above.
        if (input.accepting ?? current.accepting)
          throw new ValidationError(
            "Turn off Accepting on this node first: its VM disk storage can only change while it takes no orders.",
          );
        await assertNoLiveServers(tx, id, storageChange.from);
      }
      const after: VpsNodeSizing = {
        ...current,
        ...(hw ? { ramMb: hw.ramMb, diskGb: hw.diskGb } : {}),
        ...sizing,
      };
      if (hw || sizing.reservedRamMb !== undefined || sizing.reservedDiskGb !== undefined) {
        const problem = vpsReserveProblem(after);
        if (problem)
          throw new ValidationError(
            hw
              ? `Storage "${storageChange!.to}" has ${hw.diskGb} GB. ${problem} Lower the reserve in Capacity first.`
              : problem,
          );
      }
      if (hw) {
        data.cpuModel = hw.cpuModel;
        data.cpuCores = hw.cpuCores;
        data.cpuThreads = hw.cpuThreads;
        data.ramMb = hw.ramMb;
        data.diskGb = hw.diskGb;
        data.lastSeenAt = new Date();
        data.lastError = null;
        if (current.status !== "MAINTENANCE" && input.maintenance === undefined) data.status = "ONLINE";
        diskGbChange = { from: current.diskGb, to: hw.diskGb };
      }
      const cap = (await nodeCapacity(tx, current.regionId)).find((c) => c.id === id);
      if (cap) {
        const problem = vpsCapacityShrinkProblem(current, after, cap.sold);
        if (problem) throw new ValidationError(problem);
      }
      for (const field of CAPACITY_FIELDS) {
        const to = sizing[field];
        if (to === undefined || to === current[field]) continue;
        changes[field] = { from: current[field], to };
        data[field] = to;
      }
    }
    await tx.vpsNode.update({ where: { id }, data });
    return { capacityChanges: changes, diskGbChange };
  });
  // Capacity fields are recorded as before → after (only those that changed); the token never is.
  // A new VM disk storage is recorded with the disk size it brought.
  const {
    token,
    cpuOvercommit: _cpu,
    ramOvercommit: _ram,
    reservedRamMb: _resRam,
    reservedDiskGb: _resDisk,
    storage: _storage,
    ...rest
  } = input;
  await audit(adminId, "vps.node_updated", "vps_node", id, {
    ...rest,
    ...(token ? { token: "(rotated)" } : {}),
    ...(Object.keys(capacityChanges).length ? { capacity: capacityChanges } : {}),
    ...(storageChange
      ? {
          storage: { from: storageChange.from, to: storageChange.to },
          ...(diskGbChange ? { diskGb: diskGbChange } : {}),
        }
      : {}),
  });
}

/** Refuses a VM disk storage change while the node has servers: their disks stay where they are. */
async function assertNoLiveServers(
  db: Pick<typeof prisma, "vpsInstance">,
  nodeId: string,
  storage: string,
) {
  const live = await db.vpsInstance.count({ where: { nodeId, deletedAt: null } });
  if (live)
    throw new ValidationError(
      `This node has ${live} server${live === 1 ? "" : "s"} (staff test servers included) whose disks are on ${storage || "the current storage"}. The VM disk storage can only change on a node without servers: delete them first (Admin → Cloud VPS → Servers), or add the new storage as a new node.`,
    );
}

type CapacityField = "cpuOvercommit" | "ramOvercommit" | "reservedRamMb" | "reservedDiskGb";
const CAPACITY_FIELDS: readonly CapacityField[] = [
  "cpuOvercommit",
  "ramOvercommit",
  "reservedRamMb",
  "reservedDiskGb",
];

/**
 * Maps (or with templateRef = null, unmaps) an image to a template on a node.
 *
 * `license` says how the OS in that template is licensed. Linux templates are always NONE. A
 * Windows template is EVALUATION (built from Microsoft's evaluation media: staff test servers
 * only, never customers) unless staff explicitly mark it LICENSED, which they may only do for a
 * template built from SPLA-licensed media. Omitted: an existing mapping keeps its licence, a new
 * Windows one is EVALUATION.
 */
export async function setVpsNodeTemplate(
  adminId: string,
  nodeId: string,
  imageId: string,
  templateRef: string | null,
  license?: VpsImageLicense,
) {
  await requireAdminPermission(adminId, "compute:write");
  const [node, image] = await Promise.all([
    prisma.vpsNode.findUnique({ where: { id: nodeId } }),
    prisma.vpsImage.findUnique({ where: { id: imageId } }),
  ]);
  if (!node) throw new NotFoundError("Node");
  if (!image) throw new NotFoundError("Image");
  if (license !== undefined && !["NONE", "EVALUATION", "LICENSED"].includes(license))
    throw new ValidationError("Licence must be NONE, EVALUATION or LICENSED.");
  const windows = isWindowsImage(image);
  if (!windows && license && license !== "NONE")
    throw new ValidationError("Only Windows templates have a licence mode.");
  if (windows && license === "NONE")
    throw new ValidationError(
      "A Windows template is either an evaluation build (staff test servers only) or licensed under SPLA.",
    );
  const ref = templateRef?.trim() ?? "";
  let saved: VpsImageLicense | null = null;
  let previousLicense: VpsImageLicense | null = null;
  if (!ref) {
    await prisma.vpsNodeImage.deleteMany({ where: { nodeId, imageId } });
  } else {
    if (node.driver === "PROXMOX" && !/^\d{3,9}$/.test(ref))
      throw new ValidationError(
        "For Proxmox, the template is the VMID of a cloud-init template, e.g. 9000.",
      );
    const existing = await prisma.vpsNodeImage.findUnique({
      where: { nodeId_imageId: { nodeId, imageId } },
      select: { license: true, templateRef: true },
    });
    // A mapping keeps its licence only while it points at the same template. Re-pointing a Windows
    // mapping (to the evaluation VMID, say) falls back to EVALUATION unless the caller explicitly
    // confirms LICENSED, so a swap can never leave an evaluation build customer-sellable.
    const refChanged = !!existing && existing.templateRef !== ref;
    previousLicense = existing ? effectiveLicense(image, existing.license) : null;
    saved = windows
      ? (license ?? (existing && !refChanged ? previousLicense! : "EVALUATION"))
      : "NONE";
    await prisma.vpsNodeImage.upsert({
      where: { nodeId_imageId: { nodeId, imageId } },
      create: { nodeId, imageId, templateRef: ref, license: saved },
      update: { templateRef: ref, license: saved },
    });
  }
  await audit(adminId, "vps.template_mapped", "vps_node", nodeId, {
    imageId,
    templateRef: ref || null,
    license: saved,
  });
  // Marking a template LICENSED is the one thing that can open Windows to customers: always audited.
  if (windows && saved === "LICENSED")
    await audit(adminId, "vps.windows_template_licensed", "vps_node", nodeId, {
      imageId,
      templateRef: ref,
      previousLicense,
    });
}

// ── IP pool ──────────────────────────────────────────────────────────────────

function ipToInt(ip: string): number {
  return ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
}
function intToIp(n: number): string {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
}

/**
 * Expands "203.0.113.10-203.0.113.73" or "203.0.113.0/26" into usable host addresses. For a CIDR
 * the network, broadcast and gateway addresses are skipped.
 */
export function expandIpRange(spec: string, gateway?: string | null): string[] {
  const s = spec.trim();
  let first: number;
  let last: number;
  const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(s);
  const range = /^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (cidr) {
    const [, base, bitsStr] = cidr;
    const bits = Number(bitsStr);
    if (isIP(base!) !== 4 || bits < 20 || bits > 30)
      throw new ValidationError("Use a CIDR between /20 and /30, e.g. 203.0.113.0/26.");
    const size = 2 ** (32 - bits);
    const network = Math.floor(ipToInt(base!) / size) * size;
    first = network + 1;
    last = network + size - 2;
  } else if (range) {
    if (isIP(range[1]!) !== 4 || isIP(range[2]!) !== 4)
      throw new ValidationError("Not a valid IPv4 range.");
    first = ipToInt(range[1]!);
    last = ipToInt(range[2]!);
  } else {
    throw new ValidationError(
      'Enter a range like "203.0.113.10-203.0.113.73" or a CIDR like "203.0.113.0/26".',
    );
  }
  if (last < first) throw new ValidationError("The range ends before it starts.");
  if (last - first + 1 > 4096) throw new ValidationError("Add at most 4096 addresses at a time.");
  const gw = gateway ? ipToInt(gateway) : -1;
  const out: string[] = [];
  for (let n = first; n <= last; n++) if (n !== gw) out.push(intToIp(n));
  return out;
}

export async function addVpsIpRange(
  adminId: string,
  input: { regionId: string; range: string; gateway: string; prefixLen: number },
) {
  await requireAdminPermission(adminId, "compute:write");
  const region = await prisma.vpsRegion.findUnique({ where: { id: input.regionId } });
  if (!region) throw new NotFoundError("Region");
  const gateway = input.gateway.trim();
  if (isIP(gateway) !== 4) throw new ValidationError("Enter the IPv4 gateway for these addresses.");
  if (!Number.isInteger(input.prefixLen) || input.prefixLen < 8 || input.prefixLen > 32)
    throw new ValidationError("Prefix length must be between 8 and 32.");
  const addresses = expandIpRange(input.range, gateway);
  const result = await prisma.vpsIpAddress.createMany({
    data: addresses.map((address) => ({
      regionId: region.id,
      address,
      gateway,
      prefixLen: input.prefixLen,
    })),
    skipDuplicates: true,
  });
  await audit(adminId, "vps.ips_added", "vps_region", region.id, {
    range: input.range,
    added: result.count,
    skipped: addresses.length - result.count,
  });
  return { added: result.count, skipped: addresses.length - result.count };
}

/** Removes free addresses of a range from the pool. Assigned ones are never touched. */
export async function removeFreeVpsIps(
  adminId: string,
  input: { regionId: string; range: string },
) {
  await requireAdminPermission(adminId, "compute:write");
  const addresses = expandIpRange(input.range);
  const result = await prisma.vpsIpAddress.deleteMany({
    where: {
      regionId: input.regionId,
      address: { in: addresses },
      status: { in: ["FREE", "QUARANTINE"] },
    },
  });
  await audit(adminId, "vps.ips_removed", "vps_region", input.regionId, {
    range: input.range,
    removed: result.count,
  });
  return { removed: result.count };
}

// ── Plans and images ─────────────────────────────────────────────────────────

/** Plan prices are in paise: monthly ₹0.50–₹10,00,000; hourly (optional) ₹0.01 up to the monthly price. */
function checkPlanPrices(input: { priceMonthlyCents?: number | null; priceHourlyCents?: number | null }) {
  const m = input.priceMonthlyCents;
  if (m !== undefined && m !== null && (!Number.isInteger(m) || m < 50 || m > 100_000_000))
    throw new ValidationError("Monthly price must be between ₹0.50 and ₹10,00,000.");
  const h = input.priceHourlyCents;
  if (h !== undefined && h !== null) {
    if (!Number.isInteger(h) || h < 1 || h > 10_000_000) throw new ValidationError("Hourly price must be between ₹0.01 and ₹1,00,000.");
    if (m !== undefined && m !== null && h > m) throw new ValidationError("The hourly price cannot be more than the monthly price.");
  }
}

export async function updateVpsPlan(
  adminId: string,
  id: string,
  input: {
    priceMonthlyCents?: number | null;
    priceHourlyCents?: number | null;
    active?: boolean;
    tagline?: string;
    /** Disk and network limits (null = unlimited); servers get them when built, reinstalled or resized. */
    limits?: VpsPlanLimits;
    /**
     * Optional Windows Server licence add-on per month in paise (SPLA); null means the licence is
     * included in the plan price. Windows orders still require the customer setting and a LICENSED
     * template.
     */
    windowsLicenseMonthlyCents?: number | null;
  },
) {
  await requireAdminPermission(adminId, "compute:write");
  checkPlanPrices(input);
  const w = input.windowsLicenseMonthlyCents;
  if (w !== undefined && w !== null && (!Number.isInteger(w) || w < 0 || w > 10_000_000))
    throw new ValidationError("The Windows licence add-on must be between ₹0 and ₹1,00,000 a month.");
  if (input.limits) {
    const problem = planLimitsProblem(input.limits);
    if (problem) throw new ValidationError(problem);
  }
  if (input.priceHourlyCents !== undefined && input.priceHourlyCents !== null && input.priceMonthlyCents === undefined) {
    const current = await prisma.vpsPlan.findUnique({ where: { id }, select: { priceMonthlyCents: true } });
    checkPlanPrices({ priceMonthlyCents: current?.priceMonthlyCents ?? null, priceHourlyCents: input.priceHourlyCents });
  }
  // Existing servers keep the price they were ordered at; a change applies to new orders.
  await prisma.vpsPlan.update({
    where: { id },
    data: {
      priceMonthlyCents: input.priceMonthlyCents,
      priceHourlyCents: input.priceHourlyCents,
      active: input.active,
      tagline: input.tagline,
      windowsLicenseMonthlyCents: input.windowsLicenseMonthlyCents,
      ...(input.limits
        ? Object.fromEntries(VPS_PLAN_LIMIT_FIELDS.map((k) => [k, input.limits![k] ?? null]))
        : {}),
    },
  });
  await audit(adminId, "vps.plan_updated", "vps_plan", id, input as Prisma.InputJsonValue);
}

export async function createVpsPlan(
  adminId: string,
  input: {
    slug: string;
    name: string;
    category: VpsCategory;
    vcpu: number;
    ramMb: number;
    diskGb: number;
    bandwidthGb: number;
    priceMonthlyCents: number | null;
    priceHourlyCents?: number | null;
    tagline?: string;
  },
) {
  await requireAdminPermission(adminId, "compute:write");
  checkPlanPrices(input);
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG.test(slug))
    throw new ValidationError("Plan slugs use lowercase letters, digits and hyphens.");
  for (const [k, v, min, max] of [
    ["vCPU", input.vcpu, 1, 128],
    ["RAM (MB)", input.ramMb, 512, 1_048_576],
    ["Disk (GB)", input.diskGb, 10, 20_000],
    ["Transfer (GB)", input.bandwidthGb, 0, 1_000_000],
  ] as const) {
    if (!Number.isInteger(v) || v < min || v > max)
      throw new ValidationError(`${k} must be a whole number between ${min} and ${max}.`);
  }
  const max = await prisma.vpsPlan.aggregate({ _max: { sortOrder: true } });
  try {
    const p = await prisma.vpsPlan.create({
      data: {
        ...input,
        slug,
        name: input.name.trim(),
        tagline: input.tagline?.trim() ?? "",
        sortOrder: (max._max.sortOrder ?? 0) + 1,
      },
    });
    await audit(adminId, "vps.plan_created", "vps_plan", p.id, { slug });
    return p.id;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")
      throw new ConflictError(`Plan "${slug}" already exists.`);
    throw e;
  }
}

export async function setVpsImageEnabled(adminId: string, id: string, enabled: boolean) {
  await requireAdminPermission(adminId, "compute:write");
  await prisma.vpsImage.update({ where: { id }, data: { enabled } });
  await audit(adminId, enabled ? "vps.image_enabled" : "vps.image_disabled", "vps_image", id);
}

// ── Interventions on a customer server ───────────────────────────────────────

export async function adminVpsInstanceAction(
  adminId: string,
  id: string,
  action: "suspend" | "unsuspend" | "delete",
) {
  await requireAdminPermission(adminId, "compute:write");
  const inst = await prisma.vpsInstance.findFirst({
    where: { id, deletedAt: null },
    include: { jobs: { where: { status: { in: ["QUEUED", "RUNNING"] } }, select: { id: true } } },
  });
  if (!inst) throw new NotFoundError("Server");
  if (action !== "delete" && inst.jobs.length)
    throw new ConflictError("Another operation is running on this server.");
  if (action === "suspend" && inst.status === "SUSPENDED") {
    if (inst.suspendedReason !== "billing") throw new ConflictError("Already suspended.");
    // A staff hold on a server the wallet suspended: it stays off, a top-up no longer starts it,
    // and the lifecycle policy no longer deletes it. Staff resume it themselves.
    const held = await prisma.vpsInstance.updateMany({
      where: { id: inst.id, status: "SUSPENDED", suspendedReason: "billing" },
      data: { suspendedReason: "admin" },
    });
    if (held.count === 0) throw new ConflictError("Already suspended.");
    await audit(adminId, "vps.admin_hold", "vps_instance", inst.id, { name: inst.name }, inst.organizationId);
    // The customer was told a top-up starts it again and when it would be deleted: neither holds
    // any more. Tell them (the billing contacts who got those emails) and their integrations.
    await emitServerEvent("server.suspended", inst.organizationId, inst.id, {
      reason: "admin",
      scheduled_deletion_at: null,
    });
    await notify({
      organizationId: inst.organizationId,
      type: "vps.suspended",
      title: `${inst.name} is now held by INRENT`,
      body: "INRENT staff are holding this suspended server. Adding credits no longer starts it, and it will not be deleted automatically. Its disk is kept. Contact support to get it running again.",
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-held:${inst.id}:${Date.now()}`,
      email: { audience: "billing", actionLabel: "Contact support", actionLink: "/dashboard/support" },
    });
    return;
  }
  if (action === "unsuspend" && inst.status !== "SUSPENDED")
    throw new ConflictError("This server is not suspended.");
  if (action === "delete") {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${inst.id}::uuid FOR UPDATE`;
      const { status } = await tx.vpsInstance.findUniqueOrThrow({ where: { id: inst.id }, select: { status: true } });
      // A server that was never built is refunded, also when staff delete it.
      if (await neverBuilt(tx, inst.id, status)) await refundUnbuiltServer(tx, inst.id);
      await tx.vpsJob.updateMany({
        where: { instanceId: inst.id, status: "QUEUED" },
        data: {
          status: "FAILED",
          error: "Cancelled: server deleted by staff",
          finishedAt: new Date(),
        },
      });
      await tx.vpsInstance.update({ where: { id: inst.id }, data: { status: "DELETING" } });
      await tx.vpsJob.create({
        data: {
          kind: "instance.delete",
          instanceId: inst.id,
          organizationId: inst.organizationId,
          payload: { reason: "staff" },
        },
      });
    });
  } else if (action === "unsuspend") {
    // Free inside its paid period; otherwise a new month is paid first, or the server waits for the
    // wallet to cover one.
    if ((await releaseHeldServer(inst.id)) === null)
      throw new ConflictError("The server changed meanwhile. Reload the page.");
  } else {
    await prisma.vpsJob.create({
      data: {
        kind: "instance.suspend",
        instanceId: inst.id,
        organizationId: inst.organizationId,
        payload: { reason: "admin" },
      },
    });
  }
  await audit(
    adminId,
    `vps.admin_${action}`,
    "vps_instance",
    inst.id,
    { name: inst.name },
    inst.organizationId,
  );
}

// ── Job controls ─────────────────────────────────────────────────────────────

async function jobForControl(jobId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new NotFoundError("Job");
  const job = await prisma.vpsJob.findUnique({
    where: { id: jobId },
    include: { instance: { select: { id: true, name: true, status: true, deletedAt: true } } },
  });
  if (!job) throw new NotFoundError("Job");
  return job;
}

/**
 * Staff: runs a failed job again from its first attempt (see retryBlocker for which ones). The
 * server is put back where the job expects it: a failed delete goes back to "deleting", a failed
 * snapshot delete marks the copy as being deleted again. Audited.
 */
export async function retryVpsJob(adminId: string, jobId: string): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const job = await jobForControl(jobId);
  const newest = job.instanceId
    ? await prisma.vpsJob.findFirst({
        where: { instanceId: job.instanceId },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      })
    : null;
  const blocker = retryBlocker(job, job.instance, newest?.id === job.id);
  if (blocker) throw new ConflictError(blocker);
  await prisma.$transaction(async (tx) => {
    const moved = await tx.vpsJob.updateMany({
      where: { id: job.id, status: "FAILED" },
      data: {
        status: "QUEUED",
        attempts: 0,
        runAt: new Date(),
        lockedAt: null,
        finishedAt: null,
        error: null,
        result: Prisma.DbNull,
      },
    });
    if (!moved.count) throw new ConflictError("The job changed meanwhile. Reload the page.");
    if (job.kind === "instance.delete")
      await tx.vpsInstance.updateMany({
        where: { id: job.instanceId!, status: "ERROR", deletedAt: null },
        data: { status: "DELETING" },
      });
    if (job.kind === "snapshot.delete") {
      const snapshotId = String((job.payload as Record<string, unknown>).snapshotId ?? "");
      await tx.vpsSnapshot.updateMany({
        where: { id: snapshotId, status: { in: ["READY", "ERROR"] } },
        data: { status: "DELETING" },
      });
    }
    await recordAudit(
      {
        organizationId: job.organizationId,
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_job_retried",
        targetType: "vps_job",
        targetId: job.id,
        metadata: {
          kind: job.kind,
          instanceId: job.instanceId,
          server: job.instance?.name ?? null,
          attempts: job.attempts,
          error: job.error?.slice(0, 500) ?? null,
        },
      },
      tx,
    );
  });
}

/**
 * Staff: cancels a job that has not started (or is waiting to retry). It ends FAILED with
 * "Cancelled by INRENT staff.", and the server is tidied up exactly as if the job had used all its
 * attempts (onVpsJobExhausted): a cancelled build ends in ERROR, frees its address only when no VM
 * was made yet, emails the org's admins "could not be created" and fires server.failed; a
 * cancelled reinstall puts the server in ERROR (no more renewals) and fires server.failed, even though
 * the VM was not touched; a cancelled resize gives the reservation back; a cancelled backup or
 * snapshot marks the copy failed (a backup fires backup.failed); a cancelled suspend, unsuspend or
 * other job leaves the server as it was and only sets lastError. A root password the job carried
 * is wiped. Deletes cannot be cancelled. Audited.
 */
export async function cancelVpsJob(adminId: string, jobId: string): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const job = await jobForControl(jobId);
  if (job.status !== "QUEUED")
    throw new ConflictError(
      job.status === "RUNNING"
        ? "The job is running now and cannot be cancelled. Wait for it to finish or fail."
        : "Only a queued job can be cancelled.",
    );
  const blocker = cancelBlocker(job.kind);
  if (blocker) throw new ConflictError(blocker);
  const error = "Cancelled by INRENT staff.";
  // Guarded on QUEUED: a worker that claimed it a moment ago keeps it.
  const moved = await prisma.$executeRaw`
    UPDATE "VpsJob" SET status = 'FAILED', error = ${error}, "finishedAt" = now(),
      payload = payload - 'rootPasswordEnc'
    WHERE id = ${job.id}::uuid AND status = 'QUEUED'`;
  if (!moved) throw new ConflictError("The job started meanwhile and cannot be cancelled now.");
  await recordAudit({
    organizationId: job.organizationId,
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_job_cancelled",
    targetType: "vps_job",
    targetId: job.id,
    metadata: {
      kind: job.kind,
      instanceId: job.instanceId,
      server: job.instance?.name ?? null,
      attempts: job.attempts,
    },
  });
  await onVpsJobExhausted(
    {
      id: job.id,
      kind: job.kind,
      instanceId: job.instanceId,
      organizationId: job.organizationId,
      payload: (job.payload ?? {}) as Record<string, unknown>,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
    },
    error,
  );
}

/**
 * Staff acceptance test: creates a free server (price 0) in the admin's own first organization,
 * in any region including ones hidden from customers. Used to prove new hardware before opening
 * orders. Shown as a normal server in that organization's console.
 */
export async function adminCreateTestServer(
  adminId: string,
  /**
   * `iso`: a blank test server installed from that library ISO (any library ISO, staff only).
   * `plan` or `custom` (exactly one): a custom size inside the custom limits, with any image,
   * even while custom sizes are not on sale.
   */
  input: { name: string; region: string; image: string; plan?: string; custom?: VpsCustomSpec; iso?: string },
) {
  await requireAdminPermission(adminId, "compute:write");
  const membership = await prisma.membership.findFirst({
    where: { userId: adminId, organization: { deletedAt: null } },
    orderBy: { createdAt: "asc" },
  });
  if (!membership) throw new NotFoundError("Organization");
  const r = await createInstance(
    adminId,
    membership.organizationId,
    input,
    {},
    { staffTest: true },
  );
  await audit(
    adminId,
    "vps.admin_test_server",
    "vps_instance",
    r.instance.id,
    {
      region: input.region,
      plan: input.plan ?? null,
      ...(input.custom ? { custom: { ...input.custom } } : {}),
      ...(input.iso ? { iso: input.iso } : {}),
    },
    membership.organizationId,
  );
  return { id: r.instance.id, name: r.instance.name, rootPassword: r.rootPassword };
}

// ── Per-organization abuse controls ──────────────────────────────────────────

export interface OrgVpsPolicyInput {
  /** Open outbound TCP port 25 on all of the organization's servers. */
  allowOutboundSmtp: boolean;
  /** Servers the organization may run; null = the platform default (new-account cap, then VPS_MAX_PER_ORG). */
  serverLimit: number | null;
  /** Servers it may create per rolling 24 hours; null = "vps.daily_create_cap". */
  dailyCreateLimit: number | null;
}

/** Staff: an organization's Cloud VPS abuse controls and the limits that apply to it now. */
export async function getOrgVpsPolicy(adminId: string, organizationId: string) {
  await requireAdminPermission(adminId, "compute:read");
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      vpsAllowOutboundSmtp: true,
      vpsServerLimit: true,
      vpsDailyCreateLimit: true,
      _count: { select: { vpsInstances: { where: { deletedAt: null } } } },
    },
  });
  if (!org) throw new NotFoundError("Organization");
  return {
    allowOutboundSmtp: org.vpsAllowOutboundSmtp,
    serverLimit: org.vpsServerLimit,
    dailyCreateLimit: org.vpsDailyCreateLimit,
    servers: org._count.vpsInstances,
    effective: await orgVpsLimits(organizationId),
  };
}

/**
 * Staff: sets an organization's Cloud VPS abuse controls. Changing the SMTP setting re-pushes the
 * firewall of every server the organization has (background jobs; the hourly janitor queues them
 * again until one has worked for each server). Limits only affect new orders: servers above a
 * lowered limit keep running.
 */
export async function setOrgVpsPolicy(
  adminId: string,
  organizationId: string,
  input: OrgVpsPolicyInput,
): Promise<{ queued: number }> {
  await requireAdminPermission(adminId, "compute:write");
  const limit = (v: number | null, what: string, min: number) => {
    if (v === null) return null;
    if (!Number.isInteger(v) || v < min || v > VPS_MAX_ORG_OVERRIDE)
      throw new ValidationError(
        `${what}: enter a whole number from ${min} to ${VPS_MAX_ORG_OVERRIDE}, or leave it empty for the default.`,
      );
    return v;
  };
  const serverLimit = limit(input.serverLimit, "Server limit", 0);
  const dailyCreateLimit = limit(input.dailyCreateLimit, "Servers per 24 hours", 1);
  const before = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { vpsAllowOutboundSmtp: true, vpsServerLimit: true, vpsDailyCreateLimit: true, deletedAt: true },
  });
  if (!before || before.deletedAt) throw new NotFoundError("Organization");
  const smtpChanged = before.vpsAllowOutboundSmtp !== input.allowOutboundSmtp;
  await prisma.$transaction(async (tx) => {
    await tx.organization.update({
      where: { id: organizationId },
      data: {
        vpsAllowOutboundSmtp: input.allowOutboundSmtp,
        vpsServerLimit: serverLimit,
        vpsDailyCreateLimit: dailyCreateLimit,
        ...(smtpChanged ? { vpsNetworkPolicyAt: new Date() } : {}),
      },
    });
    await recordAudit(
      {
        organizationId,
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_org_policy_updated",
        targetType: "organization",
        targetId: organizationId,
        metadata: {
          from: {
            allowOutboundSmtp: before.vpsAllowOutboundSmtp,
            serverLimit: before.vpsServerLimit,
            dailyCreateLimit: before.vpsDailyCreateLimit,
          },
          to: { allowOutboundSmtp: input.allowOutboundSmtp, serverLimit, dailyCreateLimit },
        },
      },
      tx,
    );
  });
  return { queued: smtpChanged ? await reconcileNetworkPolicy({ organizationId }) : 0 };
}
