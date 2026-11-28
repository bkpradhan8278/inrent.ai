import { Prisma, prisma, type HealthStatus, type IntegrationMode, type ModelStatus, type PlatformRole, type VerificationStatus } from "@inrent/db";
import { formatMoney, NANO_PER_PAISA, parseDecimalScaled } from "@inrent/core";
import { invalidateOrganizationKeyCache } from "./apiKeys";
import { recordAudit } from "./audit";
import { requireAdminPermission } from "./authz";
import { NotFoundError, ValidationError } from "./errors";
import { holdOrganizationServers, releaseOrganizationServers } from "./vps/billing";
import { notify } from "./notifications";
import { broadcastModelUpdated } from "./webhooks";

/**
 * Admin console operations. Every mutation checks a platform permission and writes an
 * audit record with before/after values.
 */

const CREDENTIAL_REF = /^(env|vault|aws-sm|gcp-sm):[A-Za-z0-9_./#:-]{1,200}$/;

function diff(before: Record<string, unknown>, input: Record<string, unknown>) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const from = before[k];
    const norm = (x: unknown) => (x instanceof Prisma.Decimal ? x.toString() : x instanceof Date ? x.toISOString() : x);
    if (JSON.stringify(norm(from)) !== JSON.stringify(norm(v))) changes[k] = { from: norm(from), to: norm(v) };
  }
  return changes;
}

export async function updateProvider(
  adminId: string,
  providerId: string,
  input: {
    enabled?: boolean;
    priority?: number;
    integrationMode?: IntegrationMode;
    resaleVerified?: boolean;
    termsUrl?: string | null;
    termsNotes?: string | null;
    baseUrl?: string;
    credentialRef?: string | null;
    costMultiplier?: string;
    rpmLimit?: number | null;
    byokSupported?: boolean;
    healthStatus?: HealthStatus;
  },
) {
  await requireAdminPermission(adminId, "providers:write");
  const before = await prisma.provider.findUnique({ where: { id: providerId } });
  if (!before) throw new NotFoundError("Provider");
  if (input.credentialRef && !CREDENTIAL_REF.test(input.credentialRef)) {
    throw new ValidationError("Credential reference must look like env:NAME, vault:path, aws-sm:name or gcp-sm:name. Never paste the secret itself.");
  }
  if (input.baseUrl) {
    try {
      const u = new URL(input.baseUrl);
      if (!["https:", "http:", "mock:"].includes(u.protocol)) throw new Error();
    } catch {
      throw new ValidationError("Base URL must be a valid http(s) URL.");
    }
  }
  if (input.costMultiplier !== undefined) {
    const m = parseDecimalScaled(input.costMultiplier, 4);
    if (m <= 0n || m > 100_000n) throw new ValidationError("Cost multiplier must be between 0 and 10.");
  }
  const mode = input.integrationMode ?? before.integrationMode;
  const resale = input.resaleVerified ?? before.resaleVerified;
  if (resale && (mode === "DIRECT_RESALE" || mode === "AUTHORIZED_RESELLER") && !(input.termsUrl ?? before.termsUrl)) {
    throw new ValidationError("Record the terms or agreement reference (terms URL) before marking resale as verified.");
  }
  const data = {
    ...input,
    costMultiplier: input.costMultiplier !== undefined ? new Prisma.Decimal(input.costMultiplier) : undefined,
    termsReviewedAt: input.resaleVerified ? new Date() : undefined,
  };
  const updated = await prisma.provider.update({ where: { id: providerId }, data });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "provider.updated", targetType: "provider", targetId: providerId, metadata: diff(before, input) as Prisma.InputJsonValue });
  return updated;
}

