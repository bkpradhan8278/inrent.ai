export interface ChangelogEntry {
  date: string;
  title: string;
  tags: Array<"Cloud VPS" | "API" | "Models" | "Providers" | "Dashboard" | "SDK" | "CLI" | "Billing" | "Security" | "Infrastructure">;
  items: string[];
}

/** Release notes. Only shipped work is listed here. */
export const CHANGELOG: ChangelogEntry[] = [
  {
    date: "2026-12-08",
    title: "Cloud VPS: monthly prices and extra IP addresses",
    tags: ["Cloud VPS", "Dashboard", "API", "Billing"],
    items: [
      "Servers are paid a month in advance from your wallet. Each size has one monthly price, with a public IPv4 address included.",
      "Extra public IPv4 addresses, up to 10 on one server, when you order or later. They are set up inside the server without a restart on INRENT's images.",
      "Daily reminders from 7 days before a renewal your wallet does not cover.",
      "A server whose renewal is not paid is powered off when its paid month ends and deleted 24 hours later with its disk, snapshots and backups.",
      "A server that could not be built is refunded in full to your wallet. There is no refund once a server has been created.",
    ],
  },
  {
    date: "2026-11-28",
    title: "Cloud VPS",
    tags: ["Cloud VPS", "Dashboard", "API", "Billing"],
    items: [
      "KVM virtual servers on INRENT hardware, ordered and managed from the same console and the same wallet as the AI API. Ordering opens in each location as capacity is added; the order page shows what is available.",
      "Create a server from an image and plan with SSH keys or a generated root password; start, stop, reboot, reinstall, rename and delete it from the console.",
      "Browser console: a serial terminal and a graphical screen, with no SSH client needed. Root password reset through the guest agent.",
      "Per-server firewall rules, snapshots, optional daily backups, and resizing to another plan (disks can only grow).",
      "Paid from prepaid credits, with server charges shown next to AI spend on the billing page.",
      "Cloud VPS endpoints in the public API under /v1/compute, using API keys with compute permissions.",
    ],
  },
  {
    date: "2026-10-03",
    title: "Platform foundation",
    tags: ["API", "Dashboard", "Billing", "SDK", "CLI", "Security", "Infrastructure"],
    items: [
      "OpenAI-compatible gateway: chat completions with SSE streaming, completions, a Responses API subset, embeddings, image generation and model discovery.",
      "Routing policies (balanced, lowest cost, lowest latency, best quality), provider preferences, fallback models and automatic failover with a circuit breaker.",
      "API keys with environments, permissions, model allowlists, spend and rate limits, expiry, rotation and revocation; only HMAC digests are stored.",
      "Prepaid credits with an idempotent ledger, Stripe checkout (Razorpay-ready), opt-in auto-recharge, budgets and spending caps.",
      "Dashboard: usage analytics, request logs, billing, projects, team roles, BYOK, webhooks, MCP registry (preview), settings and data export.",
      "Provider integration modes (resale, authorized reseller, BYOK, enterprise, self-hosted, open weights) and model license verification before platform-funded serving.",
      "TypeScript and Python SDKs, the inrent CLI, OpenAPI specification and documentation.",
    ],
  },
];
