"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { isAPIError } from "better-auth/api";
import { hashIp } from "@inrent/core/server";
import { prisma } from "@inrent/db";
import {
  consumeReauthAttempt,
  markSessionReauthenticated,
  reauthMethodsFor,
  recordAudit,
  revealAntiPhishingCode,
  sendReauthEmailCode,
  ServiceError,
  setAntiPhishingCode,
  verifyReauthEmailCode,
  type AntiPhishingChange,
  type ReauthMethod,
} from "@inrent/services";
import { isPlaceholderEmail } from "@inrent/services/email";
import { auth } from "@/lib/auth";
import { requireUser } from "@/lib/session";
import { maskEmail, totpSecretFromUri } from "@/lib/two-factor-format";

export type SecurityResult<T = void> = { ok: true; data: T } | { ok: false; error: string; reauth?: true };

const PAGE = "/dashboard/settings/security";

async function meta() {
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  return { ipHash: hashIp(ip, process.env.IP_HASH_SALT ?? "inrent"), userAgent: h.get("user-agent") };
}

/** Better Auth errors → the sentence the user sees. */
function authErrorMessage(e: unknown, fallback = "Something went wrong. Please try again."): SecurityResult<never> {
  if (isAPIError(e)) {
    const code = (e.body as { code?: string } | undefined)?.code;
    if (code === "REAUTH_REQUIRED") return { ok: false, error: "Confirm it's you first.", reauth: true };
    if (code === "INVALID_PASSWORD") return { ok: false, error: "That password isn't right." };
    if (code === "INVALID_CODE" || code === "INVALID_BACKUP_CODE") return { ok: false, error: "That code isn't right. Check the time on your phone and try again." };
    if (code === "TOTP_ALREADY_ENABLED") return { ok: false, error: "Two-factor authentication is already on." };
    if (code === "TOTP_NOT_ENABLED" || code === "BACKUP_CODES_NOT_ENABLED") return { ok: false, error: "Start the setup again: this code doesn't belong to an active setup." };
    if (e.statusCode === 429) return { ok: false, error: "Too many attempts. Wait a minute and try again." };
  }
  console.error("[security action]", e);
  return { ok: false, error: fallback };
}

async function account(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, name: true, twoFactorEnabled: true, accounts: { where: { providerId: "credential", password: { not: null } }, select: { id: true } } },
  });
  return { ...user, hasPassword: user.accounts.length > 0, hasMailbox: !isPlaceholderEmail(user.email) };
}

// ── Re-authentication ("confirm it's you") ───────────────────────────────────

/** Spends one attempt from the user's re-authentication budget; the sentence to show when it can't. */
async function reauthBudget(userId: string): Promise<string | null> {
  const r = await consumeReauthAttempt(userId);
  return r === "allowed" ? null : r === "limited" ? "Too many attempts. Wait 10 minutes and try again." : "We can't check that right now. Try again in a minute.";
}

export interface ReauthOptions {
  methods: ReauthMethod[];
  /** Masked address for the email-code method, e.g. "b•••@gmail.com". */
  emailHint: string | null;
}

export async function reauthOptionsAction(): Promise<SecurityResult<ReauthOptions>> {
  const session = await requireUser();
  const a = await account(session.user.id);
  const methods = reauthMethodsFor(a);
  return { ok: true, data: { methods, emailHint: methods.includes("email") ? maskEmail(a.email) : null } };
}

export async function sendReauthCodeAction(): Promise<SecurityResult> {
  const session = await requireUser();
  const a = await account(session.user.id);
  if (!reauthMethodsFor(a).includes("email")) return { ok: false, error: "Use your password or authenticator app instead." };
  const limited = await reauthBudget(session.user.id);
  if (limited) return { ok: false, error: limited };
  try {
    await sendReauthEmailCode({ sessionId: session.session.id, email: a.email, name: a.name });
    return { ok: true, data: undefined };
  } catch (e) {
    console.error("[security action] reauth email", e);
    return { ok: false, error: "We couldn't send the email. Try again in a minute." };
  }
}

