import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import { modelsTitle, pageMeta } from "@/lib/seo";
import { site } from "@/lib/site";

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
});

describe("models title", () => {
  it("names only model families whose vendor is in the catalog", () => {
    expect(modelsTitle([{ vendor: "openai", isDevOnly: false }, { vendor: "deepseek", isDevOnly: false }, { vendor: "qwen", isDevOnly: false }])).toBe("AI models API — GPT, DeepSeek");
  });

  it("ignores dev-only models and falls back to no names", () => {
    expect(modelsTitle([{ vendor: "anthropic", isDevOnly: true }])).toBe("AI models API");
    expect(modelsTitle([])).toBe("AI models API");
  });
});
