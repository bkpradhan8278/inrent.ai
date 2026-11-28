import { describe, expect, it } from "vitest";
import { ADMIN_TWO_FACTOR_REQUIRED_PATH, adminAccess, isSessionRotation, needsSecondFactor, TWO_FACTOR_MANAGEMENT_PATHS } from "@/lib/security-policy";
import { backupCodesFile, groupSecret, maskEmail, totpSecretFromUri } from "@/lib/two-factor-format";

const user = "user-1";

describe("second factor at sign-in", () => {
  it("challenges every first-factor sign-in of a 2FA account", () => {
    for (const path of ["/sign-in/email", "/magic-link/verify", "/sign-in/email-otp", "/phone-number/verify", "/callback/:id", "/oauth2/callback/:providerId", "/verify-email", "/email-otp/verify-email", "/sign-in/social", "/some-future-sign-in"]) {
      expect(needsSecondFactor({ path, twoFactorEnabled: true, newSessionUserId: user }), path).toBe(true);
    }
  });

  it("never challenges an account without 2FA", () => {
    expect(needsSecondFactor({ path: "/magic-link/verify", twoFactorEnabled: false, newSessionUserId: user })).toBe(false);
  });

  it("lets the second-factor endpoints create the real session", () => {
    expect(needsSecondFactor({ path: "/two-factor/verify-totp", twoFactorEnabled: true, newSessionUserId: user })).toBe(false);
    expect(needsSecondFactor({ path: "/two-factor/verify-backup-code", twoFactorEnabled: true, newSessionUserId: user })).toBe(false);
  });

  it("does not challenge a refresh or rotation of the user's own session", () => {
    for (const path of ["/get-session", "/update-user", "/change-password", "/revoke-other-sessions"]) {
      expect(needsSecondFactor({ path, twoFactorEnabled: true, newSessionUserId: user }), path).toBe(false);
    }
    expect(needsSecondFactor({ path: "/anything", twoFactorEnabled: true, existingSessionUserId: user, newSessionUserId: user })).toBe(false);
  });

  it("still challenges a sign-in to another account from a signed-in browser", () => {
    expect(needsSecondFactor({ path: "/magic-link/verify", twoFactorEnabled: true, existingSessionUserId: "someone-else", newSessionUserId: user })).toBe(true);
  });

  it("recognises session rotations (no sign-in alert, no audit entry)", () => {
    expect(isSessionRotation({ path: "/two-factor/enable", existingSessionUserId: user, newSessionUserId: user })).toBe(true);
    expect(isSessionRotation({ path: "/change-password", newSessionUserId: user })).toBe(true);
    expect(isSessionRotation({ path: "/two-factor/verify-totp", existingSessionUserId: null, newSessionUserId: user })).toBe(false);
    expect(isSessionRotation({ path: "/sign-in/email", newSessionUserId: user })).toBe(false);
  });

  it("guards the 2FA management endpoints", () => {
    expect([...TWO_FACTOR_MANAGEMENT_PATHS].sort()).toEqual(["/two-factor/disable", "/two-factor/enable", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri"]);
  });
});

describe("admin console access", () => {
  const base = { twoFactorEnabled: true, sessionActive: true, permission: "admin:access" as const };

  it("lets a platform-role user with 2FA in", () => {
    expect(adminAccess({ ...base, role: "SUPER_ADMIN" })).toBe("ok");
    expect(adminAccess({ ...base, role: "READ_ONLY" })).toBe("ok");
  });

  it("sends a platform-role user without 2FA to enrolment", () => {
    expect(adminAccess({ ...base, role: "SUPER_ADMIN", twoFactorEnabled: false })).toBe("needs-2fa");
    expect(adminAccess({ ...base, role: "SUPPORT", twoFactorEnabled: false })).toBe("needs-2fa");
    expect(ADMIN_TWO_FACTOR_REQUIRED_PATH).toBe("/dashboard/settings/security?required=admin");
  });

  it("keeps ordinary users out whether or not they have 2FA", () => {
    expect(adminAccess({ ...base, role: "USER" })).toBe("not-admin");
    expect(adminAccess({ ...base, role: "USER", twoFactorEnabled: false })).toBe("not-admin");
  });

  it("checks the specific permission before 2FA", () => {
    expect(adminAccess({ ...base, role: "READ_ONLY", permission: "users:write" })).toBe("not-admin");
  });

  it("treats a revoked or expired session, or a deleted user, as signed out", () => {
    expect(adminAccess({ ...base, role: "SUPER_ADMIN", sessionActive: false })).toBe("signed-out");
    expect(adminAccess({ ...base, role: null })).toBe("signed-out");
  });
});

describe("two-factor formatting", () => {
  it("reads the key out of an otpauth URI", () => {
    expect(totpSecretFromUri("otpauth://totp/INRENT:a%40b.com?secret=JBSWY3DPEHPK3PXP&issuer=INRENT&digits=6&period=30")).toBe("JBSWY3DPEHPK3PXP");
    expect(totpSecretFromUri("not a uri")).toBe("");
  });

  it("groups the key in fours", () => {
    expect(groupSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(groupSecret("ABCDEF")).toBe("ABCD EF");
  });

  it("masks email addresses", () => {
    expect(maskEmail("someone@gmail.com")).toBe("s•••e@gmail.com");
    expect(maskEmail("ab@x.io")).toBe("a•••@x.io");
    expect(maskEmail("nope")).toBe("your email");
  });

  it("writes a backup-codes file with every code", () => {
    const file = backupCodesFile(["aaaaa-bbbbb", "ccccc-ddddd"], "a@b.com", new Date("2026-11-28T00:00:00Z"));
    expect(file).toContain("Account: a@b.com");
    expect(file).toContain("Created: 2026-11-28");
    expect(file).toContain("aaaaa-bbbbb\nccccc-ddddd");
  });
});
