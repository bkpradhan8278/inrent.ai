"use server";

import { revalidatePath } from "next/cache";
import { ServiceError } from "@inrent/services";
import {
  abuseComplaintHolder,
  addVpsAbuseNote,
  checkBlocklists,
  createVpsAbuseComplaint,
  quarantineVpsForAbuse,
  releaseVpsQuarantine,
  setAbuseAutoQuarantine,
  setBlocklistExtraIps,
  setVpsAbuseComplaintStatus,
  suspendVpsForAbuse,
  type AbuseComplaintInput,
} from "@inrent/services/vps";
import { reauthFlag } from "@/lib/reauth";
import { requireAdmin } from "@/lib/session";

export type AbuseActionResult<T = void> = { ok: true; data: T } | { ok: false; error: string; reauth?: true };

/** Re-checks the platform role here; every service function checks it again. */
async function run<T>(write: boolean, fn: (adminId: string) => Promise<T>, instanceId?: string): Promise<AbuseActionResult<T>> {
  const admin = await requireAdmin(write ? "compute:write" : "compute:read");
  try {
    const data = await fn(admin.user.id);
    if (write) {
      revalidatePath("/admin/abuse");
      if (instanceId) revalidatePath(`/admin/abuse/${instanceId}`);
    }
    return { ok: true, data };
  } catch (e) {
    if (e instanceof ServiceError) return { ok: false, error: e.message, ...reauthFlag(e) };
    console.error("[admin abuse action]", e);
    return { ok: false, error: "Something went wrong." };
  }
}

export async function quarantineAction(instanceId: string, reason: string) {
  return run(true, (a) => quarantineVpsForAbuse(a, instanceId, reason), instanceId);
}
export async function releaseAction(instanceId: string, note: string) {
  return run(true, (a) => releaseVpsQuarantine(a, instanceId, note), instanceId);
}
export async function suspendForAbuseAction(instanceId: string, reason: string) {
  return run(true, (a) => suspendVpsForAbuse(a, instanceId, reason), instanceId);
}
export async function addNoteAction(input: { instanceId?: string | null; ip?: string | null; message: string }) {
  return run(true, (a) => addVpsAbuseNote(a, input), input.instanceId ?? undefined);
}
export async function setAutoQuarantineAction(on: boolean) {
  return run(true, (a) => setAbuseAutoQuarantine(a, on));
}

/** Checks every IP on every blocklist now (the worker does it every 2 hours). */
export async function checkBlocklistsNowAction() {
  return run(true, async (a) => {
    const r = await checkBlocklists({ trigger: "manual", actorUserId: a });
    return { ran: r.ran };
  });
}
export async function setBlocklistExtraIpsAction(ips: string[]) {
  return run(true, (a) => setBlocklistExtraIps(a, ips));
}

/** Who held an IP at a time, shown in the complaint form before it is saved. */
export async function complaintHolderAction(ip: string, atIso: string) {
  return run(false, (a) => abuseComplaintHolder(a, ip, new Date(atIso)));
}
export async function createComplaintAction(input: Omit<AbuseComplaintInput, "receivedAt" | "occurredAt"> & { receivedAt: string; occurredAt: string | null }) {
  return run(true, (a) =>
    createVpsAbuseComplaint(a, {
      ...input,
      receivedAt: new Date(input.receivedAt),
      occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
    }),
  );
}
export async function setComplaintStatusAction(id: string, status: "OPEN" | "ACTIONED" | "DISMISSED", resolution: string, instanceId?: string | null) {
  return run(true, (a) => setVpsAbuseComplaintStatus(a, id, status, resolution), instanceId ?? undefined);
}
