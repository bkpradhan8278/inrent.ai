import { describe, expect, it } from "vitest";
import { breadcrumbJsonLd, jsonLdHtml, ORGANIZATION_ID, siteJsonLd, techArticleJsonLd, vpsOffersJsonLd } from "@/lib/json-ld";
import { footerNav, site } from "@/lib/site";
import { SOLUTIONS } from "@/lib/solutions";

const plan = (name: string, priceMonthlyCents: number | null, category: "SHARED" | "DEDICATED" = "SHARED") => ({ name, category, vcpu: 2, ramMb: 4096, diskGb: 80, bandwidthGb: 2000, priceMonthlyCents });

describe("Cloud VPS offers", () => {
  it("publishes one Product per priced plan, priced in INR from the plan's own price", () => {
    const ld = vpsOffersJsonLd([plan("Small", 52900), plan("Unpriced", null), plan("Big", 104950, "DEDICATED")], true)!;
    expect(ld["@type"]).toBe("OfferCatalog");
    expect(ld.itemListElement.map((p) => p.name)).toEqual(["INRENT Cloud VPS Small", "INRENT Cloud VPS Big"]);
    expect(ld.itemListElement.map((p) => p.offers.price)).toEqual([529, 1049.5]);
    for (const p of ld.itemListElement) {
      expect(p.offers).toMatchObject({ priceCurrency: "INR", areaServed: "IN", availability: "https://schema.org/InStock", seller: { "@id": ORGANIZATION_ID } });
      expect(p.offers.priceSpecification).toMatchObject({ "@type": "UnitPriceSpecification", price: p.offers.price, priceCurrency: "INR", billingDuration: "P1M" });
    }
    expect(ld.itemListElement[0]!.description).toBe(`2 shared vCPU, 4 GB memory, 80 GB SSD and 2 TB transfer a month, in ${site.vpsRegion}.`);
    expect(ld.itemListElement[1]!.description).toMatch(/^2 dedicated vCPU/);
  });

  it("says out of stock, not in stock, while servers cannot be ordered", () => {
    const ld = vpsOffersJsonLd([plan("Small", 52900)], false)!;
    expect(ld.itemListElement[0]!.offers.availability).toBe("https://schema.org/OutOfStock");
  });

  it("publishes nothing when no plan has a price", () => {
    expect(vpsOffersJsonLd([], true)).toBeNull();
    expect(vpsOffersJsonLd([plan("Unpriced", null)], true)).toBeNull();
  });
});

describe("site structured data", () => {
  it("names the organization with only published facts", () => {
    const [org, web] = siteJsonLd()["@graph"];
    expect(org).toMatchObject({ "@type": "Organization", "@id": ORGANIZATION_ID, areaServed: "IN", description: site.description });
    expect(org!.contactPoint).toEqual([
      expect.objectContaining({ contactType: "customer support", email: site.supportEmail, areaServed: "IN", availableLanguage: ["en"] }),
      expect.objectContaining({ contactType: "sales", email: site.salesEmail }),
    ]);
    for (const k of ["address", "legalName", "foundingDate", "sameAs", "telephone", "aggregateRating"]) expect(org).not.toHaveProperty(k);
    expect(web).toMatchObject({ "@type": "WebSite", inLanguage: "en-IN", publisher: { "@id": ORGANIZATION_ID } });
    expect(web).not.toHaveProperty("potentialAction");
  });

  it("escapes '<' so a value cannot close the script tag", () => {
    const html = jsonLdHtml({ name: "</script><script>alert(1)</script>" });
    expect(html).not.toContain("<");
    expect(JSON.parse(html)).toEqual({ name: "</script><script>alert(1)</script>" });
  });

  it("numbers breadcrumb steps from 1 with absolute URLs", () => {
    const ld = breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Models", path: "/models" }]);
    expect(ld.itemListElement).toEqual([
      expect.objectContaining({ position: 1, name: "Home", item: expect.stringMatching(/^https?:\/\/.+\/$/) }),
      expect.objectContaining({ position: 2, name: "Models", item: expect.stringMatching(/^https?:\/\/.+\/models$/) }),
    ]);
  });

  it("gives a docs page no made-up modification date", () => {
    const ld = techArticleJsonLd({ title: "Cloud VPS", description: "d", section: "Getting started", path: "/docs/cloud-vps" });
    expect(ld).toMatchObject({ "@type": "TechArticle", headline: "Cloud VPS", inLanguage: "en-IN", publisher: { "@id": ORGANIZATION_ID } });
    expect(ld).not.toHaveProperty("dateModified");
  });
});

describe("footer", () => {
  it("links every solution page and Enterprise in a Solutions column", () => {
    const col = footerNav.find((c) => c.title === "Solutions");
    expect(col?.links.map((l) => l.href)).toEqual([...SOLUTIONS.map((s) => `/solutions/${s.slug}`), "/enterprise"]);
  });
});
