import { CUSTOM_OS_IMAGE, type WebhookEventType } from "@inrent/core";
import { prisma } from "@inrent/db";
import { emitWebhookEvent } from "../webhooks";

/**
 * Cloud VPS webhooks (server.* and backup.*). The payload names the server the way the API does
 * (ids, names, status, region, plan, image, IPv4 and size) and never carries passwords, node names,
 * hypervisor ids or raw hypervisor errors. Emitting never fails the job that triggered it.
 */

export type ServerEventType = Extract<WebhookEventType, `server.${string}`>;
export type CopyEventType = "backup.completed" | "backup.failed" | "snapshot.completed";

export interface ServerEventServer {
  id: string;
  name: string;
  hostname: string;
  status: string;
  region: string;
  /** Null for a custom size. */
  plan: string | null;
  /** A custom size (the customer chose vCPU, memory and SSD): no plan. */
  custom: boolean;
  image: string;
  ipv4: string | null;
  vcpu: number;
  memory_mb: number;
  disk_gb: number;
  backups_enabled: boolean;
}

/** The `server` object of every server and backup event, read fresh from the database. */
export async function serverEventServer(instanceId: string): Promise<ServerEventServer | null> {
  const s = await prisma.vpsInstance.findUnique({
    where: { id: instanceId },
    select: {
      id: true,
      name: true,
      hostname: true,
      status: true,
      vcpu: true,
      ramMb: true,
      diskGb: true,
      backupsEnabled: true,
      planId: true,
      region: { select: { slug: true } },
      plan: { select: { slug: true } },
      image: { select: { slug: true } },
      ips: { where: { isPrimary: true }, take: 1, select: { address: true } },
    },
  });
  if (!s) return null;
  return {
    id: s.id,
    name: s.name,
    hostname: s.hostname,
    status: s.status.toLowerCase(),
    region: s.region.slug,
    plan: s.plan?.slug ?? null,
    custom: s.planId === null,
    // A blank server (installed from an ISO) has no image: "custom".
    image: s.image?.slug ?? CUSTOM_OS_IMAGE.slug,
    ipv4: s.ips[0]?.address ?? null,
    vcpu: s.vcpu,
    memory_mb: s.ramMb,
    disk_gb: s.diskGb,
    backups_enabled: s.backupsEnabled,
  };
}

async function subscribed(organizationId: string, type: WebhookEventType): Promise<boolean> {
  const n = await prisma.webhook.count({
    where: { organizationId, enabled: true, deletedAt: null, events: { has: type } },
  });
  return n > 0;
}

function logFailure(type: string, err: unknown) {
  console.error(
    `[vps] Could not emit the ${type} webhook: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/**
 * Sends a server.* event. `server` may be captured beforehand (a delete releases the address, so
 * its event is built before); otherwise it is read now. `extra` adds event-specific fields.
 */
export async function emitServerEvent(
  type: ServerEventType,
  organizationId: string,
  instanceId: string,
  extra: Record<string, unknown> = {},
  server?: ServerEventServer | null,
): Promise<void> {
  try {
    if (!(await subscribed(organizationId, type))) return;
    const s = server ?? (await serverEventServer(instanceId));
    if (!s) return;
    await emitWebhookEvent(organizationId, type, { server: s, ...extra });
  } catch (err) {
    logFailure(type, err);
  }
}

/** Sends backup.completed, backup.failed or snapshot.completed for one copy of a server's disk. */
export async function emitCopyEvent(
  type: CopyEventType,
  organizationId: string,
  instanceId: string,
  copy: { id: string; name: string; automatic: boolean; sizeGb: number; createdAt: Date },
): Promise<void> {
  try {
    if (!(await subscribed(organizationId, type))) return;
    const s = await serverEventServer(instanceId);
    if (!s) return;
    const key = type === "snapshot.completed" ? "snapshot" : "backup";
    await emitWebhookEvent(organizationId, type, {
      server: s,
      [key]: {
        id: copy.id,
        name: copy.name,
        ...(key === "backup" ? { automatic: copy.automatic } : {}),
        size_gb: copy.sizeGb,
        created_at: copy.createdAt.toISOString(),
      },
    });
  } catch (err) {
    logFailure(type, err);
  }
}
