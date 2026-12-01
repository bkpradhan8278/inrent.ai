import {
  CUSTOMER_ISO_MAX_BYTES,
  CUSTOMER_ISO_SETTING,
  CUSTOMER_ISO_TOTAL_MAX_BYTES,
  CUSTOMER_ISO_TTL_DAYS,
  CUSTOMER_ISOS_PER_ORG,
  customerIsoUrlsEnabledValue,
  formatIsoSize,
  isIsoFamily,
  isoFileName,
  isoUrlProblem,
  parseIsoChecksum,
  type IsoChecksumAlgorithm,
  type VpsBootModeName,
} from "@inrent/core";
import { assertPublicUrl, UnsafeUrlError } from "@inrent/core/server";
import { prisma, type Prisma } from "@inrent/db";
import { randomUUID } from "node:crypto";
import { recordAudit } from "../audit";
import { isPlatformAdminWith, requireAdminPermission, requireOrgPermission } from "../authz";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { ConflictError, loadInstance, type ActorMeta, type InstanceRow } from "./instances";
import { isoFeaturesAllowed, loadDriversIso, requireIsoFeatures, usableIso, WINDOWS_DRIVERS_MISSING } from "./isoAccess";
import { IsoUrlError, resolveIsoUrl } from "./isoUrl";
import { VPS_JOB_PRIORITY } from "./lanes";
import { driverFor } from "./virt";

/**
 * Cloud VPS ISOs: the ISO library, customer ISOs, boot from ISO and rescue mode. (Blank servers,
 * created from an ISO with an empty disk, are createInstance's `iso` option in instances.ts.)
 *
 * - Library: staff add an ISO by https URL and checksum in Admin -> Cloud VPS -> Images. Every
 *   node downloads it to its ISO storage (Proxmox download-url, which verifies the checksum), as an
 *   "iso.download" VpsJob per node. "Visible to customers" offers it to paid organizations; one
 *   library ISO can be the rescue image, and one the VirtIO drivers ISO (virtio-win), which goes in
 *   a second cdrom drive beside any Windows ISO (blank server or boot from ISO) so the installer
 *   sees the virtio disk. Windows ISOs (staff-only) are refused while no drivers ISO is ready.
 * - Customer ISOs: only while "vps.customer_iso_urls" is "true" (default off): https only, a size
 *   cap, CUSTOMER_ISOS_PER_ORG per organization, visible to that organization only, removed
 *   CUSTOMER_ISO_TTL_DAYS days after they were added (once no server has them attached).
 * - Boot from ISO / rescue: an "instance.boot_media" job stops the server, puts the ISO in its
 *   cdrom drive with the cdrom first in the boot order (the disk stays attached) and starts it;
 *   "back to disk" ejects it and restores the order.
 *
 * Every customer path requires a paid organization (isoAccess.ts); staff test servers are exempt.
 * Hypervisor work happens only in the worker (jobs.ts).
 */

// ── Setting ──────────────────────────────────────────────────────────────────

const TTL_MS = 30_000;
let cached: { at: number; on: boolean } | null = null;

/** Whether customers may add ISOs from their own URLs ("vps.customer_iso_urls", default off). */
export async function getCustomerIsoUrlsEnabled(): Promise<boolean> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.on;
  const row = await prisma.platformSetting.findUnique({ where: { key: CUSTOMER_ISO_SETTING } });
  const on = customerIsoUrlsEnabledValue(row?.value);
  cached = { at: Date.now(), on };
  return on;
}

export function invalidateCustomerIsoSettingCache(): void {
  cached = null;
}

/** Staff: lets customers add ISOs from their own URLs, or stops it (their ISOs already added stay until they expire). */
export async function setCustomerIsoUrlsEnabled(adminId: string, enabled: boolean): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  invalidateCustomerIsoSettingCache();
  const before = await getCustomerIsoUrlsEnabled();
  await prisma.$transaction(async (tx) => {
    await tx.platformSetting.upsert({
      where: { key: CUSTOMER_ISO_SETTING },
      create: { key: CUSTOMER_ISO_SETTING, value: String(enabled), updatedById: adminId },
      update: { value: String(enabled), updatedById: adminId },
    });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_customer_iso_urls_updated",
        targetType: "platform_setting",
        targetId: CUSTOMER_ISO_SETTING,
        metadata: { from: before, to: enabled },
      },
      tx,
    );
  });
  invalidateCustomerIsoSettingCache();
}

// ── Shared ───────────────────────────────────────────────────────────────────

/** An ISO's state across nodes: ready on at least one, still downloading, or failed everywhere. */
function isoState(nodes: Array<{ status: string }>): "READY" | "DOWNLOADING" | "FAILED" | "DELETING" {
  if (nodes.some((n) => n.status === "DELETING")) return "DELETING";
  if (nodes.some((n) => n.status === "READY")) return "READY";
  if (nodes.some((n) => n.status === "DOWNLOADING")) return "DOWNLOADING";
  return "FAILED";
}

