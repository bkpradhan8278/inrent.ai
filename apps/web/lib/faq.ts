import { isWindowsImage } from "@inrent/core";
import { site } from "@/lib/site";

type Faq = { q: string; a: string };

const VPS_LOCATION_Q = "Where are INRENT Cloud VPS servers?";

export const FAQ: Faq[] = [
  { q: "What is INRENT?", a: "INRENT is a developer platform with one account and one wallet for an OpenAI-compatible API to many AI models and for Cloud VPS, KVM Linux servers with root access. Billing, routing, fallback, request logs and spend controls are built in. GPU Cloud is on our roadmap." },
  { q: "How does the API work?", a: "You send requests to the INRENT base URL with your INRENT API key, using the OpenAI request format. INRENT authenticates the key, checks limits and credits, routes the request to an eligible provider, normalizes the response and records usage." },
  { q: "Which models are supported?", a: "The catalog lists every model and whether it is available with INRENT credits, with your own provider key, or not yet enabled. Models are enabled only after their provider terms, license and pricing are verified." },
  { q: "Is INRENT OpenAI compatible?", a: "Yes. The official OpenAI SDKs work by changing the base URL and API key. Chat completions (including streaming), embeddings, image generation and model listing follow the OpenAI format." },
  { q: "How do API keys work?", a: "Keys belong to a project and carry an environment (development, staging, production), permissions and optional limits. The full key is shown once; we store only a keyed hash, so lost keys must be rotated." },
  { q: "How is billing calculated?", a: "Platform-funded requests are charged from prepaid credits using the provider-reported token counts multiplied by the model's published price, which includes the platform fee. Costs are calculated on the server and shown per request." },
  { q: "Which currency do you bill in?", a: "Indian rupees (INR). Your INRENT wallet is prepaid: you add credits first, and AI requests and Cloud VPS servers are paid from the same wallet." },
  { q: "Can I use my own API key?", a: "Yes, for providers that support it. Add your provider key under BYOK; it is encrypted at rest and never displayed again. BYOK usage is billed by the provider directly." },
  { q: "Do you store prompts?", a: "Not by default. Prompt and response logging are off unless an organization owner turns them on, retention is configurable, and zero-retention mode disables payload storage entirely. Request metadata (model, tokens, cost, latency) is kept for billing and analytics." },
  { q: "What data is logged?", a: "For every request: request ID, timestamps, model, provider, status, token counts, cost, latency and routing decisions, plus a one-way hash of the client IP for abuse prevention. Payloads only if you opt in." },
  { q: "What is MCP?", a: "The Model Context Protocol connects AI models to tools and data sources. INRENT's MCP registry (preview) lets you register servers with least-privilege permissions, approvals and audit logs; tool execution through the gateway is on the roadmap." },
  { q: "What is Cloud VPS?", a: "KVM virtual Linux servers on INRENT-operated hardware, with root access, a public IPv4 address, a cloud firewall, snapshots, optional daily backups, resizing and a browser console. You create and manage them in the same console as the AI API." },
  { q: VPS_LOCATION_Q, a: `In our ${site.vpsRegion} region. Every Cloud VPS server runs there, on INRENT-operated hardware, and is billed in Indian rupees (INR).` },
  { q: "How is Cloud VPS billed?", a: "A month in advance, from the same wallet as your AI usage. Each size has one monthly price that includes a public IPv4 address. The first month is taken when you order, so your wallet has to cover it. The server then renews every month, also while it is powered off, because its disk and address stay reserved." },
  { q: "What happens if my wallet cannot pay a server's renewal?", a: "We remind you every day from 7 days before the renewal. If the wallet still does not cover it when the paid month ends, the server is powered off. 24 hours later it is deleted with its disk, snapshots and backups, and its IP addresses are released. This cannot be undone. Add enough credits before then and it starts again automatically, usually within ten minutes." },
  { q: "Can I get a refund for a Cloud VPS server?", a: "Once a server has been created there is no refund, also not for the rest of the month if you delete it early. If we could not build your server, everything you paid for it goes back to your wallet automatically." },
  { q: "Can a server have more than one IP address?", a: "Yes. One public IPv4 address is included, and a server can have up to 10 in all while extra addresses are on sale and free in its location. You add them when you order or later on the server's page. Each extra address is paid monthly; the price is shown on the Cloud VPS page and before you buy. Coupons and offers do not apply to extra addresses." },
  { q: "What is GPU Cloud?", a: "A planned INRENT product for renting GPUs and deploying models from the same account. It is not live yet — you can join the waitlist." },
  { q: "Can I rent GPUs?", a: "Not yet. GPU Cloud is in development and nothing is available for rent today. Join the waitlist to hear when it opens." },
  { q: "Can I deploy my own model?", a: "Self-hosted model deployment is on the roadmap. Today, open-weight models can be served from INRENT-operated endpoints once their licenses are verified, and you can route to your own OpenAI-compatible endpoints through enterprise arrangements." },
  { q: "Is INRENT enterprise-ready?", a: "INRENT is designed for enterprise security — RBAC, audit logs, spend controls, encrypted secrets and data-retention controls are available today. SSO, dedicated deployments and data residency are on the roadmap. We do not currently hold third-party certifications such as SOC 2." },
];

/**
 * The support page's questions, with "Do you offer Windows VPS?" only while a Windows image is in
 * the Cloud VPS catalog (named as the catalog names it). The licence amount is never stated here:
 * it depends on the size and is shown before ordering.
 */
export function supportFaq(images: ReadonlyArray<{ name: string; family: string }>): Faq[] {
  const windows = images.find(isWindowsImage);
  if (!windows) return FAQ;
  const at = FAQ.findIndex((f) => f.q === VPS_LOCATION_Q) + 1;
  const answer: Faq = {
    q: "Do you offer Windows VPS?",
    a: `Yes. Choose the ${windows.name} image when you order a Cloud VPS server. A separate monthly Windows licence charge applies unless a size's price includes it; the console shows it for each size before you order.`,
  };
  return [...FAQ.slice(0, at), answer, ...FAQ.slice(at)];
}
