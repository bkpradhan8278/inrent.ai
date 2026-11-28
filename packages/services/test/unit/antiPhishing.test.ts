import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: {
    user: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

vi.mock("@inrent/db", async () => {
  const actual: { Prisma: unknown } = await vi.importActual("@inrent/db");
  return { prisma: h.db, Prisma: actual.Prisma };
});

import { ANTI_PHISHING_LOOKUP_TIMEOUT_MS, antiPhishingCodeFor, isValidAntiPhishingCode } from "../../src/antiPhishingCode";
import { parseAntiPhishingCode } from "../../src/antiPhishing";
import { ANTI_PHISHING_FOOTER, getEmailProvider, renderEmail, resetEmailProviderForTests, sendTemplateEmail, type EmailMessage } from "../../src/email";
import { signInCodeEmail } from "../../src/emailTemplates";
import { ValidationError } from "../../src/errors";
import { emailFromJob } from "../../src/queue";

const account = (over: Partial<{ antiPhishingCode: string | null; emailVerified: boolean; deletedAt: Date | null }> = {}) => ({ antiPhishingCode: "BMNS9633", emailVerified: true, deletedAt: null, ...over });

beforeEach(() => {
  h.db.user.findUnique.mockReset().mockResolvedValue(null);
  h.db.$queryRaw.mockReset().mockResolvedValue([]);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetEmailProviderForTests();
});

describe("code format", () => {
  it("accepts 4-20 letters and digits", () => {
    for (const ok of ["abcd", "BMNS9633", "a1B2c3D4e5F6g7H8i9J0", "1234"]) expect(isValidAntiPhishingCode(ok), ok).toBe(true);
    for (const bad of ["abc", "a1B2c3D4e5F6g7H8i9J0x", "has space", "dash-ed", "<b>x</b>", "émoji", "", "ab\ncd"]) expect(isValidAntiPhishingCode(bad), bad).toBe(false);
  });

  it("trims what the user typed and keeps the case", () => {
    expect(parseAntiPhishingCode("  MyCode42 ")).toBe("MyCode42");
    expect(() => parseAntiPhishingCode("no!")).toThrow(ValidationError);
    expect(() => parseAntiPhishingCode("no!")).toThrow(/4 to 20 letters and digits/);
  });
});

describe("rendering", () => {
  const content = { title: "Your sign-in code", intro: "Use this code." };

  it("shows the code boxed at the top of the HTML and first in the text, with the footer line", () => {
    const { html, text } = renderEmail(content, { antiPhishingCode: "BMNS9633" });
    const box = html.indexOf("Anti-phishing code:");
    expect(box).toBeGreaterThan(-1);
    expect(html).toContain(">BMNS9633</span>");
    // The box comes before the title, inside the card.
    expect(box).toBeLessThan(html.indexOf("<h1"));
    expect(html).toContain('class="em-apc"');
    expect(html).toContain(ANTI_PHISHING_FOOTER);
    expect(text.split("\n")[0]).toBe("Anti-phishing code: BMNS9633");
    expect(text).toContain(`--\nINRENT\n${ANTI_PHISHING_FOOTER}`);
  });

  it("shows no box and no footer line without a code", () => {
    for (const ctx of [undefined, {}, { antiPhishingCode: null }, { antiPhishingCode: "  " }]) {
      const { html, text } = renderEmail(content, ctx);
      expect(html).not.toContain("Anti-phishing code");
      expect(html).not.toContain("em-apc\"");
      expect(html).not.toContain(ANTI_PHISHING_FOOTER);
      expect(text).not.toContain("Anti-phishing code");
      expect(text.startsWith("Your sign-in code")).toBe(true);
    }
  });

  it("escapes the code", () => {
    const { html } = renderEmail(content, { antiPhishingCode: `<img src=x onerror="a">&'` });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
  });

  it("never puts the code in the inbox preview or the subject", () => {
    const mail = signInCodeEmail({ code: "123456", expiresInMinutes: 5, purpose: "sign-in" });
    const { html } = renderEmail(mail, { antiPhishingCode: "BMNS9633" });
    const preheader = html.slice(html.indexOf('<div style="display:none'), html.indexOf("</div>", html.indexOf('<div style="display:none')));
    expect(preheader).not.toContain("BMNS9633");
    expect(mail.subject).not.toContain("BMNS9633");
  });
});

describe("lookup by recipient", () => {
  it("finds the verified account's code by lowercased address", async () => {
    h.db.user.findUnique.mockResolvedValue(account());
    expect(await antiPhishingCodeFor("  Asha@Example.COM ")).toBe("BMNS9633");
    expect(h.db.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { email: "asha@example.com" } }));
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
  });

  it("falls back to a case-insensitive exact match for an address stored with capitals", async () => {
    h.db.$queryRaw.mockResolvedValue([{ antiPhishingCode: "Mixed42" }]);
    expect(await antiPhishingCodeFor("asha@example.com")).toBe("Mixed42");
    // A tagged template: the address is a bound parameter, never part of the SQL text.
    const [strings, ...values] = h.db.$queryRaw.mock.calls[0]!;
    expect((strings as string[]).join("?")).toMatch(/lower\("email"\) = \?/);
    expect((strings as string[]).join("")).not.toMatch(/ILIKE/i);
    expect(values).toEqual(["asha@example.com"]);
  });

  it("shows nothing when two accounts match case-insensitively", async () => {
    h.db.$queryRaw.mockResolvedValue([{ antiPhishingCode: "One1" }, { antiPhishingCode: "Two2" }]);
    expect(await antiPhishingCodeFor("asha@example.com")).toBeNull();
  });

  it("shows nothing for no account, no code, an unverified or deleted account, or a malformed stored code", async () => {
    expect(await antiPhishingCodeFor("new.person@example.com")).toBeNull();
    for (const row of [account({ antiPhishingCode: null }), account({ emailVerified: false }), account({ deletedAt: new Date() }), account({ antiPhishingCode: "<script>" })]) {
      h.db.user.findUnique.mockResolvedValue(row);
      expect(await antiPhishingCodeFor("asha@example.com")).toBeNull();
    }
    expect(await antiPhishingCodeFor("")).toBeNull();
    expect(await antiPhishingCodeFor("not-an-address")).toBeNull();
  });

  it("never throws: a database error means no box", async () => {
    h.db.user.findUnique.mockRejectedValue(new Error("connection refused"));
    expect(await antiPhishingCodeFor("asha@example.com")).toBeNull();
    // The log line names neither the address nor a code.
    const logged = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(logged).toContain("connection refused");
    expect(logged).not.toContain("asha@example.com");
  });

  it("gives up after the timeout instead of holding the email", async () => {
    vi.useFakeTimers();
    h.db.user.findUnique.mockReturnValue(new Promise(() => undefined));
    const pending = antiPhishingCodeFor("asha@example.com");
    await vi.advanceTimersByTimeAsync(ANTI_PHISHING_LOOKUP_TIMEOUT_MS + 1);
    expect(await pending).toBeNull();
  });

  it("in required mode, throws on a database error or a timeout instead of returning null", async () => {
    h.db.user.findUnique.mockRejectedValue(new Error("connection refused"));
    await expect(antiPhishingCodeFor("asha@example.com", { required: true })).rejects.toThrow(/lookup failed: connection refused/);
    expect(await antiPhishingCodeFor("asha@example.com", { required: false })).toBeNull();

    vi.useFakeTimers();
    h.db.user.findUnique.mockReturnValue(new Promise(() => undefined));
    const pending = antiPhishingCodeFor("asha@example.com", { required: true });
    const settled = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(ANTI_PHISHING_LOOKUP_TIMEOUT_MS + 1);
    await settled;
  });

  it("in required mode, still returns null for a genuine no-code result", async () => {
    expect(await antiPhishingCodeFor("new.person@example.com", { required: true })).toBeNull();
    h.db.user.findUnique.mockResolvedValue(account({ antiPhishingCode: null }));
    expect(await antiPhishingCodeFor("asha@example.com", { required: true })).toBeNull();
  });
});

