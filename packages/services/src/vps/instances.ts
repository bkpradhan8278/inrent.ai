import { randomBytes } from "node:crypto";
import {
  applyVpsDiscount,
  CUSTOM_OS_IMAGE,
  customMinFor,
  customPriceCents,
  customWindowsAddonCents,
  defaultFirewallRules,
  effectiveLicense,
  formatMoney,
  guestOsOf,
  isWindowsImage,
  newVpsPeriod,
  nextVpsPeriod,
  paiseToNano,
  planImageProblem,
  remoteAccessRule,
  VPS_MAX_IPS_PER_SERVER,
  vpsNodeCapacityFigures,
  type ProvisionStage,
  type ProvisionTrack,
  type VpsCustomSpec,
  type VpsDiscountedPrice,
  type VpsNodeSold,
} from "@inrent/core";
import type { Prisma, VpsImageLicense } from "@inrent/db";
import { prisma, type TransactionClient, type VpsInstanceStatus } from "@inrent/db";
import { recordAudit } from "../audit";
import { isPlatformAdminWith, requireOrgPermission } from "../authz";
import { getBalance } from "../billing";
import { ForbiddenError, NotFoundError, ServiceError, ValidationError } from "../errors";
import { aad, encrypt } from "../secrets";
import { emitServerEvent } from "./events";
import { blankInstallNodes, ISO_PAID_ONLY, isoFeaturesAllowed, loadDriversIso, usableIso } from "./isoAccess";
import { customServerOffer, getVpsCustomPricing } from "./customPricing";
import { ASSIGNED_IP, heldIp, notEnoughIps, takeFreeIps } from "./ipPool";
import { openIpHoldings } from "./abuse/holdings";
import { busyVpsJobWhere } from "./lanes";
import { getIpv4MonthlyCents } from "./ipPrice";
import {
  chooseDiscount,
  EXTRA_IPS_NOT_FOR_SALE,
  extraIpCount,
  resolveOrderSize,
  sizeChoiceOf,
  type OrderDiscountContext,
} from "./orderPrice";
import { assertCanCreateServer } from "./limits";
import { effectiveMonthlyCents, orderRequiredNano, periodCost } from "./pricing";
import {
  afterVpsCharge,
  BILLABLE,
  assertAgreedPrice,
  chargeVps,
  insufficientCredits,
  lockWallet,
  neverBuilt,
  payFailedServerAgain,
  periodDescription,
  refundUnbuiltServer,
  vpsPeriodKey,
} from "./billing";
import { startProvisionData, trackOf } from "./provision";
import { nodeStorageHealth, STORAGE_FULL_PLACEMENT } from "./storage";
import { serializeTraffic } from "./traffic";
import { generateWindowsPassword, getWindowsCustomerEnabled, templateAllowed } from "./windows";

/**
 * Cloud VPS lifecycle from the control plane's side. Nothing here talks to a hypervisor: it
 * validates, checks the wallet, records intent and enqueues a VpsJob in one transaction. The
 * worker (jobs.ts) carries the job out through the node's VirtDriver and writes the result back.
 */

export const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class ConflictError extends ServiceError {
  constructor(message: string) {
    super("conflict", message, 409);
  }
}

export class UnavailableError extends ServiceError {
  constructor(message: string) {
    super("unavailable", message, 503);
  }
}

export interface ActorMeta {
  ipHash?: string | null;
  userAgent?: string | null;
}

export const instanceInclude = {
  region: true,
  image: true,
  plan: true,
  coupon: { select: { name: true } },
  iso: { select: { id: true, name: true, family: true } },
  traffic: { select: { month: true, usedBytes: true, slowedAt: true } },
  node: { select: { name: true, driver: true, driverConfig: true } },
  // The primary address first; one that is being removed is not the server's any more.
  ips: { where: heldIp, orderBy: [{ isPrimary: "desc" }, { address: "asc" }] },
  jobs: {
    // Busy jobs only: a queued automatic backup does not block (or show) — actions overtake it.
    where: busyVpsJobWhere,
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { kind: true },
  },
} satisfies Prisma.VpsInstanceInclude;

export type InstanceRow = Prisma.VpsInstanceGetPayload<{ include: typeof instanceInclude }>;

/** The resolvers a server's own network setup should use (the node's, as cloud-init would set). */
export function nameserversOf(node: { driverConfig?: unknown } | null | undefined): string[] {
  const cfg = (node?.driverConfig ?? {}) as { nameservers?: unknown };
  const list = typeof cfg.nameservers === "string" && cfg.nameservers.trim() ? cfg.nameservers : "1.1.1.1 8.8.8.8";
  return list.split(/[\s,]+/).filter(Boolean);
}

/** When a server's next month starts and what it costs. */
function renewalOf(row: InstanceRow) {
  if (row.orderRefundedAt || row.status === "DELETING" || row.status === "DELETED") return null;
  const now = new Date();
  const renews = BILLABLE.includes(row.status) || row.status === "PROVISIONING" || row.billedThrough > now;
  // A suspended or failed server whose month is over pays a new one from the day it starts again.
  const next = nextVpsPeriod(row.billingAnchorAt, row.billedThrough);
  return {
    at: row.billedThrough.toISOString(),
    amountCents: periodCost(row, renews ? next : newVpsPeriod(now), next).totalCents,
  };
}

