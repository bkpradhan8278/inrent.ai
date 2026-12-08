import type { Context, Hono } from "hono";
import { z } from "zod";
import { describeZodError, Errors, evaluateRateLimits, InrentError, PROVISION_STAGES, provisionProgress, provisionStageApi, roleCan, VPS_MAX_EXTRA_IPS, type OrgPermission, type RateLimitRule } from "@inrent/core";
import { hashIp } from "@inrent/core/server";
import { prisma } from "@inrent/db";
import { ServiceError } from "@inrent/services";
import {
  addExtraIps,
  addSshKey,
  backupNow,
  createInstance,
  createSnapshot,
  customResizeOptions,
  customServerOffer,
  deleteInstance,
  deleteSnapshot,
  deleteSshKey,
  getFirewall,
  getInstanceJob,
  instanceActivity,
  instanceMetrics,
  listInstances,
  listPublicVpsOffers,
  listSnapshots,
  listSshKeys,
  loadInstance,
  orderCatalog,
  powerAction,
  previewVpsOrderPrice,
  previewVpsResizePrice,
  reinstallInstance,
  removeExtraIp,
  renameInstance,
  resizeInstance,
  resizeOptions,
  restoreSnapshot,
  serializeInstance,
  setBackups,
  setFirewall,
  type ActorMeta,
  type AppliedDiscount,
  type PublicVpsOffer,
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
 * project) and are paid monthly from its wallet, so a limit on the key could never stop them. Rather
 * than let a capped key run up charges its owner believes are capped, a key with a spend limit may
 * not take on new Cloud VPS charges: ordering, resizing, adding IP addresses and turning backups on. Everything else
 * (reading, power, reinstall, firewall, snapshots, delete) still works.
 */
function refuseSpendLimitedKey(auth: GatewayAuth, what: string) {
  if (auth.keySpendLimitNano == null) return;
  throw denied(
    "key_spend_limit_not_supported",
    `This API key has a spend limit. Spend limits apply to AI requests only and cannot cap Cloud VPS, which is paid monthly from the organization wallet, so this key cannot ${what}. Use a key without a spend limit.`,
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
        // A coupon that cannot be used (coupon_not_found, coupon_expired, …) points at the field.
        throw Errors.invalidRequest(e.message, e.code.startsWith("coupon_") ? "coupon" : null, e.code);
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
    /** The primary public IPv4; `ips` lists every address, the primary one first. */
    ipv4: s.ipv4,
    ips: s.ips.map((i) => ({
      id: i.id,
      address: i.address,
      primary: i.primary,
      /** Null for the primary address: it is part of the server price. */
      monthly_inr: rupees(i.priceMonthlyCents),
      paid_through: i.paidThrough,
      configured: i.configured,
      note: i.note,
    })),
    region: s.region,
    // Licence-safe: no template or licence details.
    image: { slug: s.image.slug, name: s.image.name, family: s.image.family, os: s.image.os, default_user: s.image.defaultUser },
    /** True while its first-boot setup (cloud-init, or Cloudbase-Init on Windows) still runs. */
    setup_pending: Boolean(s.setup),
    provisioning: s.provision ? provisioningJson(s.provision) : null,
    plan: s.plan,
    /** A custom size (vCPU, memory and SSD chosen by the customer): plan is null. */
    custom: s.custom,
    firewall_enabled: s.firewallEnabled,
    backups_enabled: s.backupsEnabled,
    price: {
      currency: "INR",
      monthly_inr: rupees(s.effectiveMonthlyCents),
      plan_monthly_inr: rupees(s.priceMonthlyCents),
      list_monthly_inr: rupees(s.listPriceMonthlyCents),
      extra_ips_monthly_inr: rupees(s.extraIpsMonthlyCents),
      total_monthly_inr: rupees(s.totalMonthlyCents),
      discount: s.discount
        ? {
            name: s.discount.name,
            percent_off: s.discount.percentOff,
            saving_monthly_inr: rupees(s.discount.savingMonthlyCents),
            ends_at: s.discount.endsAt,
          }
        : null,
    },
    suspended_reason: s.suspendedReason,
    last_error: s.lastError,
    simulated: s.simulated,
    created_at: s.createdAt,
    /** The server is paid until then; renewal_inr is charged at that moment (null when it will not renew). */
    paid_through: s.billedThrough,
    renewal_inr: rupees(s.renewal?.amountCents ?? null),
  };
}

