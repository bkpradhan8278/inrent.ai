import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { prisma } from "@inrent/db";
import type { RateLimitStore } from "@inrent/core";
import { sendTemplateEmail } from "./email";
import { ServiceError } from "./errors";
import { RedisRateLimitStore } from "./redis";

/**
 * Re-authentication ("confirm it's you") before sensitive actions: opening a server console,
 * resetting a root password, deleting a server, creating an API key that can manage servers and
 * turning two-factor authentication off.
 *
 * A session counts as recently authenticated for REAUTH_WINDOW_MS after a fresh password or
 * authenticator check: at sign-in (apps/web/lib/auth.ts) or in the re-authentication dialog
 * (apps/web/app/dashboard/settings/security/actions.ts). The time lives on the Session row.
 */
export const REAUTH_WINDOW_MS = 10 * 60_000;

/** Attempts (right or wrong) per user and window, so a stolen session cannot guess a password or code. */
export const REAUTH_ATTEMPTS_PER_WINDOW = 10;

/** Email fallback (accounts with neither a password nor 2FA): code length, lifetime and guesses per code. */
export const REAUTH_EMAIL_CODE_LENGTH = 6;
export const REAUTH_EMAIL_CODE_TTL_MS = 10 * 60_000;
export const REAUTH_EMAIL_CODE_MAX_GUESSES = 5;

export class ReauthRequiredError extends ServiceError {
  constructor(message = "Confirm it's you to continue.") {
    super("reauth_required", message, 403);
  }
}

export function isReauthFresh(at: Date | null | undefined, now: Date = new Date()): boolean {
  if (!at) return false;
  const age = now.getTime() - at.getTime();
  // A timestamp from the future (clock skew between app servers) is not trusted beyond a minute.
  return age < REAUTH_WINDOW_MS && age > -60_000;
}

/** Whether this session had a fresh password or authenticator check within the window. */
export async function sessionHasRecentAuth(sessionId: string, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.session.findUnique({ where: { id: sessionId }, select: { reauthenticatedAt: true, expiresAt: true } });
  if (!row || row.expiresAt <= now) return false;
  return isReauthFresh(row.reauthenticatedAt, now);
}

export async function requireRecentAuth(sessionId: string): Promise<void> {
  if (!(await sessionHasRecentAuth(sessionId))) throw new ReauthRequiredError();
}

export async function markSessionReauthenticated(sessionId: string, at: Date = new Date()): Promise<void> {
  await prisma.session.updateMany({ where: { id: sessionId }, data: { reauthenticatedAt: at } });
}

export type ReauthAttempt = "allowed" | "limited" | "unavailable";

/**
 * Counts one re-authentication attempt for the user: "allowed", "limited" once the budget is spent,
 * or "unavailable" when the limit store (Redis) can't be reached. Only "allowed" may go on: it fails
 * closed, so without Redis nobody can guess, and the dialog asks to try again shortly.
 */
export async function consumeReauthAttempt(userId: string, store?: RateLimitStore, now: number = Date.now()): Promise<ReauthAttempt> {
  try {
    const r = await (store ?? new RedisRateLimitStore()).hit(`inrent:reauth:${userId}`, REAUTH_ATTEMPTS_PER_WINDOW, REAUTH_WINDOW_MS, 1, now);
    return r.allowed ? "allowed" : "limited";
  } catch (err) {
    console.error(`Re-authentication limit unavailable: ${(err as Error).message}`);
    return "unavailable";
  }
}

/**
 * Which ways a user can confirm it's them. Password and authenticator first; an emailed code only
 * for accounts that have neither (OAuth, magic-link and email-code accounts). Phone-only accounts
 * without 2FA have no mailbox: they sign in again (a fresh sign-in counts, see signInCountsAsReauth).
 */
export type ReauthMethod = "password" | "totp" | "email";

