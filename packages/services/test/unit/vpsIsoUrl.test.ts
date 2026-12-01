import { describe, expect, it } from "vitest";
import { ISO_URL_MAX_HOPS, IsoUrlError, resolveIsoUrl } from "../../src/vps/isoUrl";

/**
 * Customer ISO links: INRENT follows the redirects itself, because Proxmox's wget would follow
 * them unchecked. Every hop must be https, an .iso file and public; the chain must end in a 2xx.
 */
const PUBLIC = "93.184.216.34";
const resolver = async (host: string) => (host.endsWith(".internal-lan.example") ? ["192.168.1.220"] : [PUBLIC]);

type Hop = { status: number; location?: string; headers?: Record<string, string> };

function fakeFetch(chain: Record<string, Hop>) {
  const seen: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    expect(init?.redirect).toBe("manual");
    const hop = chain[url];
    if (!hop) throw new Error(`unexpected fetch ${url}`);
    return new Response(hop.status === 204 ? null : "x", {
      status: hop.status,
      headers: { ...(hop.location ? { location: hop.location } : {}), ...hop.headers },
    });
  }) as typeof fetch;
  return { f, seen };
}

describe("resolveIsoUrl", () => {
  it("follows https redirects to the final address and reads the size from Content-Range", async () => {
    const { f, seen } = fakeFetch({
      "https://mirror.example/arch.iso": { status: 302, location: "https://cdn.example/a/arch.iso" },
      "https://cdn.example/a/arch.iso": { status: 301, location: "/b/arch.iso" },
      "https://cdn.example/b/arch.iso": { status: 206, headers: { "content-range": "bytes 0-0/1288490188" } },
    });
    await expect(resolveIsoUrl("https://mirror.example/arch.iso", { fetch: f, resolver })).resolves.toEqual({
      url: "https://cdn.example/b/arch.iso",
      sizeBytes: 1288490188,
    });
    expect(seen).toHaveLength(3);
  });

  it("uses Content-Length on a plain 200 and reports no size when there is none", async () => {
    const a = fakeFetch({ "https://x.example/a.iso": { status: 200, headers: { "content-length": "5000" } } });
    expect((await resolveIsoUrl("https://x.example/a.iso", { fetch: a.f, resolver })).sizeBytes).toBe(5000);
    const b = fakeFetch({ "https://x.example/a.iso": { status: 204 } });
    expect((await resolveIsoUrl("https://x.example/a.iso", { fetch: b.f, resolver })).sizeBytes).toBeNull();
  });

  it("refuses a redirect to a private address, to http, or to something that is not an .iso", async () => {
    const cases: Array<[string, RegExp]> = [
      ["https://192.168.1.220:8080/x.iso", /private address/],
      ["https://nas.internal-lan.example/x.iso", /private address/],
      ["http://cdn.example/x.iso", /https/],
      ["https://cdn.example/admin", /\.iso/],
    ];
    for (const [location, why] of cases) {
      const { f, seen } = fakeFetch({ "https://evil.example/x.iso": { status: 302, location } });
      const err = await resolveIsoUrl("https://evil.example/x.iso", { fetch: f, resolver }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IsoUrlError);
      expect((err as Error).message).toMatch(/redirects somewhere that cannot be used/);
      expect((err as Error).message).toMatch(why);
      // The refused address is never requested.
      expect(seen).toEqual(["https://evil.example/x.iso"]);
    }
  });

  it("refuses a private first address without requesting it", async () => {
    const { f, seen } = fakeFetch({});
    await expect(resolveIsoUrl("https://10.0.0.5/x.iso", { fetch: f, resolver })).rejects.toThrow(IsoUrlError);
    expect(seen).toEqual([]);
  });

  it("stops after too many redirects, and on an error answer", async () => {
    const chain: Record<string, Hop> = {};
    for (let i = 0; i <= ISO_URL_MAX_HOPS + 1; i++) chain[`https://loop.example/${i}.iso`] = { status: 302, location: `/${i + 1}.iso` };
    await expect(resolveIsoUrl("https://loop.example/0.iso", { fetch: fakeFetch(chain).f, resolver })).rejects.toThrow(/more than 5 times/);
    const gone = await resolveIsoUrl("https://x.example/a.iso", {
      fetch: fakeFetch({ "https://x.example/a.iso": { status: 404 } }).f,
      resolver,
    }).catch((e: IsoUrlError) => e);
    expect(gone).toMatchObject({ message: "The ISO address answered 404.", retryable: false });
    const busy = await resolveIsoUrl("https://x.example/a.iso", {
      fetch: fakeFetch({ "https://x.example/a.iso": { status: 503 } }).f,
      resolver,
    }).catch((e: IsoUrlError) => e);
    expect(busy).toMatchObject({ retryable: true });
  });
});
