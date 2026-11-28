import { prisma } from "@inrent/db";

/**
 * Personal anti-phishing code: a short word the user picks in Settings → Security. Emails INRENT sends
 * to their address show it in a box at the top (renderEmail), so a fake "INRENT" email, which cannot
 * know it, stands out. This file holds the format rules and the one lookup every send goes
 * through (sendTemplateEmail); setting and revealing the code live in antiPhishing.ts.
 */

export const ANTI_PHISHING_CODE_MIN_LENGTH = 4;
export const ANTI_PHISHING_CODE_MAX_LENGTH = 20;

const CODE_PATTERN = /^[A-Za-z0-9]{4,20}$/;

/** 4-20 ASCII letters and digits. Case is kept as typed: the email shows exactly what the user chose. */
export function isValidAntiPhishingCode(value: string): boolean {
  return CODE_PATTERN.test(value);
}

/**
 * Lookups slower than this give up. In best-effort mode the email then goes without the box; in
 * required mode the send fails so a queued job can retry it.
 */
export const ANTI_PHISHING_LOOKUP_TIMEOUT_MS = 1_500;

/**
 * How a send treats a failed or slow lookup. "best-effort" (direct, time-critical sends: sign-in codes,
 * magic links, 2FA) sends without the box; "required" (queued emails that can be retried) throws.
 */
export type AntiPhishingMode = "best-effort" | "required";

async function findCode(address: string): Promise<string | null> {
  const lower = address.toLowerCase();
  // Better Auth stores addresses lowercased, so the unique index finds nearly every account.
  const exact = await prisma.user.findUnique({ where: { email: lower }, select: { antiPhishingCode: true, emailVerified: true, deletedAt: true } });
  if (exact) return exact.emailVerified && !exact.deletedAt ? exact.antiPhishingCode : null;
  // Fallback for an address stored with capitals. lower() = lower() rather than ILIKE, so "_" and "%"
  // in an address are never wildcards that could match (and leak) someone else's code.
  const rows = await prisma.$queryRaw<Array<{ antiPhishingCode: string | null }>>`
    SELECT "antiPhishingCode" FROM "user"
    WHERE lower("email") = ${lower} AND "emailVerified" = true AND "deletedAt" IS NULL
    LIMIT 2`;
  return rows.length === 1 ? (rows[0]!.antiPhishingCode ?? null) : null;
}

/**
 * The anti-phishing code to show in an email to `address`, or null for none: no account, an unverified
 * or deleted account, or no code set. Only the account that owns (and verified) the address gets its
 * code shown. Never waits longer than ANTI_PHISHING_LOOKUP_TIMEOUT_MS. When the lookup itself fails or
 * times out, it returns null by default (a missing box is better than a missing sign-in code), or, with
 * `required`, rethrows so the caller can retry instead of sending a genuine email without the box.
 */
export async function antiPhishingCodeFor(address: string, opts: { required?: boolean } = {}): Promise<string | null> {
  const to = address.trim();
  if (!to || !to.includes("@")) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const code = await Promise.race([
      findCode(to),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ANTI_PHISHING_LOOKUP_TIMEOUT_MS}ms`)), ANTI_PHISHING_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    // Only a well-formed code is shown; anything else (a hand-edited row) is treated as none.
    return code && isValidAntiPhishingCode(code) ? code : null;
  } catch (err) {
    // Neither the address nor the code is logged.
    const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
    if (opts.required) throw new Error(`Anti-phishing code lookup failed: ${reason}`);
    console.error(`Anti-phishing code lookup failed, sending without it: ${reason}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