function validName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) throw new ValidationError("Give the ISO a name of 2–80 characters.");
  return name;
}

/**
 * Checks an ISO address and makes sure it resolves to public addresses only: the hypervisor
 * downloads it from inside INRENT's network, so a private address would reach internal services.
 * Only this first address is checked here. Proxmox downloads with wget, which follows redirects
 * (https to http included) without checking them, and verifying the certificate only stops the
 * name being pointed elsewhere, not a redirect. Customer ISOs therefore also have their redirects
 * resolved by INRENT (isoUrl.ts) and must come with a checksum: a response from somewhere else
 * never matches it, so it is never kept and cannot be read back from a server.
 */
async function checkIsoUrl(raw: string): Promise<string> {
  const url = raw.trim();
  const problem = isoUrlProblem(url);
  if (problem) throw new ValidationError(problem);
  try {
    await assertPublicUrl(url);
  } catch (e) {
    if (e instanceof UnsafeUrlError)
      throw new ValidationError(`That address cannot be used: ${e.message.charAt(0).toLowerCase()}${e.message.slice(1)}.`);
    throw e;
  }
  return url;
}

/** Creates the ISO row, a copy row per node and one download job per node, in one transaction. */
async function createIso(
  tx: Prisma.TransactionClient,
  data: {
    name: string;
    family: string;
    url: string;
    checksum: { algorithm: IsoChecksumAlgorithm; checksum: string } | null;
    visible: boolean;
    organizationId: string | null;
    createdById: string;
    expiresAt: Date | null;
  },
  nodeIds: string[],
) {
  const id = randomUUID();
  const iso = await tx.vpsIso.create({
    data: {
      id,
      name: data.name,
      family: data.family,
      url: data.url,
      checksumAlgorithm: data.checksum?.algorithm ?? "",
      checksum: data.checksum?.checksum ?? "",
      fileName: isoFileName({ id, name: data.name, organizationId: data.organizationId }),
      visible: data.visible,
      organizationId: data.organizationId,
      createdById: data.createdById,
      expiresAt: data.expiresAt,
      nodes: { create: nodeIds.map((nodeId) => ({ nodeId })) },
    },
  });
  await tx.vpsJob.createMany({
    data: nodeIds.map((nodeId) => downloadJob(iso.id, nodeId, data.organizationId)),
  });
  return iso;
}

function downloadJob(isoId: string, nodeId: string, organizationId: string | null) {
  return {
    kind: "iso.download",
    organizationId,
    payload: { isoId, nodeId },
    priority: VPS_JOB_PRIORITY.REQUESTED,
    maxAttempts: 3,
  };
}

/** Nodes an ISO is downloaded to: every node that is not in maintenance. */
async function isoNodes(): Promise<string[]> {
  const nodes = await prisma.vpsNode.findMany({
    where: { status: { not: "MAINTENANCE" } },
    select: { id: true },
    orderBy: { name: "asc" },
  });
  return nodes.map((n) => n.id);
}

/**
 * Why ISOs cannot be removed now, or null: a server has one of `ids` attached (or is about to), or
 * a download of `downloading` is still running (it would land after the delete). `drivers`: the
 * message speaks of the drivers ISO, which sits beside the Windows ISOs `ids` names.
 */
async function isoInUse(ids: string[], downloading: string | null, opts: { drivers?: boolean } = {}): Promise<string | null> {
  const attached = ids.length
    ? await prisma.vpsInstance.findMany({ where: { isoId: { in: ids }, deletedAt: null }, select: { name: true }, take: 5 })
    : [];
  if (attached.length)
    return `It is attached to ${attached.map((a) => a.name).join(", ")}${opts.drivers ? " (the drivers ISO goes with every Windows ISO)" : ""}. Eject it (or leave rescue mode) on ${attached.length === 1 ? "that server" : "those servers"} first.`;
  const or = [
    ...ids.flatMap((id) => [
      { kind: "instance.boot_media", payload: { path: ["isoId"], equals: id } },
      { kind: "instance.provision", payload: { path: ["isoId"], equals: id } },
    ]),
    ...(downloading ? [{ kind: "iso.download", payload: { path: ["isoId"], equals: downloading } }] : []),
  ];
  const pending = or.length ? await prisma.vpsJob.count({ where: { status: { in: ["QUEUED", "RUNNING"] }, OR: or } }) : 0;
  if (pending)
    return opts.drivers
      ? "A server is being built or booted with a Windows ISO, which needs the drivers ISO. Try again when that has finished."
      : "A server is booting it or it is still downloading. Try again when that has finished.";
  return null;
}

/** The Windows ISOs' ids (the drivers ISO goes in a second cdrom beside each, not recorded on the server). */
async function windowsIsoIds(): Promise<string[]> {
  return (await prisma.vpsIso.findMany({ where: { family: "windows" }, select: { id: true } })).map((w) => w.id);
}