export async function updateModel(
  adminId: string,
  modelId: string,
  input: {
    status?: ModelStatus;
    verificationStatus?: VerificationStatus;
    verificationNotes?: string | null;
    license?: string | null;
    licenseUrl?: string | null;
    weightsLicense?: string | null;
    commercialUse?: boolean | null;
    resaleAllowed?: boolean | null;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    featured?: boolean;
    isPublic?: boolean;
    description?: string;
    qualityTier?: number;
  },
) {
  await requireAdminPermission(adminId, "models:write");
  const before = await prisma.model.findUnique({ where: { id: modelId } });
  if (!before) throw new NotFoundError("Model");
  if (input.verificationStatus === "VERIFIED") {
    const license = input.license ?? before.license;
    const commercial = input.commercialUse === undefined ? before.commercialUse : input.commercialUse;
    if (!license || commercial === null) {
      throw new ValidationError("Record the license and whether commercial use is permitted before marking a model verified.");
    }
  }
  if (input.qualityTier !== undefined && (input.qualityTier < 1 || input.qualityTier > 5)) throw new ValidationError("Quality tier must be 1–5.");
  const updated = await prisma.model.update({
    where: { id: modelId },
    data: { ...input, lastVerifiedAt: input.verificationStatus === "VERIFIED" ? new Date() : undefined },
  });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "model.updated", targetType: "model", targetId: modelId, metadata: diff(before, input) as Prisma.InputJsonValue });
  if (input.status || input.verificationStatus) await broadcastModelUpdated(updated.slug, { status: updated.status });
  return updated;
}

export const MODEL_CAPABILITIES = ["chat", "streaming", "tools", "vision", "reasoning", "coding", "json_mode", "structured_output", "embedding"] as const;
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

const MODEL_SLUG = /^[a-z0-9][a-z0-9._-]{0,60}\/[a-z0-9][a-z0-9._:-]{0,100}$/;

export interface NewModelInput {
  slug: string;
  displayName: string;
  vendor: string;
  description: string;
  capabilities: ModelCapability[];
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  openWeights?: boolean;
}

function positiveOrNull(name: string, v: number | null | undefined) {
  if (v === null || v === undefined) return null;
  if (!Number.isInteger(v) || v <= 0 || v > 10_000_000) throw new ValidationError(`${name} must be a positive whole number.`);
  return v;
}

/**
 * Adds a catalog model. It starts in preview and needs review, so nothing is served until an
 * admin records the license, verifies it, adds a provider endpoint and publishes a price.
 */
export async function createModel(adminId: string, input: NewModelInput) {
  await requireAdminPermission(adminId, "models:write");
  const slug = input.slug.trim().toLowerCase();
  if (!MODEL_SLUG.test(slug)) throw new ValidationError("Slug must look like vendor/model-name (lowercase letters, digits, . _ - :).");
  const displayName = input.displayName.trim();
  const vendor = input.vendor.trim().toLowerCase();
  if (displayName.length < 2 || displayName.length > 80) throw new ValidationError("Display name must be 2–80 characters.");
  if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(vendor)) throw new ValidationError("Vendor must be a short lowercase name, e.g. google.");
  const capabilities = [...new Set(input.capabilities)];
  if (!capabilities.length || capabilities.some((c) => !MODEL_CAPABILITIES.includes(c))) throw new ValidationError("Pick at least one known capability.");
  if (await prisma.model.findUnique({ where: { slug }, select: { id: true } })) throw new ValidationError(`A model with slug ${slug} already exists.`);
  const created = await prisma.model.create({
    data: {
      slug,
      displayName,
      vendor,
      description: input.description.trim().slice(0, 500),
      capabilities,
      contextLength: positiveOrNull("Context length", input.contextLength),
      maxOutputTokens: positiveOrNull("Max output tokens", input.maxOutputTokens),
      openWeights: input.openWeights ?? false,
      status: "PREVIEW",
      verificationStatus: "NEEDS_REVIEW",
    },
  });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "model.created", targetType: "model", targetId: created.id, metadata: { slug, vendor, capabilities } });
  return created;
}

