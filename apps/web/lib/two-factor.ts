import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { twoFactor } from "better-auth/plugins";
import { platformRoleCan } from "@inrent/core";
import { hashIp } from "@inrent/core/server";
import { prisma } from "@inrent/db";
import { recordAudit, sendTwoFactorChangedEmail, sessionHasRecentAuth } from "@inrent/services";
import { hrefFor } from "@/lib/hosts";
import { needsSecondFactor, TWO_FACTOR_MANAGEMENT_PATHS } from "@/lib/security-policy";

/**
 * Two-factor authentication: an authenticator app (TOTP) plus ten one-time backup codes, with
 * Better Auth's twoFactor plugin. Codes sent by email or SMS are deliberately not offered as a
 * second factor (a mailbox already signs you in by magic link). There is no "trust this device":
 * every sign-in asks for the code.
 */

/** Lifetime of the pending second step after the first factor (the plugin's two_factor cookie). */
export const TWO_FACTOR_CHALLENGE_SECONDS = 10 * 60;
export const TWO_FACTOR_ISSUER = "INRENT";
export const TWO_FACTOR_PAGE = "/sign-in/two-factor";

export function twoFactorPlugin() {
  return twoFactor({
    issuer: TWO_FACTOR_ISSUER,
    // Accounts without a password (Google, GitHub, magic link, email or SMS codes) can enrol too; for them
    // the management endpoints need a recent re-authentication instead (secondFactorGate below).
    allowPasswordless: true,
    twoFactorCookieMaxAge: TWO_FACTOR_CHALLENGE_SECONDS,
    backupCodeOptions: { amount: 10, length: 10, storeBackupCodes: "encrypted" },
    accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 15 * 60 },
  });
}

/** The second-step page for a sign-in that will continue to `next` (an absolute or same-site URL). */
export function twoFactorPageUrl(next: string | null): string {
  return hrefFor(next ? `${TWO_FACTOR_PAGE}?next=${encodeURIComponent(next)}` : TWO_FACTOR_PAGE);
}

/** Endpoints that change a user's 2FA state, with the audit action and email each one sends. */
const TWO_FACTOR_CHANGES = {
  "/two-factor/verify-totp": { action: "user.two_factor_enabled", change: "enabled" },
  "/two-factor/disable": { action: "user.two_factor_disabled", change: "disabled" },
  "/two-factor/generate-backup-codes": { action: "user.two_factor_backup_codes_regenerated", change: "backup_codes" },
} as const;
type TwoFactorChangePath = keyof typeof TWO_FACTOR_CHANGES;

/** Set by the before-hook on /two-factor/verify-totp: whether a signed-in user already had 2FA on. */
const WAS_ENABLED = "__inrent2faWasEnabled";

/**
 * Audit row and owner email for a 2FA change, whichever way it was made (the security page's server
 * actions or a direct call to /api/auth). Never throws: the change has already happened.
 */
async function recordTwoFactorChange(userId: string, path: TwoFactorChangePath, headers: Headers | undefined): Promise<void> {
  const { action, change } = TWO_FACTOR_CHANGES[path];
  const ip = headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  try {
    await recordAudit({ actorType: "USER", actorId: userId, action, targetType: "user", targetId: userId, ipHash: hashIp(ip, process.env.IP_HASH_SALT ?? "inrent"), userAgent: headers?.get("user-agent") ?? null });
  } catch (e) {
    console.error(`[two-factor] could not record ${action}`, e);
  }
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, platformRole: true } });
    if (user) await sendTwoFactorChangedEmail(user, change, { platformUser: platformRoleCan(user.platformRole, "admin:access") });
  } catch (e) {
    console.error(`[two-factor] could not email ${change}`, e);
  }
}

function redirectLocation(returned: unknown): string | null | undefined {
  if (!isAPIError(returned)) return undefined;
  if (returned.statusCode < 300 || returned.statusCode >= 400) return undefined;
  const headers = returned.headers as Headers | Record<string, string> | undefined;
  const location = headers instanceof Headers ? headers.get("location") : headers?.location;
  return location ?? null;
}

