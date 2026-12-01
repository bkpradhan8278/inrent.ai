import type { Hono } from "hono";
import { prisma } from "@inrent/db";
import { CACHE_KEYS, WORKER_HEARTBEAT_MAX_AGE_MS } from "@inrent/services/redis";
import { OPENAPI_SPEC } from "@inrent/core/openapi";
import { safeEqual } from "@inrent/core/server";
import { releaseVersion } from "@inrent/observability";
import type { GatewayDeps, GatewayEnv } from "../types";

export function registerSystemRoutes(app: Hono<GatewayEnv>, deps: GatewayDeps) {
  app.get("/", (c) =>
    c.json({ name: "INRENT API", version: "v1", docs: "https://inrent.ai/docs", openapi: "/openapi.json", status: "https://inrent.ai/status" }),
  );

  /** Liveness: the process is up. `version`: the release commit in production images, "dev" locally. */
  app.get("/health", (c) => c.json({ status: "ok", version: releaseVersion() }, 200, { "cache-control": "no-store" }));

  /**
   * Readiness: dependencies reachable. Point an external uptime monitor at it (keyword "ready").
   * In production it also fails when the background worker's heartbeat is stale, because VPS jobs,
   * billing, backups and email stop without it; elsewhere the worker is reported but optional.
   */
  app.get("/ready", async (c) => {
    const checks: Record<string, boolean> = {};
    checks.database = await prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false);
    const beat = await deps.kv.get(CACHE_KEYS.workerHeartbeat).then(
      (v) => ({ reachable: true, at: v ? Number(v) : null }),
      () => ({ reachable: false, at: null as number | null }),
    );
    checks.redis = beat.reachable;
    const workerAgeMs = beat.at === null || !Number.isFinite(beat.at) ? null : Math.max(0, Date.now() - beat.at);
    checks.worker = workerAgeMs !== null && workerAgeMs <= WORKER_HEARTBEAT_MAX_AGE_MS;
    const required = deps.env.runtime === "production" ? checks : { database: checks.database, redis: checks.redis };
    const ok = Object.values(required).every(Boolean);
    return c.json(
      {
        status: ok ? "ready" : "degraded",
        version: releaseVersion(),
        checks,
        workerHeartbeatAgeSeconds: workerAgeMs === null ? null : Math.round(workerAgeMs / 1000),
      },
      ok ? 200 : 503,
      { "cache-control": "no-store" },
    );
  });

  app.get("/metrics", async (c) => {
    const token = deps.metricsToken;
    if (token) {
      const provided = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      if (!safeEqual(provided, token)) return c.text("unauthorized", 401);
    } else if (deps.env.runtime === "production") {
      return c.text("metrics token not configured", 403);
    }
    return c.body(await deps.metrics.registry.metrics(), 200, { "content-type": deps.metrics.registry.contentType });
  });

  app.get("/openapi.json", (c) => c.json(OPENAPI_SPEC, 200, { "cache-control": "public, max-age=300" }));
  app.get("/v1/openapi.json", (c) => c.json(OPENAPI_SPEC, 200, { "cache-control": "public, max-age=300" }));
}
