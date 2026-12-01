import { isoUrlProblem } from "@inrent/core";
import { assertPublicUrl, UnsafeUrlError, type OutboundUrlOptions } from "@inrent/core/server";

/**
 * Follows a customer ISO address's redirects from INRENT's side, checking every hop the way the
 * first address is checked (https, an .iso path, public addresses only), and returns where the
 * chain ends.
 *
 * Proxmox downloads with wget, which follows redirects (up to 20, https to http included) without
 * re-checking them, so INRENT resolves the chain itself and hands Proxmox the final address. This
 * is defence in depth only: a server can answer this check one way and the hypervisor another.
 * What stops a customer reading back an internal response is the checksum they must give in
 * advance (a different file never matches it, so it is never kept).
 */
export class IsoUrlError extends Error {
  /** Whether trying again later could help (the server did not answer, or answered 5xx). */
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "IsoUrlError";
  }
}

export const ISO_URL_MAX_HOPS = 5;

export interface ResolveIsoUrlDeps {
  fetch?: typeof fetch;
  /** DNS lookup override (tests). */
  resolver?: OutboundUrlOptions["resolver"];
  timeoutMs?: number;
}

async function checkHop(url: string, deps: ResolveIsoUrlDeps): Promise<void> {
  const problem = isoUrlProblem(url);
  if (problem) throw new IsoUrlError(problem);
  try {
    await assertPublicUrl(url, deps.resolver ? { resolver: deps.resolver } : {});
  } catch (e) {
    if (e instanceof UnsafeUrlError) throw new IsoUrlError(`${e.message}.`);
    throw e;
  }
}

/**
 * The final address of `raw` after its redirects, with the file size its server reports (or null);
 * throws IsoUrlError when a hop is refused or the chain does not end in a 2xx answer.
 */
export async function resolveIsoUrl(
  raw: string,
  deps: ResolveIsoUrlDeps = {},
): Promise<{ url: string; sizeBytes: number | null }> {
  const doFetch = deps.fetch ?? fetch;
  let url = raw.trim();
  await checkHop(url, deps);
  for (let hop = 0; hop <= ISO_URL_MAX_HOPS; hop++) {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "GET",
        redirect: "manual",
        headers: { "user-agent": "INRENT-ISO-check/1.0", range: "bytes=0-0" },
        signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw new IsoUrlError(`The ISO address could not be reached (${e instanceof Error ? e.message : "no answer"}).`, true);
    }
    // Only the status and headers matter: never read the file.
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new IsoUrlError(`The ISO address answered ${res.status} without saying where to go.`);
      let next: string;
      try {
        next = new URL(location, url).toString();
      } catch {
        throw new IsoUrlError("The ISO address redirects to an address that is not valid.");
      }
      if (hop === ISO_URL_MAX_HOPS) break;
      try {
        await checkHop(next, deps);
      } catch (e) {
        if (e instanceof IsoUrlError) throw new IsoUrlError(`The ISO address redirects somewhere that cannot be used: ${lower(e.message)}`);
        throw e;
      }
      url = next;
      continue;
    }
    if (res.status >= 200 && res.status < 300) return { url, sizeBytes: reportedSize(res) };
    throw new IsoUrlError(`The ISO address answered ${res.status}.`, res.status >= 500 || res.status === 429);
  }
  throw new IsoUrlError(`The ISO address redirects more than ${ISO_URL_MAX_HOPS} times.`);
}

/** The whole file's size from a reply to "range: bytes=0-0" (206 + Content-Range, or a plain 200). */
function reportedSize(res: Response): number | null {
  const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
  const n = Number(res.status === 206 ? range?.[1] : res.headers.get("content-length"));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function lower(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
