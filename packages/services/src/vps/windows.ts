import { randomBytes, randomInt } from "node:crypto";
import {
  customerMayUseTemplate,
  effectiveLicense,
  meetsWindowsComplexity,
  WINDOWS_CUSTOMER_SETTING,
  WINDOWS_PASSWORD_SYMBOLS,
  WINDOWS_SETUP_TIMEOUT_MS,
  windowsCustomerEnabledValue,
  type VpsImageLicenseMode,
} from "@inrent/core";
import { prisma } from "@inrent/db";
import { recordAudit } from "../audit";
import { requireAdminPermission } from "../authz";
import { ValidationError } from "../errors";
import { notify } from "../notifications";
import { emitServerEvent } from "./events";
import { driverFor } from "./virt";

/**
 * Windows Server on Cloud VPS: the licence gate and the first-boot watch.
 *
 * The gate (owner decision, see packages/core/src/vpsWindows.ts): an EVALUATION template only
 * ever builds staff test servers. Customers can see a Windows image only through a LICENSED
 * template, only while "vps.windows.customer_enabled" is "true", and only on plans with a
 * Windows licence add-on price. The setting cannot be turned on while no LICENSED Windows template
 * is mapped. Every customer path (catalog, create, reinstall, API) goes through these checks in
 * the services; the UI only mirrors them.
 */

const TTL_MS = 30_000;
/** Failed attempts to remove a Windows cloud-init password, per server, before giving up (30 s ticks, about 5 minutes). */
export const WINDOWS_FORGET_MAX_ATTEMPTS = 10;
const forgetFailures = new Map<string, number>();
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

// ── First boot ───────────────────────────────────────────────────────────────

/**
 * Watches Windows servers that are finishing their first boot (sysprep specialize, then
 * Cloudbase-Init: network, disk, Administrator password, computer name). Run by the worker every
 * 30 seconds. A server is ready when its guest agent answers and Cloudbase-Init wrote its marker;
 * then the Administrator password is removed from the hypervisor configuration (Proxmox keeps a
 * Windows cloud-init password in plain text). After WINDOWS_SETUP_TIMEOUT_MS it is shown as
 * ready anyway, with a note.
 */
export async function checkWindowsSetup(now = new Date()): Promise<{ ready: number; timedOut: number }> {
  const pending = await prisma.vpsInstance.findMany({
    where: { guestSetupStartedAt: { not: null }, deletedAt: null },
    include: { node: true, image: { select: { name: true, defaultUser: true } }, ips: { where: { isPrimary: true }, take: 1 } },
    take: 50,
  });
  let ready = 0;
  let timedOut = 0;
  for (const inst of pending) {
    const started = inst.guestSetupStartedAt!;
    const expired = now.getTime() - started.getTime() > WINDOWS_SETUP_TIMEOUT_MS;
    let complete = false;
    if (inst.status === "RUNNING" && inst.driverRef && inst.node) {
      try {
        complete = (await driverFor(inst.node).guestSetupState(inst.driverRef, started)) === "complete";
      } catch {
        complete = false;
      }
    }
    if (!complete && !expired) continue;
    // Every server that leaves the pending set (ready or timed out, running or stopped) has its
    // Administrator password removed from the hypervisor configuration first. A failure leaves
    // the row pending so the next tick retries, up to WINDOWS_FORGET_MAX_ATTEMPTS, so a VM that
    // can never be cleaned up does not hold the readiness notice or the 50-row window forever.
    if (inst.driverRef && inst.node) {
      try {
        await driverFor(inst.node).forgetCloudInitPassword(inst.driverRef);
        forgetFailures.delete(inst.id);
      } catch (err) {
        const failures = (forgetFailures.get(inst.id) ?? 0) + 1;
        const message = err instanceof Error ? err.message : String(err);
        if (failures < WINDOWS_FORGET_MAX_ATTEMPTS) {
          forgetFailures.set(inst.id, failures);
          console.error(
            `Could not remove the Windows password from the hypervisor config of server ${inst.id} (attempt ${failures}/${WINDOWS_FORGET_MAX_ATTEMPTS}, will retry): ${message}`,
          );
          continue;
        }
        forgetFailures.delete(inst.id);
        console.error(
          `Giving up removing the Windows password from the hypervisor config of server ${inst.id} after ${failures} attempts; it may still be readable there: ${message}`,
        );
      }
    }
    const note = complete
      ? null
      : `Windows did not confirm that its first-boot setup finished within ${Math.round(WINDOWS_SETUP_TIMEOUT_MS / 60_000)} minutes. It may still be finishing: open the Screen console to check, and restart the server if it is stuck.`;
    const moved = await prisma.vpsInstance.updateMany({
      where: { id: inst.id, guestSetupStartedAt: started },
      data: { guestSetupStartedAt: null, guestSetupNote: note },
    });
    if (!moved.count) continue;
    if (complete) ready++;
    else timedOut++;
    if (inst.status !== "RUNNING") continue;
    await emitServerEvent("server.ready", inst.organizationId, inst.id);
    const ip = inst.ips[0]?.address;
    await notify({
      organizationId: inst.organizationId,
      type: "vps.ready",
      title: `${inst.name} is ready`,
      body: `Windows finished setting up${ip ? ` on ${ip}` : ""}. Connect with Remote Desktop as ${inst.image.defaultUser}.${note ? ` ${note}` : ""}`,
      link: `/dashboard/vps/${inst.id}`,
      dedupeKey: `vps-ready:${inst.id}:${started.toISOString()}`,
      email: {
        audience: "admins",
        subject: `Your server ${inst.name} is ready`,
        lines: [
          ...(ip ? [`Remote Desktop: ${ip}, user ${inst.image.defaultUser}`] : []),
          `Log in as ${inst.image.defaultUser} with the password shown when the server was created. The server page has a Remote Desktop file and the browser Screen console.`,
        ],
        actionLabel: "Open server",
      },
    });
  }
  return { ready, timedOut };
}

