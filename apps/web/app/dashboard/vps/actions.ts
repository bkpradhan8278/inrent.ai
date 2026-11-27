"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { hashIp } from "@inrent/core/server";
import { ServiceError } from "@inrent/services";
import {
  addSshKey,
  createInstance,
  deleteInstance,
  deleteSshKey,
  instanceMetrics,
  issueConsoleTicket,
  loadInstance,
  powerAction,
  reinstallInstance,
  serializeInstance,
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

/** A 60-second, single-use websocket URL for the server's browser console (root access: compute:write). */
export async function openConsoleAction(id: string) {
  return run(async ({ userId, orgId, meta }) => {
    const { ticket } = await issueConsoleTicket(userId, orgId, id, meta);
    return { url: `${consoleGatewayUrl()}/v1/serial?t=${encodeURIComponent(ticket)}` };
  }, []);
}