export function serializeInstance(row: InstanceRow, opts: { staff?: boolean } = {}) {
  // A blank server (installed from an ISO) has no image.
  const image = row.image ?? CUSTOM_OS_IMAGE;
  const ip = row.ips.find((i) => i.isPrimary);
  const extraIpsMonthlyCents = row.ips.reduce((s, i) => s + (i.isPrimary ? 0 : (i.priceMonthlyCents ?? 0)), 0);
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    status: row.status,
    /** A job that is queued or running for this server, e.g. "instance.power". */
    pendingJob: row.jobs[0]?.kind ?? null,
    category: row.category,
    vcpu: row.vcpu,
    ramMb: row.ramMb,
    diskGb: row.diskGb,
    bandwidthGb: row.bandwidthGb,
    /** Transfer used this month (inbound and outbound), against bandwidthGb. */
    traffic: serializeTraffic(row.traffic),
    /** The primary public IPv4. */
    ipv4: ip?.address ?? null,
    /** Every public IPv4 of the server, the primary one first. */
    ips: row.ips.map((i) => ({
      id: i.id,
      address: i.address,
      primary: i.isPrimary,
      /** Null for the primary address: it is part of the server price. */
      priceMonthlyCents: i.isPrimary ? null : (i.priceMonthlyCents ?? 0),
      paidThrough: i.isPrimary ? null : (i.paidThrough?.toISOString() ?? null),
      /** The address works inside the server (the primary is set up by the build). */
      configured: i.isPrimary || i.configuredAt !== null,
      note: i.configNote,
    })),
    region: { slug: row.region.slug, name: row.region.name, city: row.region.city },
    // Licence-safe: never the template's licence mode or its hypervisor reference.
    image: {
      slug: image.slug,
      name: image.name,
      family: image.family,
      os: guestOsOf(row.image),
      defaultUser: image.defaultUser,
    },
    /** Created with an empty disk and installed from an ISO by the customer (no image, no INRENT password). */
    blank: row.imageId === null,
    /**
     * What the server boots: "DISK", "ISO" (an ISO in the cdrom drive, ahead of the disk; a blank
     * server boots its disk first and falls through to the ISO while the disk is empty) or "RESCUE".
     */
    boot: {
      mode: row.bootMode,
      iso: row.iso ? { id: row.iso.id, name: row.iso.name } : null,
    },
    /** The static network settings an installer or rescue system needs (no DHCP on INRENT networks). */
    network: ip
      ? {
          address: ip.address,
          prefixLen: ip.prefixLen,
          gateway: ip.gateway,
          nameservers: nameserversOf(row.node),
        }
      : null,
    /**
     * First boot still running (null otherwise): cloud-init on Linux, Cloudbase-Init on Windows.
     * `setupNote` explains a setup INRENT could not confirm.
     */
    setup: row.guestSetupStartedAt
      ? { pending: true as const, startedAt: row.guestSetupStartedAt.toISOString() }
      : null,
    setupNote: row.guestSetupNote,
    /** Build progress (a new server or a reinstall); null for servers built before it was recorded. */
    provision: provisionOf(row),
    /** A free staff acceptance-test server. */
    staffTest: row.staffTest,
    plan: row.plan ? { slug: row.plan.slug, name: row.plan.name } : null,
    /** A custom size (the customer chose vCPU, memory and SSD): no plan. */
    custom: row.planId === null,
    firewallEnabled: row.firewallEnabled,
    /**
     * Price fixed at order (or resize) time, without the backup surcharge: the discounted price
     * while a discount runs.
     */
    priceMonthlyCents: row.priceMonthlyCents,
    /** Price before any discount, without the backup surcharge (Windows licence included). */
    listPriceMonthlyCents: row.listPriceMonthlyCents ?? row.priceMonthlyCents,
    /** The coupon or offer discount running now (null = none): renewed at the list price after `endsAt`. */
    discount:
      row.discountCents !== null
        ? {
            name: row.coupon?.name ?? "Discount",
            /** Set for a percentage discount. */
            percentOff: row.discountPct,
            /** Paise saved a month (before the backup surcharge). */
            savingMonthlyCents: row.discountCents,
            /** ISO time it ends; null = the life of the server. */
            endsAt: row.discountEndsAt?.toISOString() ?? null,
          }
        : null,
    backupsEnabled: row.backupsEnabled,
    /** When backups were turned off: automatic backups still kept are deleted 7 days later. */
    backupsDisabledAt: row.backupsDisabledAt?.toISOString() ?? null,
    /** What the server costs a month now, backups included, extra IPs not. */
    effectiveMonthlyCents: effectiveMonthlyCents(row),
    /** What its extra IPv4 addresses cost a month, and the server with them. */
    extraIpsMonthlyCents,
    totalMonthlyCents: effectiveMonthlyCents(row) + extraIpsMonthlyCents,
    /** What it would cost a month without the discount, backups included. */
    listEffectiveMonthlyCents: effectiveMonthlyCents({
      priceMonthlyCents: row.listPriceMonthlyCents ?? row.priceMonthlyCents,
      backupsEnabled: row.backupsEnabled,
    }),
    /** The next month: when it starts and what is charged then (null once refunded or deleted). */
    renewal: renewalOf(row),
    /** The server was never built and its order was refunded: it can only be deleted. */
    refunded: row.orderRefundedAt !== null,
    suspendedReason: row.suspendedReason,
    /** When the current suspension started (null when not suspended). */
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    lastError: row.lastError,
    /** True when the server lives on a simulator node: no real machine exists for it. */
    simulated: row.node?.driver === "SIMULATOR",
    createdAt: row.createdAt.toISOString(),
    /** Paid until. */
    billedThrough: row.billedThrough.toISOString(),
    ...(opts.staff
      ? {
          organizationId: row.organizationId,
          node: row.node?.name ?? null,
          driver: row.node?.driver ?? null,
          driverRef: row.driverRef,
        }
      : {}),
  };
}

export type SerializedInstance = ReturnType<typeof serializeInstance>;

/**
 * A server's build progress for the console and the API: the current step, when the build and
 * each step started, the estimate made when it started, and whether it failed at that step.
 */
export function provisionOf(row: {
  status: VpsInstanceStatus;
  provisionStage: ProvisionStage | null;
  provisionStartedAt: Date | null;
  provision: unknown;
}): SerializedProvision | null {
  const track = trackOf(row.provision);
  if (!row.provisionStage || !row.provisionStartedAt || !track) return null;
  return {
    stage: row.provisionStage,
    kind: track.kind === "reinstall" ? "reinstall" : "create",
    startedAt: row.provisionStartedAt.toISOString(),
    // Gave up at this step: the job used its attempts (the server is in the error state).
    failed: Boolean(track.failedAt) && row.provisionStage !== "READY",
    track,
  };
}

export interface SerializedProvision {
  stage: ProvisionStage;
  kind: "create" | "reinstall";
  startedAt: string;
  failed: boolean;
  track: ProvisionTrack;
}

export async function listInstances(organizationId: string) {
  const rows = await prisma.vpsInstance.findMany({
    where: { organizationId, deletedAt: null },
    include: instanceInclude,
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => serializeInstance(r));
}

/** Loads one server of an organization (or any, for staff). Unknown and foreign ids look the same. */
export async function loadInstance(
  id: string,
  scope: { organizationId: string } | { staff: true },
): Promise<InstanceRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError("Server");
  const row = await prisma.vpsInstance.findFirst({
    where: {
      id,
      deletedAt: null,
      ...("organizationId" in scope ? { organizationId: scope.organizationId } : {}),
    },
    include: instanceInclude,
  });
  if (!row) throw new NotFoundError("Server");
  return row;
}