export interface NewEndpointInput {
  providerId: string;
  providerModelId: string;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  supportsStreaming?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  priority?: number;
}

/** Maps a model to a provider. Created disabled: enable it once a price is published. */
export async function addModelEndpoint(adminId: string, modelId: string, input: NewEndpointInput) {
  await requireAdminPermission(adminId, "models:write");
  const providerModelId = input.providerModelId.trim();
  if (!providerModelId || providerModelId.length > 200 || /\s/.test(providerModelId)) throw new ValidationError("Provider model ID is the exact name the provider expects, without spaces.");
  const [model, provider] = await Promise.all([
    prisma.model.findUnique({ where: { id: modelId }, select: { id: true, slug: true } }),
    prisma.provider.findUnique({ where: { id: input.providerId }, select: { id: true, slug: true } }),
  ]);
  if (!model) throw new NotFoundError("Model");
  if (!provider) throw new NotFoundError("Provider");
  const priority = input.priority ?? 100;
  if (!Number.isInteger(priority) || priority < 0 || priority > 10_000) throw new ValidationError("Priority must be a whole number between 0 and 10000.");
  const exists = await prisma.modelProvider.findFirst({ where: { modelId, providerId: provider.id, providerModelId }, select: { id: true } });
  if (exists) throw new ValidationError(`${provider.slug} already serves ${model.slug} as ${providerModelId}.`);
  const created = await prisma.modelProvider.create({
    data: {
      modelId,
      providerId: provider.id,
      providerModelId,
      enabled: false,
      priority,
      contextLength: positiveOrNull("Context length", input.contextLength),
      maxOutputTokens: positiveOrNull("Max output tokens", input.maxOutputTokens),
      supportsStreaming: input.supportsStreaming ?? true,
      supportsTools: input.supportsTools ?? false,
      supportsVision: input.supportsVision ?? false,
    },
  });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "endpoint.created", targetType: "model_provider", targetId: created.id, metadata: { model: model.slug, provider: provider.slug, providerModelId } });
  return created;
}

export async function updateEndpoint(
  adminId: string,
  endpointId: string,
  input: {
    enabled?: boolean;
    priority?: number;
    providerModelId?: string;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    supportsTools?: boolean;
    supportsStreaming?: boolean;
    supportsJsonMode?: boolean;
    supportsStructuredOutput?: boolean;
    supportsVision?: boolean;
    healthStatus?: HealthStatus;
  },
) {
  await requireAdminPermission(adminId, "models:write");
  const before = await prisma.modelProvider.findUnique({ where: { id: endpointId } });
  if (!before) throw new NotFoundError("Endpoint");
  const updated = await prisma.modelProvider.update({ where: { id: endpointId }, data: input });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "endpoint.updated", targetType: "model_provider", targetId: endpointId, metadata: diff(before, input) as Prisma.InputJsonValue });
  return updated;
}

export interface PriceInput {
  inputPerMTok?: string | null;
  outputPerMTok?: string | null;
  cachedInputPerMTok?: string | null;
  reasoningPerMTok?: string | null;
  perImage?: string | null;
  perRequest?: string | null;
  platformMarkupPct: string;
  pricingSource: string;
}

function checkPrice(name: string, v: string | null | undefined) {
  if (v === null || v === undefined || v === "") return null;
  try {
    if (parseDecimalScaled(v, 6) < 0n) throw new Error();
  } catch {
    throw new ValidationError(`${name} must be a non-negative number with at most 6 decimals.`);
  }
  return new Prisma.Decimal(v);
}

