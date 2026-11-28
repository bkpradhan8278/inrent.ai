import { platformRoleCan, type AdminPermission } from "@inrent/core";
import type { PlatformRole } from "@inrent/db";

/**
 * Pure decisions behind two-factor sign-in and the admin lockdown, kept free of Better Auth and
 * Next.js so they are unit-tested directly (test/security-policy.test.ts).
 */

/**
 * Better Auth endpoints that refresh or replace the caller's own, already authenticated session.
 * A new session from one of these is never a fresh sign-in, so it is never sent through 2FA again.
 */
const SESSION_MAINTENANCE_PATHS = new Set([
  "/get-session",
  "/update-session",
  "/update-user",
  "/change-password",
  "/change-email",
  "/set-password",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/sign-out",
  "/link-social",
  "/unlink-account",
]);

/**
 * Whether a session that an auth endpoint just created must wait for the second factor.
 *
 * Secure by default: any endpoint that signs a 2FA user in (password, magic link, email or SMS code,
 * OAuth callback, email verification with auto sign-in, and any added later) is challenged, except
 * the second-factor endpoints themselves and session maintenance for the same signed-in user.
 */
export function needsSecondFactor(input: { path: string; twoFactorEnabled: boolean; existingSessionUserId?: string | null; newSessionUserId: string }): boolean {
  if (!input.twoFactorEnabled) return false;
  if (input.path.startsWith("/two-factor/")) return false;
  if (SESSION_MAINTENANCE_PATHS.has(input.path)) return false;
  if (input.existingSessionUserId && input.existingSessionUserId === input.newSessionUserId) return false;
  return true;
}

/** True when the session replaces one the same user already had (no new sign-in happened). */
export function isSessionRotation(input: { path: string; existingSessionUserId?: string | null; newSessionUserId: string }): boolean {
  if (input.existingSessionUserId && input.existingSessionUserId === input.newSessionUserId) return true;
  return SESSION_MAINTENANCE_PATHS.has(input.path);
}

/** Two-factor management endpoints guarded by re-authentication for accounts without a password. */
export const TWO_FACTOR_MANAGEMENT_PATHS = new Set(["/two-factor/enable", "/two-factor/disable", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri"]);

export type AdminAccess = "ok" | "signed-out" | "not-admin" | "needs-2fa";

/**
 * The admin console's gate: a platform role that grants the permission, two-factor authentication
 * turned on, and a session that still exists in the database (a revoked session loses access at
 * once, even while its cookie cache is still valid).
 */
export function adminAccess(input: { role: PlatformRole | null; twoFactorEnabled: boolean; sessionActive: boolean; permission: AdminPermission }): AdminAccess {
  if (!input.sessionActive || !input.role) return "signed-out";
  if (!platformRoleCan(input.role, input.permission)) return "not-admin";
  if (!input.twoFactorEnabled) return "needs-2fa";
  return "ok";
}

/** Where a platform-role user without 2FA is sent: the Security page, with the admin notice on top. */
export const ADMIN_TWO_FACTOR_REQUIRED_PATH = "/dashboard/settings/security?required=admin";
