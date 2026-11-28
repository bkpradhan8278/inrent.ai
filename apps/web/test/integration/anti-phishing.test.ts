import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@inrent/db";
import { closeQueues } from "@inrent/services/queue";
import { closeRedis } from "@inrent/services/redis";
import { resetDatabase } from "@inrent/services/testing";
import { secondFactorGate, twoFactorPlugin } from "@/lib/two-factor";

/**
 * The anti-phishing code must never leave the server through the auth API: Better Auth returns
 * user rows from sign-in, sign-up, get-session and update-user, so a new column on "user" must
 * not ride along. Same user fields and plugins as lib/auth.ts.
 */

const BASE = "http://localhost:3000";
const CODE = "Zq7SecretCode";

const auth = betterAuth({
  baseURL: BASE,
  secret: "integration-test-secret-0123456789abcdef0123456789",
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  advanced: { database: { generateId: () => randomUUID() } },
  user: { additionalFields: { platformRole: { type: "string", input: false, defaultValue: "USER", required: false } } },
  emailAndPassword: { enabled: true, autoSignIn: true, minPasswordLength: 10 },
  rateLimit: { enabled: false },
  plugins: [twoFactorPlugin(), secondFactorGate()],
});

const cookies = new Map<string, string>();
async function call(path: string, body?: unknown) {
  const headers = new Headers({ Origin: BASE });
  if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const res = await auth.handler(new Request(`${BASE}/api/auth${path}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair!.indexOf("=");
    cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
  }
  return { status: res.status, text: await res.text() };
}

beforeEach(async () => {
  await resetDatabase();
  cookies.clear();
});
afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await prisma.$disconnect();
});

describe("anti-phishing code and the auth API", () => {
  it("is never part of a user returned by Better Auth", async () => {
    const email = `${randomUUID()}@test.local`;
    const password = "correct-horse-battery";
    expect((await call("/sign-up/email", { email, password, name: "Asha" })).status).toBe(200);
    await prisma.user.update({ where: { email }, data: { antiPhishingCode: CODE } });

    const responses = [
      await call("/get-session"),
      await call("/sign-in/email", { email, password }),
      await call("/get-session"),
      await call("/update-user", { name: "Asha Rao" }),
      await call("/list-sessions"),
    ];
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(CODE);
      expect(r.text).not.toContain("antiPhishingCode");
    }
    expect(JSON.parse(responses[2]!.text).user.email).toBe(email);
  });

  it("cannot be set through update-user", async () => {
    const email = `${randomUUID()}@test.local`;
    await call("/sign-up/email", { email, password: "correct-horse-battery", name: "Asha" });
    await call("/update-user", { antiPhishingCode: "Attacker1" });
    expect((await prisma.user.findUniqueOrThrow({ where: { email }, select: { antiPhishingCode: true } })).antiPhishingCode).toBeNull();
  });
});
