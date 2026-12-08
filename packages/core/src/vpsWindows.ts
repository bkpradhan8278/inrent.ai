/**
 * Windows Server on Cloud VPS: the rules that do not need a database, shared by the services, the
 * API and the web app.
 *
 * LICENSING (owner decision): Windows Server may be offered to customers only once INRENT holds a
 * Microsoft SPLA licence. Until then it is staff-only. A template built from Microsoft's
 * evaluation media (licensed for internal evaluation and testing only, 180 days) is EVALUATION
 * and can never be used for a customer's server, whatever any setting says. A LICENSED template
 * is customer-visible only when the platform setting "vps.windows.customer_enabled" is "true".
 * Plans may add a separate Windows licence charge; without one, the licence is included in the plan price.
 */
import { customDiskAtLeast, type VpsCustomLimits, type VpsCustomSpec } from "./vpsCustomPricing";

/** VpsImage.family of Windows Server images. */
export const WINDOWS_FAMILY = "windows";

/** Platform setting that opens LICENSED Windows templates to customers ("true"/"false", default "false"). */
export const WINDOWS_CUSTOMER_SETTING = "vps.windows.customer_enabled";

/** Mirrors the VpsImageLicense enum (kept here so the web app need not import the database). */
export type VpsImageLicenseMode = "NONE" | "EVALUATION" | "LICENSED";

export type VpsGuestOs = "linux" | "windows";

/** Null/undefined: a blank server (no image, its OS installed from an ISO), treated as not Windows. */
export function isWindowsImage(image: { family: string } | null | undefined): boolean {
  return image?.family.toLowerCase() === WINDOWS_FAMILY;
}

export function guestOsOf(image: { family: string } | null | undefined): VpsGuestOs {
  return isWindowsImage(image) ? "windows" : "linux";
}

/**
 * The licence a template mapping really has. A Windows mapping nobody classified (NONE) is treated
 * as EVALUATION: only a deliberate LICENSED makes Windows sellable.
 */
export function effectiveLicense(
  image: { family: string },
  license: VpsImageLicenseMode | null | undefined,
): VpsImageLicenseMode {
  if (!isWindowsImage(image)) return license ?? "NONE";
  return license === "LICENSED" ? "LICENSED" : "EVALUATION";
}

/**
 * Whether a customer's server may be built from this template. Linux: always. Windows: only a
 * LICENSED template, and only while Windows is open to customers. EVALUATION: never.
 */
export function customerMayUseTemplate(
  image: { family: string },
  license: VpsImageLicenseMode | null | undefined,
  windowsCustomerEnabled: boolean,
): boolean {
  if (!isWindowsImage(image)) return true;
  return windowsCustomerEnabled && effectiveLicense(image, license) === "LICENSED";
}

/** Parses the "vps.windows.customer_enabled" setting value: only an explicit true opens it. */
export function windowsCustomerEnabledValue(raw: unknown): boolean {
  return raw === true || raw === "true";
}

export interface PlanShape {
  name?: string;
  diskGb: number;
  ramMb: number;
  /** Optional SPLA licence add-on per month in paise; null/undefined = included in the plan price. */
  windowsLicenseMonthlyCents?: number | null;
}

export interface ImageShape {
  name: string;
  family: string;
  minDiskGb: number;
  minRamMb?: number;
}

/**
 * Why a plan cannot run an image, or null when it can.
 */
export function planImageProblem(
  plan: PlanShape,
  image: ImageShape | null,
): string | null {
  // A blank server (installed from an ISO) has no image and so no minimums.
  if (!image) return null;
  const minRam = image.minRamMb ?? 0;
  if (plan.diskGb < image.minDiskGb)
    return `${image.name} needs at least ${image.minDiskGb} GB of disk (this plan has ${plan.diskGb} GB).`;
  if (plan.ramMb < minRam)
    return `${image.name} needs at least ${formatRam(minRam)} of memory (this plan has ${formatRam(plan.ramMb)}).`;
  return null;
}

function formatRam(mb: number): string {
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
}

/**
 * The optional Windows licence add-on for an order, in paise (0 for Linux, staff test servers,
 * and plans that include the licence in their base price).
 */
export function windowsLicenseAddonCents(
  plan: PlanShape,
  image: { family: string } | null,
  opts: { staffTest?: boolean } = {},
): number {
  if (!isWindowsImage(image) || opts.staffTest) return 0;
  return plan.windowsLicenseMonthlyCents ?? 0;
}

// ── Custom sizes ─────────────────────────────────────────────────────────────

/** The smallest custom size sold with Windows (owner decision); the image's disk minimum also applies. */
export const WINDOWS_CUSTOM_MIN = { vcpu: 2, ramGb: 2 } as const;

