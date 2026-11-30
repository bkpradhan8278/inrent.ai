import { prisma } from "@inrent/db";
import { dashboardUrl, passwordResetUrl } from "./dashboardUrl";
import { formatDateTimeUtc } from "./emailTemplates";
import { enqueueEmail } from "./queue";

/** Sign-ups get the welcome email instead of a sign-in alert for their first session. */
const NEW_ACCOUNT_GRACE_MS = 10 * 60_000;

/** "Chrome on Windows" from a user agent; good enough for a security notice. */
export function describeDevice(userAgent: string | null | undefined): string {
  const ua = userAgent ?? "";
  if (!ua) return "an unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl|python|node|axios|okhttp/i.test(ua) ? "a script or API client" : "a browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  return os ? `${browser} on ${os}` : browser;
}

/**
 * Emails the account owner after every new sign-in (new session), except the account's first one.
 * "First" comes from the audit log (user.signed_in rows are never pruned, while sign-out and expiry
 * delete Session rows): apps/web/lib/auth.ts records the audit row before calling this.
 * Best effort: never throws, so sign-in cannot fail because of email.
 */
export async function sendSignInAlert(session: { id: string; userId: string; ipAddress?: string | null; userAgent?: string | null; createdAt?: Date }): Promise<void> {
  try {
    const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { email: true, name: true, emailVerified: true, createdAt: true } });
    if (!user?.emailVerified) return;
    const at = session.createdAt ?? new Date();
    if (at.getTime() - user.createdAt.getTime() < NEW_ACCOUNT_GRACE_MS) return;
    // The first sign-in ever (e.g. when a new user opens the verification link hours later) gets the
    // welcome email, not a security alert.
    const earlier = await prisma.auditLog.count({ where: { actorId: session.userId, action: "user.signed_in", targetId: { not: session.id } } });
    if (earlier === 0) return;
    await enqueueEmail(
      user.email,
      "notification",
      {
        name: user.name?.split(" ")[0] ?? "",
        subject: "New sign-in to your INRENT account",
        title: "New sign-in to your account",
        intro: `Your INRENT account was just signed in to from ${describeDevice(session.userAgent)}.`,
        body: [`Time: ${formatDateTimeUtc(at.toISOString())}`, ...(session.ipAddress ? [`IP address: ${session.ipAddress}`] : []), "If this was you, there is nothing to do."].join("\n"),
        actionLabel: "Reset your password",
        actionUrl: passwordResetUrl(),
        note: "If you don't recognise this sign-in, reset your password from the sign-in page right away. Resetting it signs you out everywhere. Then check your API keys and team members in the dashboard; the audit log in Settings lists recent account activity.",
      },
      // BullMQ rejects a custom id with a colon unless it has exactly three parts ("a:b:c").
      { jobId: `email:signin:${session.id}` },
    );
  } catch (err) {
    console.error(`Could not queue the sign-in alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Emails the account owner after their password was changed or reset. Never throws. */
export async function sendPasswordChangedEmail(user: { id: string; email: string; name?: string | null }): Promise<void> {
  try {
    await enqueueEmail(user.email, "notification", {
      name: user.name?.split(" ")[0] ?? "",
      subject: "Your INRENT password was changed",
      title: "Your password was changed",
      intro: `The password for your INRENT account was changed on ${formatDateTimeUtc(new Date().toISOString())}.`,
      body: "If you made this change, there is nothing to do.",
      actionLabel: "Reset your password",
      actionUrl: passwordResetUrl(),
      note: "If you didn't change it, reset your password now from the sign-in page and contact support.",
    });
  } catch (err) {
    console.error(`Could not queue the password-changed email: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Emails the account owner when two-factor authentication is turned on or off, or the backup codes
 * are replaced, so a change made from a stolen session does not go unnoticed. `platformUser` (a
 * platform role with admin console access) adds that the admin console is paused. Never throws.
 */
export async function sendTwoFactorChangedEmail(user: { email: string; name?: string | null }, change: "enabled" | "disabled" | "backup_codes", opts: { platformUser?: boolean } = {}): Promise<void> {
  const copy = {
    enabled: { subject: "Two-factor authentication is on for your INRENT account", title: "Two-factor authentication is on", intro: "From now on, signing in to INRENT also asks for a code from your authenticator app." },
    disabled: {
      subject: "Two-factor authentication was turned off",
      title: "Two-factor authentication is off",
      intro: `Signing in to INRENT no longer asks for a code from your authenticator app.${opts.platformUser ? " Admin console access needs it, so it is paused until you turn it back on." : ""}`,
    },
    backup_codes: { subject: "Your INRENT backup codes were replaced", title: "New backup codes", intro: "A new set of two-factor backup codes was created for your INRENT account. The old codes no longer work." },
  }[change];
  try {
    await enqueueEmail(user.email, "notification", {
      name: user.name?.split(" ")[0] ?? "",
      subject: copy.subject,
      title: copy.title,
      intro: `${copy.intro} Changed on ${formatDateTimeUtc(new Date().toISOString())}.`,
      body: "If you made this change, there is nothing to do.",
      actionLabel: "Review security settings",
      actionUrl: dashboardUrl("/settings/security"),
      note: "If you didn't make this change, reset your password from the sign-in page now (that signs you out everywhere), then turn two-factor authentication back on.",
    });
  } catch (err) {
    console.error(`Could not queue the two-factor email: ${err instanceof Error ? err.message : String(err)}`);
  }
}