/** Creates a new active price version for an endpoint (previous version is closed, never edited). */
export async function setEndpointPrice(adminId: string, endpointId: string, input: PriceInput) {
  await requireAdminPermission(adminId, "pricing:write");
  const endpoint = await prisma.modelProvider.findUnique({ where: { id: endpointId }, include: { model: true, prices: { where: { active: true } } } });
  if (!endpoint) throw new NotFoundError("Endpoint");
  const markup = parseDecimalScaled(input.platformMarkupPct, 3);
  if (markup < 0n || markup > 100_000n) throw new ValidationError("Markup must be between 0% and 100%.");
  if (input.pricingSource.trim().length < 4) throw new ValidationError("Record where the price comes from (URL or contract reference).");
  const data = {
    inputPerMTok: checkPrice("Input price", input.inputPerMTok),
    outputPerMTok: checkPrice("Output price", input.outputPerMTok),
    cachedInputPerMTok: checkPrice("Cached input price", input.cachedInputPerMTok),
    reasoningPerMTok: checkPrice("Reasoning price", input.reasoningPerMTok),
    perImage: checkPrice("Per-image price", input.perImage),
    perRequest: checkPrice("Per-request price", input.perRequest),
  };
  if (Object.values(data).every((v) => v === null)) throw new ValidationError("Enter at least one price.");
  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    await tx.modelPrice.updateMany({ where: { modelProviderId: endpointId, active: true }, data: { active: false, effectiveTo: now } });
    return tx.modelPrice.create({
      data: {
        modelProviderId: endpointId,
        ...data,
        platformMarkupPct: new Prisma.Decimal(input.platformMarkupPct),
        pricingSource: input.pricingSource.trim(),
        lastVerifiedAt: now,
        effectiveFrom: now,
        active: true,
        createdById: adminId,
      },
    });
  });
  const previous = endpoint.prices[0];
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminId,
    action: "pricing.updated",
    targetType: "model_provider",
    targetId: endpointId,
    metadata: {
      model: endpoint.model.slug,
      from: previous ? { input: previous.inputPerMTok?.toString() ?? null, output: previous.outputPerMTok?.toString() ?? null, markup: previous.platformMarkupPct.toString() } : null,
      to: { input: input.inputPerMTok ?? null, output: input.outputPerMTok ?? null, markup: input.platformMarkupPct },
      source: input.pricingSource,
    },
  });
  await broadcastModelUpdated(endpoint.model.slug, { pricing_changed: true });
  return created;
}

export async function setPlatformRole(adminId: string, userId: string, role: PlatformRole) {
  await requireAdminPermission(adminId, "admin:roles");
  if (adminId === userId) throw new ValidationError("You cannot change your own role.");
  const before = await prisma.user.findUnique({ where: { id: userId }, select: { platformRole: true } });
  if (!before) throw new NotFoundError("User");
  await prisma.user.update({ where: { id: userId }, data: { platformRole: role } });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "admin.role_changed", targetType: "user", targetId: userId, metadata: { from: before.platformRole, to: role } });
}

export async function setOrganizationSuspended(adminId: string, organizationId: string, suspended: boolean, reason?: string) {
  await requireAdminPermission(adminId, "orgs:write");
  if (suspended && (!reason || reason.trim().length < 3)) throw new ValidationError("A suspension reason is required.");
  await prisma.organization.update({ where: { id: organizationId }, data: { suspendedAt: suspended ? new Date() : null, suspensionReason: suspended ? reason!.trim() : null } });
  // The gateway caches key contexts (including the suspension flag) for a minute; drop them so this applies now.
  await invalidateOrganizationKeyCache(organizationId);
  // Recorded before the servers are touched, so a failure there cannot leave the change unaudited.
  await recordAudit({ organizationId, actorType: "ADMIN", actorId: adminId, action: suspended ? "organization.suspended" : "organization.unsuspended", targetType: "organization", targetId: organizationId, metadata: { reason } });
  // Cloud VPS servers follow the organization: powered off while it is suspended (an org suspended
  // for abuse must not keep sending traffic), and back under the wallet's rules when restored.
  // This one notice covers the servers too: the hold sends none of its own.
  const held = suspended ? await holdOrganizationServers(organizationId) : 0;
  if (!suspended) await releaseOrganizationServers(organizationId);
  await notify({
    organizationId,
    type: suspended ? "org.suspended" : "org.unsuspended",
    title: suspended ? "Your INRENT workspace was suspended" : "Your INRENT workspace is active again",
    body: suspended
      ? `API keys and new servers are disabled${held ? ` and ${held} Cloud VPS server${held === 1 ? " was" : "s were"} powered off (disks kept)` : ""}${reason ? ` (reason: ${reason.trim()})` : ""}. Contact support to resolve it.`
      : "API keys and new servers work again.",
    link: suspended ? "/dashboard/support" : "/dashboard",
    dedupeKey: `org-${suspended ? "suspended" : "unsuspended"}:${organizationId}:${Date.now()}`,
    email: { audience: "admins", actionLabel: suspended ? "Contact support" : "Open INRENT" },
  }).catch(() => undefined);
}

