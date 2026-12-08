import { randomBytes, randomInt } from "node:crypto";
import {
  customerMayUseTemplate,
  effectiveLicense,
  meetsWindowsComplexity,
  WINDOWS_CUSTOMER_SETTING,
  WINDOWS_PASSWORD_SYMBOLS,
  windowsCustomerEnabledValue,
  type VpsImageLicenseMode,
} from "@inrent/core";
import { prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";

/**
 * Windows Server on Cloud VPS: the licence gate and Administrator passwords. The first-boot watch
 * (shared with Linux) is checkGuestSetup in provision.ts.
 *
 * The gate (owner decision, see packages/core/src/vpsWindows.ts): an EVALUATION template only
 * ever builds staff test servers. Customers can see a Windows image only through a LICENSED
 * template, only while "vps.windows.customer_enabled" is "true". A Windows licence add-on is
 * optional; without one, its cost is included in the plan price. The setting cannot be turned on
 * while no LICENSED Windows template is mapped. Every customer path (catalog, create, reinstall,
 * API) goes through these checks in the services; the UI only mirrors them.
 */

const TTL_MS = 30_000;
/**
 * How long the first-boot watch in provision.ts keeps retrying to remove a Windows cloud-init
 * password, counted from the first failed attempt (it retries on every 10 s tick), before giving
 * up. Long enough for a backup's VM lock or a pveproxy restart to clear.
 */
export const WINDOWS_FORGET_MAX_MS = 10 * 60_000;
let cached: { at: number; on: boolean } | null = null;

/** Whether LICENSED Windows templates are open to customers (setting, default off). */
export async function getWindowsCustomerEnabled(): Promise<boolean> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.on;
  const row = await prisma.platformSetting.findUnique({ where: { key: WINDOWS_CUSTOMER_SETTING } });
  const on = windowsCustomerEnabledValue(row?.value);
  cached = { at: Date.now(), on };
  return on;
}

export function invalidateWindowsSettingCache(): void {
  cached = null;
}

/** Staff: Windows templates by licence, and whether customers can see the licensed ones. */
export async function windowsAdminStatus() {
  const mappings = await prisma.vpsNodeImage.findMany({
    where: { image: { family: { equals: "windows", mode: "insensitive" } } },
    select: { license: true, templateRef: true, node: { select: { name: true } }, image: { select: { slug: true, family: true } } },
  });
  const licensed = mappings.filter((m) => effectiveLicense(m.image, m.license) === "LICENSED");
  return {
    customerEnabled: await getWindowsCustomerEnabled(),
    licensedTemplates: licensed.length,
    evaluationTemplates: mappings.length - licensed.length,
  };
}

/**
 * Staff: opens or closes LICENSED Windows templates to customers. Refuses to open while there is
 * no LICENSED Windows template: evaluation builds are for internal testing only and stay
 * staff-only whatever this says.
 */
export async function setWindowsCustomerEnabled(adminId: string, enabled: boolean) {
  await requireAdminPermission(adminId, "compute:write");
  if (enabled) {
    const status = await windowsAdminStatus();
    if (status.licensedTemplates === 0)
      throw new ValidationError(
        "Windows cannot be opened to customers: every Windows template is an evaluation build, which Microsoft licenses for internal testing only. Map a template built from SPLA-licensed media and mark it Licensed first.",
      );
  }
  const before = await getWindowsCustomerEnabled();
  await prisma.platformSetting.upsert({
    where: { key: WINDOWS_CUSTOMER_SETTING },
    create: { key: WINDOWS_CUSTOMER_SETTING, value: String(enabled), updatedById: adminId },
    update: { value: String(enabled), updatedById: adminId },
  });
  invalidateWindowsSettingCache();
  await recordAudit({
    actorType: "ADMIN",
    actorId: adminId,
    action: "admin.vps_windows_customer_enabled_updated",
    targetType: "platform_setting",
    targetId: WINDOWS_CUSTOMER_SETTING,
    metadata: { from: before, to: enabled },
  });
}

/**
 * Whether a server may be built from this image through this node's template. Staff test servers
 * may use any mapped template; everyone else only what customerMayUseTemplate allows.
 */
export function templateAllowed(
  image: { family: string },
  license: VpsImageLicenseMode | null | undefined,
  opts: { staffTest: boolean; windowsCustomerEnabled: boolean },
): boolean {
  if (opts.staffTest) return true;
  return customerMayUseTemplate(image, license, opts.windowsCustomerEnabled);
}

// ── Passwords ────────────────────────────────────────────────────────────────

/**
 * A Windows Administrator password: 20 characters with at least one upper-case letter, lower-case
 * letter, digit and symbol (Windows' complexity rule), no ambiguous characters, and only symbols
 * that are safe to type through RDP or the browser console.
 */
export function generateWindowsPassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = WINDOWS_PASSWORD_SYMBOLS;
  const all = upper + lower + digits + symbols;
  for (;;) {
    const chars = [
      upper[randomInt(upper.length)]!,
      lower[randomInt(lower.length)]!,
      digits[randomInt(digits.length)]!,
      symbols[randomInt(symbols.length)]!,
      ...Array.from(randomBytes(16), (b) => all[b % all.length]!),
    ];
    // Shuffle so the guaranteed characters are not always first (Fisher-Yates).
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j]!, chars[i]!];
    }
    const pw = chars.join("");
    // A leading symbol trips some RDP clients' paste handling; anything else is fine.
    if (meetsWindowsComplexity(pw) && /^[A-Za-z0-9]/.test(pw)) return pw;
  }
}
