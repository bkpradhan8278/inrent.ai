import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";
import { hrefFor, internalPath, isWwwHost, sectionForHost, sectionOf, sectionOrigin } from "@/lib/hosts";
import { ORG_COOKIE, PROJECT_COOKIE, WORKSPACE_COOKIE_OPTS } from "@/lib/workspace-cookies";

/**
 * Request routing (see lib/hosts.ts).
 *
 * One host: optimistic route protection only — /dashboard and /admin without a session cookie are
 * redirected to sign-in. Real authorization happens server-side in every page and action.
 *
 * Subdomains: each host serves its section. Section paths are rewritten to internal routes
 * (app.inrent.ai/keys → /dashboard/keys); paths that belong to another section are redirected to
 * that section's host, so old links and bookmarks keep working. Redirects are temporary (307) so
 * turning subdomains off never leaves browsers holding stale permanent redirects. The one permanent
 * redirect is www.inrent.ai → inrent.ai (308), so search engines keep a single copy of each page.
 */
const hasSession = (request: NextRequest) => Boolean(getSessionCookie(request, { cookiePrefix: "inrent" }));

function signIn(request: NextRequest, returnTo: string) {
  const url = new URL(hrefFor("/sign-in"), request.url);
  url.searchParams.set("next", returnTo);
  return NextResponse.redirect(url);
}

/**
 * Email links carry `?org=<id>` (packages/services notificationActionUrl) so they open the workspace
 * they are about. Switch the active workspace cookie and redirect to the same URL without the
 * parameter. Membership is not checked here: loadWorkspace ignores an org the user does not belong to.
 * `internal` is the internal path (/dashboard/…) of the request.
 */
function switchWorkspace(request: NextRequest, internal: string) {
  const org = request.nextUrl.searchParams.get("org");
  if (org === null) return null;
  const params = new URLSearchParams(request.nextUrl.search);
  params.delete("org");
  const query = params.toString();
  const response = NextResponse.redirect(new URL(hrefFor(`${internal}${query ? `?${query}` : ""}`), request.url), 307);
  if (/^[A-Za-z0-9_-]{1,64}$/.test(org)) {
    response.cookies.set(ORG_COOKIE, org, WORKSPACE_COOKIE_OPTS);
    response.cookies.delete(PROJECT_COOKIE);
  }
  return response;
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const host = request.headers.get("host");
  const section = sectionForHost(host);

  if (section === null) {
    if (/^\/(dashboard|admin)(\/|$)/.test(pathname) && !hasSession(request)) return signIn(request, pathname + search);
    if (/^\/dashboard(\/|$)/.test(pathname)) return switchWorkspace(request, pathname) ?? NextResponse.next();
    return NextResponse.next();
  }

  const target = sectionOf(pathname);

  if (section === "www" || section === "auth") {
    if (section === "auth" && pathname === "/") return NextResponse.redirect(hrefFor("/sign-in"), 307);
    if (target !== section) return NextResponse.redirect(hrefFor(pathname + search), 307);
    // www is an alias of the root host: the same path and query, permanently, on the canonical host.
    if (isWwwHost(host)) return NextResponse.redirect(`${sectionOrigin("www")}${pathname}${search}`, 308);
    return NextResponse.next();
  }

  // app / admin / docs: an internal path for any section (including this one's own /dashboard/…)
  // is redirected to its canonical URL; anything else is a path inside this section.
  if (target !== "www") return NextResponse.redirect(hrefFor(pathname + search), 307);
  if (section !== "docs" && !hasSession(request)) return signIn(request, `${sectionOrigin(section)}${pathname}${search}`);
  const internal = internalPath(section, pathname);
  if (section === "app") {
    const switched = switchWorkspace(request, internal);
    if (switched) return switched;
  }
  const url = request.nextUrl.clone();
  url.pathname = internal;
  return NextResponse.rewrite(url);
}

export const config = {
  // Everything except API routes (/api/…), Next internals and static files (by extension, so dotted
  // page paths such as /dashboard/logs/a.b still go through the proxy). A bare /api is a page: on the
  // docs host it is the API overview (/docs/api); elsewhere next.config redirects it first.
  matcher: ["/((?!api/|_next/|__nextjs|.*\\.(?:png|jpe?g|gif|svg|ico|webp|avif|txt|xml|webmanifest|woff2?|map)$).*)"],
};
