import type { MetadataRoute } from "next";
import { site } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    // Sign-in, sign-up and invite pages stay crawlable so crawlers can read their noindex tag; a
    // disallowed URL can still be listed from links, without the tag that keeps it out.
    rules: [{ userAgent: "*", allow: "/", disallow: ["/dashboard", "/admin", "/api/"] }],
    sitemap: `${site.url}/sitemap.xml`,
    host: site.url,
  };
}
