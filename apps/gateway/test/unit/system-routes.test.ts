import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { releaseVersion } from "@inrent/observability";

vi.mock("@inrent/db", async (orig) => ({ ...(await orig<object>()), prisma: { $queryRaw: vi.fn(async () => [{ 1: 1 }]) } }));
const { registerSystemRoutes } = await import("../../src/routes/system");
import type { GatewayDeps, GatewayEnv } from "../../src/types";

/** The release a running gateway reports: the commit baked into production images, "dev" locally. */
function app() {
  const a = new Hono<GatewayEnv>();
  const deps = { kv: { get: async () => String(Date.now()) }, env: { runtime: "development" }, metricsToken: "" };
  registerSystemRoutes(a, deps as unknown as GatewayDeps);
  return a;
}

afterEach(() => vi.unstubAllEnvs());

describe("release version", () => {
  it("is the build's INRENT_RELEASE, else an older name, else dev", () => {
    expect(releaseVersion({})).toBe("dev");
    expect(releaseVersion({ INRENT_RELEASE: " ", APP_VERSION: "" })).toBe("dev");
    expect(releaseVersion({ APP_VERSION: "1.2.3" })).toBe("1.2.3");
    expect(releaseVersion({ INRENT_RELEASE: "fe3da8d0c0ffee", INRENT_VERSION: "old" })).toBe("fe3da8d0c0ffee");
  });

  it("is reported by /health and /ready", async () => {
    vi.stubEnv("INRENT_RELEASE", "");
    vi.stubEnv("INRENT_VERSION", "");
    vi.stubEnv("APP_VERSION", "");
    expect(await (await app().request("/health")).json()).toEqual({ status: "ok", version: "dev" });
    vi.stubEnv("INRENT_RELEASE", "2222222222222222222222222222222222222222");
    expect(await (await app().request("/health")).json()).toMatchObject({ version: "2222222222222222222222222222222222222222" });
    const ready = await app().request("/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: "ready", version: "2222222222222222222222222222222222222222" });
  });
});
