import type { Metadata } from "next";
import type { PublicModel } from "@inrent/services";
import { formatCents } from "@/components/vps/format";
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

/** Model families named in the /models title, in this order, each only while its vendor has a usable model in the catalog. */
const TITLE_FAMILIES: Array<[vendor: string, family: string]> = [
  ["openai", "GPT"],
  ["anthropic", "Claude"],
  ["google", "Gemini"],
  ["meta", "Llama"],
  ["deepseek", "DeepSeek"],
];

/** A model a customer can call: served with INRENT credits or with their own provider key. */
function isUsable(model: Pick<PublicModel, "isDevOnly" | "availability">): boolean {
  return !model.isDevOnly && model.availability !== "unavailable";
}

export function modelsTitle(models: Array<Pick<PublicModel, "vendor" | "isDevOnly" | "availability">>): string {
  const vendors = new Set(models.filter(isUsable).map((m) => m.vendor));
  const families = TITLE_FAMILIES.filter(([v]) => vendors.has(v)).map(([, f]) => f);
  return families.length ? `AI models API — ${families.join(", ")}` : "AI models API";
}

/**
 * Whether a model page is worth indexing: the model is usable (with INRENT credits or the
 * customer's own provider key), and a model served with INRENT credits also shows a price (per
 * token or per image). A page that says "Not yet enabled" stays out of the sitemap and search results.
 */
export function isIndexableModel(model: Pick<PublicModel, "isDevOnly" | "availability" | "pricing">): boolean {
  if (!isUsable(model)) return false;
  return model.availability !== "platform" || Boolean(model.pricing?.input || model.pricing?.perImage);
}

/**
 * The /vps title. A starting price only when a plan has one (never a made-up figure), and next to
 * Linux only: the plan price is the Linux price, while Windows adds a licence and may need a larger
 * size. Windows is named only while a Windows image is in the catalog.
 */
export function vpsTitle({ fromCents, windows }: { fromCents: number | null; windows: boolean }): string {
  if (fromCents === null) return `Cloud VPS in India (Noida) — ${windows ? "Linux & Windows" : "Linux"} servers`;
  return `Cloud VPS in India (Noida) — Linux servers from ${formatCents(fromCents)}/month${windows ? ", Windows too" : ""}`;
}
