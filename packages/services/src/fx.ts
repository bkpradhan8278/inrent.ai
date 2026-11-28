import { prisma } from "@inrent/db";
import { parseDecimalScaled } from "@inrent/core";
import { recordAudit } from "./audit";
import { requireAdminPermission } from "./authz";
import { ValidationError } from "./errors";
import { broadcastCatalogPricingChanged } from "./webhooks";

/**
 * USD→INR rate used to turn provider list prices (US dollars) into the rupee prices customers pay.
 * Stored as platform setting "fx.usd_inr" and edited by staff in Admin → Billing. The value is read
 * at most every 15 seconds; every price shown or charged in between uses the cached value.
 */
export const USD_INR_SETTING = "fx.usd_inr";
export const DEFAULT_USD_INR_RATE = "90";
const TTL_MS = 15_000;

let cached: { at: number; rate: string } | null = null;

function normalize(value: string): string {
  const scaled = parseDecimalScaled(value.trim(), 4);
  const whole = scaled / 10_000n;
  const frac = (scaled % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Current rate as a decimal string ("90", "88.25"). */
export async function getUsdInrRate(): Promise<string> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rate;
  const row = await prisma.platformSetting.findUnique({ where: { key: USD_INR_SETTING } });
  const rate = row ? normalize(row.value) : DEFAULT_USD_INR_RATE;
  cached = { at: Date.now(), rate };
  return rate;
}

/** The last rate read by getUsdInrRate (default before the first read). For synchronous code paths. */
export function cachedUsdInrRate(): string {
  return cached?.rate ?? DEFAULT_USD_INR_RATE;
}

export function invalidateFxCache(): void {
  cached = null;
}

/** Staff: change the rate. New requests are priced with it within 15 seconds. */
export async function setUsdInrRate(adminUserId: string, value: string): Promise<string> {
  await requireAdminPermission(adminUserId, "pricing:write");
  let rate: string;
  try {
    rate = normalize(value);
  } catch {
    throw new ValidationError("Enter the rate as a number, e.g. 90 or 88.25 (up to 4 decimals).");
  }
  const n = Number(rate);
  if (!(n >= 10 && n <= 1000)) throw new ValidationError("The rate must be between ₹10 and ₹1,000 per US dollar.");
  const before = await prisma.platformSetting.findUnique({ where: { key: USD_INR_SETTING } });
  await prisma.platformSetting.upsert({
    where: { key: USD_INR_SETTING },
    create: { key: USD_INR_SETTING, value: rate, updatedById: adminUserId },
    update: { value: rate, updatedById: adminUserId },
  });
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminUserId,
    action: "admin.fx_rate_updated",
    targetType: "platform_setting",
    targetId: USD_INR_SETTING,
    metadata: { from: before?.value ?? DEFAULT_USD_INR_RATE, to: rate },
  });
  invalidateFxCache();
  // Every model's rupee price follows the rate, so tell model.updated subscribers once for the catalog.
  const previous = before ? normalizeOr(before.value, DEFAULT_USD_INR_RATE) : DEFAULT_USD_INR_RATE;
  if (rate !== previous) {
    await broadcastCatalogPricingChanged({ reason: "fx_rate", usd_inr_from: previous, usd_inr: rate }).catch(() => undefined);
  }
  return rate;
}

function normalizeOr(value: string, fallback: string): string {
  try {
    return normalize(value);
  } catch {
    return fallback;
  }
}
