import { safeVpsCatalog } from "@/components/marketing/vps-catalog";
import { llmsTxt } from "@/lib/llms";

// Like the sitemap: rebuilt at most hourly, so catalog prices stay current.
export const revalidate = 3600;

/**
 * /llms.txt on every host: the proxy matcher skips .txt files, so docs.inrent.ai/llms.txt is
 * served by this route too, with the same absolute links.
 */
export async function GET() {
  return new Response(llmsTxt(await safeVpsCatalog()), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
