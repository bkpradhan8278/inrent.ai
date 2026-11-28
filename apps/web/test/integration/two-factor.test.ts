import { createHmac, randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { emailOTP, magicLink } from "better-auth/plugins";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@inrent/db";
import { markSessionReauthenticated } from "@inrent/services";
import { closeQueues } from "@inrent/services/queue";
import { closeRedis } from "@inrent/services/redis";
import { resetDatabase } from "@inrent/services/testing";
import { secondFactorGate, twoFactorPlugin } from "@/lib/two-factor";

/**
 * Two-factor sign-in end to end, through Better Auth's real HTTP handler and the test database: the
 * same plugin options and gate as lib/auth.ts, with in-memory email delivery.
 */

const BASE = "http://localhost:3000";
const outbox: { magic: string | null; otp: string | null } = { magic: null, otp: null };

const auth = betterAuth({
  baseURL: BASE,
  secret: "integration-test-secret-0123456789abcdef0123456789",
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  advanced: { database: { generateId: () => randomUUID() } },
  user: { additionalFields: { platformRole: { type: "string", input: false, defaultValue: "USER", required: false } } },
  emailAndPassword: { enabled: true, autoSignIn: true, minPasswordLength: 10 },
  rateLimit: { enabled: false },
  plugins: [
    magicLink({ sendMagicLink: async ({ url }) => void (outbox.magic = url) }),
    emailOTP({ storeOTP: "hashed", sendVerificationOTP: async ({ otp }) => void (outbox.otp = otp) }),
    twoFactorPlugin(),
    secondFactorGate(),
  ],
});

/** A browser: keeps cookies between requests. */
class Client {
  jar = new Map<string, string>();
  async request(path: string, init: { method?: string; body?: unknown } = {}) {
    const headers = new Headers({ Origin: BASE });
    if (this.jar.size) headers.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    const res = await auth.handler(new Request(`${BASE}/api/auth${path}`, { method: init.method ?? (init.body === undefined ? "GET" : "POST"), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), redirect: "manual" }));
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      if (/max-age=0/i.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, location: res.headers.get("location") };
  }
  /** Request headers carrying this browser's cookies, for calling auth.api directly. */
  headers(extra: Record<string, string> = {}) {
    const h = new Headers(extra);
    if (this.jar.size) h.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    return h;
  }
  hasSessionCookie() {
    return [...this.jar.keys()].some((k) => k.endsWith("session_token"));
  }
  async session() {
    const r = await this.request("/get-session");
    return r.json as { user: { id: string; email: string }; session: { id: string } } | null;
  }
}

function base32Decode(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238, as an authenticator app computes it. */
function totp(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, "0");
}

const PASSWORD = "correct-horse-battery";

/** Signs up with a password and turns 2FA on through the HTTP flow. Returns the authenticator key. */
async function userWithTwoFactor(email = `${randomUUID()}@test.local`) {
  const c = new Client();
  expect((await c.request("/sign-up/email", { body: { email, password: PASSWORD, name: "Test" } })).status).toBe(200);
  const enable = await c.request("/two-factor/enable", { body: { password: PASSWORD } });
  expect(enable.status).toBe(200);
  const uri = enable.json!.totpURI as string;
  const secret = new URL(uri).searchParams.get("secret")!;
  expect(uri).toContain("issuer=INRENT");
  expect(enable.json!.backupCodes).toHaveLength(10);
  // Not on until the first code from the app is right.
  expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(false);
  expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
  expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(true);
  return { email, secret, backupCodes: enable.json!.backupCodes as string[] };
}

beforeEach(async () => {
  await resetDatabase();
  outbox.magic = null;
  outbox.otp = null;
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await prisma.$disconnect();
});

