import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { platformRoleCan, roleCan, type AdminPermission, type OrgPermission } from "@inrent/core";
import { prisma } from "@inrent/db";
import { provisionPersonalWorkspace } from "@inrent/services";
import { auth } from "./auth";
import { hrefFor } from "@/lib/hosts";
import { ADMIN_TWO_FACTOR_REQUIRED_PATH, adminAccess } from "@/lib/security-policy";
import { ORG_COOKIE, PROJECT_COOKIE } from "./workspace-cookies";

export { ORG_COOKIE, PROJECT_COOKIE };

export const getSession = cache(async () => {
  try {
    return await auth.api.getSession({ headers: await headers() });
  } catch {
    return null;
  }
});

export async function requireUser() {
  const session = await getSession();
  if (!session) redirect(hrefFor("/sign-in"));
  return session;
}

async function loadWorkspace(userId: string, user: { name: string; email: string }, wantedOrg?: string, wantedProject?: string) {
  let memberships = await prisma.membership.findMany({
    where: { userId, organization: { deletedAt: null } },
    include: { organization: { include: { plan: true, creditBalance: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (!memberships.length) {
    await provisionPersonalWorkspace({ id: userId, name: user.name, email: user.email });
    memberships = await prisma.membership.findMany({
      where: { userId, organization: { deletedAt: null } },
      include: { organization: { include: { plan: true, creditBalance: true } } },
      orderBy: { createdAt: "asc" },
    });
  }
  const membership = memberships.find((m) => m.organizationId === wantedOrg) ?? memberships[0]!;
  const projects = await prisma.project.findMany({
    where: { organizationId: membership.organizationId, deletedAt: null },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
  const project = projects.find((p) => p.id === wantedProject) ?? projects[0]!;
  return {
    memberships,
    membership,
    org: membership.organization,
    role: membership.role,
    projects,
    project,
    can: (permission: OrgPermission) => roleCan(membership.role, permission),
  };
}

/**
 * The signed-in user's active organization and project. The selection cookie is only a
 * preference: it is always re-validated against the user's memberships.
 */
export const getWorkspace = cache(async () => {
  const session = await requireUser();
  const c = await cookies();
  const ws = await loadWorkspace(session.user.id, session.user, c.get(ORG_COOKIE)?.value, c.get(PROJECT_COOKIE)?.value);
  return { session, user: session.user, ...ws };
});

export type Workspace = Awaited<ReturnType<typeof getWorkspace>>;

export async function requireOrgPermission(permission: OrgPermission) {
  const ws = await getWorkspace();
  if (!ws.can(permission)) redirect(hrefFor(`/dashboard?denied=${encodeURIComponent(permission)}`));
  return ws;
}

/** Route-handler variant: returns null instead of redirecting. */
export async function getWorkspaceForRequest(req: Request) {
  const session = await auth.api.getSession({ headers: req.headers }).catch(() => null);
  if (!session) return null;
  const c = await cookies();
  const ws = await loadWorkspace(session.user.id, session.user, c.get(ORG_COOKIE)?.value, c.get(PROJECT_COOKIE)?.value);
  return { session, user: session.user, ...ws };
}

export async function getPlatformRole(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { platformRole: true } });
  return u?.platformRole ?? "USER";
}

/**
 * Every admin page, layout and server action starts here. Platform-role users need two-factor
 * authentication on: without it they are sent to Settings → Security (enrolment stays reachable,
 * so nobody is locked out). Role, 2FA and the session itself are read from the database, not the
 * session cookie cache, so a demotion, a 2FA change or a signed-out session takes effect at once.
 */
export async function requireAdmin(permission: AdminPermission = "admin:access") {
  const session = await requireUser();
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { platformRole: true, twoFactorEnabled: true, deletedAt: true, sessions: { where: { id: session.session.id, expiresAt: { gt: new Date() } }, select: { id: true } } },
  });
  const access = adminAccess({ role: user && !user.deletedAt ? user.platformRole : null, twoFactorEnabled: Boolean(user?.twoFactorEnabled), sessionActive: Boolean(user?.sessions.length), permission });
  if (access === "signed-out") redirect(hrefFor("/sign-in"));
  if (access === "not-admin") redirect(hrefFor("/dashboard"));
  if (access === "needs-2fa") redirect(hrefFor(ADMIN_TWO_FACTOR_REQUIRED_PATH));
  const role = user!.platformRole;
  return { session, user: session.user, role, can: (p: AdminPermission) => platformRoleCan(role, p) };
}
