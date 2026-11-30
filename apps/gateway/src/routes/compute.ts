import type { Context, Hono } from "hono";
import { z } from "zod";
import { describeZodError, Errors, evaluateRateLimits, InrentError, nanoToDecimalString, PROVISION_STAGES, provisionProgress, provisionStageApi, roleCan, type OrgPermission, type RateLimitRule } from "@inrent/core";
import { hashIp } from "@inrent/core/server";
import { prisma } from "@inrent/db";
import { ServiceError } from "@inrent/services";
import {
  addSshKey,
  backupNow,
  createInstance,
  createSnapshot,
  deleteInstance,
  deleteSnapshot,
  deleteSshKey,
  getFirewall,
  getInstanceJob,
  instanceActivity,
  instanceMetrics,
  listInstances,
  listSnapshots,
  listSshKeys,
  loadInstance,
  orderCatalog,
  powerAction,
  reinstallInstance,
  renameInstance,
  resizeInstance,
  resizeOptions,
  restoreSnapshot,
  serializeInstance,
  setBackups,
  setFirewall,
  type ActorMeta,
  type SerializedInstance,
  type SerializedProvision,
} from "@inrent/services/vps";
import { authenticate, requirePermission } from "../auth";
import { buildRules } from "../pipeline/rateLimits";
import type { GatewayAuth, GatewayDeps, GatewayEnv } from "../types";

/**
 * Cloud VPS over the public REST API (/v1/compute/*).
 *
 * The VPS services authorise a *user*, not a key: every call here acts as the person who created
 * the API key, and is refused when that person is no longer a member of the organization or their
 * role has lost the Cloud VPS permission. The key needs compute:read (GET) or compute:write
 * (everything else; write implies read). Secrets never leave this file except the one-time root
 * password returned by create and reinstall.
 */

const MINUTE = 60_000;
const COMPUTE_KEY_RPM = Number(process.env.GATEWAY_COMPUTE_KEY_RPM ?? 120);
const COMPUTE_ORG_RPM = Number(process.env.GATEWAY_COMPUTE_ORG_RPM ?? 300);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METRIC_RANGES = ["1h", "6h", "24h", "7d"] as const;

type ComputePermission = "compute:read" | "compute:write";

interface ComputeContext {
  auth: GatewayAuth;
  userId: string;
  organizationId: string;
  meta: ActorMeta;
}

// ── Auth, acting user and rate limits ────────────────────────────────────────

/** Separate request buckets so polling servers never eats into the inference budget (and vice versa). */
export function computeRules(auth: GatewayAuth, ip: string | null): RateLimitRule[] {
  const rules = buildRules(auth, ip, 0).filter((r) => r.id === "ip:rpm");
  rules.push({ id: "api_key:compute_rpm", kind: "requests", key: `rl:key:${auth.keyId}:compute:rpm`, limit: auth.keyRpm ?? COMPUTE_KEY_RPM, windowMs: MINUTE, cost: 1 });
  rules.push({ id: "organization:compute_rpm", kind: "requests", key: `rl:org:${auth.organizationId}:compute:rpm`, limit: COMPUTE_ORG_RPM, windowMs: MINUTE, cost: 1 });
  return rules;
}

async function enforceComputeRateLimits(c: Context<GatewayEnv>, auth: GatewayAuth, deps: GatewayDeps) {
  const outcome = await evaluateRateLimits(deps.rateLimitStore, computeRules(auth, c.get("clientIp")), deps.now());
  if (!outcome.allowed) {
    const scope = outcome.violated!.id;
    deps.metrics.rateLimited.inc({ scope });
    const who = scope.startsWith("api_key") ? "this API key" : scope.startsWith("organization") ? "your organization" : "this IP address";
    throw Errors.rateLimited(`Rate limit exceeded: Cloud VPS requests per minute for ${who}. Retry after ${outcome.headers["retry-after"]}s.`, outcome.headers);
  }
  for (const [k, v] of Object.entries(outcome.headers)) c.header(k, v);
}

const denied = (code: string, message: string) => new InrentError("permission_error", code, message);

/**
 * A key's spend limit bounds AI requests only. Servers belong to the organization (not the key's
 * project) and are billed hourly to its wallet, so a limit on the key could never stop them. Rather
 * than let a capped key run up charges its owner believes are capped, a key with a spend limit may
 * not take on new Cloud VPS charges: ordering, resizing and turning backups on. Everything else
 * (reading, power, reinstall, firewall, snapshots, delete) still works.
 */