// ── Catalog and capacity ─────────────────────────────────────────────────────

export interface NodeCapacity {
  id: string;
  name: string;
  driver: string;
  status: string;
  accepting: boolean;
  regionId: string;
  cpuOvercommit: number;
  cpu: { total: number; used: number };
  ramMb: { total: number; used: number };
  diskGb: { total: number; used: number };
  /**
   * The node's VM disk storage is CRITICAL by its latest metric (storage.ts): no new servers are
   * placed on it and no disk grows, whatever is left to sell.
   */
  vmStorageCritical: boolean;
  /** The live servers' sizes, before any overcommit (to preview or check new node settings). */
  sold: VpsNodeSold;
  instances: number;
}

/**
 * How much of each node is sold. CPU is counted in "vCPU units": a shared vCPU is one unit, and a
 * dedicated vCPU is `cpuOvercommit` units because it takes a whole core out of the shared pool.
 * The maths is vpsNodeCapacityFigures (@inrent/core), shared with the admin console's preview.
 */
export async function nodeCapacity(
  db: TransactionClient = prisma,
  regionId?: string,
): Promise<NodeCapacity[]> {
  const nodes = await db.vpsNode.findMany({
    where: regionId ? { regionId } : {},
    orderBy: { name: "asc" },
  });
  if (!nodes.length) return [];
  const storage = await nodeStorageHealth(db, nodes);
  const used = await db.vpsInstance.groupBy({
    by: ["nodeId", "category"],
    where: { nodeId: { in: nodes.map((n) => n.id) }, deletedAt: null },
    _sum: { vcpu: true, ramMb: true, diskGb: true },
    _count: true,
  });
  return nodes.map((n) => {
    const mine = used.filter((u) => u.nodeId === n.id);
    const sold: VpsNodeSold = {
      sharedVcpu: mine
        .filter((u) => u.category !== "DEDICATED")
        .reduce((s, u) => s + (u._sum.vcpu ?? 0), 0),
      dedicatedVcpu: mine
        .filter((u) => u.category === "DEDICATED")
        .reduce((s, u) => s + (u._sum.vcpu ?? 0), 0),
      ramMb: mine.reduce((s, u) => s + (u._sum.ramMb ?? 0), 0),
      diskGb: mine.reduce((s, u) => s + (u._sum.diskGb ?? 0), 0),
    };
    return {
      id: n.id,
      name: n.name,
      driver: n.driver,
      status: n.status,
      accepting: n.accepting,
      regionId: n.regionId,
      cpuOvercommit: n.cpuOvercommit,
      ...vpsNodeCapacityFigures(n, sold),
      vmStorageCritical: storage.get(n.id)?.vm?.level === "CRITICAL",
      sold,
      instances: mine.reduce((s, u) => s + u._count, 0),
    };
  });
}

interface Need {
  vcpu: number;
  ramMb: number;
  diskGb: number;
  dedicated: boolean;
}

/** Whether a new server of this size may be placed on the node now. */
function fits(n: NodeCapacity, need: Need): boolean {
  return !n.vmStorageCritical && fitsSold(n, need);
}

/** Whether the size fits what is left to sell on an online node accepting orders. */
function fitsSold(n: NodeCapacity, need: Need): boolean {
  const units = need.dedicated ? need.vcpu * n.cpuOvercommit : need.vcpu;
  return (
    n.status === "ONLINE" &&
    n.accepting &&
    n.cpu.used + units <= n.cpu.total &&
    n.ramMb.used + need.ramMb <= n.ramMb.total &&
    n.diskGb.used + need.diskGb <= n.diskGb.total
  );
}

/**
 * What can be ordered: enabled regions (with live availability), images and priced plans.
 *
 * Customers (the default) only see images some node can build for them: never a Windows image
 * through an EVALUATION template, and a LICENSED one only while Windows is open to customers
 * (windows.ts). `staffTest` is the staff view (test servers, and the reinstall list of one).
 */