describe("every send goes through the lookup", () => {
  function captureProvider() {
    const sent: EmailMessage[] = [];
    vi.spyOn(getEmailProvider(), "send").mockImplementation(async (m) => void sent.push(m));
    return sent;
  }

  it("adds the box to a direct send (sign-in code, magic link, reset, invitation...)", async () => {
    const sent = captureProvider();
    h.db.user.findUnique.mockResolvedValue(account());
    await sendTemplateEmail("asha@example.com", signInCodeEmail({ code: "123456", expiresInMinutes: 5, purpose: "sign-in" }));
    expect(sent[0]!.html).toContain(">BMNS9633</span>");
    expect(sent[0]!.text.startsWith("Anti-phishing code: BMNS9633")).toBe(true);
  });

  it("adds the box to a queued email as the worker sends it", async () => {
    const sent = captureProvider();
    h.db.user.findUnique.mockResolvedValue(account({ antiPhishingCode: "Worker7" }));
    // apps/worker/src/jobs/email.ts: sendTemplateEmail(job.data.to, emailFromJob(job.data), ...).
    const job = { to: "asha@example.com", template: "notification", data: { name: "Asha", subject: "Server ready", title: "Your server is ready", intro: "web-1 is running.", actionUrl: "https://app.inrent.ai/vps" } };
    await sendTemplateEmail(job.to, emailFromJob(job));
    expect(sent[0]!.html).toContain(">Worker7</span>");
    expect(sent[0]!.text).toContain(ANTI_PHISHING_FOOTER);
  });

  it("still sends, without the box, when the lookup fails or the address has no account", async () => {
    const sent = captureProvider();
    h.db.user.findUnique.mockRejectedValue(new Error("db down"));
    h.db.$queryRaw.mockRejectedValue(new Error("db down"));
    await sendTemplateEmail("asha@example.com", { subject: "S", title: "T", intro: "I" });
    h.db.user.findUnique.mockResolvedValue(null);
    h.db.$queryRaw.mockResolvedValue([]);
    await sendTemplateEmail("invitee@example.com", { subject: "You're invited", title: "T", intro: "I" });
    expect(sent).toHaveLength(2);
    for (const m of sent) expect(m.html).not.toContain("Anti-phishing code");
  });

  it("in required mode, fails the send instead of sending without the box", async () => {
    const sent = captureProvider();
    h.db.user.findUnique.mockRejectedValue(new Error("db down"));
    await expect(sendTemplateEmail("asha@example.com", { subject: "S", title: "T", intro: "I" }, { antiPhishing: "required" })).rejects.toThrow(/lookup failed/);
    expect(sent).toHaveLength(0);
    await sendTemplateEmail("asha@example.com", { subject: "S", title: "T", intro: "I" }, { antiPhishing: "best-effort" });
    expect(sent).toHaveLength(1);
  });

  it("does not look anything up for a phone-only placeholder address", async () => {
    const sent = captureProvider();
    await sendTemplateEmail("919876543210@phone.inrent.invalid", { subject: "S", title: "T", intro: "I" });
    expect(sent).toHaveLength(0);
    expect(h.db.user.findUnique).not.toHaveBeenCalled();
  });

  it("keeps the code out of the development console log", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("EMAIL_PROVIDER", "");
    resetEmailProviderForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.db.user.findUnique.mockResolvedValue(account());
    await sendTemplateEmail("asha@example.com", { subject: "S", title: "T", intro: "I" });
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("Anti-phishing code: [hidden]");
    expect(logged).not.toContain("BMNS9633");
  });
});