export async function setOrganizationPlan(adminId: string, organizationId: string, planSlug: string) {
  await requireAdminPermission(adminId, "orgs:write");
  const plan = await prisma.plan.findUnique({ where: { slug: planSlug } });
  if (!plan) throw new NotFoundError("Plan");
  await prisma.organization.update({ where: { id: organizationId }, data: { planId: plan.id } });
  await recordAudit({ organizationId, actorType: "ADMIN", actorId: adminId, action: "organization.plan_changed", targetType: "organization", targetId: organizationId, metadata: { plan: planSlug } });
}

export async function updateTicketStatus(adminId: string, ticketId: string, status: "OPEN" | "PENDING" | "RESOLVED" | "CLOSED") {
  await requireAdminPermission(adminId, "tickets:write");
  await prisma.supportTicket.update({ where: { id: ticketId }, data: { status } });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "ticket.status_changed", targetType: "support_ticket", targetId: ticketId, metadata: { status } });
}

export interface FinOpsAlert {
  kind: "provider_spend" | "low_margin" | "usage_spike" | "price_changed";
  severity: "info" | "warning" | "critical";
  message: string;
  subject: string;
}

/** Internal cost controls surfaced in the admin console and by the worker. */
export async function computeFinOpsAlerts(): Promise<FinOpsAlert[]> {
  const alerts: FinOpsAlert[] = [];
  const spendThresholdInr = Number(process.env.FINOPS_PROVIDER_DAILY_SPEND_ALERT_INR ?? "45000");
  const minMarginPct = Number(process.env.FINOPS_MIN_MARGIN_PCT ?? "2");

  const spend = await prisma.$queryRaw<Array<{ provider: string | null; cost: bigint | null }>>`
    SELECT "providerSlug" AS provider, sum("providerCostNano")::bigint AS cost FROM "Request"
    WHERE "createdAt" >= now() - interval '1 day' AND NOT "isDemo" GROUP BY 1`;
  for (const s of spend) {
    const inr = Number(s.cost ?? 0n) / 1e9;
    if (inr > spendThresholdInr) {
      // Rupees → paise → nano, so a fractional env value never reaches BigInt().
      const thresholdNano = Number.isFinite(spendThresholdInr) ? BigInt(Math.round(spendThresholdInr * 100)) * NANO_PER_PAISA : 0n;
      alerts.push({ kind: "provider_spend", severity: "warning", subject: s.provider ?? "unknown", message: `Provider spend in the last 24h is ${formatMoney(s.cost ?? 0n)} (threshold ${formatMoney(thresholdNano)}).` });
    }
  }

  const margins = await prisma.$queryRaw<Array<{ model: string | null; revenue: bigint | null; cost: bigint | null }>>`
    SELECT "modelSlug" AS model, sum("userChargeNano")::bigint AS revenue, sum("providerCostNano")::bigint AS cost FROM "Request"
    WHERE "createdAt" >= now() - interval '7 days' AND NOT "isDemo" AND "billingMode" = 'PLATFORM' AND status = 'SUCCESS' GROUP BY 1`;
  for (const m of margins) {
    const revenue = Number(m.revenue ?? 0n);
    if (revenue <= 0) continue;
    const pct = ((revenue - Number(m.cost ?? 0n)) / revenue) * 100;
    if (pct < minMarginPct) alerts.push({ kind: "low_margin", severity: pct < 0 ? "critical" : "warning", subject: m.model ?? "unknown", message: `7-day gross margin is ${pct.toFixed(2)}% (minimum ${minMarginPct}%).` });
  }

  const spikes = await prisma.$queryRaw<Array<{ org: string; today: bigint; avg: number | null }>>`
    WITH daily AS (
      SELECT "organizationId" AS org, date_trunc('day', "createdAt") AS day, count(*) AS n FROM "Request"
      WHERE "createdAt" >= now() - interval '8 days' AND NOT "isDemo" GROUP BY 1, 2)
    SELECT org::text, max(n) FILTER (WHERE day = date_trunc('day', now())) AS today,
           avg(n) FILTER (WHERE day < date_trunc('day', now()))::float AS avg
    FROM daily GROUP BY org`;
  for (const s of spikes) {
    const today = Number(s.today ?? 0n);
    if (s.avg && today > 1000 && today > s.avg * 3) alerts.push({ kind: "usage_spike", severity: "warning", subject: s.org, message: `Requests today (${today}) are ${(today / s.avg).toFixed(1)}× the 7-day average.` });
  }

  const priceChanges = await prisma.modelPrice.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 86_400_000) }, active: true, createdById: { not: null } },
    include: { modelProvider: { include: { model: true, provider: true } } },
  });
  for (const p of priceChanges) {
    alerts.push({ kind: "price_changed", severity: "info", subject: p.modelProvider.model.slug, message: `Price updated for ${p.modelProvider.provider.name} (source: ${p.pricingSource ?? "n/a"}).` });
  }
  return alerts;
}

