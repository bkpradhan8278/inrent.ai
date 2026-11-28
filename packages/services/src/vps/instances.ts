import { randomBytes } from "node:crypto";
import { formatMoney } from "@inrent/core";
import type { Prisma } from "@inrent/db";
import { prisma, type TransactionClient, type VpsInstanceStatus } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireOrgPermission } from "../authz";
import { getBalance } from "../billing";
import { ForbiddenError, NotFoundError, ServiceError, ValidationError } from "../errors";
import { aad, encrypt } from "../secrets";
import { emitServerEvent } from "./events";
import { effectiveMonthlyCents, effectivePrice, hourlyNano, orderDepositNano } from "./pricing";
import { settleInstance } from "./billing";

/**
 * Cloud VPS lifecycle from the control plane's side. Nothing here talks to a hypervisor: it
 * validates, checks the wallet, records intent and enqueues a VpsJob in one transaction. The
 * worker (jobs.ts) carries the job out through the node's VirtDriver and writes the result back.
 */

export const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const MAX_SERVERS_PER_ORG = () => Number(process.env.VPS_MAX_PER_ORG ?? 10);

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
  node: { select: { name: true, driver: true } },
  ips: { where: { isPrimary: true }, take: 1 },
  jobs: {
    where: { status: { in: ["QUEUED", "RUNNING"] } },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { kind: true },
  },
} satisfies Prisma.VpsInstanceInclude;

export type InstanceRow = Prisma.VpsInstanceGetPayload<{ include: typeof instanceInclude }>;

export function serializeInstance(row: InstanceRow, opts: { staff?: boolean } = {}) {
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
    ipv4: row.ips[0]?.address ?? null,
    region: { slug: row.region.slug, name: row.region.name, city: row.region.city },
    image: {
      slug: row.image.slug,
      name: row.image.name,
      family: row.image.family,
      defaultUser: row.image.defaultUser,
    },
    plan: row.plan ? { slug: row.plan.slug, name: row.plan.name } : null,
    firewallEnabled: row.firewallEnabled,
    /** Plan price fixed at order time, without the backup surcharge. */
    priceMonthlyCents: row.priceMonthlyCents,
    backupsEnabled: row.backupsEnabled,
    /** When backups were turned off: automatic backups still kept are deleted 7 days later. */
    backupsDisabledAt: row.backupsDisabledAt?.toISOString() ?? null,
    /** What the server costs per month now, including backups. */
    effectiveMonthlyCents: effectiveMonthlyCents(row),
    hourlyNano: hourlyNano(effectivePrice(row)).toString(),
    suspendedReason: row.suspendedReason,
    /** When the current suspension started (null when not suspended). */
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    lastError: row.lastError,
    /** True when the server lives on a simulator node: no real machine exists for it. */
    simulated: row.node?.driver === "SIMULATOR",
    createdAt: row.createdAt.toISOString(),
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
  instances: number;
}

/**
 * How much of each node is sold. CPU is counted in "vCPU units": a shared vCPU is one unit, and a
 * dedicated vCPU is `cpuOvercommit` units because it takes a whole core out of the shared pool.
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
  const used = await db.vpsInstance.groupBy({
    by: ["nodeId", "category"],
    where: { nodeId: { in: nodes.map((n) => n.id) }, deletedAt: null },
    _sum: { vcpu: true, ramMb: true, diskGb: true },
    _count: true,
  });
  return nodes.map((n) => {
    const mine = used.filter((u) => u.nodeId === n.id);
    const units = mine.reduce(
      (s, u) => s + (u._sum.vcpu ?? 0) * (u.category === "DEDICATED" ? n.cpuOvercommit : 1),
      0,
    );
    return {
      id: n.id,
      name: n.name,
      driver: n.driver,
      status: n.status,
      accepting: n.accepting,
      regionId: n.regionId,
      cpuOvercommit: n.cpuOvercommit,
      cpu: { total: Math.floor(n.cpuCores * n.cpuOvercommit), used: Math.ceil(units) },
      ramMb: {
        total: Math.max(0, Math.floor((n.ramMb - n.reservedRamMb) * n.ramOvercommit)),
        used: mine.reduce((s, u) => s + (u._sum.ramMb ?? 0), 0),
      },
      diskGb: {
        total: Math.max(0, n.diskGb - n.reservedDiskGb),
        used: mine.reduce((s, u) => s + (u._sum.diskGb ?? 0), 0),
      },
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

function fits(n: NodeCapacity, need: Need): boolean {
  const units = need.dedicated ? need.vcpu * n.cpuOvercommit : need.vcpu;
  return (
    n.status === "ONLINE" &&
    n.accepting &&
    n.cpu.used + units <= n.cpu.total &&
    n.ramMb.used + need.ramMb <= n.ramMb.total &&
    n.diskGb.used + need.diskGb <= n.diskGb.total
  );
}

/** What can be ordered: enabled regions (with live availability), images and priced plans. */
export async function orderCatalog() {
  const [regions, images, plans, capacity, freeIps, mappings] = await Promise.all([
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
    prisma.vpsNodeImage.findMany({ select: { nodeId: true, imageId: true } }),
  ]);
  const imagesByNode = new Map<string, Set<string>>();
  for (const m of mappings)
    imagesByNode.set(m.nodeId, (imagesByNode.get(m.nodeId) ?? new Set()).add(m.imageId));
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
      version: i.version,
      minDiskGb: i.minDiskGb,
      defaultUser: i.defaultUser,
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
      priceMonthlyCents: p.priceMonthlyCents,
      priceHourlyCents: p.priceHourlyCents,
      hourlyNano: p.priceMonthlyCents === null ? null : hourlyNano({ priceMonthlyCents: p.priceMonthlyCents, priceHourlyCents: p.priceHourlyCents }).toString(),
    })),
  };
}

