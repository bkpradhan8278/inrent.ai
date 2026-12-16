import { jsonLdHtml } from "@/lib/json-ld";

/** Structured data for search engines, server-rendered. Renders nothing for null. */
export function JsonLd({ data }: { data: object | null }) {
  if (!data) return null;
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(data) }} />;
}