/** A coupon or automatic offer applied to a quote. */
function quoteDiscountJson(d: AppliedDiscount) {
  return {
    source: d.source,
    code: d.code,
    name: d.name,
    description: d.description,
    kind: d.kind.toLowerCase(),
    percent_off: d.percentOff,
    amount_off_inr: rupees(d.amountOffCents),
    duration_months: d.durationMonths,
    saving_monthly_inr: rupees(d.savingMonthlyCents),
    ends_at: d.endsAt,
  };
}

/** An automatic offer open now. Never a coupon code. */
function offerJson(o: PublicVpsOffer) {
  return {
    id: o.id,
    name: o.name,
    description: o.description,
    kind: o.kind.toLowerCase(),
    percent_off: o.percentOff,
    amount_off_inr: rupees(o.amountOffCents),
    duration_months: o.durationMonths,
    ends_at: o.endsAt,
    plans: o.planSlugs,
    custom_sizes: o.allowCustom,
    new_customers_only: o.newCustomersOnly,
  };
}

/** A resize target's price: the list price, and the server's running discount re-applied to it. */
function resizePriceJson(p: {
  listMonthlyCents: number;
  priceMonthlyCents: number;
  effectiveMonthlyCents: number;
  discountCents: number;
  discountEndsAt: string | null;
  dueNowCents: number;
  renewalCents: number;
  renewsAt: string;
}) {
  return {
    currency: "INR",
    monthly_inr: rupees(p.effectiveMonthlyCents),
    plan_monthly_inr: rupees(p.priceMonthlyCents),
    list_monthly_inr: rupees(p.listMonthlyCents),
    due_now_inr: rupees(p.dueNowCents),
    renewal_inr: rupees(p.renewalCents),
    renews_at: p.renewsAt,
    discount: p.discountCents > 0 ? { saving_monthly_inr: rupees(p.discountCents), ends_at: p.discountEndsAt } : null,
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

const planSlug = z.string().min(1).max(64);
/**
 * A custom size: vCPU, memory and SSD in GB. These bounds only reject nonsense; the sizes on sale
 * (GET /v1/compute/custom-sizes) are checked by the services.
 */
const customSize = z.object({
  vcpu: z.number().int().min(1).max(64),
  ram_gb: z.number().int().min(1).max(512),
  disk_gb: z.number().int().min(1).max(10_000),
});
const couponCode = z.string().trim().min(1).max(64);

/** Exactly one of `plan` and `custom`. */
function onePlanOrCustom(b: { plan?: string; custom?: unknown }, ctx: z.RefinementCtx) {
  if ((b.plan === undefined) === (b.custom === undefined))
    ctx.addIssue({ code: "custom", path: ["plan"], message: "Give either plan (a plan slug) or custom ({ vcpu, ram_gb, disk_gb }), not both." });
}

const createServerSchema = z
  .object({
    name: hostname,
    region: z.string().min(1).max(64),
    image: z.string().min(1).max(64),
    plan: planSlug.optional(),
    custom: customSize.optional(),
    coupon: couponCode.optional(),
    extra_ips: z.number().int().min(0).max(VPS_MAX_EXTRA_IPS).optional(),
    ssh_keys: sshKeyRefs.optional(),
  })
  .superRefine(onePlanOrCustom);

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
const addIpsSchema = z.object({ count: z.number().int().min(1).max(VPS_MAX_EXTRA_IPS).default(1) });
const backupsSchema = z.object({ enabled: z.boolean() });
const resizeSchema = z.object({ plan: planSlug.optional(), custom: customSize.optional() }).superRefine(onePlanOrCustom);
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

const customSpec = (s: z.infer<typeof customSize>) => ({ vcpu: s.vcpu, ramGb: s.ram_gb, diskGb: s.disk_gb });

function optionalQuery(c: Context<GatewayEnv>, name: string): string | undefined {
  const v = c.req.query(name)?.trim();
  if (v && v.length > 64) throw Errors.invalidRequest(`${name} must be at most 64 characters.`, name);
  return v || undefined;
}

/**
 * One purchase of IP addresses. With an Idempotency-Key a retried request returns the first
 * purchase and charges nothing; without one every request is a new purchase.
 */
function purchaseId(c: Context<GatewayEnv>): string {
  const key = c.req.header("idempotency-key")?.trim();
  if (!key) return crypto.randomUUID();
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw Errors.invalidRequest("Idempotency-Key must be 8 to 100 letters, digits, hyphens or underscores.", "Idempotency-Key");
  return key;
}

/** The size a quote is for: ?plan=<slug>, or ?vcpu=&ram_gb=&disk_gb= for a custom size. */
function sizeQuery(c: Context<GatewayEnv>): { plan: string } | { custom: { vcpu: number; ramGb: number; diskGb: number } } {
  const plan = optionalQuery(c, "plan");
  const fields = ["vcpu", "ram_gb", "disk_gb"] as const;
  const given = fields.filter((f) => c.req.query(f) !== undefined);
  if (plan !== undefined && given.length) throw Errors.invalidRequest("Give either plan or a custom size (vcpu, ram_gb, disk_gb), not both.", "plan");
  if (plan !== undefined) return { plan };
  if (!given.length) throw Errors.invalidRequest("Give plan (a plan slug), or vcpu, ram_gb and disk_gb for a custom size.", "plan");
  const n: Record<(typeof fields)[number], number> = { vcpu: 0, ram_gb: 0, disk_gb: 0 };
  for (const f of fields) {
    const raw = c.req.query(f) ?? "";
    if (!/^[1-9]\d{0,4}$/.test(raw)) throw Errors.invalidRequest(`${f} must be a whole number${raw ? "" : " (a custom size needs vcpu, ram_gb and disk_gb)"}.`, f);
    n[f] = Number(raw);
  }
  return { custom: { vcpu: n.vcpu, ramGb: n.ram_gb, diskGb: n.disk_gb } };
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
        available: r.availablePlans.length > 0 || r.customAvailable,
        available_plans: r.availablePlans,
        custom_available: r.customAvailable,
        images: r.images,
        free_ipv4: r.freeIps,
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
        price: { currency: "INR", monthly_inr: rupees(p.priceMonthlyCents) },
      })),
    });
  });

  // Custom sizes: the sizes on sale and the smallest one's price. Never the pricing formula's
  // parameters (they are the owner's costs); exact prices come from GET /v1/compute/quote.
  app.get("/v1/compute/custom-sizes", async (c) => {
    await read(c);
    const o = await customServerOffer();
    const l = o.limits;
    return c.json({
      data: {
        available: o.enabled,
        category: "shared",
        limits: { vcpu_min: l.vcpuMin, vcpu_max: l.vcpuMax, ram_gb_min: l.ramGbMin, ram_gb_max: l.ramGbMax, disk_gb_min: l.diskGbMin, disk_gb_max: l.diskGbMax, disk_gb_step: l.diskGbStep },
        price: { currency: "INR", from_monthly_inr: rupees(o.fromMonthlyCents) },
      },
    });
  });

  // Automatic offers open now (applied without a code). Coupon codes are never listed.
  app.get("/v1/compute/offers", async (c) => {
    await read(c);
    return c.json({ object: "list", data: (await listPublicVpsOffers()).map(offerJson) });
  });

  // What an order would cost: list price, the coupon (or else the best automatic offer), the
  // final price and when the discount ends. A coupon that cannot be used is reported, not an error.
  app.get("/v1/compute/quote", async (c) => {
    const ctx = await read(c);
    const size = sizeQuery(c);
    const image = optionalQuery(c, "image");
    const region = optionalQuery(c, "region");
    const coupon = optionalQuery(c, "coupon");
    const extra = optionalQuery(c, "extra_ips") ?? "0";
    if (!/^\d$/.test(extra)) throw Errors.invalidRequest(`extra_ips must be a whole number from 0 to ${VPS_MAX_EXTRA_IPS}.`, "extra_ips");
    const q = await guarded(() => previewVpsOrderPrice(ctx.userId, ctx.organizationId, { ...size, image, region, coupon, extraIps: Number(extra) }));
    return c.json({
      data: {
        custom: q.custom,
        name: q.name,
        vcpu: q.vcpu,
        memory_mb: q.ramMb,
        disk_gb: q.diskGb,
        bandwidth_gb: q.bandwidthGb,
        price: {
          currency: "INR",
          list_monthly_inr: rupees(q.listMonthlyCents),
          windows_license_monthly_inr: rupees(q.licenseMonthlyCents),
          monthly_inr: rupees(q.monthlyCents),
          extra_ip_unit_inr: rupees(q.extraIpUnitCents),
          extra_ips_monthly_inr: rupees(q.extraIpsCents),
          total_monthly_inr: rupees(q.totalMonthlyCents),
          due_now_inr: rupees(q.dueNowCents),
          renewal_inr: rupees(q.renewalMonthlyCents),
          renews_at: q.renewsAt,
        },
        extra_ips: q.extraIps,
        wallet_shortfall_inr: rupees(q.shortfallCents),
        discount: q.discount ? quoteDiscountJson(q.discount) : null,
        coupon_error: q.couponErrorCode ? { code: q.couponErrorCode, message: q.couponError ?? "" } : null,
        fits_region: q.fitsRegion,
      },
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
    const size = b.custom ? { custom: customSpec(b.custom) } : { plan: b.plan };
    const created = await guarded(() =>
      createInstance(ctx.userId, ctx.organizationId, { name: b.name, region: b.region, image: b.image, ...size, ...(b.coupon ? { coupon: b.coupon } : {}), ...(b.extra_ips ? { extraIps: b.extra_ips } : {}), sshKeyIds }, ctx.meta),
    );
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
      // A failed server whose paid month is over pays a new one with its reinstall.
      if (ctx.auth.keySpendLimitNano != null) {
        const row = await guarded(() => loadInstance(serverId, { organizationId: ctx.organizationId }));
        if (row.status === "ERROR" && !row.staffTest && row.billedThrough <= new Date()) refuseSpendLimitedKey(ctx.auth, "pay for a new month");
      }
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

  // Extra IPv4 addresses
  app.post("/v1/compute/servers/:id/ips", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    refuseSpendLimitedKey(ctx.auth, "add IP addresses");
    const requestId = purchaseId(c);
    const b = await body(c, addIpsSchema);
    const added = await guarded(() => addExtraIps(ctx.userId, ctx.organizationId, serverId, { count: b.count, requestId }, ctx.meta));
    return c.json(
      {
        data: {
          addresses: added.addresses,
          charged_inr: rupees(added.chargedCents),
          paid_through: added.paidThrough,
          server: await guarded(() => freshServer(ctx.organizationId, serverId)),
        },
      },
      201,
    );
  });

  app.delete("/v1/compute/servers/:id/ips/:ip_id", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const ipId = id(c, "ip_id", "IP address");
    const removed = await guarded(() => removeExtraIp(ctx.userId, ctx.organizationId, serverId, ipId, ctx.meta));
    return c.json({ data: { id: ipId, address: removed.address, status: "removing" } }, 202);
  });

  // Backups
  app.put("/v1/compute/servers/:id/backups", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    const b = await body(c, backupsSchema);
    if (b.enabled) refuseSpendLimitedKey(ctx.auth, "turn on backups");
    const r = await guarded(() => setBackups(ctx.userId, ctx.organizationId, serverId, b.enabled, ctx.meta));
    return c.json({ data: { enabled: b.enabled, price: { currency: "INR", monthly_inr: rupees(r.effectiveMonthlyCents), charged_inr: rupees(r.chargedCents) } } });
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
    const [plans, custom] = await guarded(() => Promise.all([resizeOptions(ctx.organizationId, serverId), customResizeOptions(ctx.organizationId, serverId)]));
    return c.json({
      object: "list",
      data: plans.map((p) => ({ slug: p.slug, name: p.name, vcpu: p.vcpu, memory_mb: p.ramMb, disk_gb: p.diskGb, bandwidth_gb: p.bandwidthGb, price: resizePriceJson(p) })),
      /** Custom sizes this server can move to; null while they are not on sale (or it cannot be resized). */
      custom: custom
        ? {
            available: custom.unavailable === null,
            unavailable_reason: custom.unavailable,
            limits: {
              vcpu_min: custom.limits.vcpuMin,
              vcpu_max: custom.limits.vcpuMax,
              ram_gb_min: custom.limits.ramGbMin,
              ram_gb_max: custom.limits.ramGbMax,
              disk_gb_min: custom.limits.diskGbMin,
              disk_gb_max: custom.limits.diskGbMax,
              disk_gb_step: custom.limits.diskGbStep,
            },
            min: { vcpu: custom.min.vcpu, ram_gb: custom.min.ramGb, disk_gb: custom.min.diskGb },
          }
        : null,
    });
  });

  // What a resize to a plan or custom size would cost (the running discount re-applied), and
  // whether the server's machine has room for it now.
  app.get("/v1/compute/servers/:id/resize/quote", async (c) => {
    const ctx = await read(c);
    const serverId = id(c, "id", "Server");
    const size = sizeQuery(c);
    const q = await guarded(() => previewVpsResizePrice(ctx.organizationId, serverId, size));
    return c.json({
      data: { custom: q.custom, name: q.name, vcpu: q.vcpu, memory_mb: q.ramMb, disk_gb: q.diskGb, bandwidth_gb: q.bandwidthGb, fits: q.fits, price: resizePriceJson(q) },
    });
  });

  app.post("/v1/compute/servers/:id/resize", async (c) => {
    const ctx = await write(c);
    const serverId = id(c, "id", "Server");
    refuseSpendLimitedKey(ctx.auth, "resize servers");
    const b = await body(c, resizeSchema);
    // A plan stays a slug (the services accept either form).
    const target = b.custom ? { custom: customSpec(b.custom) } : b.plan!;
    await guarded(() => resizeInstance(ctx.userId, ctx.organizationId, serverId, target, ctx.meta));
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
