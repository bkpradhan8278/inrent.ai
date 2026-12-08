"use server";

import { revalidatePath } from "next/cache";
import { ServiceError } from "@inrent/services";
import {
  addLibraryIso,
  addVpsIpRange,
  adminCreateTestServer,
  adminSetRescue,
  deleteIsoAdmin,
  retryIsoDownload,
  setCustomerIsoUrlsEnabled,
  updateLibraryIso,
  type LibraryIsoInput,
  adminVpsInstanceAction,
  cancelVpsJob,
  createVpsNode,
  createVpsPlan,
  createVpsCoupon,
  createVpsRegion,
  deactivateVpsCoupon,
  getOrgVpsPolicy,
  listVpsCouponRedemptions,
  removeFreeVpsIps,
  retryVpsJob,
  setIpv4MonthlyCents,
  setOrgVpsPolicy,
  setSuspendedDeleteDays,
  setVpsBackupPolicy,
  setVpsCreateCaps,
  setVpsCustomPricing,
  setVpsImageEnabled,
  setVpsMaxSnapshots,
  setVpsNodeTemplate,
  setWindowsCustomerEnabled,
  setVpsRegionEnabled,
  testVpsNode,
  updateVpsCoupon,
  updateVpsNode,
  updateVpsPlan,
  type NodeInput,
  type VpsCouponInput,
  type VpsCouponUpdate,
  type VpsCustomPricingInput,
  type OrgVpsPolicyInput,
  type VpsCreateCaps,
} from "@inrent/services/vps";
import type { VpsCustomSpec, VpsPlanLimits } from "@inrent/core";
import type { VpsCategory } from "@inrent/db";
import { reauthFlag, requireRecentAuth } from "@/lib/reauth";
import { requireAdmin } from "@/lib/session";

export type VpsAdminResult<T = void> = { ok: true; data: T } | { ok: false; error: string; reauth?: true };

/** Re-checks the platform role here; every service function checks it again. */
async function run<T>(
  write: boolean,
  fn: (adminId: string) => Promise<T>,
  revalidate: string = "/admin/vps",
): Promise<VpsAdminResult<T>> {
  const admin = await requireAdmin(write ? "compute:write" : "compute:read");
  try {
    const data = await fn(admin.user.id);
    if (write) {
      revalidatePath(revalidate);
      // The public pages with Cloud VPS prices are cached.
      for (const path of ["/", "/vps", "/pricing"]) revalidatePath(path);
    }
    return { ok: true, data };
  } catch (e) {
    if (e instanceof ServiceError) return { ok: false, error: e.message, ...reauthFlag(e) };
    console.error("[admin vps action]", e);
    return { ok: false, error: "Something went wrong." };
  }
}

export async function createRegionAction(input: {
  slug: string;
  name: string;
  city: string;
  country: string;
}) {
  return run(true, (a) => createVpsRegion(a, input));
}
export async function setRegionEnabledAction(id: string, enabled: boolean) {
  return run(true, (a) => setVpsRegionEnabled(a, id, enabled));
}
export async function createNodeAction(input: NodeInput) {
  return run(true, async (a) => {
    const r = await createVpsNode(a, input);
    return { id: r.id, warnings: "warnings" in r ? r.warnings : [] };
  });
}
export async function testNodeAction(id: string) {
  return run(true, (a) => testVpsNode(a, id));
}
export async function updateNodeAction(id: string, input: Parameters<typeof updateVpsNode>[2]) {
  return run(true, (a) => updateVpsNode(a, id, input));
}
export async function setTemplateAction(
  nodeId: string,
  imageId: string,
  templateRef: string | null,
  license?: "NONE" | "EVALUATION" | "LICENSED",
) {
  return run(true, async (a) => {
    // Marking a Windows template LICENSED decides what customers can buy: it needs a recent
    // re-authentication. Re-pointing a mapping without confirming LICENSED falls back to
    // EVALUATION in the service, so that direction needs no extra check.
    if (license === "LICENSED") await requireRecentAuth();
    return setVpsNodeTemplate(a, nodeId, imageId, templateRef, license);
  });
}
/**
 * Opens LICENSED Windows templates to customers (or closes them). The service refuses to open while
 * every Windows template is an evaluation build. Needs a recent re-authentication: it decides what
 * customers can buy.
 */
