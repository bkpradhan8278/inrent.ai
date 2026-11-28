import { describe, expect, it } from "vitest";
import { MemoryRateLimitStore, type RateLimitStore } from "@inrent/core";
import { ServiceError } from "../../src/errors";
import {
  consumeReauthAttempt,
  generateReauthCode,
  isReauthFresh,
  REAUTH_ATTEMPTS_PER_WINDOW,
  REAUTH_WINDOW_MS,
  ReauthRequiredError,
  reauthMethodsFor,
  signInCountsAsReauth,
} from "../../src/reauth";

describe("re-authentication window", () => {
  const now = new Date("2026-11-28T12:00:00Z");

  it("is fresh for 10 minutes after a check", () => {
    expect(isReauthFresh(new Date(now.getTime() - 60_000), now)).toBe(true);
    expect(isReauthFresh(new Date(now.getTime() - REAUTH_WINDOW_MS + 1000), now)).toBe(true);
  });

  it("expires at 10 minutes and is never fresh without a check", () => {
    expect(isReauthFresh(new Date(now.getTime() - REAUTH_WINDOW_MS), now)).toBe(false);
    expect(isReauthFresh(new Date(now.getTime() - 3 * 3600_000), now)).toBe(false);
    expect(isReauthFresh(null, now)).toBe(false);
    expect(isReauthFresh(undefined, now)).toBe(false);
  });

  it("does not trust a timestamp far in the future", () => {
    expect(isReauthFresh(new Date(now.getTime() + 30_000), now)).toBe(true);
    expect(isReauthFresh(new Date(now.getTime() + 5 * 60_000), now)).toBe(false);
  });

  it("is a ServiceError the action handlers can recognise", () => {
    const e = new ReauthRequiredError();
    expect(e).toBeInstanceOf(ServiceError);
    expect(e.code).toBe("reauth_required");
    expect(e.status).toBe(403);
  });
});

describe("re-authentication methods", () => {
  it("offers the password and the authenticator when the account has them", () => {
    expect(reauthMethodsFor({ hasPassword: true, twoFactorEnabled: true, hasMailbox: true })).toEqual(["password", "totp"]);
    expect(reauthMethodsFor({ hasPassword: true, twoFactorEnabled: false, hasMailbox: true })).toEqual(["password"]);
    expect(reauthMethodsFor({ hasPassword: false, twoFactorEnabled: true, hasMailbox: true })).toEqual(["totp"]);
  });

  it("falls back to an emailed code only for accounts with neither", () => {
    expect(reauthMethodsFor({ hasPassword: false, twoFactorEnabled: false, hasMailbox: true })).toEqual(["email"]);
  });

  it("has nothing to offer a phone-only account without 2FA (it signs in again)", () => {
    expect(reauthMethodsFor({ hasPassword: false, twoFactorEnabled: false, hasMailbox: false })).toEqual([]);
  });
});

describe("which sign-ins count as a fresh check", () => {
  it("counts password sign-ins and the second step of a 2FA sign-in", () => {
    expect(signInCountsAsReauth({ path: "/sign-in/email", hasPassword: true, twoFactorEnabled: false })).toBe(true);
    expect(signInCountsAsReauth({ path: "/two-factor/verify-totp", hasPassword: false, twoFactorEnabled: true })).toBe(true);
    expect(signInCountsAsReauth({ path: "/two-factor/verify-backup-code", hasPassword: true, twoFactorEnabled: true })).toBe(true);
  });

  it("does not count a magic link, email code or OAuth sign-in for a password account", () => {
    expect(signInCountsAsReauth({ path: "/magic-link/verify", hasPassword: true, twoFactorEnabled: false })).toBe(false);
    expect(signInCountsAsReauth({ path: "/sign-in/email-otp", hasPassword: true, twoFactorEnabled: false })).toBe(false);
    expect(signInCountsAsReauth({ path: "/callback/:id", hasPassword: true, twoFactorEnabled: false })).toBe(false);
  });

  it("counts any sign-in for an account with neither a password nor 2FA (its strongest check)", () => {
    expect(signInCountsAsReauth({ path: "/callback/:id", hasPassword: false, twoFactorEnabled: false })).toBe(true);
    expect(signInCountsAsReauth({ path: "/phone-number/verify", hasPassword: false, twoFactorEnabled: false })).toBe(true);
  });
});

describe("attempt limit", () => {
  it("allows a fixed number of attempts per user and window", async () => {
    const store = new MemoryRateLimitStore();
    const now = Date.now();
    for (let i = 0; i < REAUTH_ATTEMPTS_PER_WINDOW; i++) expect(await consumeReauthAttempt("u1", store, now)).toBe("allowed");
    expect(await consumeReauthAttempt("u1", store, now)).toBe("limited");
    // Another user has their own budget.
    expect(await consumeReauthAttempt("u2", store, now)).toBe("allowed");
  });

  it("fails closed when the store is unavailable", async () => {
    const broken: RateLimitStore = {
      hit: () => Promise.reject(new Error("redis down")),
      add: () => Promise.reject(new Error("redis down")),
    };
    expect(await consumeReauthAttempt("u1", broken)).toBe("unavailable");
  });
});

describe("email codes", () => {
  it("are 6 digits, zero-padded", () => {
    for (let i = 0; i < 50; i++) expect(generateReauthCode()).toMatch(/^\d{6}$/);
  });
});
