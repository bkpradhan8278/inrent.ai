"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { hashIp } from "@inrent/core/server";
import { requireOrgPermission, ServiceError } from "@inrent/services";
import {
  addCustomerIso,
  addExtraIps,
  addSshKey,
  backupNow,
  bootFromIso,
  deleteCustomerIso,
  ejectIso,
  enterRescue,
  exitRescue,
  createInstance,
  createSnapshot,
  deleteSnapshot,
  getInstanceJob,
  renameInstance,
  resetRootPassword,
  resizeInstance,
  restoreSnapshot,
  setBackups,
  setFirewall,
  type FirewallRuleInput,
  deleteInstance,
  deleteSshKey,
  instanceMetrics,
  issueConsoleTicket,
  loadInstance,
  powerAction,
  previewBackups,
  previewExtraIps,
  previewVpsOrderPrice,
  previewVpsResizePrice,
  reinstallInstance,
  removeExtraIp,
  serializeInstance,
  type ConsoleMode,
  type CreateInstanceInput,
  type MetricsRange,
  type PowerAction,
  type ResizeTarget,
  type VpsOrderPriceInput,
} from "@inrent/services/vps";
import { consoleGatewayUrl } from "@/lib/console";
import { reauthFlag, requireRecentAuth } from "@/lib/reauth";
import { getWorkspace } from "@/lib/session";

/** `reauth`: the action needs a fresh password or authenticator check first (lib/reauth.ts). */
export type VpsResult<T = void> = { ok: true; data: T } | { ok: false; error: string; reauth?: true };

async function run<T>(fn: (ctx: { userId: string; orgId: string; meta: { ipHash: string | null; userAgent: string | null } }) => Promise<T>, revalidate: string[] = ["/dashboard/vps"]): Promise<VpsResult<T>> {
  try {
    const ws = await getWorkspace();
    const h = await headers();
    const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
    const meta = { ipHash: hashIp(ip, process.env.IP_HASH_SALT ?? "inrent"), userAgent: h.get("user-agent") };
    const data = await fn({ userId: ws.user.id, orgId: ws.org.id, meta });
    for (const p of revalidate) revalidatePath(p);
    return { ok: true, data };
  } catch (e) {
    if (e instanceof ServiceError) return { ok: false, error: e.message, ...reauthFlag(e) };
    console.error("[vps action]", e);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

/** Root-level actions: the permission first (so nobody is asked to confirm for nothing), then a recent re-authentication. */
async function sensitive(userId: string, orgId: string) {
  await requireOrgPermission(userId, orgId, "compute:write");
  await requireRecentAuth();
}

export async function createServerAction(input: CreateInstanceInput) {
  return run(async ({ userId, orgId, meta }) => {
    const r = await createInstance(userId, orgId, input, meta);
    // A blank server (installed from an ISO) has no password; its installer needs the network settings.
    // The discount and price are the ones the order was written with (the preview may be stale).
    return {
      id: r.instance.id,
      name: r.instance.name,
      rootPassword: r.rootPassword,
      network: r.instance.network,
      discount: r.instance.discount,
      priceMonthlyCents: r.instance.priceMonthlyCents,
    };
  });
}

/**
 * The order page's live price (list price, coupon or automatic offer, final price, extra IPs, what is due now).
 * Read-only and called on every change, so nothing is revalidated. The price is worked out on the
 * server; createInstance works it out again and never takes a price from the page.
 */
export async function previewServerPriceAction(input: VpsOrderPriceInput) {
  return run(({ userId, orgId }) => previewVpsOrderPrice(userId, orgId, input), []);
}

export async function powerServerAction(id: string, action: PowerAction) {
  return run(({ userId, orgId, meta }) => powerAction(userId, orgId, id, action, meta), ["/dashboard/vps", `/dashboard/vps/${id}`]);
}

/** Erases the disk and issues a new root password: needs a recent re-authentication, like a password reset. */
export async function reinstallServerAction(id: string, input: { image: string; sshKeyIds: string[] }) {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    return reinstallInstance(userId, orgId, id, input, meta);
  }, [`/dashboard/vps/${id}`]);
}

/** Needs a recent re-authentication (password or authenticator code in the last 10 minutes). */
export async function deleteServerAction(id: string) {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    return deleteInstance(userId, orgId, id, meta);
  });
}

/** Polled by the server page while something is happening; read-only. */
export async function serverStateAction(id: string, range: MetricsRange) {
  return run(async ({ orgId }) => {
    const row = await loadInstance(id, { organizationId: orgId });
    return { server: serializeInstance(row), metrics: await instanceMetrics(id, range) };
  }, []);
}

export async function addSshKeyAction(input: { name: string; publicKey: string }) {
  return run(({ userId, orgId, meta }) => addSshKey(userId, orgId, input, meta), ["/dashboard/vps/ssh-keys", "/dashboard/vps/new"]);
}

export async function deleteSshKeyAction(id: string) {
  return run(({ userId, orgId, meta }) => deleteSshKey(userId, orgId, id, meta), ["/dashboard/vps/ssh-keys"]);
}

const server = (id: string) => ["/dashboard/vps", `/dashboard/vps/${id}`];

/**
 * A 60-second, single-use websocket URL for the server's browser console (root access:
 * compute:write). "serial" is the text console; "vnc" is the screen. The URL carries only the
 * ticket: the gateway answers the hypervisor's VNC password itself, so no password reaches the page.
 * Needs a recent re-authentication: a console is root access.
 */
