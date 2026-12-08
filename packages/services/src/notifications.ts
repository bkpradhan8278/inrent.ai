import { createHash } from "node:crypto";
import { Prisma, prisma, type MemberRole } from "@inrent/db";
import { dashboardUrl } from "./dashboardUrl";
import { isPlaceholderEmail } from "./email";
import { enqueueEmail } from "./queue";

/**
 * Who gets the email copy of a notification:
 * - "admins": workspace owners and admins (servers, security, account changes)
 * - "billing": owners, admins and billing members (money: payments, credits, low balance)
 * - "user": only NotifyInput.userId (e.g. a sign-in alert)
 */
export type NotifyAudience = "admins" | "billing" | "user";

export interface NotifyEmail {
  audience: NotifyAudience;
  /** Defaults to the notification title. */
  subject?: string;
  /** Extra paragraphs under the notification body. */
  lines?: string[];
  /** Button text; the button opens `actionLink`, or the notification's link when that is unset. */
  actionLabel?: string;
  /** Where the email button goes when it differs from the in-app link (e.g. "/dashboard/support"). */
  actionLink?: string;
  /** Small print at the end of the email. */
  note?: string;
}

export interface NotifyInput {
  organizationId: string;
  userId?: string | null;
  type: string;
  title: string;
  body: string;
  link?: string;
  /** Prevents duplicate notifications for the same underlying event. */
  dedupeKey?: string;
  /** Also email it. Sent once per new notification: a deduplicated repeat sends nothing. */
  email?: NotifyEmail;
}

const AUDIENCE_ROLES: Record<Exclude<NotifyAudience, "user">, MemberRole[]> = {
  admins: ["OWNER", "ADMIN"],
  billing: ["OWNER", "ADMIN", "BILLING"],
};

export async function notify(input: NotifyInput): Promise<boolean> {
  try {
    await prisma.notification.create({
      data: {
        organizationId: input.organizationId,
        userId: input.userId ?? null,
        type: input.type,
        title: input.title.slice(0, 120),
        body: input.body.slice(0, 500),
        link: input.link,
        dedupeKey: input.dedupeKey,
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return false;
    throw e;
  }
  if (input.email) {
    // Best effort: an email problem must never fail the action that produced the notification.
    await emailNotification(input, input.email).catch((err) => console.error(`Could not email notification "${input.type}": ${err instanceof Error ? err.message : String(err)}`));
  }
  return true;
}

/** "/dashboard/billing" or "/billing" → absolute console URL. */
function linkUrl(link: string | undefined): string {
  const path = (link ?? "/").replace(/^\/dashboard(?=\/|$)/, "") || "/";
  return dashboardUrl((path.startsWith("/") ? path : `/${path}`) as `/${string}`);
}

/**
 * The email button's absolute URL. Workspace emails carry `?org=<id>` so the console opens the
 * workspace the email is about (apps/web/proxy.ts switches to it), not the reader's personal one.
 */
export function notificationActionUrl(input: Pick<NotifyInput, "organizationId" | "link">, email: Pick<NotifyEmail, "audience" | "actionLink">): string {
  const base = linkUrl(email.actionLink ?? input.link);
  if (email.audience === "user") return base;
  return `${base}${base.includes("?") ? "&" : "?"}org=${encodeURIComponent(input.organizationId)}`;
}

async function recipients(organizationId: string, audience: NotifyAudience, userId?: string | null) {
  if (audience === "user") {
    if (!userId) return [];
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, name: true, emailVerified: true } });
    return u?.emailVerified ? [u] : [];
  }
  const members = await prisma.membership.findMany({
    where: { organizationId, role: { in: AUDIENCE_ROLES[audience] }, user: { emailVerified: true } },
    select: { user: { select: { id: true, email: true, name: true } } },
    take: 50,
  });
  return members.map((m) => m.user);
}

/** Whether a billing email reaches anybody in the workspace, and its billing members' phone numbers. */
export async function billingContacts(organizationId: string): Promise<{ emailable: boolean; phones: string[] }> {
  const members = await prisma.membership.findMany({
    where: { organizationId, role: { in: AUDIENCE_ROLES.billing } },
    select: { user: { select: { email: true, emailVerified: true, phoneNumber: true } } },
    take: 50,
  });
  return {
    emailable: members.some((m) => m.user.emailVerified && !isPlaceholderEmail(m.user.email)),
    phones: members.flatMap((m) => (m.user.phoneNumber ? [m.user.phoneNumber] : [])),
  };
}

async function emailNotification(input: NotifyInput, email: NotifyEmail) {
  const [org, people] = await Promise.all([
    prisma.organization.findUnique({ where: { id: input.organizationId }, select: { name: true } }),
    recipients(input.organizationId, email.audience, input.userId),
  ]);
  const key = createHash("sha256").update(input.dedupeKey ?? `${input.type}-${Date.now()}-${Math.random()}`).digest("hex").slice(0, 24);
  const workspace = org?.name ? `Workspace: ${org.name}` : undefined;
  for (const person of people) {
    await enqueueEmail(
      person.email,
      "notification",
      {
        name: person.name?.split(" ")[0] ?? "",
        subject: email.subject ?? input.title,
        title: input.title,
        intro: input.body,
        body: [...(email.lines ?? []), ...(email.audience === "user" ? [] : workspace ? [workspace] : [])].join("\n") || undefined,
        actionLabel: email.actionLabel ?? "Open INRENT",
        actionUrl: notificationActionUrl(input, email),
        note: email.note ?? "You get this email because you are a member of this INRENT workspace.",
      },
      // BullMQ only accepts a custom id with a colon when it has exactly three parts ("a:b:c").
      { jobId: `email:notify:${key}-${person.id}` },
    );
  }
}

export async function listNotifications(userId: string, organizationId: string, limit = 20) {
  return prisma.notification.findMany({
    where: { organizationId, OR: [{ userId: null }, { userId }] },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

export async function markNotificationsRead(userId: string, organizationId: string) {
  await prisma.notification.updateMany({
    where: { organizationId, readAt: null, OR: [{ userId: null }, { userId }] },
    data: { readAt: new Date() },
  });
}
