import type { PublicVpsCatalog } from "@/components/marketing/vps-catalog";
import { formatRam, formatTransfer } from "@/components/vps/format";
import { absoluteUrl } from "@/lib/hosts";
import { site } from "@/lib/site";

/** schema.org structured data. Every value here comes from site config or live catalog data, never a made-up fact. */

export const ORGANIZATION_ID = `${site.url}#organization`;
export const WEBSITE_ID = `${site.url}#website`;

/** JSON for a <script type="application/ld+json">: "<" is escaped so no value can close the tag. */
export function jsonLdHtml(data: object): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

/** The site-wide graph in the root layout. No address, legal name, founding date or social profiles: none are published. */
export function siteJsonLd() {
  const contact = (contactType: string, email: string) => ({ "@type": "ContactPoint", contactType, email, areaServed: "IN", availableLanguage: ["en"] });
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": ORGANIZATION_ID,
        name: site.name,
        url: site.url,
        logo: `${site.url}/brand/logo-512.png`,
        description: site.description,
        areaServed: "IN",
        contactPoint: [contact("customer support", site.supportEmail), contact("sales", site.salesEmail)],
      },
      { "@type": "WebSite", "@id": WEBSITE_ID, name: site.name, url: site.url, inLanguage: "en-IN", publisher: { "@id": ORGANIZATION_ID } },
    ],
  };
}

/** A BreadcrumbList; `path` is an internal path, made absolute on its section's host. */
export function breadcrumbJsonLd(items: Array<{ name: string; path: string }>) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: absoluteUrl(it.path) })),
  };
}

/** A docs page. No dateModified: the docs carry no real edit date, and "now" would be false. */
export function techArticleJsonLd({ title, description, section, path }: { title: string; description: string; section: string; path: string }) {
  const url = absoluteUrl(path);
  return {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: title,
    ...(description ? { description } : {}),
    articleSection: section,
    inLanguage: "en-IN",
    url,
    mainEntityOfPage: url,
    publisher: { "@id": ORGANIZATION_ID },
  };
}

type VpsPlan = Pick<PublicVpsCatalog["plans"][number], "name" | "category" | "vcpu" | "ramMb" | "diskGb" | "bandwidthGb" | "priceMonthlyCents">;

/**
 * The /vps size table as an OfferCatalog of Products, from the same plans and prices the table
 * shows. Null when no plan has a price, so nothing is published without one. Availability is
 * InStock only while servers can be ordered; otherwise OutOfStock (PreOrder would say an order can
 * be placed now, and it cannot).
 */
export function vpsOffersJsonLd(plans: VpsPlan[], orderable: boolean) {
  const priced = plans.filter((p): p is VpsPlan & { priceMonthlyCents: number } => p.priceMonthlyCents !== null);
  if (!priced.length) return null;
  const url = absoluteUrl("/vps");
  return {
    "@context": "https://schema.org",
    "@type": "OfferCatalog",
    name: `${site.name} Cloud VPS sizes`,
    url,
    itemListElement: priced.map((p) => {
      const price = p.priceMonthlyCents / 100;
      return {
        "@type": "Product",
        name: `${site.name} Cloud VPS ${p.name}`,
        description: `${p.vcpu} ${p.category === "DEDICATED" ? "dedicated" : "shared"} vCPU, ${formatRam(p.ramMb)} memory, ${p.diskGb} GB SSD and ${formatTransfer(p.bandwidthGb)} transfer a month, in ${site.vpsRegion}.`,
        brand: { "@type": "Brand", name: site.name },
        offers: {
          "@type": "Offer",
          price,
          priceCurrency: "INR",
          availability: orderable ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
          url,
          areaServed: "IN",
          seller: { "@id": ORGANIZATION_ID },
          priceSpecification: { "@type": "UnitPriceSpecification", price, priceCurrency: "INR", billingDuration: "P1M" },
        },
      };
    }),
  };
}