export async function openConsoleAction(id: string, mode: ConsoleMode = "serial") {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    const m: ConsoleMode = mode === "vnc" ? "vnc" : "serial";
    const { ticket } = await issueConsoleTicket(userId, orgId, id, meta, m);
    return { url: `${consoleGatewayUrl()}/v1/${m}?t=${encodeURIComponent(ticket)}` };
  }, []);
}

/** Sets a new root password inside the running server. The password is returned once, here. Needs a recent re-authentication. */
export async function resetPasswordAction(id: string) {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    return resetRootPassword(userId, orgId, id, meta);
  }, server(id));
}

/** Polled while a job runs; read-only. */
export async function jobStatusAction(id: string, jobId: string) {
  return run(({ orgId }) => getInstanceJob(orgId, id, jobId), []);
}

export async function renameServerAction(id: string, name: string) {
  return run(({ userId, orgId, meta }) => renameInstance(userId, orgId, id, name, meta), server(id));
}

export async function setFirewallAction(id: string, input: { enabled: boolean; rules: FirewallRuleInput[] }) {
  return run(({ userId, orgId, meta }) => setFirewall(userId, orgId, id, input, meta), server(id));
}

export async function createSnapshotAction(id: string, name: string) {
  return run(({ userId, orgId, meta }) => createSnapshot(userId, orgId, id, name, meta), server(id));
}

export async function restoreSnapshotAction(id: string, snapshotId: string) {
  return run(({ userId, orgId, meta }) => restoreSnapshot(userId, orgId, id, snapshotId, meta), server(id));
}

export async function deleteSnapshotAction(id: string, snapshotId: string) {
  return run(({ userId, orgId, meta }) => deleteSnapshot(userId, orgId, id, snapshotId, meta), server(id));
}

export async function setBackupsAction(id: string, enabled: boolean, maxChargeCents?: number) {
  return run(({ userId, orgId, meta }) => setBackups(userId, orgId, id, enabled, meta, maxChargeCents), server(id));
}

/** What turning backups on costs now (the rest of the paid month) and then every month. */
export async function previewBackupsAction(id: string) {
  return run(({ orgId }) => previewBackups(orgId, id), []);
}

/** What `count` more IPv4 addresses cost, and whether the wallet covers them. */
export async function previewIpsAction(id: string, count: number) {
  return run(({ orgId }) => previewExtraIps(orgId, id, count), []);
}

/** `requestId`: one per purchase, so a repeated call never buys twice. */
export async function addIpsAction(id: string, input: { count: number; requestId: string; maxChargeCents: number }) {
  return run(({ userId, orgId, meta }) => addExtraIps(userId, orgId, id, input, meta), server(id));
}

export async function removeIpAction(id: string, ipId: string) {
  return run(({ userId, orgId, meta }) => removeExtraIp(userId, orgId, id, ipId, meta), server(id));
}

export async function backupNowAction(id: string) {
  return run(({ userId, orgId, meta }) => backupNow(userId, orgId, id, meta), server(id));
}

/** `target`: a plan slug, or `{ custom: { vcpu, ramGb, diskGb } }`. `maxChargeCents`: the "due now" shown. */
export async function resizeServerAction(id: string, target: ResizeTarget, maxChargeCents: number) {
  return run(({ userId, orgId, meta }) => resizeInstance(userId, orgId, id, target, meta, maxChargeCents), server(id));
}

/** The resize tab's live price for a plan or custom size (read-only). */
export async function resizePreviewAction(id: string, target: ResizeTarget) {
  return run(({ orgId }) => previewVpsResizePrice(orgId, id, target), []);
}

// ── ISOs and rescue mode (paid organizations; the services check it) ─────────

/** Boots the server from an ISO with its disk attached. Like a console, it gives full control of the disk: needs a recent re-authentication. */
export async function bootFromIsoAction(id: string, isoId: string) {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    return bootFromIso(userId, orgId, id, isoId, meta);
  }, server(id));
}

/** Ejects the ISO and boots the server from its disk again. */
export async function ejectIsoAction(id: string) {
  return run(({ userId, orgId, meta }) => ejectIso(userId, orgId, id, meta), server(id));
}

/** Boots the server into rescue mode. Needs a recent re-authentication ("Confirm it's you"). */
export async function enterRescueAction(id: string) {
  return run(async ({ userId, orgId, meta }) => {
    await sensitive(userId, orgId);
    return enterRescue(userId, orgId, id, meta);
  }, server(id));
}

export async function exitRescueAction(id: string) {
  return run(({ userId, orgId, meta }) => exitRescue(userId, orgId, id, meta), server(id));
}

/** Adds an ISO from the organization's own URL (only while staff allow it). */
export async function addIsoAction(serverId: string, input: { name: string; url: string; checksum: string }) {
  return run(({ userId, orgId, meta }) => addCustomerIso(userId, orgId, input, meta), [`/dashboard/vps/${serverId}`, "/dashboard/vps/new"]);
}

export async function deleteIsoAction(serverId: string, isoId: string) {
  return run(async ({ userId, orgId, meta }) => {
    await deleteCustomerIso(userId, orgId, isoId, meta);
    return true;
  }, [`/dashboard/vps/${serverId}`, "/dashboard/vps/new"]);
}
