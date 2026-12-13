import { ingestNetflow, NETFLOW_MAX_BODY_BYTES, NetflowIngestError } from "@inrent/services/vps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const tooLarge = () => Response.json({ error: "Batch too large." }, { status: 413 });

/**
 * Reads the body, but never more than the limit: a request without a Content-Length (chunked)
 * would otherwise be buffered whole before the size and signature checks.
 */
async function readLimited(req: Request): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > NETFLOW_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The abuse-monitoring collector on the Proxmox host posts a signed batch here once a minute
 * (packages/services/src/vps/abuse/ingest.ts). No session: the signature is the authentication.
 */
export async function POST(req: Request) {
  if (Number(req.headers.get("content-length") ?? 0) > NETFLOW_MAX_BODY_BYTES) return tooLarge();
  const body = await readLimited(req);
  if (body === null) return tooLarge();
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
