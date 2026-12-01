import { prisma } from "@inrent/db";
import { releaseVersion } from "@inrent/observability";

export const dynamic = "force-dynamic";

/**
 * Liveness + database readiness for the web app (used by Docker/Kubernetes probes). `version` is the
 * release commit in production images (INRENT_RELEASE, baked in at build time), "dev" locally.
 */
export async function GET() {
  const started = Date.now();
  let database = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    database = true;
  } catch {
    database = false;
  }
  return Response.json({ status: database ? "ok" : "degraded", database, latencyMs: Date.now() - started, version: releaseVersion() }, { status: database ? 200 : 503, headers: { "cache-control": "no-store" } });
}
