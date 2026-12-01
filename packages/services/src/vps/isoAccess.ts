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