export function reauthMethodsFor(user: { hasPassword: boolean; twoFactorEnabled: boolean; hasMailbox: boolean }): ReauthMethod[] {
  const methods: ReauthMethod[] = [];
  if (user.hasPassword) methods.push("password");
  if (user.twoFactorEnabled) methods.push("totp");
  if (!methods.length && user.hasMailbox) methods.push("email");
  return methods;
}

/**
 * Whether a completed sign-in is itself a fresh check. Password sign-ins and the second step of a
 * 2FA sign-in are. For accounts with neither a password nor 2FA, the sign-in was the strongest check
 * they have, so it counts too. A magic link or email code alone does not count for a password account.
 */
export function signInCountsAsReauth(input: { path: string; hasPassword: boolean; twoFactorEnabled: boolean }): boolean {
  if (input.path === "/sign-in/email" || input.path === "/two-factor/verify-totp" || input.path === "/two-factor/verify-backup-code") return true;
  return !input.hasPassword && !input.twoFactorEnabled;
}

// ── Email code fallback ──────────────────────────────────────────────────────

const emailCodeIdentifier = (sessionId: string) => `reauth-email-${sessionId}`;
const hashCode = (code: string) => createHash("sha256").update(`inrent-reauth:${code}`).digest("hex");

export function generateReauthCode(): string {
  return String(randomInt(0, 10 ** REAUTH_EMAIL_CODE_LENGTH)).padStart(REAUTH_EMAIL_CODE_LENGTH, "0");
}

/** Emails a one-time code bound to this session. A new code replaces the previous one. */
export async function sendReauthEmailCode(input: { sessionId: string; email: string; name?: string | null }, code: string = generateReauthCode()): Promise<void> {
  const identifier = emailCodeIdentifier(input.sessionId);
  const expiresAt = new Date(Date.now() + REAUTH_EMAIL_CODE_TTL_MS);
  await prisma.$transaction([
    prisma.verification.deleteMany({ where: { identifier } }),
    prisma.verification.create({ data: { id: randomUUID(), identifier, value: JSON.stringify({ hash: hashCode(code), guesses: 0 }), expiresAt } }),
  ]);
  const minutes = REAUTH_EMAIL_CODE_TTL_MS / 60_000;
  await sendTemplateEmail(input.email, {
    subject: "Your INRENT confirmation code",
    title: "Confirm it's you",
    preheader: `Your code is ${code}. It expires in ${minutes} minutes.`,
    intro: `Use this code to confirm a sensitive action in your INRENT account, such as opening a server console. It expires in ${minutes} minutes.`,
    code: { value: code, label: "One-time code" },
    body: ["Never share this code with anyone. INRENT will never ask you for it."],
    note: "If you didn't just try to do something in INRENT, someone else may be signed in to your account: open Settings, then Security, and sign out of your other sessions.",
  });
}

/** Checks the emailed code. A right code is used up; after too many wrong guesses the code stops working. */
export async function verifyReauthEmailCode(sessionId: string, code: string, now: Date = new Date()): Promise<boolean> {
  const identifier = emailCodeIdentifier(sessionId);
  const row = await prisma.verification.findFirst({ where: { identifier }, orderBy: { createdAt: "desc" } });
  if (!row) return false;
  if (row.expiresAt <= now) {
    await prisma.verification.deleteMany({ where: { identifier } });
    return false;
  }
  let stored: { hash: string; guesses: number };
  try {
    stored = JSON.parse(row.value) as { hash: string; guesses: number };
  } catch {
    return false;
  }
  const given = Buffer.from(hashCode(code.trim()));
  const expected = Buffer.from(stored.hash);
  const ok = given.length === expected.length && timingSafeEqual(given, expected);
  if (ok) {
    await prisma.verification.deleteMany({ where: { identifier } });
    return true;
  }
  const guesses = stored.guesses + 1;
  if (guesses >= REAUTH_EMAIL_CODE_MAX_GUESSES) await prisma.verification.deleteMany({ where: { identifier } });
  else await prisma.verification.updateMany({ where: { id: row.id }, data: { value: JSON.stringify({ hash: stored.hash, guesses }) } });
  return false;
}