export async function orderCatalog(opts: { staffTest?: boolean } = {}) {
  const staffTest = Boolean(opts.staffTest);
  const windowsCustomerEnabled = staffTest ? false : await getWindowsCustomerEnabled();
  const [regions, allImages, plans, capacity, freeIps, mappings, custom, ipv4MonthlyCents] = await Promise.all([
    prisma.vpsRegion.findMany({
      where: { enabled: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.vpsImage.findMany({
      where: { enabled: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.vpsPlan.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: "asc" }, { vcpu: "asc" }],
    }),
    nodeCapacity(),
    prisma.vpsIpAddress.groupBy({
      by: ["regionId"],
      where: { status: "FREE", version: 4 },
      _count: true,
    }),
    prisma.vpsNodeImage.findMany({ select: { nodeId: true, imageId: true, license: true } }),
    customServerOffer(),
    getIpv4MonthlyCents(),
  ]);
  // Every price customers see is all-in: the plan (or custom size) with its public IPv4.
  const includedIpCents = ipv4MonthlyCents ?? 0;
  const smallestCustom = {
    vcpu: custom.limits.vcpuMin,
    ramMb: custom.limits.ramGbMin * 1024,
    diskGb: custom.limits.diskGbMin,
    dedicated: false,
  };
  const imageById = new Map(allImages.map((i) => [i.id, i]));
  const imagesByNode = new Map<string, Set<string>>();
  for (const m of mappings) {
    const img = imageById.get(m.imageId);
    if (!img || !templateAllowed(img, m.license, { staffTest, windowsCustomerEnabled })) continue;
    imagesByNode.set(m.nodeId, (imagesByNode.get(m.nodeId) ?? new Set()).add(m.imageId));
  }
  // A Windows image nobody may build here is not shown at all; Linux images stay listed as before.
  const usable = new Set([...imagesByNode.values()].flatMap((set) => [...set]));
  const images = allImages.filter((i) => !isWindowsImage(i) || usable.has(i.id));
  const customPricing = await getVpsCustomPricing();
  const customStart = (i: (typeof images)[number]) => {
    const min = custom.enabled ? customMinFor(i, custom.limits) : null;
    if (!min) return null;
    const licence = isWindowsImage(i)
      ? customWindowsAddonCents(plans.filter((p) => p.category === "SHARED" && p.priceMonthlyCents !== null), min.vcpu)
      : 0;
    return { ...min, monthlyCents: customPriceCents(customPricing, min) + includedIpCents + licence };
  };
  return {
    regions: regions.map((r) => {
      const nodes = capacity.filter((n) => n.regionId === r.id);
      const ips = freeIps.find((f) => f.regionId === r.id)?._count ?? 0;
      return {
        slug: r.slug,
        name: r.name,
        city: r.city,
        country: r.country,
        simulated: nodes.length > 0 && nodes.every((n) => n.driver === "SIMULATOR"),
        freeIps: ips,
        /** Plan slugs that would fit on some node in this region right now. */
        availablePlans:
          ips > 0
            ? plans
                .filter((p) =>
                  nodes.some((n) =>
                    fits(n, {
                      vcpu: p.vcpu,
                      ramMb: p.ramMb,
                      diskGb: p.diskGb,
                      dedicated: p.category === "DEDICATED",
                    }),
                  ),
                )
                .map((p) => p.slug)
            : [],
        /** The smallest custom size fits on some node here now (custom sizes on sale only). */
        customAvailable:
          custom.enabled && ips > 0 && nodes.some((n) => fits(n, smallestCustom)),
        images: images
          .filter((img) =>
            nodes.some((n) => n.status === "ONLINE" && imagesByNode.get(n.id)?.has(img.id)),
          )
          .map((img) => img.slug),
      };
    }),
    images: images.map((i) => ({
      slug: i.slug,
      name: i.name,
      family: i.family,
      os: guestOsOf(i),
      version: i.version,
      minDiskGb: i.minDiskGb,
      minRamMb: i.minRamMb,
      defaultUser: i.defaultUser,
      /** The smallest custom size for this image and its monthly price; null when none is on sale. */
      customMin: customStart(i),
    })),
    plans: plans.map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      vcpu: p.vcpu,
      ramMb: p.ramMb,
      diskGb: p.diskGb,
      bandwidthGb: p.bandwidthGb,
      tagline: p.tagline,
      /** The monthly price with the included public IPv4, in paise; null = not on sale. */
      priceMonthlyCents: p.priceMonthlyCents === null ? null : p.priceMonthlyCents + includedIpCents,
      /** Optional separate Windows licence charge per month in paise; null = included in plan price. */
      windowsLicenseMonthlyCents: p.windowsLicenseMonthlyCents,
    })),
    /**
     * Custom sizes (shared CPU): whether they are on sale, the sizes allowed and the smallest
     * size's price. Exact prices come from previewVpsOrderPrice; the formula is never exposed.
     */
    custom,
    /** Extra public IPv4 addresses: the price of one a month (null = not for sale), and addresses per server in all. */
    ipv4: { monthlyCents: ipv4MonthlyCents, maxPerServer: VPS_MAX_IPS_PER_SERVER },
  };
}

export type OrderCatalog = Awaited<ReturnType<typeof orderCatalog>>;

async function place(
  tx: TransactionClient,
  need: Need & {
    regionId: string;
  } & (
      | {
          imageId: string;
          /** Which of the image's templates this order may use (the licence gate). */
          allowed: (license: VpsImageLicense) => boolean;
        }
      | {
          /** A blank server: the nodes that hold a ready copy of its ISO. */
          isoNodes: Set<string>;
        }
    ),
) {
  // Lock the region's nodes so two concurrent orders cannot both take the last slot.
  await tx.$queryRaw`SELECT id FROM "VpsNode" WHERE "regionId" = ${need.regionId}::uuid FOR UPDATE`;
  const eligible =
    "isoNodes" in need
      ? need.isoNodes
      : new Set(
          (
            await tx.vpsNodeImage.findMany({
              where: { imageId: need.imageId },
              select: { nodeId: true, license: true },
            })
          )
            .filter((r) => need.allowed(r.license))
            .map((r) => r.nodeId),
        );
  const roomy = (await nodeCapacity(tx, need.regionId)).filter(
    (n) => eligible.has(n.id) && fitsSold(n, need),
  );
  const candidates = roomy.filter((n) => !n.vmStorageCritical);
  // The size would fit, but every such node's disk storage is nearly full.
  if (!candidates.length && roomy.length) throw new UnavailableError(STORAGE_FULL_PLACEMENT);
  if (!candidates.length) {
    throw new UnavailableError(
      "There is no capacity for this size in the selected region right now. Try a smaller size or another region, or contact support.",
    );
  }
  // Spread load: the node with the most free memory.
  return candidates.sort(
    (a, b) => b.ramMb.total - b.ramMb.used - (a.ramMb.total - a.ramMb.used),
  )[0]!;
}

// ── Create ───────────────────────────────────────────────────────────────────

export interface CreateInstanceInput {
  name: string;
  region: string;
  /** The image slug. Ignored when `iso` is given. */
  image: string;
  /** A plan slug, or ... */
  plan?: string;
  /**
   * ... a custom size (exactly one of the two): vCPU, memory in GB and SSD in GB, inside the
   * limits of the "vps.custom_pricing" setting, priced by the owner's formula (customPricing.ts).
   * Shared CPU; Windows from 2 vCPU / 2 GB.
   */
  custom?: VpsCustomSpec;
  /**
   * A coupon code. Without one, the best automatic offer that fits the order applies (if any).
   * Never on staff test servers.
   */
  coupon?: string;
  sshKeyIds?: string[];
  /**
   * A blank server ("Install from ISO"): the id of an ISO the organization may boot. The server
   * gets an empty disk of the plan's size, no image, no cloud-init and no INRENT password, and
   * boots the ISO's installer. Paid organizations only (staff test servers exempt).
   */
  iso?: string;
  /**
   * Extra public IPv4 addresses, 0 to 9 (default 0), on top of the one every server has. Each costs
   * the "vps.ipv4_monthly_cents" price a month, without discount. All of them or no server.
   */
  extraIps?: number;
  /** The "due now" the customer agreed to, in paise: a dearer order is refused (the console sends it). */
  maxChargeCents?: number;
}

/** The price of a staff test server: free. */
const FREE: VpsDiscountedPrice = { listMonthlyCents: 0, monthlyCents: 0, discountCents: 0 };

/** A password that is easy to copy and has no ambiguous or shell-hostile characters. */
export function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(randomBytes(20), (b) => alphabet[b % alphabet.length]).join("");
}

/** The password a new server's login gets: Windows needs its complexity rule met. */
export function passwordFor(image: { family: string }): string {
  return isWindowsImage(image) ? generateWindowsPassword() : generatePassword();
}

