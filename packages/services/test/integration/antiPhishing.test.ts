import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@inrent/db";
import { deleteUserAccount } from "../../src/account";
import { antiPhishingCodeFor, revealAntiPhishingCode, setAntiPhishingCode } from "../../src/antiPhishing";
import * as email from "../../src/email";
import { ValidationError } from "../../src/errors";
import { closeQueues, emailFromJob, getQueue, QUEUES, type EmailJob } from "../../src/queue";
import { markSessionReauthenticated, ReauthRequiredError } from "../../src/reauth";
import { closeRedis } from "../../src/redis";
import { createUser, resetDatabase } from "../../src/testing";

beforeEach(async () => {
  await resetDatabase();
  await getQueue(QUEUES.email).obliterate({ force: true });
});
afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await prisma.$disconnect();
});

async function createSession(userId: string, reauthenticated = true) {
  const s = await prisma.session.create({ data: { id: randomUUID(), token: randomUUID(), userId, expiresAt: new Date(Date.now() + 86_400_000) } });
  if (reauthenticated) await markSessionReauthenticated(s.id);
  return s;
}

const storedCode = async (userId: string) => (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { antiPhishingCode: true } })).antiPhishingCode;

async function queuedEmails(to: string): Promise<EmailJob[]> {
  const jobs = await getQueue(QUEUES.email).getJobs(["waiting", "delayed", "prioritized"]);
  return jobs.map((j) => j.data as EmailJob).filter((d) => d.to === to);
}

describe("setting the code", () => {
  it("needs a recent re-authentication, then saves, audits and emails", async () => {
    const user = await createUser({ email: "asha@example.com", name: "Asha Rao" });
    const stale = await createSession(user.id, false);
    await expect(setAntiPhishingCode({ userId: user.id, sessionId: stale.id, code: "BMNS9633" })).rejects.toBeInstanceOf(ReauthRequiredError);
    expect(await storedCode(user.id)).toBeNull();
    expect(await queuedEmails(user.email)).toHaveLength(0);

    const fresh = await createSession(user.id);
    expect(await setAntiPhishingCode({ userId: user.id, sessionId: fresh.id, code: " BMNS9633 ", ipHash: "h", userAgent: "ua" })).toBe("set");
    expect(await storedCode(user.id)).toBe("BMNS9633");

    const audit = await prisma.auditLog.findMany({ where: { actorId: user.id } });
    expect(audit.map((a) => a.action)).toEqual(["user.anti_phishing_code_set"]);
    // The audit log never holds the code.
    expect(JSON.stringify(audit)).not.toContain("BMNS9633");

    const [notice] = await queuedEmails(user.email);
    expect(notice?.data.subject).toBe("Your INRENT anti-phishing code is set");
    // The job does not carry the code: the worker looks it up when it renders, so the box shows the saved code.
    expect(JSON.stringify(notice)).not.toContain("BMNS9633");
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    await email.sendTemplateEmail(notice!.to, emailFromJob(notice!));
    expect(send.mock.calls[0]![0].html).toContain(">BMNS9633</span>");
    send.mockRestore();
  });

  it("does not accept another user's session", async () => {
    const asha = await createUser();
    const ravi = await createUser();
    const raviSession = await createSession(ravi.id);
    await expect(setAntiPhishingCode({ userId: asha.id, sessionId: raviSession.id, code: "BMNS9633" })).rejects.toBeInstanceOf(ReauthRequiredError);
    await expect(revealAntiPhishingCode(asha.id, raviSession.id)).rejects.toBeInstanceOf(ReauthRequiredError);
  });

  it("refuses a malformed code before asking to confirm", async () => {
    const user = await createUser();
    const stale = await createSession(user.id, false);
    for (const code of ["abc", "has space", "<b>bold</b>", "x".repeat(21)]) {
      await expect(setAntiPhishingCode({ userId: user.id, sessionId: stale.id, code })).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("needs a verified email address", async () => {
    const user = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { emailVerified: false } });
    const s = await createSession(user.id);
    await expect(setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: "BMNS9633" })).rejects.toThrow(/Verify your email/);
  });

  it("changes and removes, each audited and emailed; the same code again is a no-op", async () => {
    const user = await createUser({ email: "ravi@example.com" });
    const s = await createSession(user.id);
    await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: "First1" });
    expect(await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: "First1" })).toBe("unchanged");
    expect(await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: "Second2" })).toBe("changed");
    expect(await storedCode(user.id)).toBe("Second2");
    expect(await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: null })).toBe("removed");
    expect(await storedCode(user.id)).toBeNull();
    expect(await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: null })).toBe("unchanged");

    const actions = (await prisma.auditLog.findMany({ where: { actorId: user.id }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["user.anti_phishing_code_set", "user.anti_phishing_code_changed", "user.anti_phishing_code_removed"]);
    expect((await queuedEmails(user.email)).map((j) => j.data.subject).sort()).toEqual([
      "Your INRENT anti-phishing code is set",
      "Your INRENT anti-phishing code was changed",
      "Your INRENT anti-phishing code was removed",
    ]);
  });

  it("reveals the code only after a recent re-authentication", async () => {
    const user = await createUser();
    const s = await createSession(user.id);
    await setAntiPhishingCode({ userId: user.id, sessionId: s.id, code: "BMNS9633" });
    expect(await revealAntiPhishingCode(user.id, s.id)).toBe("BMNS9633");
    const stale = await createSession(user.id, false);
    await expect(revealAntiPhishingCode(user.id, stale.id)).rejects.toBeInstanceOf(ReauthRequiredError);
  });

  it("is erased when the account is deleted", async () => {
    const user = await createUser({ email: "gone@example.com" });
    await prisma.user.update({ where: { id: user.id }, data: { antiPhishingCode: "BMNS9633" } });
    await deleteUserAccount(user.id, { email: "gone@example.com" });
    expect(await storedCode(user.id)).toBeNull();
  });
});