function refuseSpendLimitedKey(auth: GatewayAuth, what: string) {
  if (auth.keySpendLimitNano == null) return;
  throw denied(
    "key_spend_limit_not_supported",
    `This API key has a spend limit. Spend limits apply to AI requests only and cannot cap Cloud VPS, which is billed hourly to the organization wallet, so this key cannot ${what}. Use a key without a spend limit.`,
  );
}

/**
 * Resolves the user the key acts as: its creator, who must still be a member of the key's
 * organization with a role that has `permission`.
 */
async function actingUser(auth: GatewayAuth, permission: ComputePermission): Promise<{ userId: string; keyPrefix: string }> {
  const key = await prisma.apiKey.findUnique({ where: { id: auth.keyId! }, select: { createdById: true, displayPrefix: true } });
  if (!key?.createdById) {
    throw denied(
      "key_has_no_user",
      "Cloud VPS requests act on behalf of the person who created the API key, and this key was created by another API key. Create a key in the console (API Keys) to manage servers.",
    );
  }
  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId: auth.organizationId, userId: key.createdById } },
    select: { role: true, user: { select: { deletedAt: true } } },
  });
  if (!membership || membership.user.deletedAt) {
    throw denied(
      "key_creator_not_member",
      "The person who created this API key is no longer a member of the organization, so the key cannot use Cloud VPS. Create a new key.",
    );
  }
  if (!roleCan(membership.role, permission as OrgPermission)) {
    throw denied(
      "key_creator_forbidden",
      `The person who created this API key (role: ${membership.role.toLowerCase()}) does not have the '${permission}' permission in this organization.`,
    );
  }
  return { userId: key.createdById, keyPrefix: key.displayPrefix };
}

async function compute(c: Context<GatewayEnv>, deps: GatewayDeps, permission: ComputePermission): Promise<ComputeContext> {
  const auth = await authenticate(c, deps);
  if (auth.kind !== "api_key" || !auth.keyId) throw Errors.permissionDenied("Cloud VPS endpoints require an API key.");
  // compute:write implies compute:read: a key that can change servers can also see them.
  if (!(permission === "compute:read" && auth.permissions.includes("compute:write"))) requirePermission(auth, permission);
  c.set("auth", auth);
  await enforceComputeRateLimits(c, auth, deps);
  const { userId, keyPrefix } = await actingUser(auth, permission);
  const ua = c.req.header("user-agent") ?? "";
  return {
    auth,
    userId,
    organizationId: auth.organizationId,
    // The audit log records the creator as the actor; the user agent says it came through this key.
    meta: { ipHash: hashIp(c.get("clientIp"), deps.env.IP_HASH_SALT), userAgent: `INRENT API key ${keyPrefix}…${ua ? ` · ${ua}` : ""}`.slice(0, 400) },
  };
}

// ── Errors, bodies and ids ───────────────────────────────────────────────────

/** Maps a ServiceError to the gateway's error envelope. Anything else propagates to onError. */
function translate(e: unknown): never {
  if (e instanceof ServiceError) {
    switch (e.status) {
      case 402:
        throw new InrentError("insufficient_credits_error", e.code, e.message);
      case 403:
        throw new InrentError("permission_error", e.code === "forbidden" ? "permission_denied" : e.code, e.message);
      case 404:
        throw new InrentError("not_found_error", "not_found", e.message);
      case 409:
        throw new InrentError("conflict_error", e.code, e.message);
      case 503:
        throw new InrentError("api_error", e.code === "unavailable" ? "capacity_unavailable" : e.code, e.message, { status: 503 });
      default:
        throw Errors.invalidRequest(e.message, null, e.code);
    }
  }
  throw e;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    translate(e);
  }
}

async function body<S extends z.ZodTypeAny>(c: Context<GatewayEnv>, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw Errors.invalidRequest("Request body must be valid JSON.", null, "invalid_json");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const { message, param } = describeZodError(parsed.error);
    throw Errors.invalidRequest(message, param);
  }
  return parsed.data;
}

