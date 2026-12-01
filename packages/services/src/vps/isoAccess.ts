import { prisma, type TransactionClient } from "@inrent/db";
import { ForbiddenError, ValidationError } from "../errors";
import { hasSuccessfulPayment } from "./limits";

/**
 * Who may use ISOs (boot from ISO, blank servers, rescue mode, customer ISOs): paid organizations
 * only, that is organizations with at least one successful payment (hasSuccessfulPayment, the same
 * rule as the new-account server cap). INRENT staff acting on a staff test server are exempt.
 * Shared by instances.ts (blank servers) and iso.ts, which import it from here so neither has to
 * import the other.
 */

export const ISO_PAID_ONLY =
  "Installing from an ISO, booting from an ISO and rescue mode are available once your organization has made its first payment. Add credits to the wallet, then try again.";

export async function isoFeaturesAllowed(
  organizationId: string,
  opts: { staff?: boolean } = {},
  db: TransactionClient = prisma,
): Promise<boolean> {
  return Boolean(opts.staff) || (await hasSuccessfulPayment(organizationId, db));
}

/** Throws ForbiddenError (ISO_PAID_ONLY) unless the organization may use ISOs. */
export async function requireIsoFeatures(
  organizationId: string,
  opts: { staff?: boolean } = {},
): Promise<void> {
  if (!(await isoFeaturesAllowed(organizationId, opts))) throw new ForbiddenError(ISO_PAID_ONLY);
}

/**
 * Loads an ISO an organization may boot: a library ISO staff made visible (staff: any library
 * ISO), or one of the organization's own. Windows ISOs only for staff (Windows licensing, see
 * @inrent/core vpsWindows.ts). Anything else, including another organization's ISO, looks like
 * an unknown ISO. Returns it with the nodes that hold a ready copy and their volume ids.
 */
export async function usableIso(
  isoId: string,
  opts: { organizationId: string; staff: boolean },
  db: TransactionClient = prisma,
) {
  const unknown = new ValidationError("Unknown ISO. Pick one from the list.");
  if (!/^[0-9a-f-]{36}$/i.test(isoId)) throw unknown;
  const iso = await db.vpsIso.findUnique({
    where: { id: isoId },
    include: { nodes: { where: { status: "READY", volid: { not: null } } } },
  });
  if (!iso) throw unknown;
  const own = iso.organizationId === opts.organizationId;
  const library = iso.organizationId === null && (iso.visible || opts.staff);
  if (!own && !library) throw unknown;
  if (iso.family === "windows" && !opts.staff) throw unknown;
  return { iso, ready: new Map(iso.nodes.map((n) => [n.nodeId, n.volid!])) };
}

// ── VirtIO drivers ISO (Windows ISOs) ────────────────────────────────────────

/**
 * Why a Windows ISO cannot be used: INRENT's servers have a virtio-scsi disk and a virtio network
 * card, which Windows' installer only sees with the VirtIO drivers (virtio-win) loaded from a
 * second cdrom drive. Windows ISOs are staff-only, so this speaks to staff.
 */
export const WINDOWS_DRIVERS_MISSING =
  "Windows cannot be installed from an ISO yet: its installer needs the VirtIO drivers ISO (virtio-win) to see the server's disk and network card. Add virtio-win to the ISO library in Admin → Cloud VPS → Images, mark it as the drivers ISO, and try again once it is ready.";

export interface DriversIso {
  iso: { id: string; name: string };
  /** Nodes holding a ready copy → its volume id there. */
  ready: Map<string, string>;
}

/** The library ISO staff marked as the VirtIO drivers ISO, with its ready copies, or null. */
export async function loadDriversIso(db: TransactionClient = prisma): Promise<DriversIso | null> {
  const iso = await db.vpsIso.findFirst({
    where: { drivers: true, organizationId: null },
    select: { id: true, name: true, nodes: { where: { status: "READY", volid: { not: null } } } },
  });
  return iso ? { iso: { id: iso.id, name: iso.name }, ready: new Map(iso.nodes.map((n) => [n.nodeId, n.volid!])) } : null;
}

/**
 * The nodes a blank server from this ISO can be built on, or why it cannot be built. Any ISO: the
 * nodes with a ready copy. A Windows ISO: only those that also hold the drivers ISO, and refused
 * outright (`problem`) without a ready drivers ISO, instead of creating a server whose installer
 * finds no disk. Pure, so the rule can be unit-tested.
 */
export function blankInstallNodes(
  iso: { name: string; family: string },
  ready: Map<string, string>,
  drivers: DriversIso | null,
): { nodes: Set<string>; problem: string | null } {
  if (iso.family !== "windows") return { nodes: new Set(ready.keys()), problem: null };
  if (!drivers || !drivers.ready.size) return { nodes: new Set(), problem: WINDOWS_DRIVERS_MISSING };
  const nodes = new Set([...ready.keys()].filter((n) => drivers.ready.has(n)));
  // No ready copy of the ISO at all is the caller's "not ready yet".
  if (ready.size && !nodes.size)
    return {
      nodes,
      problem: `${iso.name} and the VirtIO drivers ISO (${drivers.iso.name}) are not ready on the same machine yet. Retry the drivers ISO's download in Admin → Cloud VPS → Images, or try again once it has finished.`,
    };
  return { nodes, problem: null };
}
