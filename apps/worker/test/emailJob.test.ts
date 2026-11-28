import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: { user: { findUnique: vi.fn() }, $queryRaw: vi.fn() },
}));

vi.mock("@inrent/db", async () => {
  const actual: { Prisma: unknown } = await vi.importActual("@inrent/db");
  return { prisma: h.db, Prisma: actual.Prisma };
});

import { getEmailProvider, resetEmailProviderForTests, type EmailMessage } from "@inrent/services/email";
import { antiPhishingModeForAttempt, handleEmailJob } from "../src/jobs/email";

const data = { to: "asha@example.com", template: "notification", data: { name: "Asha", subject: "Server ready", title: "Your server is ready", intro: "web-1 is running.", actionLabel: "Open", actionUrl: "https://app.inrent.ai/vps" } };
const attempt = (attemptsMade: number, attempts = 5) => ({ data, attemptsMade, opts: { attempts } });

let sent: EmailMessage[];
beforeEach(() => {
  sent = [];
  vi.spyOn(getEmailProvider(), "send").mockImplementation(async (m) => void sent.push(m));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.db.user.findUnique.mockReset().mockRejectedValue(new Error("connection refused"));
  h.db.$queryRaw.mockReset().mockRejectedValue(new Error("connection refused"));
});
afterEach(() => {
  vi.restoreAllMocks();
  resetEmailProviderForTests();
});

describe("email job anti-phishing retries", () => {
  it("requires the lookup on every attempt but the last", () => {
    expect([0, 1, 2, 3, 4].map((made) => antiPhishingModeForAttempt(attempt(made)))).toEqual(["required", "required", "required", "required", "best-effort"]);
    // A job without retries never fails closed.
    expect(antiPhishingModeForAttempt({ attemptsMade: 0, opts: {} })).toBe("best-effort");
  });

  it("fails an early attempt when the lookup fails, so BullMQ retries it", async () => {
    await expect(handleEmailJob(attempt(0))).rejects.toThrow(/Anti-phishing code lookup failed/);
    expect(sent).toHaveLength(0);
  });

  it("sends on the last attempt without the box rather than dropping the email", async () => {
    await handleEmailJob(attempt(4));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("Server ready");
    expect(sent[0]!.html).not.toContain("Anti-phishing code");
  });

  it("shows the box when the lookup works", async () => {
    h.db.user.findUnique.mockResolvedValue({ antiPhishingCode: "Worker7", emailVerified: true, deletedAt: null });
    await handleEmailJob(attempt(0));
    expect(sent[0]!.html).toContain(">Worker7</span>");
  });
});