/**
 * Whether a customer (not staff test) server may use this Windows image at all: Windows open to
 * customers and a LICENSED template mapped somewhere. Linux: always. One that may not be ordered
 * must look exactly like an image that does not exist (createInstance, previewVpsOrderPrice).
 */
export async function customerMayOrder(image: { id: string; family: string }): Promise<boolean> {
  if (!isWindowsImage(image)) return true;
  if (!(await getWindowsCustomerEnabled())) return false;
  const mappings = await prisma.vpsNodeImage.findMany({
    where: { imageId: image.id },
    select: { license: true },
  });
  return mappings.some((m) => effectiveLicense(image, m.license) === "LICENSED");
}

export async function createInstance(
  userId: string,
  organizationId: string,
  input: CreateInstanceInput,
  meta: ActorMeta = {},
  opts: { staffTest?: boolean } = {},
) {
  // staffTest: an acceptance-test server created by INRENT staff from the admin console. It costs
  // nothing, may use a region that is hidden from customers, and is labelled in the audit log.
  await requireOrgPermission(userId, organizationId, "compute:write");
  const [org, user] = await Promise.all([
    prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { suspendedAt: true },
    }),
    prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { emailVerified: true, phoneNumberVerified: true },
    }),
  ]);
  if (org.suspendedAt) throw new ForbiddenError("This organization is suspended. Contact support.");
  if (!user.emailVerified && !user.phoneNumberVerified)
    throw new ForbiddenError("Verify your email address or phone number before creating a server.");

  const name = input.name.trim().toLowerCase();
  if (!HOSTNAME.test(name))
    throw new ValidationError(
      "Server names use lowercase letters, digits and hyphens (1–63 characters), starting and ending with a letter or digit.",
    );

  const staffTest = Boolean(opts.staffTest);
  // A blank server: the paid-organization rule first, then the ISO (another organization's ISO
  // looks like an unknown one).
  const blank = input.iso !== undefined && input.iso !== null && input.iso !== "";
  if (blank && !(await isoFeaturesAllowed(organizationId, { staff: staffTest })))
    throw new ForbiddenError(ISO_PAID_ONLY);
  const blankIso = blank ? await usableIso(input.iso!, { organizationId, staff: staffTest }) : null;
  // Where it can be built: a Windows ISO also needs the VirtIO drivers ISO on the same node, and is
  // refused without one (its installer would not see the disk).
  const blankNodes = blankIso
    ? blankInstallNodes(
        blankIso.iso,
        blankIso.ready,
        blankIso.iso.family === "windows" ? await loadDriversIso() : null,
      )
    : null;
  if (blankNodes?.problem) throw new ConflictError(blankNodes.problem);
  if (blank && input.sshKeyIds?.length)
    throw new ValidationError(
      "SSH keys are not added to a server you install from an ISO: set up your login in the installer.",
    );

  const choice = sizeChoiceOf(input);
  const extraIps = extraIpCount(input.extraIps);
  const [region, image] = await Promise.all([
    prisma.vpsRegion.findFirst({
      where: { slug: input.region, ...(opts.staffTest ? {} : { enabled: true }) },
    }),
    blank ? null : prisma.vpsImage.findFirst({ where: { slug: input.image, enabled: true } }),
  ]);
  if (!region) throw new ValidationError(`Unknown region "${input.region}".`);
  // A Windows image a customer may not order looks exactly like one that does not exist: its
  // evaluation template is for INRENT's own testing only (windows.ts).
  if (!blank && (!image || (!staffTest && !(await customerMayOrder(image)))))
    throw new ValidationError(`Unknown image "${input.image}".`);
  // The size (a plan or a custom size) checked against the image and priced before discounts,
  // Windows licence included (orderPrice.ts).
  const size = await resolveOrderSize(choice, image, { staffTest });
  const os = guestOsOf(image);
  if (staffTest && input.coupon)
    throw new ValidationError("Staff test servers are free: coupons do not apply to them.");
  const ipPriceCents = staffTest ? 0 : await getIpv4MonthlyCents();
  if (extraIps && ipPriceCents === null) throw new UnavailableError(EXTRA_IPS_NOT_FOR_SALE);
  const extraIpsCents = extraIps * (ipPriceCents ?? 0);
  const discountContext = (now = new Date()): OrderDiscountContext => ({
    organizationId,
    userId,
    planSlug: size.planSlug,
    planName: size.name,
    parts: size.parts,
    now,
  });
  // The coupon (or the best offer) is checked now for a clear error (a typed code counts against
  // the guessing limit), and again under the locks when the order is written (another order may
  // have used it up meanwhile).
  const expected = staffTest ? null : await chooseDiscount(prisma, discountContext(), input.coupon, { guard: true });
  if (os === "windows" && input.sshKeyIds?.length)
    throw new ValidationError(
      "SSH keys do not apply to Windows servers: you log in as Administrator with the password shown once, over Remote Desktop.",
    );
  const windowsCustomerEnabled = staffTest ? false : await getWindowsCustomerEnabled();

  // One wallet: the server is paid from the same balance as the AI API, a full month when it is
  // ordered. This look at the balance only gives a quick answer; the order checks it again with
  // the wallet locked, right where it is charged.
  const list = applyVpsDiscount(size.parts, null);
  const assertCovered = (price: VpsDiscountedPrice, balanceNano: bigint) => {
    const charge = price.monthlyCents + extraIpsCents;
    const required = orderRequiredNano(charge, price.listMonthlyCents);
    if (balanceNano >= required) return;
    const what = `${size.custom ? "A custom" : `The ${size.name}`} server${extraIps ? ` with ${extraIps} extra IP${extraIps === 1 ? "" : "s"}` : ""}`;
    throw insufficientCredits(
      required > paiseToNano(charge)
        ? `${what} needs at least ${formatMoney(required)} in the wallet (one day of its list price).`
        : `${what} costs ${formatMoney(required)} for the first month, paid now.`,
      required,
      balanceNano,
    );
  };
  if (!staffTest) {
    assertAgreedPrice((expected?.price ?? list).monthlyCents + extraIpsCents, input.maxChargeCents);
    assertCovered(expected?.price ?? list, await getBalance(organizationId));
  }

  const keyIds = [...new Set(input.sshKeyIds ?? [])];
  const keys = keyIds.length
    ? await prisma.vpsSshKey.findMany({
        where: { organizationId, id: { in: keyIds } },
        select: { id: true },
      })
    : [];
  if (keys.length !== keyIds.length)
    throw new ValidationError("One of the selected SSH keys does not belong to this organization.");

  // A blank server has no INRENT password: its login is set up in the installer.
  const rootPassword = image ? passwordFor(image) : null;

  const { id, charge } = await prisma.$transaction(async (tx) => {
    // Serialize orders per organization so the server limits and unique names hold under concurrency.
    // NO KEY UPDATE: an AI charge that holds the wallet must still be able to write its ledger row
    // (which references the organization) while this order waits for the wallet below.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::uuid FOR NO KEY UPDATE`;
    // The first paid month and a coupon's months count from the same instant, so an n-month coupon
    // covers exactly the first n paid months.
    const now = new Date();
    const period = newVpsPeriod(now);
    await assertCanCreateServer(tx, organizationId, { staffTest: opts.staffTest });
    const dup = await tx.vpsInstance.findFirst({
      where: { organizationId, name, deletedAt: null },
      select: { id: true },
    });
    if (dup) throw new ConflictError(`You already have a server called "${name}".`);

    // The discount, under the coupon locks (after the organization's, before the nodes'): use
    // limits hold even when two orders race for the last use.
    const discount = staffTest ? null : await chooseDiscount(tx, discountContext(now), input.coupon, { lock: true });
    const price = staffTest ? FREE : (discount?.price ?? list);

    const need = {
      regionId: region.id,
      vcpu: size.vcpu,
      ramMb: size.ramMb,
      diskGb: size.diskGb,
      dedicated: size.category === "DEDICATED",
    };
    const node = image
      ? await place(tx, {
          ...need,
          imageId: image.id,
          allowed: (license) => templateAllowed(image, license, { staffTest, windowsCustomerEnabled }),
        })
      : await place(tx, { ...need, isoNodes: blankNodes!.nodes }).catch((e: unknown) => {
          // No node in the region has the ISO ready (still downloading, or failed there).
          if (e instanceof UnavailableError && !blankIso!.ready.size)
            throw new UnavailableError(`${blankIso!.iso.name} is not ready yet. Try again in a few minutes.`);
          throw e;
        });

    const [ip, ...extra] = await takeFreeIps(tx, region.id, 1 + extraIps);
    if (!ip)
      throw new UnavailableError(
        "No public IPv4 addresses are free in this region right now. Contact support.",
      );
    if (extra.length < extraIps) throw new UnavailableError(notEnoughIps(extra.length));

    // The progress bar starts at "Queued", with an estimate from recent builds on this node.
    const progress = await startProvisionData({ nodeId: node.id, os, kind: "create", blank: !image }, tx);
    const inst = await tx.vpsInstance.create({
      data: {
        ...progress,
        organizationId,
        createdById: userId,
        nodeId: node.id,
        regionId: region.id,
        planId: size.planId,
        limitsPlanId: size.limitsPlanId,
        imageId: image?.id ?? null,
        ...(blankIso ? { bootMode: "ISO" as const, isoId: blankIso.iso.id } : {}),
        name,
        hostname: name,
        status: "PROVISIONING",
        category: size.category,
        vcpu: size.vcpu,
        ramMb: size.ramMb,
        diskGb: size.diskGb,
        bandwidthGb: size.bandwidthGb,
        priceMonthlyCents: price.monthlyCents,
        listPriceMonthlyCents: price.listMonthlyCents,
        billingAnchorAt: period.anchor,
        billedThrough: period.end,
        periodPriceCents: price.monthlyCents,
        // Extra addresses are set up inside the server once its first boot is done.
        ...(extraIps ? { networkPendingAt: now } : {}),
        ...(discount
          ? {
              couponId: discount.coupon.id,
              discountPct: discount.coupon.kind === "PERCENT" ? discount.coupon.percentOff : null,
              discountCents: price.discountCents,
              discountEndsAt: discount.endsAt,
            }
          : {}),
        staffTest,
        sshKeys: { create: keys.map((k) => ({ sshKeyId: k.id })) },
        firewall: {
          // A blank server gets the remote access port of the OS its installer is for (RDP for a
          // Windows ISO, which only staff can use).
          create: defaultFirewallRules(
            image ? os : blankIso?.iso.family === "windows" ? "windows" : "linux",
          ).map(([protocol, portRange, note], position) => ({
            protocol,
            portRange,
            note,
            position,
          })),
        },
      },
      select: { id: true },
    });
    await tx.vpsIpAddress.update({
      where: { id: ip },
      data: { ...ASSIGNED_IP, instanceId: inst.id, isPrimary: true },
    });
    if (extra.length)
      await tx.vpsIpAddress.updateMany({
        where: { id: { in: extra } },
        data: {
          ...ASSIGNED_IP,
          instanceId: inst.id,
          isPrimary: false,
          priceMonthlyCents: ipPriceCents ?? 0,
          paidThrough: period.end,
        },
      });
    await openIpHoldings(tx, { id: inst.id, organizationId }, [ip, ...extra]);
    if (discount)
      await tx.vpsCouponRedemption.create({
        data: {
          couponId: discount.coupon.id,
          organizationId,
          userId,
          instanceId: inst.id,
          kind: discount.coupon.kind,
          percentOff: discount.coupon.percentOff,
          amountOffCents: discount.coupon.amountOffCents,
          durationMonths: discount.coupon.durationMonths,
          listMonthlyCents: price.listMonthlyCents,
          discountCents: price.discountCents,
        },
      });
    await tx.vpsJob.create({
      data: {
        kind: "instance.provision",
        instanceId: inst.id,
        organizationId,
        payload: rootPassword
          ? { rootPasswordEnc: encrypt(rootPassword, aad.vpsRootPassword(inst.id)) }
          : { blank: true, isoId: blankIso!.iso.id },
      },
    });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.created",
        targetType: "vps_instance",
        targetId: inst.id,
        metadata: {
          name,
          plan: size.planSlug,
          ...(size.custom ? { custom: { vcpu: size.vcpu, ramMb: size.ramMb, diskGb: size.diskGb } } : {}),
          region: region.slug,
          ...(image ? { image: image.slug } : { iso: blankIso!.iso.name, isoId: blankIso!.iso.id }),
          staffTest,
          listPriceMonthlyCents: price.listMonthlyCents,
          priceMonthlyCents: price.monthlyCents,
          ...(extraIps ? { extraIps, extraIpsCents } : {}),
          ...(discount
            ? {
                coupon: discount.coupon.code,
                couponId: discount.coupon.id,
                discountSource: discount.source,
                discountEndsAt: discount.endsAt?.toISOString() ?? null,
              }
            : {}),
        },
        ...meta,
      },
      tx,
    );
    if (staffTest) return { id: inst.id, charge: null };
    // Last, so the wallet is locked for as short as possible: the whole first month, or no order.
    const balanceNano = await lockWallet(tx, organizationId);
    assertAgreedPrice(price.monthlyCents + extraIpsCents, input.maxChargeCents);
    assertCovered(price, balanceNano);
    const charge = await chargeVps(tx, {
      organizationId,
      instanceId: inst.id,
      cents: price.monthlyCents + extraIpsCents,
      balanceNano,
      description: periodDescription(name, period, { backupsCents: 0, extraIps }),
      idempotencyKey: vpsPeriodKey(inst.id, period.start),
      metadata: {
        kind: "order",
        from: period.start.toISOString(),
        to: period.end.toISOString(),
        serverCents: price.monthlyCents,
        extraIps,
        extraIpsCents,
      },
    });
    return { id: inst.id, charge };
  });

  await afterVpsCharge(organizationId, charge);
  await emitServerEvent("server.created", organizationId, id);
  return {
    instance: serializeInstance(await loadInstance(id, { organizationId })),
    /**
     * Shown once. It is not stored in readable form after provisioning completes. Null for a blank
     * server: its login is set up in the installer.
     */
    rootPassword,
  };
}