/**
 * Checks a password, an authenticator code, a backup code or an emailed code and, when right, marks
 * this session as recently authenticated (10 minutes). Attempts are capped per user (10 per 10 minutes).
 */
export async function reauthenticateAction(input: { method: ReauthMethod; value: string }): Promise<SecurityResult> {
  const session = await requireUser();
  const a = await account(session.user.id);
  const methods = reauthMethodsFor(a);
  const value = input.value.trim();
  if (!methods.includes(input.method) || !value) return { ok: false, error: "Choose one of the ways shown to confirm it's you." };
  const limited = await reauthBudget(session.user.id);
  if (limited) return { ok: false, error: limited };
  const h = await headers();
  let used: string = input.method;
  try {
    if (input.method === "password") {
      await auth.api.verifyPassword({ body: { password: input.value }, headers: h });
    } else if (input.method === "totp") {
      const code = value.replace(/\s+/g, "");
      if (/^\d{6}$/.test(code)) {
        await auth.api.verifyTOTP({ body: { code }, headers: h });
      } else {
        // Backup codes are 10 characters with a dash in the middle (xxxxx-xxxxx); each works once.
        used = "backup_code";
        await auth.api.verifyBackupCode({ body: { code, disableSession: true }, headers: h });
      }
    } else if (!(await verifyReauthEmailCode(session.session.id, value))) {
      return { ok: false, error: "That code isn't right or has expired. Send a new one." };
    }
  } catch (e) {
    return authErrorMessage(e, "We couldn't check that. Try again.");
  }
  await markSessionReauthenticated(session.session.id);
  await recordAudit({ actorType: "USER", actorId: session.user.id, action: "user.reauthenticated", targetType: "session", targetId: session.session.id, metadata: { method: used }, ...(await meta()) });
  return { ok: true, data: undefined };
}

// ── Two-factor authentication ────────────────────────────────────────────────

export interface TwoFactorSetup {
  totpURI: string;
  /** Base32 key for typing into an app by hand. */
  secret: string;
  backupCodes: string[];
}

/** Step 1: creates a pending (unverified) authenticator secret and backup codes. 2FA is still off. */
export async function startTwoFactorSetupAction(password: string | null): Promise<SecurityResult<TwoFactorSetup>> {
  await requireUser();
  try {
    const r = await auth.api.enableTwoFactor({ body: { method: "totp", ...(password ? { password } : {}) }, headers: await headers() });
    if (r.method !== "totp" || !r.totpURI) return { ok: false, error: "Authenticator apps are not available." };
    return { ok: true, data: { totpURI: r.totpURI, secret: totpSecretFromUri(r.totpURI), backupCodes: r.backupCodes ?? [] } };
  } catch (e) {
    return authErrorMessage(e);
  }
}

/**
 * Step 2: the first right code from the app turns 2FA on. The audit row and the owner's email for
 * this and the changes below come from secondFactorGate (lib/two-factor.ts), so a call straight to
 * /api/auth is covered too.
 */
export async function confirmTwoFactorSetupAction(code: string): Promise<SecurityResult> {
  const session = await requireUser();
  const clean = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return { ok: false, error: "Enter the 6-digit code from your authenticator app." };
  const before = await account(session.user.id);
  if (before.twoFactorEnabled) return { ok: false, error: "Two-factor authentication is already on." };
  try {
    await auth.api.verifyTOTP({ body: { code: clean }, headers: await headers() });
  } catch (e) {
    return authErrorMessage(e);
  }
  revalidatePath(PAGE);
  return { ok: true, data: undefined };
}

