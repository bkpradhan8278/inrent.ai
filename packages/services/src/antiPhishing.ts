import { prisma } from "@inrent/db";
import { ANTI_PHISHING_CODE_MAX_LENGTH, ANTI_PHISHING_CODE_MIN_LENGTH, isValidAntiPhishingCode } from "./antiPhishingCode";
import { recordAudit } from "./audit";
import { dashboardUrl } from "./dashboardUrl";
import { isPlaceholderEmail } from "./email";
import { formatDateTimeUtc } from "./emailTemplates";
import { ValidationError } from "./errors";
import { enqueueEmail } from "./queue";
import { isReauthFresh, ReauthRequiredError } from "./reauth";

export { ANTI_PHISHING_CODE_MAX_LENGTH, ANTI_PHISHING_CODE_MIN_LENGTH, antiPhishingCodeFor, isValidAntiPhishingCode } from "./antiPhishingCode";

/**
 * Setting, changing, removing and revealing a user's anti-phishing code (Settings → Security).
 *
 * The code protects only while nobody else knows it, so every one of these needs a recent
 * re-authentication ("confirm it's you", reauth.ts), even revealing it: someone at an unlocked
 * laptop must not be able to read it and then send convincing fakes. Changes are audit-logged
 * (never the code itself) and the account gets a notice email, which shows the new code at the top
 * like every other email.
 */

export type AntiPhishingChange = "set" | "changed" | "removed" | "unchanged";

/** Trims and checks a code typed by the user. Throws a ValidationError with the sentence to show. */
export function parseAntiPhishingCode(raw: string): string {
  const code = raw.trim();
  if (!isValidAntiPhishingCode(code)) {
    throw new ValidationError(`Use ${ANTI_PHISHING_CODE_MIN_LENGTH} to ${ANTI_PHISHING_CODE_MAX_LENGTH} letters and digits, with no spaces or symbols.`);
  }
  return code;
}

/** The session must belong to the user and have had a password or authenticator check in the last 10 minutes. */
async function requireRecentAuthFor(userId: string, sessionId: string): Promise<void> {
  const session = await prisma.session.findFirst({ where: { id: sessionId, userId }, select: { reauthenticatedAt: true, expiresAt: true } });
  if (!session || session.expiresAt <= new Date() || !isReauthFresh(session.reauthenticatedAt)) throw new ReauthRequiredError();
}

async function loadAccount(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, emailVerified: true, deletedAt: true, antiPhishingCode: true } });
  if (!user || user.deletedAt) throw new ValidationError("Account not found.");
  return user;
}

/** Whether the account can use a code at all: it needs a real, verified mailbox. The sentence to show when not. */
export function antiPhishingUnavailableReason(user: { email: string; emailVerified: boolean }): string | null {
  if (isPlaceholderEmail(user.email)) return "Your account has no email address, so INRENT doesn't send you emails to protect.";
  if (!user.emailVerified) return "Verify your email address first. The code only appears in emails to a verified address.";
  return null;
}

export interface SetAntiPhishingCodeInput {
  userId: string;
  /** The session making the change; it must have a recent re-authentication. */
  sessionId: string;
  /** The new code, or null to remove it. */
  code: string | null;
  ipHash?: string | null;
  userAgent?: string | null;
}

/**
 * Sets, changes or removes the user's code. Validates first (nobody is asked to confirm for input
 * that would be refused), then requires a recent re-authentication.
 */
export async function setAntiPhishingCode(input: SetAntiPhishingCodeInput): Promise<AntiPhishingChange> {
  const next = input.code === null ? null : parseAntiPhishingCode(input.code);
  const user = await loadAccount(input.userId);
  if (next !== null) {
    const unavailable = antiPhishingUnavailableReason(user);
    if (unavailable) throw new ValidationError(unavailable);
  }
  await requireRecentAuthFor(input.userId, input.sessionId);

  const previous = user.antiPhishingCode;
  if (previous === next) return "unchanged";
  const change: AntiPhishingChange = next === null ? "removed" : previous === null ? "set" : "changed";
  await prisma.user.update({ where: { id: input.userId }, data: { antiPhishingCode: next } });
  await recordAudit({
    actorType: "USER",
    actorId: input.userId,
    action: `user.anti_phishing_code_${change}`,
    targetType: "user",
    targetId: input.userId,
    ipHash: input.ipHash ?? null,
    userAgent: input.userAgent ?? null,
  });
  await sendAntiPhishingChangedEmail(user, change);
  return change;
}

/** The user's own code, for the reveal button in Settings → Security. Needs a recent re-authentication. */
export async function revealAntiPhishingCode(userId: string, sessionId: string): Promise<string | null> {
  const user = await loadAccount(userId);
  await requireRecentAuthFor(userId, sessionId);
  return user.antiPhishingCode;
}

/**
 * Notice to the account after a change. Queued, so the worker renders it after the change is saved:
 * the box at the top shows the new code (none after a removal). Never throws.
 */
export async function sendAntiPhishingChangedEmail(user: { email: string; name?: string | null }, change: Exclude<AntiPhishingChange, "unchanged">): Promise<void> {
  const when = formatDateTimeUtc(new Date().toISOString());
  const copy = {
    set: {
      subject: "Your INRENT anti-phishing code is set",
      title: "Anti-phishing code set",
      intro: `You set an anti-phishing code for your INRENT account on ${when}. It is shown at the top of this email, and every email we send you from now on shows it too.`,
    },
    changed: {
      subject: "Your INRENT anti-phishing code was changed",
      title: "Anti-phishing code changed",
      intro: `The anti-phishing code for your INRENT account was changed on ${when}. The new code is shown at the top of this email; emails we send you from now on show it, not the old one.`,
    },
    removed: {
      subject: "Your INRENT anti-phishing code was removed",
      title: "Anti-phishing code removed",
      intro: `The anti-phishing code for your INRENT account was removed on ${when}. Emails from INRENT no longer show one.`,
    },
  }[change];
  try {
    await enqueueEmail(user.email, "notification", {
      name: user.name?.split(" ")[0] ?? "",
      subject: copy.subject,
      title: copy.title,
      intro: copy.intro,
      body: "If you made this change, there is nothing to do.",
      actionLabel: "Review security settings",
      actionUrl: dashboardUrl("/settings/security"),
      note: "If you didn't make this change, someone may be signed in to your account. Reset your password from the sign-in page now (that signs you out everywhere), then set a new anti-phishing code.",
    });
  } catch (err) {
    console.error(`Could not queue the anti-phishing code email: ${err instanceof Error ? err.message : String(err)}`);
  }
}