/**
 * Why an ISO cannot be removed now, or null: a server has it attached (or is about to), or a
 * download is still running (it would land after the delete). The drivers ISO is also attached
 * beside every Windows ISO (its own drive, not recorded on the server): removing its file would
 * leave those servers unable to start.
 */
async function deleteBlocker(isoId: string, opts: { drivers?: boolean } = {}): Promise<string | null> {
  const own = await isoInUse([isoId], isoId);
  if (own || !opts.drivers) return own;
  return isoInUse(await windowsIsoIds(), null, { drivers: true });
}

/**
 * Starts removing an ISO: each node's copy is deleted by an "iso.delete" job, and the ISO row goes
 * when the last copy has. Copies that never downloaded are dropped at once.
 */
async function removeIso(isoId: string, organizationId: string | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const copies = await tx.vpsNodeIso.findMany({ where: { isoId } });
    const withFile = copies.filter((c) => c.volid);
    await tx.vpsNodeIso.deleteMany({ where: { isoId, volid: null } });
    if (!withFile.length) {
      await tx.vpsIso.delete({ where: { id: isoId } });
      return;
    }
    await tx.vpsNodeIso.updateMany({ where: { isoId }, data: { status: "DELETING", error: null } });
    // The ISO stops being offered right away.
    await tx.vpsIso.update({ where: { id: isoId }, data: { visible: false, rescue: false, drivers: false } });
    await tx.vpsJob.createMany({
      data: withFile.map((c) => ({
        kind: "iso.delete",
        organizationId,
        payload: { isoId, nodeId: c.nodeId },
        priority: VPS_JOB_PRIORITY.REQUESTED,
        maxAttempts: 5,
      })),
    });
  });
}

// ── Library (staff) ──────────────────────────────────────────────────────────

export interface LibraryIsoInput {
  name: string;
  url: string;
  /** SHA-256 or SHA-512 digest as published by the distribution (required for the library). */
  checksum: string;
  family: string;
  visible: boolean;
}

/** Staff: the ISO library and customer ISOs, with each node's copy. */
export async function listIsosAdmin(adminId: string) {
  await requireAdminPermission(adminId, "compute:read");
  const [isos, attached] = await Promise.all([
    prisma.vpsIso.findMany({
      orderBy: [{ organizationId: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
      include: {
        nodes: { include: { node: { select: { name: true } } }, orderBy: { node: { name: "asc" } } },
        organization: { select: { name: true } },
      },
    }),
    prisma.vpsInstance.groupBy({ by: ["isoId"], where: { isoId: { not: null }, deletedAt: null }, _count: true }),
  ]);
  return isos.map((i) => ({
    id: i.id,
    name: i.name,
    family: i.family,
    url: i.url,
    checksumAlgorithm: i.checksumAlgorithm,
    checksum: i.checksum,
    fileName: i.fileName,
    visible: i.visible,
    rescue: i.rescue,
    drivers: i.drivers,
    organization: i.organization ? { id: i.organizationId!, name: i.organization.name } : null,
    expiresAt: i.expiresAt?.toISOString() ?? null,
    createdAt: i.createdAt.toISOString(),
    status: isoState(i.nodes),
    attached: attached.find((a) => a.isoId === i.id)?._count ?? 0,
    nodes: i.nodes.map((n) => ({
      nodeId: n.nodeId,
      node: n.node.name,
      status: n.status,
      volid: n.volid,
      size: formatIsoSize(n.sizeBytes),
      error: n.error,
    })),
  }));
}

export type AdminIso = Awaited<ReturnType<typeof listIsosAdmin>>[number];

/** Staff: adds an ISO to the library; every node downloads it and verifies the checksum. */
export async function addLibraryIso(adminId: string, input: LibraryIsoInput) {
  await requireAdminPermission(adminId, "compute:write");
  const name = validName(input.name);
  if (!isIsoFamily(input.family)) throw new ValidationError("Pick the ISO's operating system family.");
  const checksum = parseIsoChecksum(input.checksum);
  if (!checksum)
    throw new ValidationError(
      "Paste the ISO's SHA-256 or SHA-512 checksum, as published by its distribution (64 or 128 hexadecimal characters).",
    );
  if (input.family === "windows" && input.visible)
    throw new ValidationError(
      "Windows ISOs cannot be offered to customers: Windows is staff-only until INRENT holds a Microsoft SPLA licence. Add it without “visible to customers”.",
    );
  const url = await checkIsoUrl(input.url);
  const nodes = await isoNodes();
  if (!nodes.length) throw new ValidationError("Add a node first: ISOs are downloaded to every node.");
  const dup = await prisma.vpsIso.findFirst({ where: { organizationId: null, url }, select: { name: true } });
  if (dup) throw new ConflictError(`This ISO is already in the library as “${dup.name}”.`);
  const iso = await prisma.$transaction(async (tx) => {
    const created = await createIso(
      tx,
      {
        name,
        family: input.family,
        url,
        checksum,
        visible: input.visible,
        organizationId: null,
        createdById: adminId,
        expiresAt: null,
      },
      nodes,
    );
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_iso_added",
        targetType: "vps_iso",
        targetId: created.id,
        metadata: { name, url, family: input.family, checksumAlgorithm: checksum.algorithm, visible: input.visible },
      },
      tx,
    );
    return created;
  });
  return { id: iso.id, nodes: nodes.length };
}

