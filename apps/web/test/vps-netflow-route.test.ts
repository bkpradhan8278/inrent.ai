import { beforeEach, describe, expect, it, vi } from "vitest";

const ingest = vi.fn(async () => ({ ips: 0, vms: 0 }));
vi.mock("@inrent/services/vps", () => ({
  NETFLOW_MAX_BODY_BYTES: 1000,
  NetflowIngestError: class extends Error {},
  ingestNetflow: ingest,
}));
const { POST } = await import("@/app/api/internal/vps-netflow/route");

/** A request whose body is streamed in chunks with no Content-Length (chunked encoding). */
function chunked(bytes: number, chunk = 100) {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= bytes) return c.close();
      const n = Math.min(chunk, bytes - sent);
      sent += n;
      c.enqueue(new Uint8Array(n).fill(0x20));
    },
  });
  return { req: new Request("https://inrent.ai/api/internal/vps-netflow", { method: "POST", body, duplex: "half" } as RequestInit), sent: () => sent };
}

describe("POST /api/internal/vps-netflow", () => {
  beforeEach(() => ingest.mockClear());

  it("refuses a declared body over the limit without reading it", async () => {
    const res = await POST(new Request("https://inrent.ai/x", { method: "POST", body: "{}", headers: { "content-length": "5000" } }));
    expect(res.status).toBe(413);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("stops reading a chunked body at the limit and never passes it on", async () => {
    const { req, sent } = chunked(50_000);
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(ingest).not.toHaveBeenCalled();
    // It stopped soon after the limit instead of buffering all 50 000 bytes.
    expect(sent()).toBeLessThan(2000);
  });

  it("passes a body under the limit on with the signature headers", async () => {
    const { req } = chunked(900);
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(ingest).toHaveBeenCalledWith(" ".repeat(900), { timestamp: null, signature: null });
  });
});
