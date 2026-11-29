import type { Metadata } from "next";
import { platformRoleCan } from "@inrent/core";
import { prisma } from "@inrent/db";
import { antiPhishingUnavailableReason, describeDevice } from "@inrent/services";
import { isPlaceholderEmail } from "@inrent/services/email";
import { PageHeader } from "@/components/dashboard/ui";
import { auth } from "@/lib/auth";
import { formatDateTime, formatIp, formatRelative } from "@/lib/format";
import { requireUser } from "@/lib/session";
import { SettingsTabs } from "../settings-tabs";
import { AdminTwoFactorNotice, AntiPhishingPanel, SessionsPanel, TwoFactorPanel } from "./security-panels";

export const metadata: Metadata = { title: "Security" };

const SESSIONS_SHOWN = 20;

/**
 * Settings → Security: two-factor authentication (authenticator app + backup codes), the
 * anti-phishing code shown in every email, and the account's active sessions. Platform-role users without 2FA are sent here from the admin console
 * (?required=admin), so this page must never itself require 2FA or a recent re-authentication.
 */
export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ required?: string | string[] }> }) {
  const [session, { required }] = await Promise.all([requireUser(), searchParams]);
  const now = new Date();
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: session.user.id },
    select: {
      email: true,
      emailVerified: true,
      phoneNumber: true,
      // Only whether a code is set: the code itself reaches the browser only through the reveal button.
      antiPhishingCode: true,
      platformRole: true,
      twoFactorEnabled: true,
      accounts: { where: { providerId: "credential", password: { not: null } }, select: { id: true } },
      sessions: { where: { expiresAt: { gt: now } }, orderBy: { createdAt: "desc" }, select: { id: true, ipAddress: true, userAgent: true, createdAt: true } },
    },
  });
  let backupCodesLeft: number | null = null;
  if (user.twoFactorEnabled) {
    const codes = await auth.api.viewBackupCodes({ body: { userId: session.user.id } }).catch(() => null);
    backupCodesLeft = codes?.backupCodes.length ?? null;
  }
  const isPlatformUser = platformRoleCan(user.platformRole, "admin:access");
  const account = isPlaceholderEmail(user.email) ? (user.phoneNumber ?? user.email) : user.email;

  return (
    <>
      <PageHeader title="Settings" description="Sign-in security for your user account. These settings follow you across every organization you belong to." />
      <SettingsTabs active="security" />
      <div className="grid gap-6">
        {isPlatformUser && !user.twoFactorEnabled ? <AdminTwoFactorNotice fromAdmin={required === "admin"} /> : null}
        <TwoFactorPanel enabled={user.twoFactorEnabled} hasPassword={user.accounts.length > 0} backupCodesLeft={backupCodesLeft} account={account} requiredForAdmin={isPlatformUser} />
        <AntiPhishingPanel hasCode={Boolean(user.antiPhishingCode)} unavailable={antiPhishingUnavailableReason(user)} />
        <SessionsPanel
          currentId={session.session.id}
          total={user.sessions.length}
          // The newest sessions and always this one; "Sign out other sessions" covers the rest.
          sessions={user.sessions.filter((s, i) => i < SESSIONS_SHOWN || s.id === session.session.id).map((s) => ({
            id: s.id,
            device: describeDevice(s.userAgent),
            ipAddress: s.ipAddress ? formatIp(s.ipAddress) : null,
            // Formatted here so the client hydrates the same text. (No "last active": Better Auth only
            // touches a session once a day, so it would look stale.)
            signedIn: formatDateTime(s.createdAt),
            signedInAgo: formatRelative(s.createdAt),
          }))}
        />
      </div>
    </>
  );
}