/**
 * Staff: offers a library ISO to customers, or makes it the rescue image or the VirtIO drivers ISO
 * (at most one of each).
 */
export async function updateLibraryIso(
  adminId: string,
  id: string,
  input: { visible?: boolean; rescue?: boolean; drivers?: boolean; name?: string },
) {
  await requireAdminPermission(adminId, "compute:write");
  const iso = await prisma.vpsIso.findUnique({ where: { id }, include: { nodes: true } });
  if (!iso || iso.organizationId) throw new NotFoundError("ISO");
  if (isoState(iso.nodes) === "DELETING") throw new ConflictError("This ISO is being removed.");
  if (input.visible && iso.family === "windows")
    throw new ValidationError(
      "Windows ISOs cannot be offered to customers: Windows is staff-only until INRENT holds a Microsoft SPLA licence.",
    );
  if (input.rescue && iso.family === "windows")
    throw new ValidationError("The rescue image must be a Linux or BSD live system, not Windows.");
  if ((input.rescue ?? iso.rescue) && (input.drivers ?? iso.drivers))
    throw new ValidationError("The rescue image and the VirtIO drivers ISO must be two different ISOs.");
  if (input.drivers && iso.family === "windows")
    throw new ValidationError("The VirtIO drivers ISO is virtio-win (family Other), not a Windows ISO.");
  // Servers with a Windows ISO hold the current drivers ISO in their second cdrom, which nothing
  // records: once it stopped being the drivers ISO it could be removed under them. So the drivers
  // ISO changes only while no Windows ISO is attached or about to be.
  const current = await prisma.vpsIso.findFirst({ where: { drivers: true, organizationId: null }, select: { id: true } });
  const driversChange =
    (input.drivers === false && iso.drivers) || (input.drivers === true && current !== null && current.id !== id);
  if (driversChange) {
    const blocker = await isoInUse(await windowsIsoIds(), null, { drivers: true });
    if (blocker) throw new ConflictError(`The drivers ISO cannot change yet. ${blocker}`);
  }
  const name = input.name === undefined ? undefined : validName(input.name);
  await prisma.$transaction(async (tx) => {
    // One rescue image: marking this one unmarks the previous.
    if (input.rescue) await tx.vpsIso.updateMany({ where: { rescue: true, id: { not: id } }, data: { rescue: false } });
    // One drivers ISO, likewise. (Servers that have the previous one attached keep it until ejected.)
    if (input.drivers)
      await tx.vpsIso.updateMany({ where: { drivers: true, id: { not: id } }, data: { drivers: false } });
    await tx.vpsIso.update({
      where: { id },
      data: { visible: input.visible, rescue: input.rescue, drivers: input.drivers, name },
    });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_iso_updated",
        targetType: "vps_iso",
        targetId: id,
        metadata: {
          name: iso.name,
          from: { visible: iso.visible, rescue: iso.rescue, drivers: iso.drivers, name: iso.name },
          to: {
            visible: input.visible ?? iso.visible,
            rescue: input.rescue ?? iso.rescue,
            drivers: input.drivers ?? iso.drivers,
            name: name ?? iso.name,
          },
        },
      },
      tx,
    );
  });
}

/**
 * Staff: downloads an ISO again where it failed, and to nodes added since (a library ISO is
 * downloaded to every node).
 */
export async function retryIsoDownload(adminId: string, id: string): Promise<{ queued: number }> {
  await requireAdminPermission(adminId, "compute:write");
  const iso = await prisma.vpsIso.findUnique({ where: { id }, include: { nodes: true } });
  if (!iso) throw new NotFoundError("ISO");
  if (isoState(iso.nodes) === "DELETING") throw new ConflictError("This ISO is being removed.");
  const nodes = await isoNodes();
  const todo = nodes.filter((n) => {
    const copy = iso.nodes.find((c) => c.nodeId === n);
    return !copy || copy.status === "FAILED";
  });
  if (!todo.length) return { queued: 0 };
  await prisma.$transaction(async (tx) => {
    for (const nodeId of todo)
      await tx.vpsNodeIso.upsert({
        where: { nodeId_isoId: { nodeId, isoId: id } },
        create: { nodeId, isoId: id },
        update: { status: "DOWNLOADING", error: null },
      });
    await tx.vpsJob.createMany({ data: todo.map((nodeId) => downloadJob(id, nodeId, iso.organizationId)) });
    await recordAudit(
      {
        actorType: "ADMIN",
        actorId: adminId,
        action: "admin.vps_iso_download_retried",
        targetType: "vps_iso",
        targetId: id,
        metadata: { name: iso.name, nodes: todo.length },
        organizationId: iso.organizationId,
      },
      tx,
    );
  });
  return { queued: todo.length };
}

