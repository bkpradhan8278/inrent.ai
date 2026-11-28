import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  add: vi.fn(),
  db: {
    notification: { create: vi.fn() },
    organization: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    membership: { findMany: vi.fn() },
  },
}));

vi.mock("bullmq", () => ({
  Queue: class {
    add(...args: unknown[]) {
      return h.add(...args);
    }
  },
  UnrecoverableError: class UnrecoverableError extends Error {},
}));
vi.mock("@inrent/db", async () => {
  const actual: { Prisma: unknown } = await vi.importActual("@inrent/db");
  return { prisma: h.db, Prisma: actual.Prisma };
});

import { Prisma } from "@inrent/db";
import { resetServerEnvCache } from "../../src/env";
import { notify } from "../../src/notifications";
import { emailFromJob } from "../../src/queue";
import { describeDevice, sendSignInAlert } from "../../src/securityEmails";

const ORG = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_ROOT_DOMAIN", "inrent.ai");
  vi.stubEnv("APP_URL", "https://inrent.ai");
  resetServerEnvCache();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.add.mockReset().mockResolvedValue(undefined);
  h.db.notification.create.mockReset().mockResolvedValue({});
  h.db.organization.findUnique.mockReset().mockResolvedValue({ name: "Acme" });
  h.db.membership.findMany.mockReset().mockResolvedValue([
    { user: { id: "u1", email: "owner@acme.test", name: "Asha Rao" } },
    { user: { id: "u2", email: "billing@acme.test", name: "Ravi" } },
  ]);
  h.db.user.findUnique.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const base = { organizationId: ORG, type: "credit.low", title: "Low credit balance", body: "Your balance is ₹42.00.", link: "/dashboard/billing", dedupeKey: "credit.low:org:2026-11-28" };

describe("notify with email", () => {
  it("emails every member of the audience once, with an absolute link", async () => {
    await expect(notify({ ...base, email: { audience: "billing", actionLabel: "Add credits" } })).resolves.toBe(true);
    expect(h.db.membership.findMany.mock.calls[0]![0].where.role).toEqual({ in: ["OWNER", "ADMIN", "BILLING"] });
    expect(h.add).toHaveBeenCalledTimes(2);
    const [name, job, opts] = h.add.mock.calls[0]!;
    expect(name).toBe("notification");
    expect(job.to).toBe("owner@acme.test");
    expect(job.data).toMatchObject({ name: "Asha", title: "Low credit balance", subject: "Low credit balance", actionLabel: "Add credits", actionUrl: "https://app.inrent.ai/billing" });
    expect(opts.jobId).toMatch(/^email:notify-[0-9a-f]{24}-u1$/);
    const rendered = emailFromJob(job);
    expect(rendered.intro).toBe("Hi Asha, your balance is ₹42.00.");
    expect(rendered.body).toEqual(["Workspace: Acme"]);
  });

  it("sends nothing for a deduplicated repeat", async () => {
    h.db.notification.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }));
    await expect(notify({ ...base, email: { audience: "billing" } })).resolves.toBe(false);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("does not email without an email option", async () => {
    await notify(base);
    expect(h.add).not.toHaveBeenCalled();
  });

  it("emails only the named user for the user audience", async () => {
    h.db.user.findUnique.mockResolvedValue({ id: "u9", email: "dev@acme.test", name: "Dev", emailVerified: true });
    await notify({ ...base, userId: "u9", email: { audience: "user" } });
    expect(h.db.membership.findMany).not.toHaveBeenCalled();
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(h.add.mock.calls[0]![1].to).toBe("dev@acme.test");
  });

  it("never fails the caller when the queue is down", async () => {
    h.add.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(notify({ ...base, email: { audience: "admins" } })).resolves.toBe(true);
  });
});

describe("sign-in alerts", () => {
  it("emails on a new session of an existing account", async () => {
    h.db.user.findUnique.mockResolvedValue({ email: "asha@acme.test", name: "Asha", emailVerified: true, createdAt: new Date("2026-01-01T00:00:00Z") });
    await sendSignInAlert({ id: "s1", userId: "u1", ipAddress: "203.0.113.7", userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0", createdAt: new Date("2026-11-28T10:00:00Z") });
    const [, job, opts] = h.add.mock.calls[0]!;
    expect(opts.jobId).toBe("email:signin-s1");
    expect(job.data.subject).toBe("New sign-in to your INRENT account");
    expect(job.data.intro).toContain("Chrome on Windows");
    expect(job.data.body).toContain("IP address: 203.0.113.7");
  });

  it("skips the first session right after sign-up and unverified accounts", async () => {
    h.db.user.findUnique.mockResolvedValue({ email: "new@acme.test", name: "N", emailVerified: true, createdAt: new Date("2026-11-28T09:58:00Z") });
    await sendSignInAlert({ id: "s2", userId: "u2", createdAt: new Date("2026-11-28T10:00:00Z") });
    h.db.user.findUnique.mockResolvedValue({ email: "x@acme.test", name: "X", emailVerified: false, createdAt: new Date("2026-01-01T00:00:00Z") });
    await sendSignInAlert({ id: "s3", userId: "u3" });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("describes common devices", () => {
    expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/605")).toBe("Safari on iOS");
    expect(describeDevice("curl/8.5.0")).toBe("a script or API client");
    expect(describeDevice(null)).toBe("an unknown device");
  });
});