// ── Incidents (status page) ──────────────────────────────────────────────────

const STATUS_COMPONENTS = ["api", "gateway", "models", "billing", "vps", "dashboard", "docs"];

export async function createIncident(adminId: string, input: { title: string; body: string; impact: "NONE" | "MINOR" | "MAJOR" | "CRITICAL"; components: string[] }) {
  await requireAdminPermission(adminId, "incidents:write");
  const title = input.title.trim();
  const body = input.body.trim();
  if (title.length < 4 || title.length > 160) throw new ValidationError("Title must be 4–160 characters.");
  if (body.length < 4 || body.length > 5000) throw new ValidationError("Describe the incident (4–5000 characters).");
  const components = input.components.filter((c) => STATUS_COMPONENTS.includes(c));
  if (!components.length) throw new ValidationError("Choose at least one affected component.");
  const incident = await prisma.incident.create({ data: { title, body, impact: input.impact, components } });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "incident.created", targetType: "incident", targetId: incident.id, metadata: { impact: input.impact, components } });
  return incident;
}

export async function updateIncident(adminId: string, incidentId: string, input: { status: "INVESTIGATING" | "IDENTIFIED" | "MONITORING" | "RESOLVED"; body?: string }) {
  await requireAdminPermission(adminId, "incidents:write");
  const before = await prisma.incident.findUnique({ where: { id: incidentId } });
  if (!before) throw new NotFoundError("Incident");
  const update = input.body?.trim() ? `${before.body}\n\n[${new Date().toISOString()}] ${input.status}: ${input.body.trim()}`.slice(-20_000) : undefined;
  await prisma.incident.update({ where: { id: incidentId }, data: { status: input.status, body: update, resolvedAt: input.status === "RESOLVED" ? new Date() : null } });
  await recordAudit({ actorType: "ADMIN", actorId: adminId, action: "incident.updated", targetType: "incident", targetId: incidentId, metadata: { from: before.status, to: input.status } });
}