/** Staff: removes a library or customer ISO from every node. Refused while a server has it attached. */
export async function deleteIsoAdmin(adminId: string, id: string): Promise<void> {
  await requireAdminPermission(adminId, "compute:write");
  const iso = await prisma.vpsIso.findUnique({ where: { id } });
  if (!iso) throw new NotFoundError("ISO");
  const blocker = await deleteBlocker(id, { drivers: iso.drivers });
  if (blocker) throw new ConflictError(`The ISO cannot be removed yet. ${blocker}`);
  await removeIso(id, iso.organizationId);
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_iso_deleted",
    targetType: "vps_iso",
    targetId: id,
    organizationId: iso.organizationId,
    metadata: { name: iso.name, fileName: iso.fileName },
  });
}

// ── Customers ────────────────────────────────────────────────────────────────

export interface OrgIso {
  id: string;
  name: string;
  family: string;
  /** Added by this organization from its own URL. */
  own: boolean;
  status: "READY" | "DOWNLOADING" | "FAILED" | "DELETING";
  size: string;
  error: string | null;
  /** Own ISOs: when they are removed. */
  expiresAt: string | null;
  /** Regions where a node holds a ready copy (where a blank server can be created from it). */
  regions: string[];
  /** Ready on the node given to listOrgIsos (the server's machine): it can boot from it now. */
  readyHere: boolean;
}

/**
 * The ISOs an organization can boot: library ISOs offered to customers and ready on some node,
 * and its own (in any state, so it can follow a download). `staff`: every library ISO (a staff
 * test server). Never the URL or checksum of a library ISO.
 */
export async function listOrgIsos(
  organizationId: string,
  opts: { staff?: boolean; nodeId?: string | null } = {},
): Promise<OrgIso[]> {
  const rows = await prisma.vpsIso.findMany({
    where: {
      OR: [
        {
          organizationId: null,
          ...(opts.staff ? {} : { visible: true, family: { not: "windows" } }),
          nodes: { some: { status: "READY" } },
        },
        { organizationId },
      ],
    },
    include: { nodes: { include: { node: { select: { region: { select: { slug: true } } } } } } },
    orderBy: [{ organizationId: { sort: "asc", nulls: "first" } }, { name: "asc" }],
  });
  return rows.map((i) => {
    // The size of the copy on the server's machine when there is one (copies are the same file).
    const ready =
      i.nodes.find((n) => n.status === "READY" && n.nodeId === opts.nodeId) ?? i.nodes.find((n) => n.status === "READY");
    return {
      id: i.id,
      name: i.name,
      family: i.family,
      own: i.organizationId === organizationId,
      status: isoState(i.nodes),
      size: formatIsoSize(ready?.sizeBytes ?? null),
      error: i.organizationId ? (i.nodes.find((n) => n.status === "FAILED")?.error ?? null) : null,
      expiresAt: i.expiresAt?.toISOString() ?? null,
      regions: [...new Set(i.nodes.filter((n) => n.status === "READY").map((n) => n.node.region.slug))],
      readyHere: Boolean(opts.nodeId) && i.nodes.some((n) => n.status === "READY" && n.nodeId === opts.nodeId),
    };
  });
}

/** Whether the rescue image is set up (ready on some node). */
export async function rescueIsoAvailable(nodeId?: string | null): Promise<boolean> {
  const iso = await prisma.vpsIso.findFirst({
    where: { rescue: true, organizationId: null, nodes: { some: { status: "READY", ...(nodeId ? { nodeId } : {}) } } },
    select: { id: true },
  });
  return Boolean(iso);
}

/** What the server page needs to offer ISO features to this organization. */
export async function isoOptions(organizationId: string, opts: { staff?: boolean; nodeId?: string | null } = {}) {
  const [allowed, isos, rescue, customerUrls] = await Promise.all([
    isoFeaturesAllowed(organizationId, { staff: opts.staff }),
    listOrgIsos(organizationId, { staff: opts.staff, nodeId: opts.nodeId }),
    rescueIsoAvailable(opts.nodeId),
    getCustomerIsoUrlsEnabled(),
  ]);
  return {
    /** Paid organization (or a staff test server). */
    allowed,
    isos,
    rescueAvailable: rescue,
    /** Customers may add their own ISO URLs. */
    customerUrls,
    limits: { perOrg: CUSTOMER_ISOS_PER_ORG, maxSize: formatIsoSize(CUSTOMER_ISO_MAX_BYTES), days: CUSTOMER_ISO_TTL_DAYS },
  };
}