describe("two-factor sign-in", () => {
  it("asks for the code after the password, then signs in", async () => {
    const { email, secret } = await userWithTwoFactor();
    const c = new Client();
    const first = await c.request("/sign-in/email", { body: { email, password: PASSWORD } });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ twoFactorRedirect: true });
    expect(c.hasSessionCookie()).toBe(false);
    expect(await c.session()).toBeNull();

    expect((await c.request("/two-factor/verify-totp", { body: { code: "000000" } })).status).toBe(401);
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
    expect((await c.session())?.user.email).toBe(email);
  });

  it("asks for the code after a magic link and continues where the link was going", async () => {
    const { email, secret } = await userWithTwoFactor();
    const c = new Client();
    expect((await c.request("/sign-in/magic-link", { body: { email, callbackURL: "/dashboard/vps" } })).status).toBe(200);
    const link = new URL(outbox.magic!);
    const opened = await c.request(`${link.pathname.replace(/^\/api\/auth/, "")}${link.search}`);
    expect(opened.status).toBe(302);
    expect(opened.location).toMatch(/^\/sign-in\/two-factor\?next=/);
    expect(decodeURIComponent(opened.location!.split("next=")[1]!)).toContain("/dashboard/vps");
    expect(await c.session()).toBeNull();
    // No session row survives the first step.
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);

    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
    expect((await c.session())?.user.email).toBe(email);
  });

  it("asks for the code after an email code", async () => {
    const { email, secret } = await userWithTwoFactor();
    const c = new Client();
    expect((await c.request("/email-otp/send-verification-otp", { body: { email, type: "sign-in" } })).status).toBe(200);
    const first = await c.request("/sign-in/email-otp", { body: { email, otp: outbox.otp } });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    expect(await c.session()).toBeNull();
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
    expect((await c.session())?.user.email).toBe(email);
  });

  it("accepts a backup code once", async () => {
    const { email, backupCodes } = await userWithTwoFactor();
    const a = new Client();
    await a.request("/sign-in/email", { body: { email, password: PASSWORD } });
    expect((await a.request("/two-factor/verify-backup-code", { body: { code: backupCodes[0] } })).status).toBe(200);
    expect((await a.session())?.user.email).toBe(email);

    const b = new Client();
    await b.request("/sign-in/email", { body: { email, password: PASSWORD } });
    expect((await b.request("/two-factor/verify-backup-code", { body: { code: backupCodes[0] } })).status).toBe(401);
    expect(await b.session()).toBeNull();
  });

  it("ends the pending sign-in after five wrong codes", async () => {
    const { email, secret } = await userWithTwoFactor();
    const c = new Client();
    await c.request("/sign-in/email", { body: { email, password: PASSWORD } });
    for (let i = 0; i < 5; i++) expect((await c.request("/two-factor/verify-totp", { body: { code: "000000" } })).status).toBe(401);
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBeGreaterThanOrEqual(400);
    expect(await c.session()).toBeNull();
  });

  it("does not ask accounts without 2FA", async () => {
    const email = `${randomUUID()}@test.local`;
    const c = new Client();
    await c.request("/sign-up/email", { body: { email, password: PASSWORD, name: "Plain" } });
    const d = new Client();
    const r = await d.request("/sign-in/email", { body: { email, password: PASSWORD } });
    expect(r.json).not.toHaveProperty("twoFactorRedirect");
    expect((await d.session())?.user.email).toBe(email);
  });

  it("needs the password to turn 2FA off", async () => {
    const { email, secret } = await userWithTwoFactor();
    const c = new Client();
    await c.request("/sign-in/email", { body: { email, password: PASSWORD } });
    await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } });
    expect((await c.request("/two-factor/disable", { body: { password: "wrong-password-123" } })).status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(true);
    expect((await c.request("/two-factor/disable", { body: { password: PASSWORD } })).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(false);
    // The session survives (it is rotated, not ended).
    expect((await c.session())?.user.email).toBe(email);
  });
});

describe("2FA changes are audited and emailed", () => {
  const audits = (userId: string, action: string) => prisma.auditLog.count({ where: { actorId: userId, action } });

  it("records turning 2FA on, new backup codes and turning it off, even straight through auth.api", async () => {
    const { email, secret } = await userWithTwoFactor();
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    // Enrolment (verify-totp with a session and 2FA still off) is recorded once.
    expect(await audits(user.id, "user.two_factor_enabled")).toBe(1);

    // A sign-in's second step is the same endpoint without a session: not an enrolment.
    const c = new Client();
    await c.request("/sign-in/email", { body: { email, password: PASSWORD } });
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
    // With 2FA already on, a right code is only a re-authentication.
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);
    expect(await audits(user.id, "user.two_factor_enabled")).toBe(1);

    expect((await c.request("/two-factor/generate-backup-codes", { body: { password: PASSWORD } })).status).toBe(200);
    expect(await audits(user.id, "user.two_factor_backup_codes_regenerated")).toBe(1);

    // A wrong password changes nothing and records nothing.
    await expect(auth.api.disableTwoFactor({ body: { password: "wrong-password-123" }, headers: c.headers() })).rejects.toThrow();
    expect(await audits(user.id, "user.two_factor_disabled")).toBe(0);

    // Straight through the API, without the security page's server action.
    await auth.api.disableTwoFactor({ body: { password: PASSWORD }, headers: c.headers({ "User-Agent": "integration-test", "X-Forwarded-For": "203.0.113.7" }) });
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(false);
    const row = await prisma.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "user.two_factor_disabled" } });
    expect(row).toMatchObject({ actorType: "USER", targetType: "user", targetId: user.id, userAgent: "integration-test" });
    expect(row.ipHash).toBeTruthy();
    expect(row.ipHash).not.toContain("203.0.113.7");
  });
});

describe("accounts without a password", () => {
  async function emailCodeUser() {
    const email = `${randomUUID()}@test.local`;
    const c = new Client();
    await c.request("/email-otp/send-verification-otp", { body: { email, type: "sign-in" } });
    expect((await c.request("/sign-in/email-otp", { body: { email, otp: outbox.otp } })).status).toBe(200);
    const s = await c.session();
    expect(s?.user.email).toBe(email);
    return { c, email, sessionId: s!.session.id };
  }

  it("need a recent re-authentication to set up 2FA", async () => {
    const { c, sessionId } = await emailCodeUser();
    const refused = await c.request("/two-factor/enable", { body: {} });
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({ code: "REAUTH_REQUIRED" });

    await markSessionReauthenticated(sessionId);
    const enabled = await c.request("/two-factor/enable", { body: {} });
    expect(enabled.status).toBe(200);
    expect(enabled.json!.totpURI).toBeTruthy();
  });

  it("need a recent re-authentication to turn 2FA off", async () => {
    const { c, email, sessionId } = await emailCodeUser();
    await markSessionReauthenticated(sessionId);
    const enable = await c.request("/two-factor/enable", { body: {} });
    const secret = new URL(enable.json!.totpURI as string).searchParams.get("secret")!;
    expect((await c.request("/two-factor/verify-totp", { body: { code: totp(secret) } })).status).toBe(200);

    // Enabling rotated the session; age the re-authentication on the new one.
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.session.updateMany({ where: { userId: user.id }, data: { reauthenticatedAt: new Date(Date.now() - 60 * 60_000) } });
    expect((await c.request("/two-factor/disable", { body: {} })).status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { email } })).twoFactorEnabled).toBe(true);
  });
});
