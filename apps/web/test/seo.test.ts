import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PublicModel } from "@inrent/services";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { FAQ, supportFaq } from "@/lib/faq";
import { absoluteUrl } from "@/lib/hosts";
import { LEGAL } from "@/lib/legal";
import { llmsTxt } from "@/lib/llms";
import { isIndexableModel, modelsTitle, pageMeta, vpsTitle } from "@/lib/seo";
import { site } from "@/lib/site";

// The sitemap reads the model catalog; these are the four kinds of model page.
const model = (slug: string, availability: PublicModel["availability"], input: string | null, lastVerifiedAt: string | null = null) =>
  ({ slug, isDevOnly: false, availability, pricing: input === null ? null : { input, output: input, cachedInput: null, perImage: null, source: null, lastVerifiedAt } }) as PublicModel;
const CATALOG = [
  model("acme/priced", "platform", "12.5", "2026-12-01T00:00:00.000Z"),
  model("acme/byok", "byok", null),
  model("acme/off", "unavailable", null),
  model("acme/platform-unpriced", "platform", null),
];
vi.mock("@/lib/catalog", () => ({ safePublicModels: async () => CATALOG }));

const ROOT = path.join(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

function pages(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) pages(p, out);
    else if (e.name === "page.tsx") out.push(p);
  }
  return out;
}

describe("page metadata", () => {
  it("gives each page its own canonical, share URL, locale and share image", () => {
    const meta = pageMeta({ title: "Pricing", description: "d", path: "/pricing" });
    expect(meta.title).toBe("Pricing");
    expect(meta.alternates?.canonical).toBe("/pricing");
    expect(meta.openGraph).toMatchObject({ url: "/pricing", title: "Pricing · INRENT", description: "d", locale: "en_IN", siteName: "INRENT" });
    expect(meta.openGraph?.images).toEqual([expect.objectContaining({ url: "/opengraph-image" })]);
    expect(meta.twitter).toMatchObject({ card: "summary_large_image", title: "Pricing · INRENT", description: "d" });
  });

  it("keeps an absolute title and an absolute (docs host) canonical as given", () => {
    const meta = pageMeta({ title: "INRENT — home", description: "d", path: "https://docs.example/x", absoluteTitle: true });
    expect(meta.title).toEqual({ absolute: "INRENT — home" });
    expect(meta.openGraph).toMatchObject({ title: "INRENT — home", url: "https://docs.example/x" });
  });

  it("every public page and docs page builds its metadata with pageMeta", () => {
    const files = [...pages("app/(marketing)"), ...pages("app/docs")];
    expect(files.length).toBeGreaterThan(20);
    const missing = files.filter((f) => !read(f).includes("pageMeta(")).map((f) => f.replaceAll("\\", "/"));
    expect(missing).toEqual([]);
  });

  it("only the home page claims the canonical '/', and the root layout sets no robots", () => {
    const layout = read("app/layout.tsx");
    expect(layout).not.toMatch(/canonical:/);
    expect(layout).not.toMatch(/robots:/);
    expect(layout).toContain('lang="en-IN"');
    expect(read("app/(marketing)/page.tsx")).toContain('path: "/"');
  });

  it("the 404 page and the sign-in pages are noindex", () => {
    for (const f of ["app/not-found.tsx", "app/(auth)/layout.tsx"]) expect(read(f)).toContain("robots: { index: false }");
  });

  it("robots.txt lets crawlers reach the noindex auth pages but not the console", () => {
    const rules = robots().rules;
    const disallow = (Array.isArray(rules) ? rules[0] : rules)?.disallow;
    expect(disallow).toEqual(expect.arrayContaining(["/dashboard", "/admin", "/api/"]));
    expect(disallow).not.toEqual(expect.arrayContaining(["/sign-in"]));
    expect(disallow).not.toEqual(expect.arrayContaining(["/sign-up"]));
    expect(disallow).not.toEqual(expect.arrayContaining(["/invite"]));
  });

  it("the site description is short and says India and INR", () => {
    expect(site.description.length).toBeLessThanOrEqual(160);
    expect(site.description).toMatch(/India/);
    expect(site.description).toMatch(/INR/);
  });

  it("the site description does not name Windows: it is static, and Windows depends on the catalog", () => {
    expect(site.description).not.toMatch(/Windows/i);
  });

  it("the GPU Cloud title claims no location for a product that is not live", () => {
    expect(read("app/(marketing)/gpu/page.tsx")).not.toMatch(/title: "[^"]*India/);
  });
});