export type IsoOptions = Awaited<ReturnType<typeof isoOptions>>;

/**
 * A customer adds an ISO from their own https URL (only while "vps.customer_iso_urls" is on, paid
 * organizations only). Downloaded to every node; removed CUSTOMER_ISO_TTL_DAYS days later.
 */
export async function addCustomerIso(
  userId: string,
  organizationId: string,
  input: { name: string; url: string; checksum?: string },
  meta: ActorMeta = {},
) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  if (!(await getCustomerIsoUrlsEnabled()))
    throw new ForbiddenError("Adding your own ISO is not available. Use one of the ISOs INRENT provides.");
  await requireIsoFeatures(organizationId);
  const name = validName(input.name);
  // Required: the checksum is what makes sure the file kept is the one the customer meant, even
  // when the address redirects the hypervisor somewhere else (see checkIsoUrl).
  const checksum = parseIsoChecksum(input.checksum?.trim() ?? "");
  if (!checksum)
    throw new ValidationError(
      "Paste the ISO's SHA-256 or SHA-512 checksum, as published with it (64 or 128 hexadecimal characters).",
    );
  const url = await checkIsoUrl(input.url);
  const resolved = await resolveCustomerIsoUrl(url);
  const nodeIds = await isoNodes();
  if (!nodeIds.length) throw new ValidationError("ISOs cannot be added right now. Contact support.");
  // Refuse a file over the cap before downloading it: the size its server reports, else the size
  // the first node is told. A file whose size nobody reports is refused, so one download cannot
  // fill a node's storage before its size is known.
  const first = await prisma.vpsNode.findUnique({ where: { id: nodeIds[0]! } });
  const size =
    resolved.sizeBytes ?? (first ? await driverFor(first).isoUrlSize(resolved.url).catch(() => null) : null);
  if (size === null)
    throw new ValidationError(
      "The ISO's server does not say how large the file is, so it cannot be added. Use an address that reports the file size.",
    );
  if (size > CUSTOMER_ISO_MAX_BYTES)
    throw new ValidationError(
      `That ISO is ${formatIsoSize(size)}; your own ISOs can be up to ${formatIsoSize(CUSTOMER_ISO_MAX_BYTES)}.`,
    );
  const iso = await prisma.$transaction(async (tx) => {
    // Serialize per organization so the limit holds when two are added at once.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId}::uuid FOR UPDATE`;
    const count = await tx.vpsIso.count({ where: { organizationId } });
    if (count >= CUSTOMER_ISOS_PER_ORG)
      throw new ConflictError(
        `An organization can keep up to ${CUSTOMER_ISOS_PER_ORG} of its own ISOs. Delete one you no longer need first.`,
      );
    if ((await customerIsoBytes(tx)) + size > CUSTOMER_ISO_TOTAL_MAX_BYTES)
      throw new ConflictError(
        "There is no room for more of your own ISOs right now. Try again later, or use one of the ISOs INRENT provides.",
      );
    const created = await createIso(
      tx,
      {
        name,
        family: "other",
        url,
        checksum,
        visible: false,
        organizationId,
        createdById: userId,
        expiresAt: new Date(Date.now() + CUSTOMER_ISO_TTL_DAYS * 86_400_000),
      },
      nodeIds,
    );
    await recordAudit(
      {
        organizationId,
        actorType: "USER",
        actorId: userId,
        action: "vps.iso_added",
        targetType: "vps_iso",
        targetId: created.id,
        metadata: { name, url, checksum: checksum ? checksum.algorithm : null },
        ...meta,
      },
      tx,
    );
    return created;
  });
  return { id: iso.id };
}

/**
 * Follows a customer ISO address's redirects (every hop https, an .iso file and public) and
 * returns the final address with the size it reports, if it does.
 */
async function resolveCustomerIsoUrl(url: string): Promise<{ url: string; sizeBytes: number | null }> {
  try {
    return await resolveIsoUrl(url);
  } catch (e) {
    if (e instanceof IsoUrlError) throw new ValidationError(e.message);
    throw e;
  }
}

/**
 * Bytes all customer ISOs take on each node's ISO storage (every node keeps a copy of each): a
 * copy's known size, or the most a customer ISO may be while none is known yet. Platform-wide, in
 * the transaction that adds one (after the organization lock; a race between organizations can
 * overshoot by one ISO, which the per-download free-space check still bounds).
 */
async function customerIsoBytes(tx: Prisma.TransactionClient): Promise<number> {
  const isos = await tx.vpsIso.findMany({
    where: { organizationId: { not: null } },
    select: { nodes: { select: { sizeBytes: true } } },
  });
  return isos.reduce((sum, iso) => {
    const sizes = iso.nodes.map((n) => Number(n.sizeBytes ?? 0)).filter((n) => n > 0);
    return sum + (sizes.length ? Math.max(...sizes) : CUSTOMER_ISO_MAX_BYTES);
  }, 0);
}