function id(c: Context<GatewayEnv>, name: string, what: string): string {
  const v = c.req.param(name) ?? "";
  if (!UUID.test(v)) throw new InrentError("not_found_error", "not_found", `${what} not found.`, { param: name });
  return v.toLowerCase();
}

// ── JSON shapes ──────────────────────────────────────────────────────────────

/** Paise → rupees as a decimal string ("529.00"). */
const rupees = (paise: number | null) => (paise === null ? null : (paise / 100).toFixed(2));
const hourlyRupees = (nano: string | null) => (nano === null ? null : nanoToDecimalString(BigInt(nano), 6));

/**
 * Build progress (a new server or a reinstall): the current step, when each step started, an
 * estimate of the time left while it runs, and how the first-boot setup ended.
 */
export function provisioningJson(p: SerializedProvision, now = Date.now()) {
  const progress = provisionProgress(p, now);
  return {
    stage: provisionStageApi(p.stage),
    kind: p.kind,
    failed: p.failed,
    started_at: p.startedAt,
    stage_started_at: p.track.at[p.stage] ?? p.startedAt,
    finished_at: p.stage === "READY" ? (p.track.at.READY ?? null) : null,
    steps: PROVISION_STAGES.map((stage) => ({ stage: provisionStageApi(stage), started_at: p.track.at[stage] ?? null })),
    estimated_seconds_remaining:
      progress.done || progress.failed || progress.remainingMs === null ? null : Math.ceil(progress.remainingMs / 1000),
    setup_result: p.track.setupOutcome ?? null,
  };
}

export function serverJson(s: SerializedInstance) {
  return {
    id: s.id,
    name: s.name,
    hostname: s.hostname,
    status: s.status.toLowerCase(),
    /** Operation queued or running on the server, e.g. "instance.power"; null when idle. */
    pending_action: s.pendingJob,
    category: s.category.toLowerCase(),
    vcpu: s.vcpu,
    memory_mb: s.ramMb,
    disk_gb: s.diskGb,
    bandwidth_gb: s.bandwidthGb,
    ipv4: s.ipv4,
    region: s.region,
    // Licence-safe: no template or licence details.
    image: { slug: s.image.slug, name: s.image.name, family: s.image.family, os: s.image.os, default_user: s.image.defaultUser },
    /** True while its first-boot setup (cloud-init, or Cloudbase-Init on Windows) still runs. */
    setup_pending: Boolean(s.setup),
    provisioning: s.provision ? provisioningJson(s.provision) : null,
    plan: s.plan,
    firewall_enabled: s.firewallEnabled,
    backups_enabled: s.backupsEnabled,
    price: {
      currency: "INR",
      monthly_inr: rupees(s.effectiveMonthlyCents),
      hourly_inr: hourlyRupees(s.hourlyNano),
      plan_monthly_inr: rupees(s.priceMonthlyCents),
    },
    suspended_reason: s.suspendedReason,
    last_error: s.lastError,
    simulated: s.simulated,
    created_at: s.createdAt,
    billed_through: s.billedThrough,
  };
}

async function freshServer(organizationId: string, serverId: string) {
  return serverJson(serializeInstance(await loadInstance(serverId, { organizationId })));
}

const NO_STORE = { "cache-control": "no-store" };
const PASSWORD_WARNING = "Store the password now (root on Linux, Administrator on Windows). It is shown once and cannot be retrieved later.";

// ── Request schemas ──────────────────────────────────────────────────────────

const hostname = z.string().min(1).max(63);
const sshKeyRefs = z.array(z.string().min(1).max(128)).max(20);

const createServerSchema = z.object({
  name: hostname,
  region: z.string().min(1).max(64),
  image: z.string().min(1).max(64),
  plan: z.string().min(1).max(64),
  ssh_keys: sshKeyRefs.optional(),
});

const renameSchema = z.object({ name: hostname });

const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["start", "stop", "reboot", "force_stop"]) }),
  z.object({ type: z.literal("reinstall"), image: z.string().min(1).max(64), ssh_keys: sshKeyRefs.optional() }),
]);

const firewallSchema = z.object({
  enabled: z.boolean(),
  rules: z
    .array(
      z.object({
        protocol: z.enum(["tcp", "udp", "icmp", "any"]),
        port_range: z.string().max(11).optional(),
        source_cidr: z.string().max(18).optional(),
        note: z.string().max(60).optional(),
      }),
    )
    .max(50),
});

