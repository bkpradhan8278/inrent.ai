import type { Metadata } from "next";
import type { PublicModel } from "@inrent/services";
import { site } from "@/lib/site";

/**
 * The share image every page uses (app/opengraph-image.tsx). Next replaces a parent's `openGraph`
 * as a whole, so a page that sets its own drops the file-based image unless it names it again.
 */
const OG_IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: `${site.name} — ${site.tagline}` };

/**
 * Metadata for one public page: title, description, canonical URL and the Open Graph / Twitter
 * cards that go with them. `path` is the canonical: a site path ("/pricing", resolved against
 * metadataBase) or an absolute URL (docs pages, served on their own host).
 * `absoluteTitle` skips the "%s · INRENT" template, for titles that already carry the name.
 */
export function pageMeta({ title, description, path, absoluteTitle = false }: { title: string; description: string; path: string; absoluteTitle?: boolean }): Metadata {
  const shareTitle = absoluteTitle ? title : `${title} · ${site.name}`;
  return {
    title: absoluteTitle ? { absolute: title } : title,
    description,
    alternates: { canonical: path },
    openGraph: { type: "website", siteName: site.name, locale: "en_IN", url: path, title: shareTitle, description, images: [OG_IMAGE] },
    twitter: { card: "summary_large_image", title: shareTitle, description, images: [OG_IMAGE] },
  };
}

/** Model families named in the /models title, in this order, each only while its vendor has a model in the catalog. */
const TITLE_FAMILIES: Array<[vendor: string, family: string]> = [
  ["openai", "GPT"],
  ["anthropic", "Claude"],
  ["google", "Gemini"],
  ["meta", "Llama"],
  ["deepseek", "DeepSeek"],
];

export function modelsTitle(models: Array<Pick<PublicModel, "vendor" | "isDevOnly">>): string {
  const vendors = new Set(models.filter((m) => !m.isDevOnly).map((m) => m.vendor));
  const families = TITLE_FAMILIES.filter(([v]) => vendors.has(v)).map(([, f]) => f);
  return families.length ? `AI models API — ${families.join(", ")}` : "AI models API";
}

/**
 * Whether a model page is worth indexing: the same rule the page shows, so a page that says
 * "Not yet enabled" or "Input price Not published" stays out of the sitemap and search results.
 */
export function isIndexableModel(model: Pick<PublicModel, "isDevOnly" | "availability" | "pricing">): boolean {
  return !model.isDevOnly && model.availability !== "unavailable" && Boolean(model.pricing?.input);
}
