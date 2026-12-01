import { describe, expect, it } from "vitest";
import {
  CUSTOM_OS_IMAGE,
  customerIsoUrlsEnabledValue,
  formatIsoSize,
  guestOsOf,
  isIsoFamily,
  isoFileName,
  isoUrlProblem,
  isWindowsImage,
  parseIsoChecksum,
  planImageProblem,
  windowsLicenseAddonCents,
} from "../src";

const SHA256 = "a".repeat(40) + "0123456789abcdef01234567";
const SHA512 = "b".repeat(128);

describe("parseIsoChecksum", () => {
  it("detects SHA-256 and SHA-512 by length", () => {
    expect(parseIsoChecksum(SHA256)).toEqual({ algorithm: "sha256", checksum: SHA256 });
    expect(parseIsoChecksum(SHA512)).toEqual({ algorithm: "sha512", checksum: SHA512 });
  });

  it("accepts the formats checksum files use, in any case", () => {
    expect(parseIsoChecksum(`${SHA256.toUpperCase()}  ubuntu.iso`)?.checksum).toBe(SHA256);
    expect(parseIsoChecksum(`SHA256 (systemrescue.iso) = ${SHA256}`)?.checksum).toBe(SHA256);
    expect(parseIsoChecksum(`  ${SHA512}\n`)?.algorithm).toBe("sha512");
  });

  it("refuses other lengths and a mismatching algorithm", () => {
    expect(parseIsoChecksum("abc123")).toBeNull();
    expect(parseIsoChecksum("c".repeat(96))).toBeNull(); // SHA-384
    expect(parseIsoChecksum(SHA256, "sha512")).toBeNull();
    expect(parseIsoChecksum(SHA512, "sha512")?.algorithm).toBe("sha512");
  });
});

describe("isoUrlProblem", () => {
  it("accepts https links to .iso files", () => {
    expect(isoUrlProblem("https://releases.ubuntu.com/24.04/ubuntu-24.04.3-live-server-amd64.iso")).toBeNull();
  });
  it("refuses http, credentials and non-ISO files", () => {
    expect(isoUrlProblem("http://example.com/a.iso")).toMatch(/https/);
    expect(isoUrlProblem("https://u:p@example.com/a.iso")).toMatch(/user name/);
    expect(isoUrlProblem("https://example.com/a.img")).toMatch(/\.iso/);
    expect(isoUrlProblem("not a url")).toMatch(/full address/);
  });
});

describe("isoFileName", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  it("is safe for Proxmox and tells library from customer ISOs", () => {
    expect(isoFileName({ id, name: "SystemRescue 12.02" })).toBe("inrent-lib-0f8fad5b-systemrescue-12.02.iso");
    const org = isoFileName({ id, name: "My Arch.iso", organizationId: "11112222-3333-4444-5555-666677778888" });
    expect(org).toBe("inrent-org-11112222-0f8fad5b-my-arch.iso");
    expect(org).toMatch(/^[A-Za-z0-9._-]+\.iso$/);
    expect(isoFileName({ id, name: "!!!" })).toBe("inrent-lib-0f8fad5b-iso.iso");
  });
});

describe("small helpers", () => {
  it("parses the customer ISO switch strictly", () => {
    expect(customerIsoUrlsEnabledValue("true")).toBe(true);
    expect(customerIsoUrlsEnabledValue("TRUE")).toBe(false);
    expect(customerIsoUrlsEnabledValue(undefined)).toBe(false);
  });
  it("knows the ISO families", () => {
    expect(isIsoFamily("linux")).toBe(true);
    expect(isIsoFamily("macos")).toBe(false);
  });
  it("formats sizes", () => {
    expect(formatIsoSize(null)).toBe("—");
    expect(formatIsoSize(900 * 1024 ** 2)).toBe("900 MB");
    expect(formatIsoSize(3_200_000_000n)).toBe("3 GB");
  });
});

describe("blank servers (no image)", () => {
  it("are treated as Linux, with no image minimums and no Windows licence", () => {
    expect(guestOsOf(null)).toBe("linux");
    expect(isWindowsImage(undefined)).toBe(false);
    expect(planImageProblem({ diskGb: 10, ramMb: 512 }, null, { customer: true })).toBeNull();
    expect(windowsLicenseAddonCents({ diskGb: 10, ramMb: 512 }, null)).toBe(0);
    expect(CUSTOM_OS_IMAGE).toMatchObject({ slug: "custom", defaultUser: "" });
  });
});