// ── Actions ──────────────────────────────────────────────────────────────────

export type PowerAction = "start" | "stop" | "reboot" | "force_stop";

function assertIdle(row: InstanceRow) {
  if (row.jobs.length)
    throw new ConflictError(
      "Another operation is still running on this server. Wait for it to finish.",
    );
}

async function scoped(userId: string, organizationId: string, id: string) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  return loadInstance(id, { organizationId });
}

export async function powerAction(
  userId: string,
  organizationId: string,
  id: string,
  action: PowerAction,
  meta: ActorMeta = {},
) {
  const row = await scoped(userId, organizationId, id);
  assertIdle(row);
  if (row.status === "SUSPENDED") {
    throw new ConflictError(
      row.suspendedReason === "billing"
        ? "This server is suspended because its renewal was not paid. Add credits that cover a new month and it starts again automatically within ten minutes."
        : "This server is suspended. Contact support.",
    );
  }
  const allowed = action === "start" ? row.status === "STOPPED" : row.status === "RUNNING";
  if (!allowed)
    throw new ConflictError(
      `A server that is ${row.status.toLowerCase()} cannot be ${action === "start" ? "started" : action === "reboot" ? "restarted" : "stopped"}.`,
    );
  await prisma.$transaction(async (tx) => {
    await tx.vpsJob.create({
      data: { kind: "instance.power", instanceId: row.id, organizationId, payload: { action } },
    });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: `vps.${action}`,
        targetType: "vps_instance",
        targetId: row.id,
        ...meta,
      },
      tx,
    );
  });
}