/** Turning 2FA off: the password for password accounts (checked by Better Auth), else a recent re-authentication. */
export async function disableTwoFactorAction(password: string | null): Promise<SecurityResult> {
  const session = await requireUser();
  const a = await account(session.user.id);
  if (!a.twoFactorEnabled) return { ok: false, error: "Two-factor authentication is already off." };
  if (a.hasPassword && !password) return { ok: false, error: "Enter your password." };
  try {
    await auth.api.disableTwoFactor({ body: a.hasPassword ? { password: password! } : {}, headers: await headers() });
  } catch (e) {
    return authErrorMessage(e);
  }
  revalidatePath(PAGE);
  return { ok: true, data: undefined };
}

export async function regenerateBackupCodesAction(password: string | null): Promise<SecurityResult<{ backupCodes: string[] }>> {
  const session = await requireUser();
  const a = await account(session.user.id);
  if (!a.twoFactorEnabled) return { ok: false, error: "Turn on two-factor authentication first." };
  if (a.hasPassword && !password) return { ok: false, error: "Enter your password." };
  try {
    const r = await auth.api.generateBackupCodes({ body: a.hasPassword ? { password: password! } : {}, headers: await headers() });
    revalidatePath(PAGE);
    return { ok: true, data: { backupCodes: r.backupCodes } };
  } catch (e) {
    return authErrorMessage(e);
  }
}

// ── Anti-phishing code ───────────────────────────────────────────────────────

/** Service errors → the sentence the user sees; a missing re-authentication opens the confirm dialog. */
function serviceErrorMessage(e: unknown): SecurityResult<never> {
  if (e instanceof ServiceError) return e.code === "reauth_required" ? { ok: false, error: "Confirm it's you first.", reauth: true } : { ok: false, error: e.message };
  console.error("[security action]", e);
  return { ok: false, error: "Something went wrong. Please try again." };
}

/**
 * Sets, changes (`code`) or removes (null) the anti-phishing code. Needs a recent re-authentication;
 * the service audit-logs the change and emails the account.
 */
export async function setAntiPhishingCodeAction(code: string | null): Promise<SecurityResult<{ change: AntiPhishingChange }>> {
  const session = await requireUser();
  try {
    const change = await setAntiPhishingCode({ userId: session.user.id, sessionId: session.session.id, code, ...(await meta()) });
    revalidatePath(PAGE);
    return { ok: true, data: { change } };
  } catch (e) {
    return serviceErrorMessage(e);
  }
}

/** The code itself, only for the reveal button and only after a recent re-authentication. */
export async function revealAntiPhishingCodeAction(): Promise<SecurityResult<{ code: string | null }>> {
  const session = await requireUser();
  try {
    return { ok: true, data: { code: await revealAntiPhishingCode(session.user.id, session.session.id) } };
  } catch (e) {
    return serviceErrorMessage(e);
  }
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export async function revokeSessionAction(sessionId: string): Promise<SecurityResult> {
  const session = await requireUser();
  if (sessionId === session.session.id) return { ok: false, error: "To end this session, sign out." };
  const target = await prisma.session.findFirst({ where: { id: sessionId, userId: session.user.id }, select: { id: true, token: true } });
  if (!target) return { ok: false, error: "That session has already ended." };
  try {
    await auth.api.revokeSession({ body: { token: target.token }, headers: await headers() });
  } catch (e) {
    return authErrorMessage(e);
  }
  await recordAudit({ actorType: "USER", actorId: session.user.id, action: "user.session_revoked", targetType: "session", targetId: target.id, ...(await meta()) });
  revalidatePath(PAGE);
  return { ok: true, data: undefined };
}

export async function revokeOtherSessionsAction(): Promise<SecurityResult<{ count: number }>> {
  const session = await requireUser();
  const count = await prisma.session.count({ where: { userId: session.user.id, id: { not: session.session.id } } });
  try {
    await auth.api.revokeOtherSessions({ headers: await headers() });
  } catch (e) {
    return authErrorMessage(e);
  }
  await recordAudit({ actorType: "USER", actorId: session.user.id, action: "user.other_sessions_revoked", targetType: "user", targetId: session.user.id, metadata: { count }, ...(await meta()) });
  revalidatePath(PAGE);
  return { ok: true, data: { count } };
}