/** A customer removes one of their own ISOs. Refused while one of their servers has it attached. */
export async function deleteCustomerIso(
  userId: string,
  organizationId: string,
  id: string,
  meta: ActorMeta = {},
): Promise<void> {
  await requireOrgPermission(userId, organizationId, "compute:write");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError("ISO");
  const iso = await prisma.vpsIso.findFirst({ where: { id, organizationId }, include: { nodes: true } });
  if (!iso) throw new NotFoundError("ISO");
  if (isoState(iso.nodes) === "DELETING") return;
  const blocker = await deleteBlocker(id);
  if (blocker) throw new ConflictError(`The ISO cannot be deleted yet. ${blocker}`);
  await removeIso(id, organizationId);
  await recordAudit({
    organizationId,
    actorType: "USER",
    actorId: userId,
    action: "vps.iso_deleted",
    targetType: "vps_iso",
    targetId: id,
    metadata: { name: iso.name },
    ...meta,
  });
}

/**
 * Hourly: removes customer ISOs older than CUSTOMER_ISO_TTL_DAYS. One that a server still has
 * attached waits until it is ejected. Returns how many were removed.
 */
export async function expireCustomerIsos(now = new Date()): Promise<number> {
  const due = await prisma.vpsIso.findMany({
    where: {
      organizationId: { not: null },
      expiresAt: { lt: now },
      nodes: { none: { status: "DELETING" } },
    },
    select: { id: true, organizationId: true, name: true },
    take: 100,
  });
  let removed = 0;
  for (const iso of due) {
    if (await deleteBlocker(iso.id)) continue;
    await removeIso(iso.id, iso.organizationId);
    await recordAudit({
      organizationId: iso.organizationId,
      actorType: "SYSTEM",
      action: "vps.iso_expired",
      targetType: "vps_iso",
      targetId: iso.id,
      metadata: { name: iso.name, days: CUSTOMER_ISO_TTL_DAYS },
    });
    removed++;
  }
  return removed;
}

// ── Boot media (boot from ISO, rescue) ───────────────────────────────────────

/** The payload of an "instance.boot_media" job. */
export interface BootMediaPayload {
  mode: VpsBootModeName;
  /** The ISO to boot (ISO and RESCUE). */
  isoId?: string;
  /** Who asked: "user" or "admin" (staff rescue from the admin console). */
  by: "user" | "admin";
}

function assertIdle(row: InstanceRow) {
  if (row.jobs.length)
    throw new ConflictError("Another operation is still running on this server. Wait for it to finish.");
}

function assertBootable(row: InstanceRow) {
  if (row.status === "SUSPENDED")
    throw new ConflictError("This server is suspended. It cannot boot from an ISO until it runs again.");
  if (!["RUNNING", "STOPPED"].includes(row.status) || !row.driverRef)
    throw new ConflictError(`This is not possible while the server is ${row.status.toLowerCase()}.`);
  // The restart would interrupt cloud-init (or Windows' first-boot setup, which can leave it
  // unbootable), and the first-boot watch would then be asking the ISO's system.
  if (row.guestSetupStartedAt)
    throw new ConflictError("The server is still finishing its first-boot setup. Try again once it shows as ready.");
}