describe("lookup against the database", () => {
  it("matches the address case-insensitively, but exactly", async () => {
    const user = await createUser({ email: "axb@example.com" });
    await prisma.user.update({ where: { id: user.id }, data: { antiPhishingCode: "BMNS9633" } });
    expect(await antiPhishingCodeFor("AXB@Example.com")).toBe("BMNS9633");
    // "_" and "%" are not wildcards: another address never gets this user's code.
    expect(await antiPhishingCodeFor("a_b@example.com")).toBeNull();
    expect(await antiPhishingCodeFor("a%@example.com")).toBeNull();

    const mixed = await createUser({ email: "Mixed.Case@Example.com" });
    await prisma.user.update({ where: { id: mixed.id }, data: { antiPhishingCode: "Mixed42" } });
    expect(await antiPhishingCodeFor("mixed.case@example.com")).toBe("Mixed42");
  });

  it("puts the code in direct sends to that address and not to others", async () => {
    const user = await createUser({ email: "asha@example.com" });
    await prisma.user.update({ where: { id: user.id }, data: { antiPhishingCode: "BMNS9633" } });
    const send = vi.spyOn(email.getEmailProvider(), "send").mockResolvedValue(undefined);
    await email.sendTemplateEmail("Asha@example.com", { subject: "Your INRENT sign-in link", title: "Sign in", intro: "Use the button." });
    await email.sendTemplateEmail("someone.new@example.com", { subject: "You're invited", title: "Join", intro: "Asha invited you." });
    expect(send.mock.calls[0]![0].html).toContain(">BMNS9633</span>");
    expect(send.mock.calls[1]![0].html).not.toContain("BMNS9633");
    expect(send.mock.calls[1]![0].html).not.toContain("Anti-phishing code");
    send.mockRestore();
  });
});