export async function reinstallInstance(
  userId: string,
  organizationId: string,
  id: string,
  input: { image: string; sshKeyIds?: string[] },
  meta: ActorMeta = {},
) {
  const row = await scoped(userId, organizationId, id);
  assertIdle(row);
  if (
    !(["RUNNING", "STOPPED", "ERROR"] as VpsInstanceStatus[]).includes(row.status) ||
    !row.driverRef
  ) {
    throw new ConflictError(`A server that is ${row.status.toLowerCase()} cannot be reinstalled.`);
  }
  if (row.orderRefundedAt)
    throw new ConflictError(
      "This server could not be built and its price was refunded, so it cannot be reinstalled. Delete it and order a new one.",
    );
  const image = await prisma.vpsImage.findFirst({ where: { slug: input.image, enabled: true } });
  const mapped =
    image && row.nodeId
      ? await prisma.vpsNodeImage.findUnique({
          where: { nodeId_imageId: { nodeId: row.nodeId, imageId: image.id } },
        })
      : null;
  // The licence gate, as for a new server: an evaluation Windows template only ever builds a
  // staff test server, and looks like an unknown image to everyone else.
  // The staff exemption follows who is acting, not only the server's flag: a staff test server
  // lives in an ordinary organization, whose other members are not staff and get the customer gate.
  const staffView = row.staffTest && (await isPlatformAdminWith(userId, "compute:write"));
  const windowsCustomerEnabled = staffView ? false : await getWindowsCustomerEnabled();
  if (
    !image ||
    (!staffView && !(await customerMayOrder(image))) ||
    (mapped && !templateAllowed(image, mapped.license, { staffTest: staffView, windowsCustomerEnabled }))
  )
    throw new ValidationError(`Unknown image "${input.image}".`);
  const fromOs = guestOsOf(row.image);
  const toOs = guestOsOf(image);
  // A customer's Windows licence is priced per server (the plan's add-on, fixed at order time),
  // so moving between Linux and Windows would change the price: that needs a new server. Staff
  // test servers are free and may switch.
  if (fromOs !== toOs && !staffView)
    throw new ValidationError(
      toOs === "windows"
        ? "A Linux server cannot be reinstalled with Windows: Windows includes a licence that is priced per server. Create a new Windows server instead."
        : "A Windows server cannot be reinstalled with Linux: its price includes a Windows licence. Create a new Linux server and delete this one instead.",
    );
  const unfit = planImageProblem({ diskGb: row.diskGb, ramMb: row.ramMb }, image);
  if (unfit) throw new ValidationError(unfit);
  if (!mapped)
    throw new UnavailableError(
      `${image.name} is not available on the machine this server runs on.`,
    );
  if (toOs === "windows" && input.sshKeyIds?.length)
    throw new ValidationError(
      "SSH keys do not apply to Windows servers: you log in as Administrator with the password shown once, over Remote Desktop.",
    );
  const keyIds = [...new Set(input.sshKeyIds ?? [])];
  const keys = keyIds.length
    ? await prisma.vpsSshKey.findMany({
        where: { organizationId, id: { in: keyIds } },
        select: { id: true },
      })
    : [];
  if (keys.length !== keyIds.length)
    throw new ValidationError("One of the selected SSH keys does not belong to this organization.");
  const rootPassword = passwordFor(image);
  // Moving between Linux and Windows, or from a blank server (whose rules followed its installer's
  // OS): make sure the new OS's remote access port is open (the customer's other rules stay as
  // they are).
  const [accessProto, accessPort, accessNote] = remoteAccessRule(toOs);
  const needsAccessRule =
    (fromOs !== toOs || !row.image) &&
    !(await prisma.vpsFirewallRule.findFirst({
      where: { instanceId: row.id, direction: "in", protocol: accessProto, portRange: accessPort },
      select: { id: true },
    }));
  const progress = await startProvisionData({ nodeId: row.nodeId, os: toOs, kind: "reinstall" });
  const charge = await prisma.$transaction(async (tx) => {
    // A failed server is not renewed while it is down: pay a new month if its last one is over.
    const paid = await payFailedServerAgain(tx, row.id);
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: {
        status: "REINSTALLING",
        imageId: image.id,
        // The boot mode and ISO stay as they are until the worker has deleted the old VM (its
        // cdrom included): a reinstall cancelled before the wipe leaves that VM booting what it did,
        // and its ISO must stay protected from removal. The new VM boots its disk.
        lastError: null,
        guestSetupStartedAt: null,
        guestSetupNote: null,
        ...progress,
      },
    });
    if (needsAccessRule) {
      const last = await tx.vpsFirewallRule.aggregate({
        where: { instanceId: row.id },
        _max: { position: true },
      });
      await tx.vpsFirewallRule.create({
        data: {
          instanceId: row.id,
          protocol: accessProto,
          portRange: accessPort,
          note: accessNote,
          position: (last._max.position ?? -1) + 1,
        },
      });
    }
    await tx.vpsInstanceSshKey.deleteMany({ where: { instanceId: row.id } });
    // Snapshots belong to the disk that is about to be destroyed (backups live elsewhere and stay).
    await tx.vpsSnapshot.deleteMany({ where: { instanceId: row.id, kind: "SNAPSHOT" } });
    if (keys.length)
      await tx.vpsInstanceSshKey.createMany({
        data: keys.map((k) => ({ instanceId: row.id, sshKeyId: k.id })),
      });
    await tx.vpsJob.create({
      data: {
        kind: "instance.reinstall",
        instanceId: row.id,
        organizationId,
        // fromImageId: what the disk still holds if the reinstall stops before the old VM is
        // deleted (jobs.ts puts it back; null is a blank server's own installation).
        payload: { rootPasswordEnc: encrypt(rootPassword, aad.vpsRootPassword(row.id)), fromImageId: row.imageId },
      },
    });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.reinstalled",
        targetType: "vps_instance",
        targetId: row.id,
        metadata: { image: image.slug },
        ...meta,
      },
      tx,
    );
    return paid;
  });
  await afterVpsCharge(organizationId, charge);
  return { rootPassword };
}

