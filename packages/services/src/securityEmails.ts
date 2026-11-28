import { prisma } from "@inrent/db";
import { dashboardUrl } from "./dashboardUrl";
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
 * Emails the account owner after every new sign-in (new session), except right after sign-up.
 * Best effort: never throws, so sign-in cannot fail because of email.
 */
export async function sendSignInAlert(session: { id: string; userId: string; ipAddress?: string | null; userAgent?: string | null; createdAt?: Date }): Promise<void> {
  try {
    const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { email: true, name: true, emailVerified: true, createdAt: true } });
    if (!user?.emailVerified) return;
    const at = session.createdAt ?? new Date();
    if (at.getTime() - user.createdAt.getTime() < NEW_ACCOUNT_GRACE_MS) return;
    await enqueueEmail(
      user.email,
      "notification",
      {
        name: user.name?.split(" ")[0] ?? "",
        subject: "New sign-in to your INRENT account",
        title: "New sign-in to your account",
        intro: `Your INRENT account was just signed in to from ${describeDevice(session.userAgent)}.`,
        body: [`Time: ${formatDateTimeUtc(at.toISOString())}`, ...(session.ipAddress ? [`IP address: ${session.ipAddress}`] : []), "If this was you, there is nothing to do."].join("\n"),
        actionLabel: "Review account security",
        actionUrl: dashboardUrl("/settings"),
        note: "If you don't recognise this sign-in, change your password right away and sign out other sessions from Settings.",
      },
      { jobId: `email:signin-${session.id}` },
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
      actionLabel: "Open account settings",
      actionUrl: dashboardUrl("/settings"),
      note: "If you didn't change it, reset your password now from the sign-in page and contact support.",
    });
  } catch (err) {
    console.error(`Could not queue the password-changed email: ${err instanceof Error ? err.message : String(err)}`);
  }
}
