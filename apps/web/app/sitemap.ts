import type { MetadataRoute } from "next";
import { CHANGELOG } from "@/lib/changelog";
import { flatDocs, docHref } from "@/lib/docs-structure";
import { safePublicModels } from "@/lib/catalog";
import { absoluteUrl } from "@/lib/hosts";
import { LEGAL } from "@/lib/legal";
import { isIndexableModel } from "@/lib/seo";
import { SOLUTIONS } from "@/lib/solutions";

export const revalidate = 3600;

/** Legal pages and the date each one was last updated (lib/legal.ts). */
const LEGAL_PAGES: Array<[path: string, updated: string]> = [
  ["/terms", LEGAL.terms.updated],
  ["/privacy", LEGAL.privacy.updated],
  ["/acceptable-use", LEGAL.acceptableUse.updated],
  ["/cookies", LEGAL.cookies.updated],
  ["/dpa", LEGAL.dpa.updated],
];

/**
 * lastModified only where a real date exists (legal pages, the changelog, a model's verified
 * price); a made-up "now" on every URL tells crawlers nothing.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticPaths = ["", "/models", "/pricing", "/docs/api-reference", "/playground", "/vps", "/gpu", "/enterprise", "/mcp", "/agents", "/changelog", "/roadmap", "/status", "/support", "/about", "/contact", "/security"];
  const newestRelease = CHANGELOG.map((e) => e.date).sort().at(-1);
  // Only models customers can use (priced, when served with INRENT credits); the rest are noindex.
  const models = (await safePublicModels()).filter(isIndexableModel);
  return [
    ...staticPaths.map((p) => ({
      url: absoluteUrl(p || "/"),
      ...(p === "/changelog" && newestRelease ? { lastModified: newestRelease } : {}),
      changeFrequency: "weekly" as const,
      priority: p === "" ? 1 : p === "/vps" || p === "/models" || p === "/pricing" ? 0.9 : 0.7,
    })),
    ...LEGAL_PAGES.map(([p, updated]) => ({ url: absoluteUrl(p), lastModified: updated, changeFrequency: "monthly" as const, priority: 0.3 })),
    ...flatDocs().filter((d) => d.slug !== "api-reference").map((d) => ({ url: absoluteUrl(docHref(d.slug)), changeFrequency: "weekly" as const, priority: 0.6 })),
    ...SOLUTIONS.map((s) => ({ url: absoluteUrl(`/solutions/${s.slug}`), changeFrequency: "monthly" as const, priority: 0.6 })),
    ...models.map((m) => ({
      url: absoluteUrl(`/models/${m.slug}`),
      ...(m.pricing?.lastVerifiedAt ? { lastModified: m.pricing.lastVerifiedAt } : {}),
      changeFrequency: "weekly" as const,
      priority: 0.5,
    })),
  ];
}
