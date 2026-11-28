"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { hashIp } from "@inrent/core/server";
import { ServiceError } from "@inrent/services";
import {
  addSshKey,
  backupNow,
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
  reinstallInstance,
  serializeInstance,
  type ConsoleMode,
  type CreateInstanceInput,
  type MetricsRange,
  type PowerAction,
} from "@inrent/services/vps";
import { consoleGatewayUrl } from "@/lib/console";
import { getWorkspace } from "@/lib/session";

export type VpsResult<T = void> = { ok: true; data: T } | { ok: false; error: string };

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
    if (e instanceof ServiceError) return { ok: false, error: e.message };
    console.error("[vps action]", e);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

export async function createServerAction(input: CreateInstanceInput) {
  return run(async ({ userId, orgId, meta }) => {
    const r = await createInstance(userId, orgId, input, meta);
    return { id: r.instance.id, name: r.instance.name, rootPassword: r.rootPassword };
  });
}

export async function powerServerAction(id: string, action: PowerAction) {
  return run(({ userId, orgId, meta }) => powerAction(userId, orgId, id, action, meta), ["/dashboard/vps", `/dashboard/vps/${id}`]);
}

export async function reinstallServerAction(id: string, input: { image: string; sshKeyIds: string[] }) {
  return run(({ userId, orgId, meta }) => reinstallInstance(userId, orgId, id, input, meta), [`/dashboard/vps/${id}`]);
}

export async function deleteServerAction(id: string) {
  return run(({ userId, orgId, meta }) => deleteInstance(userId, orgId, id, meta));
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
 */
export async function openConsoleAction(id: string, mode: ConsoleMode = "serial") {
  return run(async ({ userId, orgId, meta }) => {
    const m: ConsoleMode = mode === "vnc" ? "vnc" : "serial";
    const { ticket } = await issueConsoleTicket(userId, orgId, id, meta, m);
    return { url: `${consoleGatewayUrl()}/v1/${m}?t=${encodeURIComponent(ticket)}` };
  }, []);
}

/** Sets a new root password inside the running server. The password is returned once, here. */
export async function resetPasswordAction(id: string) {
  return run(({ userId, orgId, meta }) => resetRootPassword(userId, orgId, id, meta), server(id));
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

export async function setBackupsAction(id: string, enabled: boolean) {
  return run(({ userId, orgId, meta }) => setBackups(userId, orgId, id, enabled, meta), server(id));
}

export async function backupNowAction(id: string) {
  return run(({ userId, orgId, meta }) => backupNow(userId, orgId, id, meta), server(id));
}

export async function resizeServerAction(id: string, plan: string) {
  return run(({ userId, orgId, meta }) => resizeInstance(userId, orgId, id, plan, meta), server(id));
}