export type OrderCatalog = Awaited<ReturnType<typeof orderCatalog>>;

async function place(tx: TransactionClient, need: Need & { regionId: string; imageId: string }) {
  // Lock the region's nodes so two concurrent orders cannot both take the last slot.
  await tx.$queryRaw`SELECT id FROM "VpsNode" WHERE "regionId" = ${need.regionId}::uuid FOR UPDATE`;
  const withImage = new Set(
    (
      await tx.vpsNodeImage.findMany({ where: { imageId: need.imageId }, select: { nodeId: true } })
    ).map((r) => r.nodeId),
  );
  const candidates = (await nodeCapacity(tx, need.regionId)).filter(
    (n) => withImage.has(n.id) && fits(n, need),
  );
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
  image: string;
  plan: string;
  sshKeyIds?: string[];
}

/** A password that is easy to copy and has no ambiguous or shell-hostile characters. */
export function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(randomBytes(20), (b) => alphabet[b % alphabet.length]).join("");
}

const DEFAULT_FIREWALL: Array<[string, string, string]> = [
  ["tcp", "22", "SSH"],
  ["tcp", "80", "HTTP"],
  ["tcp", "443", "HTTPS"],
  ["icmp", "", "Ping"],
];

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

  const [region, image, plan] = await Promise.all([
    prisma.vpsRegion.findFirst({
      where: { slug: input.region, ...(opts.staffTest ? {} : { enabled: true }) },
    }),
    prisma.vpsImage.findFirst({ where: { slug: input.image, enabled: true } }),
    prisma.vpsPlan.findFirst({ where: { slug: input.plan, active: true } }),
  ]);
  if (!region) throw new ValidationError(`Unknown region "${input.region}".`);
  if (!image) throw new ValidationError(`Unknown image "${input.image}".`);
  if (!plan) throw new ValidationError(`Unknown plan "${input.plan}".`);
  if (plan.priceMonthlyCents === null && !opts.staffTest)
    throw new UnavailableError(`${plan.name} is not on sale yet.`);
  const priceMonthlyCents = opts.staffTest ? 0 : plan.priceMonthlyCents!;
  const priceHourlyCents = opts.staffTest ? 0 : plan.priceHourlyCents;
  if (plan.diskGb < image.minDiskGb)
    throw new ValidationError(`${image.name} needs at least ${image.minDiskGb} GB of disk.`);

  // One wallet: the server is paid from the same balance as the AI API.
  const deposit = orderDepositNano({ priceMonthlyCents, priceHourlyCents });
  const balance = await getBalance(organizationId);
  if (balance < deposit && !opts.staffTest) {
    throw new ServiceError(
      "insufficient_credits",
      `Add credits first: a ${plan.name} server needs at least ${formatMoney(deposit)} in the wallet (one day of use). Your balance is ${formatMoney(balance)}.`,
      402,
    );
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

  const rootPassword = generatePassword();

  const id = await prisma.$transaction(async (tx) => {
    // Serialize orders per organization so the server limit and unique names hold under concurrency.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::uuid FOR UPDATE`;
    const count = await tx.vpsInstance.count({ where: { organizationId, deletedAt: null } });
    if (count >= MAX_SERVERS_PER_ORG())
      throw new ForbiddenError(
        `An organization can run up to ${MAX_SERVERS_PER_ORG()} servers. Contact support to raise the limit.`,
      );
    const dup = await tx.vpsInstance.findFirst({
      where: { organizationId, name, deletedAt: null },
      select: { id: true },
    });
    if (dup) throw new ConflictError(`You already have a server called "${name}".`);

    const dedicated = plan.category === "DEDICATED";
    const node = await place(tx, {
      regionId: region.id,
      imageId: image.id,
      vcpu: plan.vcpu,
      ramMb: plan.ramMb,
      diskGb: plan.diskGb,
      dedicated,
    });

    const [ip] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id::text FROM "VpsIpAddress" WHERE "regionId" = ${region.id}::uuid AND status = 'FREE' AND version = 4
      ORDER BY "createdAt", address LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!ip)
      throw new UnavailableError(
        "No public IPv4 addresses are free in this region right now. Contact support.",
      );

    const inst = await tx.vpsInstance.create({
      data: {
        organizationId,
        createdById: userId,
        nodeId: node.id,
        regionId: region.id,
        planId: plan.id,
        imageId: image.id,
        name,
        hostname: name,
        status: "PROVISIONING",
        category: plan.category,
        vcpu: plan.vcpu,
        ramMb: plan.ramMb,
        diskGb: plan.diskGb,
        bandwidthGb: plan.bandwidthGb,
        priceMonthlyCents,
        priceHourlyCents,
        sshKeys: { create: keys.map((k) => ({ sshKeyId: k.id })) },
        firewall: {
          create: DEFAULT_FIREWALL.map(([protocol, portRange, note], position) => ({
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
      where: { id: ip.id },
      data: { status: "ASSIGNED", instanceId: inst.id, isPrimary: true },
    });
    await tx.vpsJob.create({
      data: {
        kind: "instance.provision",
        instanceId: inst.id,
        organizationId,
        payload: { rootPasswordEnc: encrypt(rootPassword, aad.vpsRootPassword(inst.id)) },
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
          plan: plan.slug,
          region: region.slug,
          image: image.slug,
          staffTest: Boolean(opts.staffTest),
        },
        ...meta,
      },
      tx,
    );
    return inst.id;
  });

  await emitServerEvent("server.created", organizationId, id);
  return {
    instance: serializeInstance(await loadInstance(id, { organizationId })),
    /** Shown once. It is not stored in readable form after provisioning completes. */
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
        ? "This server is suspended because the wallet is empty. Add credits that cover at least one day of your servers and it starts again automatically within ten minutes."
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
  const image = await prisma.vpsImage.findFirst({ where: { slug: input.image, enabled: true } });
  if (!image) throw new ValidationError(`Unknown image "${input.image}".`);
  if (row.diskGb < image.minDiskGb)
    throw new ValidationError(`${image.name} needs at least ${image.minDiskGb} GB of disk.`);
  const mapped = row.nodeId
    ? await prisma.vpsNodeImage.findUnique({
        where: { nodeId_imageId: { nodeId: row.nodeId, imageId: image.id } },
      })
    : null;
  if (!mapped)
    throw new UnavailableError(
      `${image.name} is not available on the machine this server runs on.`,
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
  const rootPassword = generatePassword();
  await prisma.$transaction(async (tx) => {
    await tx.vpsInstance.update({
      where: { id: row.id },
      data: { status: "REINSTALLING", imageId: image.id, lastError: null },
    });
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
        payload: { rootPasswordEnc: encrypt(rootPassword, aad.vpsRootPassword(row.id)) },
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
  });
  return { rootPassword };
}

export async function deleteInstance(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
) {
  const row = await scoped(userId, organizationId, id);
  if (row.status === "DELETING") throw new ConflictError("This server is already being deleted.");
  // Charge the hours used so far before the server leaves the billable states.
  await settleInstance(row.id, { final: true });
  await prisma.$transaction(async (tx) => {
    // Deleting wins over anything queued behind it.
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
      j.kind === "instance.power" ? String((j.payload as { action?: string })?.action ?? "") : null,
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