/**
 * Deletes a server. The rest of its paid month is not refunded, and nothing more is charged. One
 * that was never built is refunded in full, and its coupon given back.
 */
export async function deleteInstance(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
) {
  const row = await scoped(userId, organizationId, id);
  if (row.status === "DELETING") throw new ConflictError("This server is already being deleted.");
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "VpsInstance" WHERE id = ${row.id}::uuid FOR UPDATE`;
    const { status } = await tx.vpsInstance.findUniqueOrThrow({ where: { id: row.id }, select: { status: true } });
    if (status === "DELETING" || status === "DELETED") throw new ConflictError("This server is already being deleted.");
    if (await neverBuilt(tx, row.id, status)) await refundUnbuiltServer(tx, row.id);
    // Deleting wins over anything queued behind it, a build that has not started included.
    await tx.vpsJob.updateMany({
      where: { instanceId: row.id, status: "QUEUED" },
      data: { status: "FAILED", error: "Cancelled: server deleted", finishedAt: new Date() },
    });
    await tx.vpsInstance.update({ where: { id: row.id }, data: { status: "DELETING" } });
    await tx.vpsJob.create({
      data: {
        kind: "instance.delete",
        instanceId: row.id,
        organizationId,
        payload: { reason: "requested" },
      },
    });
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.deleted",
        targetType: "vps_instance",
        targetId: row.id,
        metadata: { name: row.name },
        ...meta,
      },
      tx,
    );
  });
}

/** Recent jobs for the activity list on the server page. */
export async function instanceActivity(organizationId: string, id: string) {
  await loadInstance(id, { organizationId });
  const jobs = await prisma.vpsJob.findMany({
    where: { instanceId: id },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      kind: true,
      status: true,
      attempts: true,
      error: true,
      createdAt: true,
      finishedAt: true,
      payload: true,
    },
  });
  return jobs.map((j) => ({
    id: j.id,
    kind: j.kind,
    action:
      j.kind === "instance.power"
        ? String((j.payload as { action?: string })?.action ?? "")
        : j.kind === "instance.boot_media"
          ? `boot:${String((j.payload as { mode?: string })?.mode ?? "")}`
          : null,
    status: j.status,
    attempts: j.attempts,
    error: j.error,
    createdAt: j.createdAt.toISOString(),
    finishedAt: j.finishedAt?.toISOString() ?? null,
  }));
}

export type MetricsRange = "1h" | "6h" | "24h" | "7d";

/** Metrics for charts, bucketed so a chart never receives more than ~180 points. */
export async function instanceMetrics(instanceId: string, range: MetricsRange) {
  const [interval, bucket] = (
    {
      "1h": ["1 hour", 30],
      "6h": ["6 hours", 120],
      "24h": ["24 hours", 480],
      "7d": ["7 days", 3600],
    } as const
  )[range];
  const rows = await prisma.$queryRaw<
    Array<{
      t: Date;
      cpu: number;
      ram: number;
      disk: number;
      netIn: number;
      netOut: number;
      simulated: boolean;
    }>
  >`
    SELECT to_timestamp(floor(extract(epoch from ts) / ${bucket}) * ${bucket}) AS t,
           round(avg("cpuPct")::numeric, 1)::float8 AS cpu, round(avg("ramPct")::numeric, 1)::float8 AS ram,
           round(avg("diskPct")::numeric, 1)::float8 AS disk, round(avg("netInKbps")::numeric, 1)::float8 AS "netIn",
           round(avg("netOutKbps")::numeric, 1)::float8 AS "netOut", bool_or(simulated) AS simulated
    FROM "VpsInstanceMetric" WHERE "instanceId" = ${instanceId}::uuid AND ts > now() - ${interval}::interval
    GROUP BY 1 ORDER BY 1`;
  return {
    range,
    simulated: rows.some((r) => r.simulated),
    points: rows.map((r) => ({
      t: r.t.toISOString(),
      cpu: r.cpu,
      ram: r.ram,
      disk: r.disk,
      netIn: r.netIn,
      netOut: r.netOut,
    })),
  };
}