describe("models title", () => {
  const m = (vendor: string, availability: PublicModel["availability"] = "platform", isDevOnly = false) => ({ vendor, availability, isDevOnly });

  it("names only model families whose vendor is in the catalog", () => {
    expect(modelsTitle([m("openai"), m("deepseek", "byok"), m("qwen")])).toBe("AI models API — GPT, DeepSeek");
  });

  it("ignores dev-only models and falls back to no names", () => {
    expect(modelsTitle([m("anthropic", "platform", true)])).toBe("AI models API");
    expect(modelsTitle([])).toBe("AI models API");
  });

  it("does not name a family whose models are all not yet enabled", () => {
    expect(modelsTitle([m("openai"), m("anthropic", "unavailable"), m("anthropic", "unavailable")])).toBe("AI models API — GPT");
  });
});

describe("model indexing", () => {
  it("indexes a usable model: with your own key, or with INRENT credits at a published price", () => {
    expect(CATALOG.map(isIndexableModel)).toEqual([true, true, false, false]);
    expect(isIndexableModel({ ...CATALOG[0]!, isDevOnly: true })).toBe(false);
  });

  it("counts a per-image price as published, for image models", () => {
    const image = model("acme/image", "platform", null);
    expect(isIndexableModel({ ...image, pricing: { input: null, output: null, cachedInput: null, perImage: "3.5", source: null, lastVerifiedAt: null } })).toBe(true);
  });

  it("the model page marks the others noindex with the same rule", () => {
    expect(read("app/(marketing)/models/[...slug]/page.tsx")).toMatch(/isIndexableModel\(model\) \? meta : \{ \.\.\.meta, robots: \{ index: false/);
  });
});

describe("sitemap", () => {
  it("lists only indexable models, with their price verification date when they have one", async () => {
    const entries = await sitemap();
    const models = entries.filter((e) => e.url.includes("/models/"));
    expect(models).toEqual([
      { url: absoluteUrl("/models/acme/priced"), lastModified: "2026-12-01T00:00:00.000Z", changeFrequency: "weekly", priority: 0.5 },
      { url: absoluteUrl("/models/acme/byok"), changeFrequency: "weekly", priority: 0.5 },
    ]);
  });

  it("dates only what has a real date: legal pages and the changelog", async () => {
    const entries = await sitemap();
    const terms = entries.find((e) => e.url === absoluteUrl("/terms"));
    expect(terms).toEqual({ url: absoluteUrl("/terms"), lastModified: LEGAL.terms.updated, changeFrequency: "monthly", priority: 0.3 });
    expect(entries.find((e) => e.url === absoluteUrl("/changelog"))?.lastModified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(entries.find((e) => e.url === absoluteUrl("/pricing"))).not.toHaveProperty("lastModified");
    expect(entries.filter((e) => e.lastModified instanceof Date)).toEqual([]);
  });
});

describe("llms.txt", () => {
  const plan = (name: string, priceMonthlyCents: number, category = "SHARED") => ({ name, category, vcpu: 2, ramMb: 4096, diskGb: 80, priceMonthlyCents }) as never;

  it("gives the API base URL, the key pages, docs and solutions as absolute links", () => {
    const text = llmsTxt(null);
    expect(text).toContain(site.apiBaseUrl);
    expect(text).toContain("Indian rupees (INR)");
    for (const p of ["/vps", "/pricing", "/models", "/docs/quickstart", "/support", "/solutions/openai-compatible-api"]) expect(text).toContain(`(${absoluteUrl(p)})`);
  });

  it("lists Cloud VPS sizes with their catalog price, and nothing when there is no catalog", () => {
    const text = llmsTxt({ plans: [plan("Small", 52900), plan("Big", 104950, "DEDICATED")], orderable: false });
    expect(text).toContain("- Small: 2 shared vCPU, 4 GB memory, 80 GB SSD, ₹529 a month");
    expect(text).toContain("- Big: 2 dedicated vCPU, 4 GB memory, 80 GB SSD, ₹1,049.50 a month");
    expect(text).toContain("until then these sizes cannot be created");
    expect(llmsTxt(null)).not.toMatch(/₹|Cloud VPS sizes/);
  });

  it("is served on every host, the docs host included: the proxy does not touch .txt files", () => {
    expect(read("app/llms.txt/route.ts")).toContain("safeVpsCatalog()");
  });
});

describe("support FAQ", () => {
  it("answers where servers are and which currency, from site facts", () => {
    const qs = FAQ.map((f) => f.q);
    expect(qs).toContain("Where are INRENT Cloud VPS servers?");
    expect(FAQ.find((f) => f.q === "Where are INRENT Cloud VPS servers?")?.a).toContain(site.vpsRegion);
    expect(FAQ.find((f) => f.q === "Which currency do you bill in?")?.a).toMatch(/Indian rupees \(INR\).*prepaid/);
  });

  it("asks about Windows only while a Windows image is in the catalog, named as the catalog names it, without an amount", () => {
    expect(supportFaq([{ name: "Ubuntu 24.04", family: "ubuntu" }])).toBe(FAQ);
    // The support page renders (and marks up as FAQPage) this list, not the static one.
    expect(read("app/(marketing)/support/page.tsx")).toMatch(/const faq = supportFaq\(/);
    const faq = supportFaq([{ name: "Ubuntu 24.04", family: "ubuntu" }, { name: "Windows Server 2022", family: "windows" }]);
    const i = faq.findIndex((f) => f.q === "Do you offer Windows VPS?");
    expect(faq[i - 1]?.q).toBe("Where are INRENT Cloud VPS servers?");
    expect(faq[i]?.a).toContain("Windows Server 2022 image");
    expect(faq[i]?.a).toContain("licence");
    expect(faq[i]?.a.replace("Windows Server 2022", "")).not.toMatch(/₹|\d/);
  });

  it("never promises payment methods or invoices that are not live", () => {
    for (const f of supportFaq([{ name: "Windows Server 2022", family: "windows" }])) expect(`${f.q} ${f.a}`).not.toMatch(/\b(UPI|GST|card)\b/i);
  });
});

describe("Cloud VPS title", () => {
  it("puts the starting price next to Linux only, and names Windows only while it is in the catalog", () => {
    expect(vpsTitle({ fromCents: 52900, windows: true })).toBe("Cloud VPS in India (Noida) — Linux servers from ₹529/month, Windows too");
    expect(vpsTitle({ fromCents: 52900, windows: false })).toBe("Cloud VPS in India (Noida) — Linux servers from ₹529/month");
  });

  it("names no price without a priced plan", () => {
    expect(vpsTitle({ fromCents: null, windows: true })).toBe("Cloud VPS in India (Noida) — Linux & Windows servers");
    expect(vpsTitle({ fromCents: null, windows: false })).toBe("Cloud VPS in India (Noida) — Linux servers");
  });

  it("the /vps page builds its title from the catalog with vpsTitle", () => {
    expect(read("app/(marketing)/vps/page.tsx")).toMatch(/title: vpsTitle\(\{ fromCents: cheapestPricedPlan\(catalog\)/);
  });
});
