import { ingestNetflow, NETFLOW_MAX_BODY_BYTES, NetflowIngestError } from "@inrent/services/vps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The abuse-monitoring collector on the Proxmox host posts a signed batch here once a minute
 * (packages/services/src/vps/abuse/ingest.ts). No session: the signature is the authentication.
 */
export async function POST(req: Request) {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > NETFLOW_MAX_BODY_BYTES) return Response.json({ error: "Batch too large." }, { status: 413 });
  const body = await req.text();
  try {
    const stored = await ingestNetflow(body, {
      timestamp: req.headers.get("x-inrent-timestamp"),
      signature: req.headers.get("x-inrent-signature"),
    });
    return Response.json({ ok: true, ...stored });
  } catch (err) {
    if (err instanceof NetflowIngestError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