/**
 * Extends the plugin's second step to every sign-in method. The plugin itself only intercepts
 * /sign-in/email (and username/phone+password, which INRENT doesn't use); without this a 2FA
 * account could still sign in with a magic link, an email or SMS code, OAuth, or an email
 * verification link. Same mechanics as the plugin: the new session is deleted, a signed
 * two_factor cookie points at a short-lived challenge, and the caller is sent to the code step:
 * JSON endpoints answer { twoFactorRedirect: true }, redirecting endpoints redirect to
 * /sign-in/two-factor?next=<where the sign-in was going>.
 *
 * Also: the 2FA management endpoints need a recent re-authentication for accounts without a
 * password (with a password, the plugin itself asks for it), and every 2FA change (turned on, turned
 * off, backup codes replaced) is written to the audit log and emailed to the account owner here, so
 * a call straight to /api/auth is covered as well as the security page.
 */
export function secondFactorGate(): BetterAuthPlugin {
  return {
    id: "inrent-second-factor-gate",
    hooks: {
      before: [
        {
          matcher: (ctx) => TWO_FACTOR_MANAGEMENT_PATHS.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (!session) return; // The endpoint's own session middleware answers 401.
            const credential = await ctx.context.internalAdapter.findCredentialAccount(session.user.id);
            if (credential?.password) return;
            if (!(await sessionHasRecentAuth(session.session.id))) throw new APIError("FORBIDDEN", { code: "REAUTH_REQUIRED", message: "Confirm it's you first." });
          }),
        },
        {
          // A right code from a signed-in user without 2FA turns it on (enrolment); with 2FA already on
          // it is only a re-authentication, and without a session it is a sign-in's second step.
          matcher: (ctx) => ctx.path === "/two-factor/verify-totp",
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            const user = (await ctx.context.internalAdapter.findUserById(session.user.id)) as { twoFactorEnabled?: boolean | null } | null;
            (ctx.context as Record<string, unknown>)[WAS_ENABLED] = Boolean(user?.twoFactorEnabled);
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => Object.hasOwn(TWO_FACTOR_CHANGES, ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            if (isAPIError(ctx.context.returned)) return;
            const path = ctx.path as TwoFactorChangePath;
            const userId = (ctx.context.session as { user?: { id?: string } } | null | undefined)?.user?.id;
            if (!userId) return;
            if (path === "/two-factor/verify-totp" && (ctx.context as Record<string, unknown>)[WAS_ENABLED] !== false) return;
            await recordTwoFactorChange(userId, path, ctx.request?.headers ?? ctx.headers);
          }),
        },
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const created = ctx.context.newSession;
            if (!created) return;
            let enabled = (created.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled;
            if (enabled === undefined) enabled = Boolean(((await ctx.context.internalAdapter.findUserById(created.user.id)) as { twoFactorEnabled?: boolean } | null)?.twoFactorEnabled);
            const existing = ctx.context.session as { user?: { id?: string } } | null | undefined;
            if (!needsSecondFactor({ path: ctx.path ?? "", twoFactorEnabled: Boolean(enabled), existingSessionUserId: existing?.user?.id ?? null, newSessionUserId: created.user.id })) return;

            deleteSessionCookie(ctx, true);
            await ctx.context.internalAdapter.deleteSession(created.session.token);
            ctx.context.setNewSession(null);

            const cookie = ctx.context.createAuthCookie("two_factor", { maxAge: TWO_FACTOR_CHALLENGE_SECONDS });
            const identifier = `2fa-${generateRandomString(20)}`;
            const expiresAt = new Date(Date.now() + TWO_FACTOR_CHALLENGE_SECONDS * 1000);
            await ctx.context.internalAdapter.createVerificationValue({ value: created.user.id, identifier, expiresAt });
            await ctx.context.internalAdapter.createVerificationValue({ value: "0", identifier: `2fa-attempts-${identifier}`, expiresAt });
            await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);

            const location = redirectLocation(ctx.context.returned);
            if (location !== undefined) throw ctx.redirect(twoFactorPageUrl(location));
            return ctx.json({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
          }),
        },
      ],
    },
  };
}
