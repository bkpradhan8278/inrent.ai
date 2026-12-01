/**
 * Cloud VPS ISOs: the rules that do not need a database, shared by the services, the API and the
 * web app. See packages/services/src/vps/iso.ts for the library, boot from ISO, blank servers and
 * rescue mode.
 *
 * Who may use ISOs (owner decision): only PAID organizations (at least one successful payment),
 * because a server booted from an installer or a live system can do anything on its disk and the
 * network. Staff test servers are exempt.
 */

/** Platform setting that lets customers add ISOs from their own URLs ("true"/"false", default "false"). */
export const CUSTOMER_ISO_SETTING = "vps.customer_iso_urls";

/** Parses the "vps.customer_iso_urls" setting value: only an explicit true turns it on. */
export function customerIsoUrlsEnabledValue(raw: unknown): boolean {
  return raw === true || raw === "true";
}

/** ISO families. "windows" ISOs are never offered to customers (Windows licensing, see vpsWindows.ts). */
export const ISO_FAMILIES = ["linux", "bsd", "windows", "other"] as const;
export type IsoFamily = (typeof ISO_FAMILIES)[number];

export const ISO_FAMILY_LABEL: Record<IsoFamily, string> = {
  linux: "Linux",
  bsd: "BSD",
  windows: "Windows",
  other: "Other",
};

export function isIsoFamily(v: unknown): v is IsoFamily {
  return typeof v === "string" && (ISO_FAMILIES as readonly string[]).includes(v);
}

/** Largest ISO a customer may add from their own URL. */
export const CUSTOMER_ISO_MAX_BYTES = 8 * 1024 ** 3;
/** Customer ISOs an organization may keep at once. */
export const CUSTOMER_ISOS_PER_ORG = 3;
/** Customer ISOs are removed this long after they were added (once no server has them attached). */
export const CUSTOMER_ISO_TTL_DAYS = 7;
/**
 * All customer ISOs together, on each node's ISO storage (every node keeps a copy of each). A copy
 * still downloading counts as CUSTOMER_ISO_MAX_BYTES until its size is known.
 */
export const CUSTOMER_ISO_TOTAL_MAX_BYTES = 40 * 1024 ** 3;
/** Largest ISO staff may add to the library. */
export const LIBRARY_ISO_MAX_BYTES = 16 * 1024 ** 3;
/**
 * Free space an ISO download must leave on the node's ISO storage (on Proxmox "local" is the
 * hypervisor's own root filesystem): the larger of this and ISO_STORAGE_RESERVE_SHARE of its size.
 */
export const ISO_STORAGE_RESERVE_BYTES = 20 * 1024 ** 3;
export const ISO_STORAGE_RESERVE_SHARE = 0.15;

/**
 * Why downloading `expectedBytes` onto an ISO storage with this much free space is refused, or
 * null when it fits and leaves the reserve.
 */
export function isoStorageProblem(
  free: { avail: number; total: number },
  expectedBytes: number,
): string | null {
  const reserve = Math.max(ISO_STORAGE_RESERVE_BYTES, Math.round(free.total * ISO_STORAGE_RESERVE_SHARE));
  if (free.avail - expectedBytes >= reserve) return null;
  const gb = (n: number) => `${Math.max(0, Math.round(n / 1024 ** 3))} GB`;
  return `The node's ISO storage has ${gb(free.avail)} free; this ISO (up to ${gb(expectedBytes)}) would leave less than the ${gb(reserve)} it must keep free.`;
}

export type IsoChecksumAlgorithm = "sha256" | "sha512";

/**
 * Normalises a checksum as people paste it ("SHA256 (x.iso) = AB12…", "ab12…  x.iso", with or
 * without spaces) to lower-case hex, and tells which algorithm its length means. Null when it is
 * neither a SHA-256 (64 hex digits) nor a SHA-512 (128) digest.
 */
export function parseIsoChecksum(
  raw: string,
  algorithm?: IsoChecksumAlgorithm,
): { algorithm: IsoChecksumAlgorithm; checksum: string } | null {
  const text = raw.trim();
  // The longest run of hex digits: the digest, whatever file name or label surrounds it.
  const runs = text.match(/[0-9a-fA-F]{64,}/g) ?? [];
  const hex = runs.sort((a, b) => b.length - a.length)[0]?.toLowerCase();
  if (!hex) return null;
  const detected: IsoChecksumAlgorithm | null = hex.length === 64 ? "sha256" : hex.length === 128 ? "sha512" : null;
  if (!detected) return null;
  if (algorithm && algorithm !== detected) return null;
  return { algorithm: detected, checksum: hex };
}

/**
 * Why an ISO URL cannot be used, or null. Syntax only: the services also resolve the host and
 * refuse private addresses (assertPublicUrl), because the hypervisor downloads it from inside
 * INRENT's network.
 */
export function isoUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "Enter the full address of the ISO, starting with https://.";
  }
  if (url.protocol !== "https:") return "The ISO address must start with https://.";
  if (url.username || url.password) return "The ISO address must not contain a user name or password.";
  if (!/\.iso$/i.test(url.pathname)) return "The address must point to an .iso file.";
  return null;
}

/**
 * The file name an ISO gets on a node's ISO storage: a fixed prefix (so INRENT's files are easy to
 * tell apart from anything else on the storage), the owner, a short id and a cleaned-up name.
 * Proxmox only accepts [A-Za-z0-9._-] and requires the .iso extension.
 */
export function isoFileName(opts: { id: string; name: string; organizationId?: string | null }): string {
  const slug =
    opts.name
      .toLowerCase()
      .replace(/\.iso$/i, "")
      .replace(/[^a-z0-9.]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "iso";
  const owner = opts.organizationId ? `org-${opts.organizationId.slice(0, 8)}` : "lib";
  return `inrent-${owner}-${opts.id.slice(0, 8)}-${slug}.iso`;
}

/** "1.4 GB" for a byte count; "—" when unknown. */
export function formatIsoSize(bytes: number | bigint | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const n = Number(bytes);
  if (n >= 1024 ** 3) return `${Math.round((n / 1024 ** 3) * 10) / 10} GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;
}

/** The boot modes a server can be in (mirrors the VpsBootMode enum). */
export type VpsBootModeName = "DISK" | "ISO" | "RESCUE";

/**
 * What a blank server (created from an ISO, no image) shows where an image would be. Its login is
 * whatever the customer set up in the installer, so there is no default user.
 */
export const CUSTOM_OS_IMAGE = {
  slug: "custom",
  name: "Custom OS (installed from an ISO)",
  family: "custom",
  defaultUser: "",
} as const;
