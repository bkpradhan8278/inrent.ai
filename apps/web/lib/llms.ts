import { formatCents, formatRam } from "@/components/vps/format";
import type { PublicVpsCatalog } from "@/components/marketing/vps-catalog";
import { docHref, flatDocs } from "@/lib/docs-structure";
import { absoluteUrl } from "@/lib/hosts";
import { site } from "@/lib/site";
import { SOLUTIONS } from "@/lib/solutions";

/**
 * /llms.txt (llmstxt.org): a plain markdown map of the site for AI assistants and crawlers.
 * Facts only, and every Cloud VPS price comes from the live catalog: with no catalog the sizes
 * are listed without prices, never with made-up ones.
 */
export function llmsTxt(catalog: Pick<PublicVpsCatalog, "plans" | "orderable"> | null): string {
  const link = (title: string, path: string, note?: string) => `- [${title}](${absoluteUrl(path)})${note ? `: ${note}` : ""}`;
  const plans = catalog?.plans ?? [];
  const sizes = plans.map((p) => `- ${p.name}: ${p.vcpu} ${p.category === "DEDICATED" ? "dedicated" : "shared"} vCPU, ${formatRam(p.ramMb)} memory, ${p.diskGb} GB SSD${p.priceMonthlyCents !== null ? `, ${formatCents(p.priceMonthlyCents)} a month` : ""}`);

  return [
    `# ${site.name}`,
    "",
    `> ${site.description}`,
    "",
    `${site.name} bills in Indian rupees (INR) from a prepaid wallet. One account and one wallet cover the AI API and Cloud VPS.`,
    "",
    `- AI API: OpenAI-compatible. Base URL: ${site.apiBaseUrl}. The official OpenAI SDKs work by changing the base URL and API key.`,
    `- Cloud VPS: KVM servers with root access in the ${site.vpsRegion} region, with one public IPv4 address included in the monthly price.`,
    `- Support: ${site.supportEmail}. Sales: ${site.salesEmail}. Security reports: ${site.securityEmail}.`,
    "",
    "## Key pages",
    "",
    link("Cloud VPS", "/vps", `servers in ${site.vpsRegion}, sizes and monthly prices in INR`),
    link("Pricing", "/pricing", "model prices and how prepaid INR credits work"),
    link("Models", "/models", "the model catalog with availability and prices"),
    link("Quickstart", docHref("quickstart"), "first API request"),
    link("Support & FAQ", "/support"),
    "",
    "## Docs",
    "",
    ...flatDocs().map((d) => link(d.title, docHref(d.slug), d.section)),
    "",
    "## Solutions",
    "",
    ...SOLUTIONS.map((s) => link(s.title, `/solutions/${s.slug}`)),
    ...(sizes.length
      ? [
          "",
          "## Cloud VPS sizes",
          "",
          `Prices are per month in Indian rupees, paid in advance from the wallet, with one public IPv4 address included. ${catalog?.orderable ? "Which sizes can be created depends on capacity, shown in the console when you order." : "Ordering opens as capacity comes online; until then these sizes cannot be created."}`,
          "",
          ...sizes,
        ]
      : []),
    "",
  ].join("\n");
}