export async function setWindowsCustomerEnabledAction(enabled: boolean) {
  return run(true, async (a) => {
    if (enabled) await requireRecentAuth();
    return setWindowsCustomerEnabled(a, enabled);
  });
}
export async function addIpRangeAction(input: {
  regionId: string;
  range: string;
  gateway: string;
  prefixLen: number;
}) {
  return run(true, (a) => addVpsIpRange(a, input));
}
export async function removeIpsAction(input: { regionId: string; range: string }) {
  return run(true, (a) => removeFreeVpsIps(a, input));
}
export async function updatePlanAction(
  id: string,
  input: {
    priceMonthlyCents?: number | null;
    priceHourlyCents?: number | null;
    active?: boolean;
    limits?: VpsPlanLimits;
  },
) {
  return run(true, async (a) => {
    await updateVpsPlan(a, id, input);
    return true;
  });
}
export async function createPlanAction(input: {
  slug: string;
  name: string;
  category: VpsCategory;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  bandwidthGb: number;
  priceMonthlyCents: number | null;
  priceHourlyCents?: number | null;
}) {
  return run(true, (a) => createVpsPlan(a, input));
}
export async function setImageEnabledAction(id: string, enabled: boolean) {
  return run(true, (a) => setVpsImageEnabled(a, id, enabled));
}
/** Deleting a customer's server needs a recent re-authentication, as it does for the customer. */
export async function serverAction(id: string, action: "suspend" | "unsuspend" | "delete") {
  return run(true, async (a) => {
    if (action === "delete") await requireRecentAuth();
    return adminVpsInstanceAction(a, id, action);
  });
}
/** The monthly price of a public IPv4 (paise); null = extra addresses are not for sale. */
export async function setIpv4MonthlyCentsAction(cents: number | null) {
  return run(true, (a) => setIpv4MonthlyCents(a, cents));
}
/** Lowering the period can delete servers sooner, so it needs a recent re-authentication too. */
export async function setSuspendedDeleteDaysAction(days: number) {
  return run(true, async (a) => {
    await requireRecentAuth();
    return setSuspendedDeleteDays(a, days);
  });
}
export async function createTestServerAction(input: {
  name: string;
  region: string;
  image: string;
  /** A plan slug, or a custom size (exactly one): free, with any image, even while custom sizes are off. */
  plan?: string;
  custom?: VpsCustomSpec;
  /** A blank test server installed from this library ISO. */
  iso?: string;
}) {
  return run(true, (a) => adminCreateTestServer(a, input));
}

// ── ISO library and rescue mode ──────────────────────────────────────────────

export async function addIsoAction(input: LibraryIsoInput) {
  return run(true, (a) => addLibraryIso(a, input));
}
export async function updateIsoAction(
  id: string,
  input: { visible?: boolean; rescue?: boolean; drivers?: boolean; name?: string },
) {
  return run(true, (a) => updateLibraryIso(a, id, input));
}
export async function retryIsoAction(id: string) {
  return run(true, (a) => retryIsoDownload(a, id));
}
export async function deleteIsoAction(id: string) {
  return run(true, async (a) => {
    await deleteIsoAdmin(a, id);
    return true;
  });
}
/** Lets customers add ISOs from their own URLs. */
export async function setCustomerIsoUrlsAction(enabled: boolean) {
  return run(true, (a) => setCustomerIsoUrlsEnabled(a, enabled));
}
/** Boots a customer's server into rescue mode (or back): full access to its disk, so it needs a recent re-authentication. */
export async function rescueServerAction(id: string, on: boolean) {
  return run(true, async (a) => {
    await requireRecentAuth();
    return adminSetRescue(a, id, on);
  });
}
/** Platform-wide ordering caps: servers before the first payment, servers per rolling 24 hours. */
export async function setVpsCreateCapsAction(input: VpsCreateCaps) {
  return run(true, (a) => setVpsCreateCaps(a, input));
}
/** Snapshots one server may keep ("vps.max_snapshots", 0-5; 0 turns snapshots off). */
export async function setVpsMaxSnapshotsAction(maxSnapshots: number) {
  return run(true, (a) => setVpsMaxSnapshots(a, maxSnapshots));
}
/** One organization's Cloud VPS abuse controls (outbound SMTP, limit overrides), for the admin dialog. */
export async function getOrgVpsPolicyAction(organizationId: string) {
  return run(false, (a) => getOrgVpsPolicy(a, organizationId));
}
/** Changing the SMTP setting re-pushes the firewall of every server the organization has. */
export async function setOrgVpsPolicyAction(organizationId: string, input: OrgVpsPolicyInput) {
  return run(true, (a) => setOrgVpsPolicy(a, organizationId, input), "/admin/organizations");
}
/** Backup window (IST) and how many backups may run at once on one node. */
export async function setVpsBackupPolicyAction(input: { window: string; concurrencyPerNode: number }) {
  return run(true, (a) => setVpsBackupPolicy(a, input));
}
/** Runs a failed job again from its first attempt (safe kinds only; audited). */
export async function retryJobAction(jobId: string) {
  return run(true, async (a) => {
    await retryVpsJob(a, jobId);
    return true;
  });
}
/** Cancels a queued job; the server is tidied up as if the job had failed (audited). */
export async function cancelJobAction(jobId: string) {
  return run(true, async (a) => {
    await cancelVpsJob(a, jobId);
    return true;
  });
}

// ── Custom sizes, coupons and offers ─────────────────────────────────────────

/**
 * The custom-size formula (L, I, r, A, m, N) and the sizes customers may choose. Saving it while
 * custom sizes are on changes what customers pay: that needs a recent re-authentication.
 */
export async function setCustomPricingAction(input: VpsCustomPricingInput) {
  return run(true, async (a) => {
    if (input.enabled) await requireRecentAuth();
    return setVpsCustomPricing(a, input);
  });
}
export async function createCouponAction(input: VpsCouponInput) {
  return run(true, (a) => createVpsCoupon(a, input));
}
/** Discount terms and the code are refused by the service once the coupon has been used. */
export async function updateCouponAction(id: string, patch: VpsCouponUpdate) {
  return run(true, (a) => updateVpsCoupon(a, id, patch));
}
/** Stops new orders using it; servers that already have it keep their discount. */
export async function deactivateCouponAction(id: string) {
  return run(true, (a) => deactivateVpsCoupon(a, id));
}
export async function listCouponRedemptionsAction(couponId: string) {
  return run(false, (a) => listVpsCouponRedemptions(a, couponId));
}
