import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Email links carry ?org=<id> so they open the workspace they are about (notificationActionUrl in
// packages/services). The proxy switches the workspace cookie and redirects to the clean URL.

const ORG = "11111111-1111-4111-8111-111111111111";

async function load(rootDomain: string, appUrl: string) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_ROOT_DOMAIN", rootDomain);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", appUrl);
  return import("@/proxy");
}

const request = (url: string, signedIn = true) =>
  new NextRequest(url, { headers: { host: new URL(url).host, ...(signedIn ? { cookie: "inrent.session_token=abc.def" } : {}) } });

afterEach(() => vi.unstubAllEnvs());

describe("workspace switch from email links", () => {
  it("subdomains: sets the workspace cookie, clears the project and drops ?org=", async () => {
    const { proxy } = await load("inrent.ai", "https://inrent.ai");
    const res = proxy(request(`https://app.inrent.ai/vps/abc?org=${ORG}&tab=network`));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://app.inrent.ai/vps/abc?tab=network");
    expect(res.cookies.get("inrent_org")).toMatchObject({ value: ORG, path: "/", httpOnly: true, sameSite: "lax" });
    expect(res.cookies.get("inrent_project")?.value).toBe("");
  });

  it("single host: does the same under /dashboard", async () => {
    const { proxy } = await load("", "http://localhost:3000");
    const res = proxy(request(`http://localhost:3000/dashboard/billing?org=${ORG}`));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname + new URL(res.headers.get("location")!).search).toBe("/dashboard/billing");
    expect(res.cookies.get("inrent_org")?.value).toBe(ORG);
  });

  it("keeps ?org= through sign-in when there is no session", async () => {
    const { proxy } = await load("inrent.ai", "https://inrent.ai");
    const res = proxy(request(`https://app.inrent.ai/billing?org=${ORG}`, false));
    const next = new URL(res.headers.get("location")!).searchParams.get("next");
    expect(next).toBe(`https://app.inrent.ai/billing?org=${ORG}`);
    expect(res.cookies.get("inrent_org")).toBeUndefined();
  });

  it("ignores a malformed id but still removes it from the URL", async () => {
    const { proxy } = await load("inrent.ai", "https://inrent.ai");
    const res = proxy(request("https://app.inrent.ai/billing?org=%3Cscript%3E"));
    expect(res.headers.get("location")).toBe("https://app.inrent.ai/billing");
    expect(res.cookies.get("inrent_org")).toBeUndefined();
  });

  it("leaves requests without ?org= alone", async () => {
    const { proxy } = await load("inrent.ai", "https://inrent.ai");
    const res = proxy(request("https://app.inrent.ai/billing"));
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get("inrent_org")).toBeUndefined();
  });
});
