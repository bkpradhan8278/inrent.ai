import { cookies } from "next/headers";
import { formatMoney, platformRoleCan } from "@inrent/core";
import { listNotifications } from "@inrent/services";
import { isPlaceholderEmail } from "@inrent/services/email";
import { DASH_NAV, NAV_COOKIE } from "@/components/dashboard/nav";
import { DashboardShell } from "@/components/dashboard/shell";
import { getPlatformRole, getWorkspace } from "@/lib/session";
import { ReauthProvider } from "@/components/security/reauth";

export const metadata = { title: { default: "Dashboard", template: "%s · INRENT Dashboard" }, robots: { index: false } };

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const ws = await getWorkspace();
  const [role, notifications, c] = await Promise.all([getPlatformRole(ws.user.id), listNotifications(ws.user.id, ws.org.id, 15), cookies()]);
  // Only known section ids survive, so a tampered cookie can't inject anything.
  const navIds = new Set(DASH_NAV.map((g) => g.id));
  const collapsedNav = (c.get(NAV_COOKIE)?.value ?? "")
    .replaceAll("%2C", ",")
    .split(",")
    .filter((id) => navIds.has(id));
  return (
    <DashboardShell
      data={{
        // Phone-only accounts show their number rather than the placeholder address.
        user: { name: ws.user.name, email: isPlaceholderEmail(ws.user.email) ? (ws.user.phoneNumber ?? "") : ws.user.email, image: ws.user.image ?? null },
        isAdmin: platformRoleCan(role, "admin:access"),
        orgs: ws.memberships.map((m) => ({ id: m.organizationId, name: m.organization.name, type: m.organization.type, role: m.role })),
        activeOrgId: ws.org.id,
        projects: ws.projects.map((p) => ({ id: p.id, name: p.name })),
        activeProjectId: ws.project.id,
        environment: c.get("inrent_env")?.value ?? "all",
        balanceDisplay: formatMoney(ws.org.creditBalance?.balanceNano ?? 0n),
        isDemo: ws.org.isDemo,
        collapsedNav,
        notifications: notifications.map((n) => ({ id: n.id, title: n.title, body: n.body, link: n.link, createdAt: n.createdAt.toISOString(), read: Boolean(n.readAt) })),
      }}
    >
      <ReauthProvider>{children}</ReauthProvider>
    </DashboardShell>
  );
}
