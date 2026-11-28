import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import * as email from "../../src/email";
import { closeQueues } from "../../src/queue";
import { closeRedis } from "../../src/redis";
import {
  markSessionReauthenticated,
  REAUTH_EMAIL_CODE_MAX_GUESSES,
  REAUTH_WINDOW_MS,
  ReauthRequiredError,
  requireRecentAuth,
  sendReauthEmailCode,
  sessionHasRecentAuth,
  verifyReauthEmailCode,
} from "../../src/reauth";
import { createUser, resetDatabase } from "../../src/testing";

beforeEach(resetDatabase);
afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await prisma.$disconnect();
});

async function createSession(userId: string, overrides: Partial<{ expiresAt: Date; reauthenticatedAt: Date | null }> = {}) {
  return prisma.session.create({
    data: { id: randomUUID(), token: randomUUID(), userId, expiresAt: overrides.expiresAt ?? new Date(Date.now() + 86_400_000), reauthenticatedAt: overrides.reauthenticatedAt ?? null },
  });
}

describe("recent authentication on a session", () => {
  it("is missing until the session is marked, then lasts 10 minutes", async () => {
    const user = await createUser();
    const session = await createSession(user.id);
    expect(await sessionHasRecentAuth(session.id)).toBe(false);
    await expect(requireRecentAuth(session.id)).rejects.toBeInstanceOf(ReauthRequiredError);

    await markSessionReauthenticated(session.id);
    expect(await sessionHasRecentAuth(session.id)).toBe(true);
    await expect(requireRecentAuth(session.id)).resolves.toBeUndefined();
    expect(await sessionHasRecentAuth(session.id, new Date(Date.now() + REAUTH_WINDOW_MS + 1000))).toBe(false);
  });

  it("belongs to one session only", async () => {
    const user = await createUser();
    const a = await createSession(user.id);
    const b = await createSession(user.id);
    await markSessionReauthenticated(a.id);
    expect(await sessionHasRecentAuth(a.id)).toBe(true);
    expect(await sessionHasRecentAuth(b.id)).toBe(false);
  });

  it("does not survive the session ending", async () => {
    const user = await createUser();
    const expired = await createSession(user.id, { expiresAt: new Date(Date.now() - 1000), reauthenticatedAt: new Date() });
    expect(await sessionHasRecentAuth(expired.id)).toBe(false);
    const live = await createSession(user.id, { reauthenticatedAt: new Date() });
    await prisma.session.delete({ where: { id: live.id } });
    expect(await sessionHasRecentAuth(live.id)).toBe(false);
    await expect(markSessionReauthenticated(live.id)).resolves.toBeUndefined();
  });
});

describe("emailed confirmation codes", () => {
  it("emails a code that works once, for that session only", async () => {
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    const user = await createUser({ email: "reauth@test.local" });
    const session = await createSession(user.id);
    const other = await createSession(user.id);
    await sendReauthEmailCode({ sessionId: session.id, email: user.email, name: user.name }, "123456");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "reauth@test.local", subject: "Your INRENT confirmation code", text: expect.stringContaining("123456") }));
    // Only a hash is stored.
    const rows = await prisma.verification.findMany({ where: { identifier: `reauth-email-${session.id}` } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).not.toContain("123456");

    expect(await verifyReauthEmailCode(other.id, "123456")).toBe(false);
    expect(await verifyReauthEmailCode(session.id, "123456")).toBe(true);
    expect(await verifyReauthEmailCode(session.id, "123456")).toBe(false);
    send.mockRestore();
  });

  it("stops working after too many wrong guesses", async () => {
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    const user = await createUser();
    const session = await createSession(user.id);
    await sendReauthEmailCode({ sessionId: session.id, email: user.email }, "654321");
    for (let i = 0; i < REAUTH_EMAIL_CODE_MAX_GUESSES; i++) expect(await verifyReauthEmailCode(session.id, "000000")).toBe(false);
    expect(await verifyReauthEmailCode(session.id, "654321")).toBe(false);
    send.mockRestore();
  });

  it("replaces the previous code and expires", async () => {
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    const user = await createUser();
    const session = await createSession(user.id);
    await sendReauthEmailCode({ sessionId: session.id, email: user.email }, "111111");
    await sendReauthEmailCode({ sessionId: session.id, email: user.email }, "222222");
    expect(await verifyReauthEmailCode(session.id, "111111")).toBe(false);
    expect(await verifyReauthEmailCode(session.id, "222222", new Date(Date.now() + 11 * 60_000))).toBe(false);
    send.mockRestore();
  });
});