const snapshotSchema = z.object({ name: z.string().max(60).optional() });
const backupsSchema = z.object({ enabled: z.boolean() });
const resizeSchema = z.object({ plan: z.string().min(1).max(64) });
const sshKeySchema = z.object({ name: z.string().max(64).default(""), public_key: z.string().min(1).max(16_384) });

/** SSH keys may be referenced by id or by SHA256 fingerprint. */
async function resolveSshKeys(organizationId: string, refs: string[] | undefined): Promise<string[] | undefined> {
  if (!refs?.length) return undefined;
  const keys = await listSshKeys(organizationId);
  return refs.map((ref) => {
    const k = keys.find((x) => x.id === ref.toLowerCase() || x.fingerprint === ref);
    if (!k) throw Errors.invalidRequest(`Unknown SSH key "${ref}". Use an id or SHA256 fingerprint from GET /v1/compute/ssh-keys.`, "ssh_keys");
    return k.id;
  });
}

// ── Routes ───────────────────────────────────────────────────────────────────

export function registerComputeRoutes(app: Hono<GatewayEnv>, deps: GatewayDeps) {
  const read = (c: Context<GatewayEnv>) => compute(c, deps, "compute:read");
  const write = (c: Context<GatewayEnv>) => compute(c, deps, "compute:write");

  // Catalog: exactly what the console's order page offers.
  app.get("/v1/compute/regions", async (c) => {
    await read(c);
    const cat = await orderCatalog();
    return c.json({
      object: "list",
      data: cat.regions.map((r) => ({
        slug: r.slug,
        name: r.name,
        city: r.city,
        country: r.country,
        simulated: r.simulated,
        available: r.availablePlans.length > 0,
        available_plans: r.availablePlans,
        images: r.images,
      })),
    });
  });

  app.get("/v1/compute/images", async (c) => {
    await read(c);
    const cat = await orderCatalog();
    return c.json({
      object: "list",
      data: cat.images.map((i) => ({ slug: i.slug, name: i.name, family: i.family, os: i.os, version: i.version, min_disk_gb: i.minDiskGb, min_memory_mb: i.minRamMb, default_user: i.defaultUser })),
    });
  });

  app.get("/v1/compute/plans", async (c) => {
    await read(c);
    const cat = await orderCatalog();
    return c.json({
      object: "list",
      data: cat.plans.map((p) => ({
        slug: p.slug,
        name: p.name,
        category: p.category.toLowerCase(),
        vcpu: p.vcpu,
        memory_mb: p.ramMb,
        disk_gb: p.diskGb,
        bandwidth_gb: p.bandwidthGb,
        description: p.tagline,
        /** Plans without a price are listed but cannot be ordered yet. */
        on_sale: p.priceMonthlyCents !== null,
        price: { currency: "INR", monthly_inr: rupees(p.priceMonthlyCents), hourly_inr: hourlyRupees(p.hourlyNano) },
      })),
    });
  });

  // Servers
  app.get("/v1/compute/servers", async (c) => {
    const ctx = await read(c);
    const servers = await listInstances(ctx.organizationId);
    return c.json({ object: "list", data: servers.map(serverJson) });
  });

  app.post("/v1/compute/servers", async (c) => {
    const ctx = await write(c);
    refuseSpendLimitedKey(ctx.auth, "order servers");
    const b = await body(c, createServerSchema);
    const sshKeyIds = await resolveSshKeys(ctx.organizationId, b.ssh_keys);
    const created = await guarded(() => createInstance(ctx.userId, ctx.organizationId, { name: b.name, region: b.region, image: b.image, plan: b.plan, sshKeyIds }, ctx.meta));
    return c.json({ data: { ...serverJson(created.instance), root_password: created.rootPassword }, warning: PASSWORD_WARNING }, 201, NO_STORE);
  });

  app.get("/v1/compute/servers/:id", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    return c.json({ data: await guarded(() => freshServer(ctx.organizationId, serverId)) });
  });

  app.patch("/v1/compute/servers/:id", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, renameSchema);
    await guarded(() => renameInstance(ctx.userId, ctx.organizationId, serverId, b.name, ctx.meta));
    return c.json({ data: await guarded(() => freshServer(ctx.organizationId, serverId)) });
  });

  app.delete("/v1/compute/servers/:id", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    await guarded(() => deleteInstance(ctx.userId, ctx.organizationId, serverId, ctx.meta));
    return c.json({ data: { id: serverId, status: "deleting" } }, 202);
  });

  // Actions
  app.get("/v1/compute/servers/:id/actions", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const jobs = await guarded(() => instanceActivity(ctx.organizationId, serverId));
    return c.json({
      object: "list",
      data: jobs.map((j) => ({
        id: j.id,
        kind: j.kind,
        type: j.action || null,
        status: j.status.toLowerCase(),
        attempts: j.attempts,
        error: j.error,
        created_at: j.createdAt,
        finished_at: j.finishedAt,
      })),
    });
  });

  app.get("/v1/compute/servers/:id/actions/:action_id", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const actionId = id(c, "action_id", "Action");
    const j = await guarded(() => getInstanceJob(ctx.organizationId, serverId, actionId));
    return c.json({ data: { id: j.id, kind: j.kind, status: j.status.toLowerCase(), attempts: j.attempts, max_attempts: j.maxAttempts, error: j.error } });
  });

  app.post("/v1/compute/servers/:id/actions", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, actionSchema);
    if (b.type === "reinstall") {
      const sshKeyIds = await resolveSshKeys(ctx.organizationId, b.ssh_keys);
      const { rootPassword } = await guarded(() => reinstallInstance(ctx.userId, ctx.organizationId, serverId, { image: b.image, sshKeyIds }, ctx.meta));
      return c.json(
        { data: { type: "reinstall", status: "queued", root_password: rootPassword, server: await freshServer(ctx.organizationId, serverId) }, warning: PASSWORD_WARNING },
        202,
        NO_STORE,
      );
    }
    await guarded(() => powerAction(ctx.userId, ctx.organizationId, serverId, b.type, ctx.meta));
    return c.json({ data: { type: b.type, status: "queued", server: await freshServer(ctx.organizationId, serverId) } }, 202);
  });

  // Metrics
  app.get("/v1/compute/servers/:id/metrics", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const range = c.req.query("range") ?? "1h";
    if (!(METRIC_RANGES as readonly string[]).includes(range)) throw Errors.invalidRequest(`range must be one of ${METRIC_RANGES.join(", ")}.`, "range");
    const row = await guarded(() => loadInstance(serverId, { organizationId: ctx.organizationId }));
    const m = await instanceMetrics(serverId, range as (typeof METRIC_RANGES)[number]);
    return c.json({
      data: {
        range: m.range,
        // A simulated server is simulated even before its first sample arrives.
        simulated: m.simulated || serializeInstance(row).simulated,
        units: { cpu: "percent", memory: "percent", disk: "percent", network_in: "kbps", network_out: "kbps" },
        points: m.points.map((p) => ({ t: p.t, cpu: p.cpu, memory: p.ram, disk: p.disk, network_in: p.netIn, network_out: p.netOut })),
      },
    });
  });

  // Firewall
  const firewallJson = (f: Awaited<ReturnType<typeof getFirewall>>) => ({
    enabled: f.enabled,
    // INRENT's outbound policy, not part of the rules a customer can change.
    outbound_smtp: f.outboundSmtpAllowed ? "allowed" : "blocked",
    rules: f.rules.map((r) => ({ id: r.id, protocol: r.protocol, port_range: r.portRange || null, source_cidr: r.sourceCidr, note: r.note || null })),
  });

  app.get("/v1/compute/servers/:id/firewall", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    return c.json({ data: firewallJson(await guarded(() => getFirewall(ctx.organizationId, serverId))) });
  });

  app.put("/v1/compute/servers/:id/firewall", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, firewallSchema);
    await guarded(() =>
      setFirewall(
        ctx.userId,
        ctx.organizationId,
        serverId,
        { enabled: b.enabled, rules: b.rules.map((r) => ({ protocol: r.protocol, portRange: r.port_range, sourceCidr: r.source_cidr, note: r.note })) },
        ctx.meta,
      ),
    );
    return c.json({ data: firewallJson(await getFirewall(ctx.organizationId, serverId)) });
  });

  // Snapshots (and backups, which share the list)
  app.get("/v1/compute/servers/:id/snapshots", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const snaps = await guarded(() => listSnapshots(ctx.organizationId, serverId));
    return c.json({
      object: "list",
      data: snaps.map((s) => ({ id: s.id, kind: s.kind.toLowerCase(), name: s.name, status: s.status.toLowerCase(), size_gb: s.sizeGb, automatic: s.automatic, created_at: s.createdAt })),
    });
  });

  app.post("/v1/compute/servers/:id/snapshots", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, snapshotSchema);
    const snap = await guarded(() => createSnapshot(ctx.userId, ctx.organizationId, serverId, b.name ?? "", ctx.meta));
    return c.json({ data: { id: snap.id, kind: "snapshot", status: "creating" } }, 202);
  });

  app.post("/v1/compute/servers/:id/snapshots/:sid/restore", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const snapshotId = id(c, "sid", "Snapshot");
    await guarded(() => restoreSnapshot(ctx.userId, ctx.organizationId, serverId, snapshotId, ctx.meta));
    return c.json({ data: { id: snapshotId, status: "restoring" } }, 202);
  });

  app.delete("/v1/compute/servers/:id/snapshots/:sid", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const snapshotId = id(c, "sid", "Snapshot");
    await guarded(() => deleteSnapshot(ctx.userId, ctx.organizationId, serverId, snapshotId, ctx.meta));
    return c.json({ data: { id: snapshotId, status: "deleting" } }, 202);
  });

  // Backups
  app.put("/v1/compute/servers/:id/backups", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, backupsSchema);
    if (b.enabled) refuseSpendLimitedKey(ctx.auth, "turn on backups");
    const r = await guarded(() => setBackups(ctx.userId, ctx.organizationId, serverId, b.enabled, ctx.meta));
    return c.json({ data: { enabled: b.enabled, price: { currency: "INR", monthly_inr: rupees(r.effectiveMonthlyCents) } } });
  });

  app.post("/v1/compute/servers/:id/backups", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const snap = await guarded(() => backupNow(ctx.userId, ctx.organizationId, serverId, ctx.meta));
    return c.json({ data: { id: snap.id, kind: "backup", status: "creating" } }, 202);
  });

  // Resize
  app.get("/v1/compute/servers/:id/resize", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const plans = await guarded(() => resizeOptions(ctx.organizationId, serverId));
    return c.json({
      object: "list",
      data: plans.map((p) => ({ slug: p.slug, name: p.name, vcpu: p.vcpu, memory_mb: p.ramMb, disk_gb: p.diskGb, bandwidth_gb: p.bandwidthGb, price: { currency: "INR", monthly_inr: rupees(p.effectiveMonthlyCents), hourly_inr: hourlyRupees(p.hourlyNano), plan_monthly_inr: rupees(p.priceMonthlyCents) } })),
    });
  });

  app.post("/v1/compute/servers/:id/resize", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    refuseSpendLimitedKey(ctx.auth, "resize servers");
    const b = await body(c, resizeSchema);
    await guarded(() => resizeInstance(ctx.userId, ctx.organizationId, serverId, b.plan, ctx.meta));
    return c.json({ data: { type: "resize", status: "queued", server: await freshServer(ctx.organizationId, serverId) } }, 202);
  });

  // SSH keys
  app.get("/v1/compute/ssh-keys", async (c) => {
    const ctx = await read(c);
    const keys = await listSshKeys(ctx.organizationId);
    return c.json({ object: "list", data: keys.map((k) => ({ id: k.id, name: k.name, fingerprint: k.fingerprint, type: k.type, servers: k.servers, created_at: k.createdAt })) });
  });

  app.post("/v1/compute/ssh-keys", async (c) => {
    const ctx = await write(c);
    const b = await body(c, sshKeySchema);
    const k = await guarded(() => addSshKey(ctx.userId, ctx.organizationId, { name: b.name, publicKey: b.public_key }, ctx.meta));
    return c.json({ data: { id: k.id, name: k.name, fingerprint: k.fingerprint } }, 201);
  });

  app.delete("/v1/compute/ssh-keys/:id", async (c) => {
    const ctx = await write(c);
    const keyId = id(c, "id", "SSH key");
    await guarded(() => deleteSshKey(ctx.userId, ctx.organizationId, keyId, ctx.meta));
    return c.json({ data: { id: keyId, deleted: true } });
  });
}