/** Why a custom size cannot run an image, or null when it can (a blank server has no minimums). */
export function customImageProblem(spec: VpsCustomSpec, image: ImageShape | null): string | null {
  if (!image) return null;
  if (isWindowsImage(image) && (spec.vcpu < WINDOWS_CUSTOM_MIN.vcpu || spec.ramGb < WINDOWS_CUSTOM_MIN.ramGb))
    return `${image.name} custom sizes start at ${WINDOWS_CUSTOM_MIN.vcpu} vCPU and ${WINDOWS_CUSTOM_MIN.ramGb} GB of memory.`;
  return planImageProblem({ diskGb: spec.diskGb, ramMb: spec.ramGb * 1024 }, image)?.replace("this plan", "this size") ?? null;
}

/**
 * The smallest custom size inside the limits that runs an image (and keeps a disk of at least
 * `diskGb`, for a resize), or null when none does.
 */
export function customMinFor(image: ImageShape | null, l: VpsCustomLimits, diskGb = 0): VpsCustomSpec | null {
  const floor = isWindowsImage(image) ? WINDOWS_CUSTOM_MIN : { vcpu: 0, ramGb: 0 };
  const vcpu = Math.max(l.vcpuMin, floor.vcpu);
  const ramGb = Math.max(l.ramGbMin, floor.ramGb, Math.ceil((image?.minRamMb ?? 0) / 1024));
  const disk = customDiskAtLeast(Math.max(diskGb, image?.minDiskGb ?? 0), l);
  if (disk === null || vcpu > l.vcpuMax || ramGb > l.ramGbMax) return null;
  return { vcpu, ramGb, diskGb: disk };
}

/**
 * The Windows licence add-on of a custom size, in paise: what the plans charge for that many vCPUs
 * (the smallest plan with an add-on and at least as many vCPUs, else the biggest one with an
 * add-on), so a custom size never gets round a charge set on the plans. 0 when no plan has one:
 * the licence is then included in the custom price.
 */
export function customWindowsAddonCents(
  plans: Array<{ vcpu: number; windowsLicenseMonthlyCents: number | null }>,
  vcpu: number,
): number {
  const priced = plans.filter((p) => p.windowsLicenseMonthlyCents !== null);
  if (!priced.length) return 0;
  const enough = priced.filter((p) => p.vcpu >= vcpu).map((p) => p.vcpu);
  const match = enough.length ? Math.min(...enough) : Math.max(...priced.map((p) => p.vcpu));
  return Math.max(...priced.filter((p) => p.vcpu === match).map((p) => p.windowsLicenseMonthlyCents!));
}

// ── Passwords ────────────────────────────────────────────────────────────────

/** Symbols used in generated Windows passwords: safe to type in RDP, noVNC, shells and JSON. */
export const WINDOWS_PASSWORD_SYMBOLS = "!@#-_=+";

/**
 * True when a password meets Windows' complexity rule as INRENT applies it: at least 16
 * characters with an upper-case letter, a lower-case letter, a digit and a symbol.
 */
export function meetsWindowsComplexity(password: string): boolean {
  return (
    password.length >= 16 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

// ── Names, firewall, connection ──────────────────────────────────────────────

/** The Windows computer name for a hostname: NetBIOS names are at most 15 characters. */
export function windowsComputerName(hostname: string): string {
  const base = (hostname.split(".")[0] ?? "").replace(/[^A-Za-z0-9-]/g, "-");
  return base.slice(0, 15).replace(/^-+|-+$/g, "");
}

/** The inbound rules a new server starts with: remote access for its OS, web and ping. */
export function defaultFirewallRules(os: VpsGuestOs): Array<[protocol: string, port: string, note: string]> {
  return [
    os === "windows" ? ["tcp", "3389", "RDP"] : ["tcp", "22", "SSH"],
    ["tcp", "80", "HTTP"],
    ["tcp", "443", "HTTPS"],
    ["icmp", "", "Ping"],
  ];
}

/** The remote-access rule of an OS: what a reinstall to that OS adds when it is missing. */
export function remoteAccessRule(os: VpsGuestOs): [protocol: string, port: string, note: string] {
  return os === "windows" ? ["tcp", "3389", "RDP"] : ["tcp", "22", "SSH"];
}

/** True for addresses that cannot be reached from the internet (RFC 1918, CGNAT, link-local, loopback). */
export function isPrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

/** A Remote Desktop connection file (.rdp) for a server. Holds no password. */
export function rdpFile(opts: { address: string; username: string }): string {
  return [
    `full address:s:${opts.address}:3389`,
    `username:s:${opts.username}`,
    "prompt for credentials:i:1",
    "administrative session:i:1",
    "authentication level:i:2",
    "enablecredsspsupport:i:1",
    "screen mode id:i:2",
    "session bpp:i:32",
    "redirectclipboard:i:1",
    "audiomode:i:0",
    "",
  ].join("\r\n");
}

/** How long a Windows first boot may take before INRENT shows the server as ready anyway. */
export const WINDOWS_SETUP_TIMEOUT_MS = 25 * 60_000;