async function queueBootMedia(
  row: InstanceRow,
  payload: BootMediaPayload,
  audit: { actorType: "USER" | "ADMIN"; actorId: string; action: string; metadata?: Prisma.InputJsonValue } & ActorMeta,
) {
  return prisma.$transaction(async (tx) => {
    const job = await tx.vpsJob.create({
      data: {
        kind: "instance.boot_media",
        instanceId: row.id,
        organizationId: row.organizationId,
        payload: payload as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    await recordAudit(
      {
        organizationId: row.organizationId,
        targetType: "vps_instance",
        targetId: row.id,
        ...audit,
      },
      tx,
    );
    return { jobId: job.id };
  });
}

/** Whether the person acting gets the staff exemptions on this server (a staff test server, staff acting). */
async function staffOn(userId: string, row: InstanceRow): Promise<boolean> {
  return row.staffTest && (await isPlatformAdminWith(userId, "compute:write"));
}

/**
 * Boots a server from an ISO: the ISO goes in its cdrom drive, ahead of the disk in the boot order,
 * and the server restarts (a stopped server is started). The disk stays attached and unchanged.
 * Paid organizations only. The web app asks for a recent re-authentication first.
 */
export async function bootFromIso(
  userId: string,
  organizationId: string,
  id: string,
  isoId: string,
  meta: ActorMeta = {},
) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(id, { organizationId });
  assertIdle(row);
  assertBootable(row);
  const staff = await staffOn(userId, row);
  await requireIsoFeatures(organizationId, { staff });
  if (row.bootMode === "RESCUE") throw new ConflictError("The server is in rescue mode. Exit rescue mode first.");
  const { iso, ready } = await usableIso(isoId, { organizationId, staff });
  if (!row.nodeId || !ready.has(row.nodeId))
    throw new ConflictError(
      iso.organizationId
        ? `${iso.name} is not ready yet: it is still downloading, or its download failed.`
        : `${iso.name} is not available on the machine this server runs on.`,
    );
  // A Windows ISO (staff only) boots with the VirtIO drivers ISO beside it, as on a blank server.
  if (iso.family === "windows") {
    const drivers = await loadDriversIso();
    if (!drivers?.ready.size) throw new ConflictError(WINDOWS_DRIVERS_MISSING);
    if (!drivers.ready.has(row.nodeId))
      throw new ConflictError(
        `The VirtIO drivers ISO (${drivers.iso.name}) is not ready on the machine this server runs on. Retry its download in Admin → Cloud VPS → Images.`,
      );
  }
  return queueBootMedia(
    row,
    { mode: "ISO", isoId: iso.id, by: "user" },
    { actorType: "USER", actorId: userId, action: "vps.iso_boot", metadata: { iso: iso.name, isoId: iso.id }, ...meta },
  );
}

/** Ejects the ISO and boots the server from its disk again (leaves ISO boot; not rescue). */
export async function ejectIso(userId: string, organizationId: string, id: string, meta: ActorMeta = {}) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(id, { organizationId });
  assertIdle(row);
  assertBootable(row);
  if (row.bootMode === "RESCUE") throw new ConflictError("The server is in rescue mode. Use “Exit rescue mode”.");
  if (row.bootMode !== "ISO" && !row.isoId) throw new ConflictError("No ISO is attached to this server.");
  return queueBootMedia(
    row,
    { mode: "DISK", by: "user" },
    { actorType: "USER", actorId: userId, action: "vps.iso_ejected", metadata: { iso: row.iso?.name ?? null }, ...meta },
  );
}

async function rescueIsoFor(row: InstanceRow) {
  const iso = await prisma.vpsIso.findFirst({
    where: { rescue: true, organizationId: null },
    include: { nodes: { where: { status: "READY", nodeId: row.nodeId ?? undefined } } },
  });
  if (!iso || !iso.nodes.length)
    throw new ConflictError("Rescue mode is not available on the machine this server runs on right now. Contact support.");
  return iso;
}

/**
 * Boots a server into rescue mode: INRENT's rescue system (a live Linux) starts from the cdrom
 * with the server's disk attached, to repair or copy it. Paid organizations only; the web app asks
 * for a recent re-authentication first. Exit with exitRescue.
 */
export async function enterRescue(userId: string, organizationId: string, id: string, meta: ActorMeta = {}) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(id, { organizationId });
  assertIdle(row);
  assertBootable(row);
  await requireIsoFeatures(organizationId, { staff: await staffOn(userId, row) });
  if (row.bootMode === "RESCUE") throw new ConflictError("The server is already in rescue mode.");
  const iso = await rescueIsoFor(row);
  return queueBootMedia(
    row,
    { mode: "RESCUE", isoId: iso.id, by: "user" },
    { actorType: "USER", actorId: userId, action: "vps.rescue_entered", metadata: { iso: iso.name }, ...meta },
  );
}

/** Leaves rescue mode: the rescue ISO is ejected and the server boots from its disk. */
export async function exitRescue(userId: string, organizationId: string, id: string, meta: ActorMeta = {}) {
  await requireOrgPermission(userId, organizationId, "compute:write");
  const row = await loadInstance(id, { organizationId });
  assertIdle(row);
  assertBootable(row);
  if (row.bootMode !== "RESCUE") throw new ConflictError("The server is not in rescue mode.");
  return queueBootMedia(
    row,
    { mode: "DISK", by: "user" },
    { actorType: "USER", actorId: userId, action: "vps.rescue_exited", ...meta },
  );
}

/**
 * Staff: boots any server into rescue mode or back to its disk (no payment rule). The customer gets
 * the same email notice as when they do it themselves.
 */
export async function adminSetRescue(adminId: string, id: string, on: boolean) {
  await requireAdminPermission(adminId, "compute:write");
  const row = await loadInstance(id, { staff: true });
  assertIdle(row);
  assertBootable(row);
  if (on && row.bootMode === "RESCUE") throw new ConflictError("The server is already in rescue mode.");
  if (!on && row.bootMode !== "RESCUE") throw new ConflictError("The server is not in rescue mode.");
  const iso = on ? await rescueIsoFor(row) : null;
  return queueBootMedia(
    row,
    on ? { mode: "RESCUE", isoId: iso!.id, by: "admin" } : { mode: "DISK", by: "admin" },
    {
      actorType: "ADMIN",
      actorId: adminId,
      action: on ? "vps.admin_rescue_entered" : "vps.admin_rescue_exited",
      metadata: { name: row.name, ...(iso ? { iso: iso.name } : {}) },
    },
  );
}
