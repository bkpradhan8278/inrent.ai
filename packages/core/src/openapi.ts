/**
 * OpenAPI 3.1 description of the public INRENT API. Served by the gateway at /openapi.json
 * and rendered by the docs API reference. Keep in sync with apps/gateway routes.
 */

const errorRef = { $ref: "#/components/schemas/Error" };
const errorResponses = {
  "400": { description: "Invalid request", content: { "application/json": { schema: errorRef } } },
  "401": { description: "Missing, invalid, revoked or expired API key", content: { "application/json": { schema: errorRef } } },
  "402": { description: "Insufficient credits or budget exceeded", content: { "application/json": { schema: errorRef } } },
  "403": { description: "Permission denied or model not allowed", content: { "application/json": { schema: errorRef } } },
  "404": { description: "Model not found", content: { "application/json": { schema: errorRef } } },
  "429": { description: "Rate limit exceeded (see retry-after and x-ratelimit-* headers)", content: { "application/json": { schema: errorRef } } },
  "502": { description: "Upstream provider error after fallbacks", content: { "application/json": { schema: errorRef } } },
  "503": { description: "No eligible provider is available for the model", content: { "application/json": { schema: errorRef } } },
};

const routing = {
  type: "object",
  description: "INRENT routing extension. Ignored by other OpenAI-compatible servers.",
  properties: {
    route: { type: "string", enum: ["balanced", "lowest_cost", "lowest_latency", "best_quality"] },
    providers: {
      type: "object",
      properties: {
        order: { type: "array", items: { type: "string" }, description: "Providers to try first, in order." },
        only: { type: "array", items: { type: "string" } },
        ignore: { type: "array", items: { type: "string" } },
        allow_fallbacks: { type: "boolean", default: true },
      },
    },
    fallback_models: { type: "array", items: { type: "string" }, maxItems: 4 },
  },
};

// ── Cloud VPS (/v1/compute) ──────────────────────────────────────────────────
//
// Every response is wrapped: a single object as { data: … } (plus warning when a one-time root
// password is included) and a collection as { object: "list", data: […] }. The schemas below declare
// exactly the fields the gateway returns (apps/gateway/src/routes/compute.ts); a gateway test
// checks real responses against them.

type VpsErrorCode = "400" | "402" | "403" | "404" | "409" | "429" | "503";
const vpsErrors = {
  "400": { description: "Invalid request body or parameter", content: { "application/json": { schema: errorRef } } },
  "402": { description: "Not enough credits in the wallet", content: { "application/json": { schema: errorRef } } },
  "403": { description: "Key lacks compute:read / compute:write, or the key's creator is no longer allowed", content: { "application/json": { schema: errorRef } } },
  "404": { description: "Not found in your organization", content: { "application/json": { schema: errorRef } } },
  "409": { description: "Another operation is running, or the server is in the wrong state", content: { "application/json": { schema: errorRef } } },
  "429": { description: "Rate limit exceeded (see retry-after)", content: { "application/json": { schema: errorRef } } },
  "503": { description: "No capacity or free public IPv4 address in the region", content: { "application/json": { schema: errorRef } } },
} as const;
const vpsErr = (...codes: VpsErrorCode[]) => Object.fromEntries(codes.map((c) => [c, vpsErrors[c]])) as Partial<Record<VpsErrorCode, { description: string }>>;
/** 403 for operations that add charges: also refused for keys with a spend limit (key_spend_limit_not_supported). */
const chargeable403 = {
  "403": {
    description: "Key lacks compute:write, the key's creator is no longer allowed, or the key has a spend limit (key_spend_limit_not_supported)",
    content: { "application/json": { schema: errorRef } },
  },
} as const;
const VPS = ["Cloud VPS"] as const;
const serverId = { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } } as const;
const snapshotId = { name: "sid", in: "path", required: true, schema: { type: "string", format: "uuid" } } as const;
const jsonBody = <T extends Record<string, unknown>>(schema: T) => ({ required: true, content: { "application/json": { schema } } }) as const;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (description: string, schema: Record<string, unknown>) => ({ description, content: { "application/json": { schema } } });
/** A response whose body is the named component schema (a { data: … } envelope). */
const one = (description: string, schema: string) => json(description, ref(schema));
/** { object: "list", data: [<item>] } */
const many = (description: string, item: string) =>
  json(description, { type: "object", required: ["object", "data"], additionalProperties: false, properties: { object: { const: "list" }, data: { type: "array", items: ref(item) } } });

const computePaths = {
  "/compute/regions": {
    get: { tags: VPS, operationId: "listComputeRegions", summary: "List regions (compute:read)", description: "Enabled regions and what can be ordered there right now. available_plans is empty (and custom_available false) when the region has no free capacity or public IPv4 addresses.", responses: { "200": many("Regions", "Region"), ...vpsErr("403", "429") } },
  },
  "/compute/images": {
    get: { tags: VPS, operationId: "listComputeImages", summary: "List operating system images (compute:read)", responses: { "200": many("Images", "Image"), ...vpsErr("403", "429") } },
  },
  "/compute/plans": {
    get: { tags: VPS, operationId: "listComputePlans", summary: "List plans and prices (compute:read)", description: "Plans with on_sale=false have no price yet and cannot be ordered.", responses: { "200": many("Plans", "Plan"), ...vpsErr("403", "429") } },
  },
  "/compute/custom-sizes": {
    get: {
      tags: VPS,
      operationId: "getComputeCustomSizes",
      summary: "Custom sizes on sale (compute:read)",
      description:
        "Instead of a plan, a server can have a custom size: you choose the vCPUs, memory and SSD within these limits (shared CPU only; Windows starts at 2 vCPU and 2 GB). available is false while INRENT does not sell custom sizes. Get the exact price of a size from GET /compute/quote.",
      responses: { "200": one("Custom size limits and the smallest size's price", "CustomSizesResponse"), ...vpsErr("403", "429") },
    },
  },
  "/compute/offers": {
    get: {
      tags: VPS,
      operationId: "listComputeOffers",
      summary: "List automatic offers (compute:read)",
      description:
        "Offers open now. An offer applies by itself, with no code, to new servers it fits (the one with the largest monthly saving). A coupon code given with the order replaces it. Coupon codes are never listed.",
      responses: { "200": many("Offers", "Offer"), ...vpsErr("403", "429") },
    },
  },
  "/compute/quote": {
    get: {
      tags: VPS,
      operationId: "quoteServer",
      summary: "Price a new server (compute:read)",
      description:
        "What POST /compute/servers would cost now: the list price, the coupon (or else the best automatic offer that fits), the extra IPv4 addresses, what is charged now, what the next month costs and when the discount ends. Every price includes one public IPv4 address. Give plan, or vcpu, ram_gb and disk_gb for a custom size. A coupon that cannot be used is reported in coupon_error (the price is then shown without it); a size that cannot be ordered is a 400 (or 503 when custom sizes are not on sale).",
      parameters: [
        { name: "plan", in: "query", schema: { type: "string" }, description: "Plan slug from GET /compute/plans" },
        { name: "vcpu", in: "query", schema: { type: "integer" }, description: "Custom size: vCPUs" },
        { name: "ram_gb", in: "query", schema: { type: "integer" }, description: "Custom size: memory in GB" },
        { name: "disk_gb", in: "query", schema: { type: "integer" }, description: "Custom size: SSD in GB" },
        { name: "image", in: "query", schema: { type: "string" }, description: "Image slug: Windows adds its licence, and the image's minimums are checked" },
        { name: "region", in: "query", schema: { type: "string" }, description: "Region slug: fits_region says whether the size fits there now" },
        { name: "coupon", in: "query", schema: { type: "string" }, description: "A coupon code to check and apply" },
        { name: "extra_ips", in: "query", schema: { type: "integer", minimum: 0, maximum: 9 }, description: "Extra public IPv4 addresses (default 0). Never discounted" },
      ],
      responses: { "200": one("Quote", "QuoteResponse"), ...vpsErr("400", "403", "429", "503") },
    },
  },
  "/compute/servers": {
    get: { tags: VPS, operationId: "listServers", summary: "List servers (compute:read)", responses: { "200": many("Servers", "Server"), ...vpsErr("403", "429") } },
    post: {
      tags: VPS,
      operationId: "createServer",
      summary: "Create a server (compute:write)",
      description:
        "Paid monthly in advance: the first month, extra IPv4 addresses included, is charged to the organization's wallet with the order (402 insufficient_credits when it is short). Refunded in full if the server cannot be built. It renews every month from the wallet; if the wallet does not cover a renewal, the server is powered off when the paid month ends and then deleted with all its data, normally 24 hours later. extra_ips adds up to 9 public IPv4 addresses to the one included; coupons and offers never apply to them. Give plan, or custom for a custom size. coupon applies a coupon code; without one, the best automatic offer that fits applies by itself. A coupon that cannot be used is a 400 whose code says why (coupon_not_found, coupon_inactive, coupon_not_started, coupon_expired, coupon_not_applicable, coupon_used_up, coupon_already_used, coupon_new_customers_only). Returns 201 while the server is still provisioning: poll GET /compute/servers/{id} until status is running. root_password is in this response only. Keys with a spend limit are refused (403 key_spend_limit_not_supported): a key's spend limit applies to AI requests only and cannot cap server charges.",
      requestBody: jsonBody(ref("ServerCreateRequest")),
      responses: { "201": one("Created (provisioning), with the one-time root_password", "ServerCreatedResponse"), ...vpsErr("400", "402"), ...chargeable403, ...vpsErr("409", "429", "503") },
    },
  },
  "/compute/servers/{id}": {
    get: { tags: VPS, operationId: "getServer", summary: "Retrieve a server (compute:read)", parameters: [serverId], responses: { "200": one("Server", "ServerResponse"), ...vpsErr("403", "404", "429") } },
    patch: {
      tags: VPS,
      operationId: "renameServer",
      summary: "Rename a server (compute:write)",
      description: "Changes the name shown in the console and the API. The hostname inside the server is not changed.",
      parameters: [serverId],
      requestBody: jsonBody({ type: "object", required: ["name"], properties: { name: { type: "string", description: "Lowercase letters, digits and hyphens, 1-63 characters" } } }),
      responses: { "200": one("Renamed", "ServerResponse"), ...vpsErr("400", "403", "404", "409", "429") },
    },
    delete: { tags: VPS, operationId: "deleteServer", summary: "Delete a server (compute:write)", description: "Destroys the server, its disk, its snapshots and its backups, and releases its IP addresses. This cannot be undone. There is no refund for the rest of the paid month.", parameters: [serverId], responses: { "202": one("Deleting", "StatusResponse"), ...vpsErr("403", "404", "409", "429") } },
  },
  "/compute/servers/{id}/actions": {
    get: { tags: VPS, operationId: "listServerActions", summary: "Recent operations on a server (compute:read)", parameters: [serverId], responses: { "200": many("The 20 most recent operations", "ServerOperation"), ...vpsErr("403", "404", "429") } },
    post: {
      tags: VPS,
      operationId: "serverAction",
      summary: "Power and reinstall actions (compute:write)",
      description: "start, stop (graceful shutdown), reboot, force_stop, or reinstall with an image. Reinstall erases the disk and its snapshots and returns a new one-time root_password. Actions are queued: 202 means accepted.",
      parameters: [serverId],
      requestBody: jsonBody(ref("ServerAction")),
      responses: { "202": one("Queued", "QueuedActionResponse"), ...vpsErr("400", "403", "404", "409", "429", "503") },
    },
  },
  "/compute/servers/{id}/actions/{action_id}": {
    get: {
      tags: VPS,
      operationId: "getServerAction",
      summary: "Status of one operation (compute:read)",
      parameters: [serverId, { name: "action_id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
      responses: { "200": one("queued, running, done or failed", "ServerOperationStatusResponse"), ...vpsErr("403", "404", "429") },
    },
  },
  "/compute/servers/{id}/metrics": {
    get: {
      tags: VPS,
      operationId: "getServerMetrics",
      summary: "CPU, memory, disk and network metrics (compute:read)",
      parameters: [serverId, { name: "range", in: "query", schema: { type: "string", enum: ["1h", "6h", "24h", "7d"], default: "1h" } }],
      responses: { "200": one("Averaged points, at most about 180 per range", "ServerMetricsResponse"), ...vpsErr("400", "403", "404", "429") },
    },
  },
  "/compute/servers/{id}/firewall": {
    get: { tags: VPS, operationId: "getServerFirewall", summary: "Get the inbound firewall (compute:read)", parameters: [serverId], responses: { "200": one("Firewall", "FirewallResponse"), ...vpsErr("403", "404", "429") } },
    put: {
      tags: VPS,
      operationId: "setServerFirewall",
      summary: "Replace the inbound firewall (compute:write)",
      description: "Replaces the whole allow-list (up to 50 rules). With enabled=true, inbound traffic that no rule allows is dropped. Outbound traffic is always allowed.",
      parameters: [serverId],
      requestBody: jsonBody(ref("FirewallRequest")),
      responses: { "200": one("Saved", "FirewallResponse"), ...vpsErr("400", "403", "404", "409", "429") },
    },
  },
  "/compute/servers/{id}/snapshots": {
    get: { tags: VPS, operationId: "listServerSnapshots", summary: "List snapshots and backups (compute:read)", parameters: [serverId], responses: { "200": many("Snapshots and backups, newest first", "Snapshot"), ...vpsErr("403", "404", "429") } },
    post: {
      tags: VPS,
      operationId: "createServerSnapshot",
      summary: "Take a snapshot (compute:write)",
      description: "How many snapshots a server can keep is set by INRENT (403 when the server already has that many). Snapshots live with the server's disk, so a reinstall deletes them. 503 when snapshots are unavailable for a while.",
      parameters: [serverId],
      requestBody: jsonBody({ type: "object", properties: { name: { type: "string", description: "Up to 60 characters. A dated name is used when omitted." } } }),
      responses: { "202": one("Creating", "SnapshotAcceptedResponse"), ...vpsErr("403", "404", "409", "429") },
    },
  },
  "/compute/servers/{id}/snapshots/{sid}/restore": {
    post: { tags: VPS, operationId: "restoreServerSnapshot", summary: "Restore a snapshot or backup (compute:write)", description: "Rolls the disk back. Data written since the snapshot was taken is lost.", parameters: [serverId, snapshotId], responses: { "202": one("Restoring", "StatusResponse"), ...vpsErr("403", "404", "409", "429") } },
  },
  "/compute/servers/{id}/snapshots/{sid}": {
    delete: { tags: VPS, operationId: "deleteServerSnapshot", summary: "Delete a snapshot or backup (compute:write)", parameters: [serverId, snapshotId], responses: { "202": one("Deleting", "StatusResponse"), ...vpsErr("403", "404", "409", "429") } },
  },
  "/compute/servers/{id}/ips": {
    post: {
      tags: VPS,
      operationId: "addServerIps",
      summary: "Add public IPv4 addresses (compute:write)",
      description:
        "Buys extra addresses for a running or stopped server (10 addresses per server at most). A full month for each is charged now; they then renew together with the server, and the first renewal charges only the days not paid yet. They are set up inside the server without a restart: configured turns true, or note says why it has to be done by hand. Send an Idempotency-Key to retry safely: the same key returns the first purchase and charges nothing. Keys with a spend limit are refused (403 key_spend_limit_not_supported).",
      parameters: [serverId, { name: "Idempotency-Key", in: "header", schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$" }, description: "One per purchase" }],
      requestBody: jsonBody({ type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 9, default: 1 } } }),
      responses: { "201": one("Added", "IpsAddedResponse"), ...vpsErr("400", "402"), ...chargeable403, ...vpsErr("404", "409", "429", "503") },
    },
  },
  "/compute/servers/{id}/ips/{ip_id}": {
    delete: {
      tags: VPS,
      operationId: "removeServerIp",
      summary: "Remove an extra IPv4 address (compute:write)",
      description: "The primary address cannot be removed. The address may go to another customer. There is no refund for the rest of its paid month.",
      parameters: [serverId, { name: "ip_id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
      responses: { "202": one("Removing", "IpRemovedResponse"), ...vpsErr("400", "403", "404", "409", "429") },
    },
  },
  "/compute/servers/{id}/backups": {
    put: {
      tags: VPS,
      operationId: "setServerBackups",
      summary: "Turn daily backups on or off (compute:write)",
      description: "Backups add a surcharge to the server price. Turning them on charges the part of the paid month that is left (charged_inr); later months are charged with the renewal. There is no refund when they are turned off. Turning backups off stops new backups; the automatic backups already kept are deleted 7 days later unless backups are turned on again (manual backups are kept). Keys with a spend limit cannot turn backups on (403 key_spend_limit_not_supported); they can turn them off.",
      parameters: [serverId],
      requestBody: jsonBody({ type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } }),
      responses: { "200": one("Saved", "BackupsResponse"), ...vpsErr("400", "402"), ...chargeable403, ...vpsErr("404", "409", "429") },
    },
    post: { tags: VPS, operationId: "backupServerNow", summary: "Take a backup now (compute:write)", description: "Backups must be turned on. One manual backup per hour.", parameters: [serverId], responses: { "202": one("Creating", "SnapshotAcceptedResponse"), ...vpsErr("403", "404", "409", "429") } },
  },
  "/compute/servers/{id}/resize": {
    get: {
      tags: VPS,
      operationId: "listServerResizeOptions",
      summary: "Plans and custom sizes this server can move to (compute:read)",
      description: "Plans with the same CPU type and no smaller disk, priced with the server's running discount (if any), and the custom sizes it can move to (custom is null while custom sizes are not on sale).",
      parameters: [serverId],
      responses: { "200": one("Plans and custom sizes", "ResizeOptionsResponse"), ...vpsErr("403", "404", "429") },
    },
    post: {
      tags: VPS,
      operationId: "resizeServer",
      summary: "Resize a stopped server (compute:write)",
      description:
        "Give plan, or custom for a custom size. The server must be stopped, and stays stopped afterwards. CPU and memory change; the disk only grows. Going up charges the difference for the rest of the paid month now (refunded if the resize fails); going down, the lower price applies from the next renewal. A running discount carries over to it until it ends. Keys with a spend limit are refused (403 key_spend_limit_not_supported).",
      parameters: [serverId],
      requestBody: jsonBody({
        type: "object",
        oneOf: [{ required: ["plan"] }, { required: ["custom"] }],
        properties: { plan: { type: "string", description: "Plan slug from GET /compute/servers/{id}/resize" }, custom: ref("CustomSize") },
      }),
      responses: { "202": one("Queued", "QueuedActionResponse"), ...vpsErr("400", "402"), ...chargeable403, ...vpsErr("404", "409", "429", "503") },
    },
  },
  "/compute/servers/{id}/resize/quote": {
    get: {
      tags: VPS,
      operationId: "quoteServerResize",
      summary: "Price a resize (compute:read)",
      description: "What the server would cost after moving to a plan (plan) or a custom size (vcpu, ram_gb, disk_gb), with its running discount re-applied, and whether its machine has room for it now. Refused like POST /compute/servers/{id}/resize would be.",
      parameters: [
        serverId,
        { name: "plan", in: "query", schema: { type: "string" }, description: "Plan slug" },
        { name: "vcpu", in: "query", schema: { type: "integer" }, description: "Custom size: vCPUs" },
        { name: "ram_gb", in: "query", schema: { type: "integer" }, description: "Custom size: memory in GB" },
        { name: "disk_gb", in: "query", schema: { type: "integer" }, description: "Custom size: SSD in GB" },
      ],
      responses: { "200": one("Quote", "ResizeQuoteResponse"), ...vpsErr("400", "403", "404", "429", "503") },
    },
  },
  "/compute/ssh-keys": {
    get: { tags: VPS, operationId: "listSshKeys", summary: "List SSH keys (compute:read)", responses: { "200": many("SSH keys (fingerprints, not key material)", "SshKey"), ...vpsErr("403", "429") } },
    post: {
      tags: VPS,
      operationId: "addSshKey",
      summary: "Add an SSH public key (compute:write)",
      requestBody: jsonBody({ type: "object", required: ["public_key"], properties: { name: { type: "string" }, public_key: { type: "string", description: "OpenSSH public key line, e.g. the contents of ~/.ssh/id_ed25519.pub" } } }),
      responses: { "201": one("Added", "SshKeyCreatedResponse"), ...vpsErr("400", "403", "409", "429") },
    },
  },
  "/compute/ssh-keys/{id}": {
    delete: {
      tags: VPS,
      operationId: "deleteSshKey",
      summary: "Delete an SSH key (compute:write)",
      description: "Servers that already have the key installed keep it.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
      responses: { "200": one("Deleted", "SshKeyDeletedResponse"), ...vpsErr("403", "404", "429") },
    },
  },
} as const;

const str = { type: "string" } as const;
const nullableStr = { type: ["string", "null"] } as const;
const int = { type: "integer" } as const;
const bool = { type: "boolean" } as const;
const dateTime = { type: "string", format: "date-time" } as const;
const uuid = { type: "string", format: "uuid" } as const;
const inrAmount = (description: string) => ({ type: ["string", "null"], description }) as const;
/** A closed object: the gateway always returns every listed field (values may be null) and nothing else. */
const obj = <P extends Record<string, unknown>>(properties: P) => ({ type: "object", required: Object.keys(properties), additionalProperties: false, properties }) as const;
/** The { data: … } envelope, plus optional siblings such as warning. */
const wrapped = (data: Record<string, unknown>, siblings: Record<string, unknown> = {}) => ({ type: "object", required: ["data"], additionalProperties: false, properties: { data, ...siblings } }) as const;
const warning = { warning: { type: "string", description: "Present when the response contains a one-time root password" } };
const jobStatus = { type: "string", enum: ["queued", "running", "done", "failed"] } as const;

const serverFields = {
  id: uuid,
  name: str,
  hostname: str,
  status: { type: "string", enum: ["provisioning", "running", "stopped", "reinstalling", "suspended", "error", "deleting", "deleted"] },
  pending_action: { type: ["string", "null"], description: "Operation queued or running, e.g. instance.power; null when idle" },
  category: { type: "string", enum: ["shared", "dedicated"] },
  vcpu: int,
  memory_mb: int,
  disk_gb: int,
  bandwidth_gb: int,
  ipv4: { type: ["string", "null"], description: "The primary public IPv4 address" },
  ips: {
    type: "array",
    description: "Every public IPv4 address, the primary one first",
    items: obj({
      id: uuid,
      address: str,
      primary: bool,
      monthly_inr: inrAmount("Price a month; null for the primary address, which is part of the server price"),
      paid_through: { type: ["string", "null"], format: "date-time", description: "Extra addresses: paid until" },
      configured: { type: "boolean", description: "The address works inside the server" },
      note: { type: ["string", "null"], description: "Why the address has to be set up by hand inside the server; null otherwise" },
    }),
  },
  region: obj({ slug: str, name: str, city: str }),
  image: obj({ slug: str, name: str, family: str, os: { type: "string", enum: ["linux", "windows"] }, default_user: str }),
  setup_pending: { type: "boolean", description: "True while the server's first-boot setup still runs (cloud-init on Linux, about 5-10 minutes on Windows); log in once it is false" },
  provisioning: {
    type: ["object", "null"],
    description: "Progress of the server's last build (a new server or a reinstall). Null for servers built before progress was recorded.",
    required: ["stage", "kind", "failed", "started_at", "stage_started_at", "finished_at", "steps", "estimated_seconds_remaining", "setup_result"],
    additionalProperties: false,
    properties: {
      stage: {
        type: "string",
        enum: ["queued", "preparing_disk", "configuring", "starting", "first_boot", "ready"],
        description: "The current step. The server is running (and billed) from first_boot; ready means the first-boot setup finished, or INRENT stopped waiting for it (see setup_result).",
      },
      kind: { type: "string", enum: ["create", "reinstall"] },
      failed: { type: "boolean", description: "True when the build gave up at this stage (the server status is error)" },
      started_at: dateTime,
      stage_started_at: dateTime,
      finished_at: { type: ["string", "null"], format: "date-time", description: "When the build reached ready" },
      steps: {
        type: "array",
        description: "Every step in order, with the time it started (null if not reached)",
        items: obj({
          stage: { type: "string", enum: ["queued", "preparing_disk", "configuring", "starting", "first_boot", "ready"] },
          started_at: { type: ["string", "null"], format: "date-time" },
        }),
      },
      estimated_seconds_remaining: {
        type: ["integer", "null"],
        description:
          "Estimate from recent builds on the server's node, or from typical build times until there are enough of them; null when the build is finished or failed, or the current step is taking longer than usual.",
      },
      setup_result: {
        type: ["string", "null"],
        enum: ["complete", "errors", "unobservable", "no_agent", "timeout", "interrupted", null],
        description:
          "How the first-boot setup ended: complete; errors (cloud-init reported errors); unobservable (the image cannot be checked from outside); no_agent (the guest agent did not answer); timeout (no confirmation within 15 minutes, 25 on Windows); interrupted (the server was switched off first). Null until ready, and for a build that finished while the workspace was suspended (the server was left off).",
      },
    },
  },
  plan: { type: ["object", "null"], required: ["slug", "name"], additionalProperties: false, properties: { slug: str, name: str } },
  custom: { type: "boolean", description: "True for a custom size (vCPUs, memory and SSD chosen at order or resize time); plan is then null" },
  firewall_enabled: bool,
  backups_enabled: bool,
  price: obj({
    currency: { const: "INR" },
    monthly_inr: inrAmount("Monthly price including one IPv4 address and backups (after any discount), without extra IPv4 addresses"),
    plan_monthly_inr: inrAmount("Price fixed at order or resize time, without backups, after any discount"),
    list_monthly_inr: inrAmount("Price before any discount, without backups (Windows licence included). Charged once the discount ends."),
    extra_ips_monthly_inr: inrAmount("Extra IPv4 addresses, a month"),
    total_monthly_inr: inrAmount("Server, backups and extra IPv4 addresses, a month"),
    discount: {
      type: ["object", "null"],
      description: "The coupon or offer discount running now; null when there is none",
      required: ["name", "percent_off", "saving_monthly_inr", "ends_at"],
      additionalProperties: false,
      properties: {
        name: str,
        percent_off: { type: ["integer", "null"], description: "Set for a percentage discount" },
        saving_monthly_inr: inrAmount("Saved a month, before the backup surcharge"),
        ends_at: { type: ["string", "null"], format: "date-time", description: "When it ends and the list price applies; null = for the life of the server" },
      },
    },
  }),
  suspended_reason: nullableStr,
  last_error: nullableStr,
  simulated: { type: "boolean", description: "True in simulated test regions, where no real machine exists" },
  created_at: dateTime,
  paid_through: { ...dateTime, description: "The server is paid until then and renews at that moment" },
  renewal_inr: inrAmount("What the next renewal charges, backups and extra IPv4 addresses included; null when the server will not renew"),
} as const;

const ruleFields = {
  protocol: { type: "string", enum: ["tcp", "udp", "icmp", "any"] },
  port_range: { type: "string", description: "tcp/udp only: 22 or 8000-8100" },
  source_cidr: { type: "string", description: "IPv4 address or range. Default 0.0.0.0/0" },
  note: { type: "string", maxLength: 60 },
} as const;

const computeSchemas = {
  // Collection items
  Region: obj({
    slug: str,
    name: str,
    city: str,
    country: str,
    simulated: bool,
    available: { type: "boolean", description: "False when nothing (no plan and no custom size) can be ordered here right now" },
    available_plans: { type: "array", items: str, description: "Plan slugs that can be ordered here right now" },
    custom_available: { type: "boolean", description: "Custom sizes are on sale and the smallest one fits here right now" },
    images: { type: "array", items: str, description: "Image slugs available here" },
    free_ipv4: { type: "integer", description: "Public IPv4 addresses free in the region now (a new server takes one)" },
  }),
  Image: obj({ slug: str, name: str, family: str, os: { type: "string", enum: ["linux", "windows"] }, version: str, min_disk_gb: int, min_memory_mb: int, default_user: str }),
  Plan: obj({
    slug: str,
    name: str,
    category: { type: "string", enum: ["shared", "dedicated"] },
    vcpu: int,
    memory_mb: int,
    disk_gb: int,
    bandwidth_gb: int,
    description: { type: "string", description: "Short description; may be empty" },
    on_sale: { type: "boolean", description: "False when the plan has no price yet and cannot be ordered" },
    price: obj({ currency: { const: "INR" }, monthly_inr: inrAmount("null when not on sale") }),
  }),
  Server: obj(serverFields),
  ServerOperation: obj({
    id: uuid,
    kind: { type: "string", description: "e.g. instance.provision, instance.power, instance.reinstall" },
    type: { type: ["string", "null"], description: "The power action (start, stop, reboot, force_stop) for instance.power; null otherwise" },
    status: jobStatus,
    attempts: int,
    error: nullableStr,
    created_at: dateTime,
    finished_at: { type: ["string", "null"], format: "date-time" },
  }),
  Snapshot: obj({
    id: uuid,
    kind: { type: "string", enum: ["snapshot", "backup"] },
    name: str,
    status: { type: "string", enum: ["creating", "ready", "restoring", "deleting", "error"] },
    size_gb: { type: "number", description: "0 until the copy is finished" },
    automatic: bool,
    created_at: dateTime,
  }),
  ResizeOption: obj({
    slug: str,
    name: str,
    vcpu: int,
    memory_mb: int,
    disk_gb: int,
    bandwidth_gb: int,
    price: ref("ResizePrice"),
  }),
  Offer: obj({
    id: uuid,
    name: str,
    description: { type: "string", description: "May be empty" },
    kind: { type: "string", enum: ["percent", "fixed"] },
    percent_off: { type: ["integer", "null"], description: "percent offers: 1-100" },
    amount_off_inr: inrAmount("fixed offers: rupees off the monthly price"),
    duration_months: { type: ["integer", "null"], description: "Months the discount lasts on a server; null = for the life of the server" },
    ends_at: { type: ["string", "null"], format: "date-time", description: "When the offer closes to new orders; null = open-ended" },
    plans: { type: "array", items: str, description: "Plan slugs it applies to; empty = every plan" },
    custom_sizes: { type: "boolean", description: "Whether custom sizes get it" },
    new_customers_only: { type: "boolean", description: "Only for organizations that never had a server" },
  }),
  CustomSize: {
    type: "object",
    required: ["vcpu", "ram_gb", "disk_gb"],
    additionalProperties: false,
    description: "A custom size within the limits of GET /compute/custom-sizes (disk_gb in steps of disk_gb_step)",
    properties: { vcpu: int, ram_gb: { type: "integer", description: "Memory in GB" }, disk_gb: { type: "integer", description: "SSD in GB" } },
  },
  CustomSizeLimits: obj({ vcpu_min: int, vcpu_max: int, ram_gb_min: int, ram_gb_max: int, disk_gb_min: int, disk_gb_max: int, disk_gb_step: int }),
  ResizePrice: obj({
    currency: { const: "INR" },
    monthly_inr: inrAmount("Monthly price after resizing, including backups if on"),
    plan_monthly_inr: inrAmount("Price after resizing without the backup surcharge, after the server's running discount"),
    list_monthly_inr: inrAmount("Price after resizing before any discount, without the backup surcharge"),
    due_now_inr: inrAmount("Charged when resizing: the difference for the rest of the paid month (0.00 when going down)"),
    renewal_inr: inrAmount("What the next renewal charges after the resize, backups and extra IPv4 addresses included"),
    renews_at: dateTime,
    discount: {
      type: ["object", "null"],
      description: "The server's running discount, re-applied to the new price until it ends; null when it has none",
      required: ["saving_monthly_inr", "ends_at"],
      additionalProperties: false,
      properties: { saving_monthly_inr: inrAmount("Saved a month"), ends_at: { type: ["string", "null"], format: "date-time", description: "null = for the life of the server" } },
    },
  }),
  SshKey: obj({
    id: uuid,
    name: str,
    fingerprint: { type: "string", description: "SHA256:…" },
    type: { type: "string", description: "e.g. ssh-ed25519" },
    servers: { type: "integer", description: "Servers the key is installed on" },
    created_at: dateTime,
  }),
  FirewallRule: obj({ id: uuid, ...ruleFields, port_range: nullableStr, note: nullableStr }),

  // Response envelopes
  ServerResponse: wrapped(ref("Server")),
  ServerCreatedResponse: wrapped(obj({ ...serverFields, root_password: { type: "string", description: "Shown once. Store it now." } }), warning),
  QueuedActionResponse: wrapped(
    {
      type: "object",
      required: ["type", "status", "server"],
      additionalProperties: false,
      properties: {
        type: { type: "string", enum: ["start", "stop", "reboot", "force_stop", "reinstall", "resize"] },
        status: { const: "queued" },
        root_password: { type: "string", description: "reinstall only. Shown once. Store it now." },
        server: ref("Server"),
      },
    },
    warning,
  ),
  ServerOperationStatusResponse: wrapped(obj({ id: uuid, kind: str, status: jobStatus, attempts: int, max_attempts: int, error: nullableStr })),
  ServerMetricsResponse: wrapped(
    obj({
      range: { type: "string", enum: ["1h", "6h", "24h", "7d"] },
      simulated: bool,
      units: obj({ cpu: { const: "percent" }, memory: { const: "percent" }, disk: { const: "percent" }, network_in: { const: "kbps" }, network_out: { const: "kbps" } }),
      points: { type: "array", items: obj({ t: dateTime, cpu: { type: "number" }, memory: { type: "number" }, disk: { type: "number" }, network_in: { type: "number" }, network_out: { type: "number" } }) },
    }),
  ),
  FirewallResponse: wrapped(
    obj({
      enabled: bool,
      outbound_smtp: {
        type: "string",
        enum: ["blocked", "allowed"],
        description: "Outbound TCP port 25. Blocked on every server unless INRENT opened it for the organization (ask through a support ticket). Not changed by the rules or by turning the firewall off.",
      },
      rules: { type: "array", items: ref("FirewallRule") },
    }),
  ),
  SnapshotAcceptedResponse: wrapped(obj({ id: uuid, kind: { type: "string", enum: ["snapshot", "backup"] }, status: { const: "creating" } })),
  BackupsResponse: wrapped(obj({ enabled: bool, price: obj({ currency: { const: "INR" }, monthly_inr: inrAmount("New monthly price of the server"), charged_inr: inrAmount("Charged now") }) })),
  IpsAddedResponse: wrapped(obj({ addresses: { type: "array", items: str }, charged_inr: inrAmount("Charged now"), paid_through: dateTime, server: ref("Server") })),
  IpRemovedResponse: wrapped(obj({ id: uuid, address: str, status: { const: "removing" } })),
  StatusResponse: wrapped(obj({ id: uuid, status: { type: "string", enum: ["deleting", "restoring"] } })),
  SshKeyCreatedResponse: wrapped(obj({ id: uuid, name: str, fingerprint: str })),
  SshKeyDeletedResponse: wrapped(obj({ id: uuid, deleted: { const: true } })),
  CustomSizesResponse: wrapped(
    obj({
      available: { type: "boolean", description: "False while custom sizes are not on sale" },
      category: { const: "shared" },
      limits: ref("CustomSizeLimits"),
      price: obj({ currency: { const: "INR" }, from_monthly_inr: inrAmount("Monthly price of the smallest custom size; null when not on sale") }),
    }),
  ),
  QuoteResponse: wrapped(
    obj({
      custom: bool,
      name: { type: "string", description: "Plan name, or Custom (2 vCPU · 4 GB · 50 GB SSD)" },
      vcpu: int,
      memory_mb: int,
      disk_gb: int,
      bandwidth_gb: int,
      price: obj({
        currency: { const: "INR" },
        list_monthly_inr: inrAmount("Before any discount, Windows licence included"),
        windows_license_monthly_inr: inrAmount("The separate Windows licence charge (0.00 when Linux or included in the plan). Never discounted."),
        monthly_inr: inrAmount("The server a month after the discount, one IPv4 address included (backups add 20% when turned on)"),
        extra_ip_unit_inr: inrAmount("One extra IPv4 address a month; null while they are not on sale"),
        extra_ips_monthly_inr: inrAmount("The extra IPv4 addresses asked for, a month"),
        total_monthly_inr: inrAmount("Server and extra IPv4 addresses, a month"),
        due_now_inr: inrAmount("Charged with the order: the first month"),
        renewal_inr: inrAmount("What the next month costs"),
        renews_at: dateTime,
      }),
      extra_ips: int,
      wallet_shortfall_inr: inrAmount("What to add to the wallet before ordering (0.00 = covered)"),
      discount: {
        type: ["object", "null"],
        description: "The coupon, or else the best automatic offer, that would apply; null when none does",
        required: ["source", "code", "name", "description", "kind", "percent_off", "amount_off_inr", "duration_months", "saving_monthly_inr", "ends_at"],
        additionalProperties: false,
        properties: {
          source: { type: "string", enum: ["code", "offer"] },
          code: { type: ["string", "null"], description: "The coupon code; null for an automatic offer" },
          name: str,
          description: str,
          kind: { type: "string", enum: ["percent", "fixed"] },
          percent_off: { type: ["integer", "null"] },
          amount_off_inr: inrAmount("fixed discounts: rupees off a month"),
          duration_months: { type: ["integer", "null"], description: "null = for the life of the server" },
          saving_monthly_inr: inrAmount("Saved a month on this order"),
          ends_at: { type: ["string", "null"], format: "date-time", description: "When the discount would end if ordered now; null = for the life of the server" },
        },
      },
      coupon_error: {
        type: ["object", "null"],
        description: "Why the coupon given cannot be used (the price is shown without it); null otherwise",
        required: ["code", "message"],
        additionalProperties: false,
        properties: { code: { type: "string", description: "coupon_not_found, coupon_inactive, coupon_not_started, coupon_expired, coupon_not_applicable, coupon_used_up, coupon_already_used or coupon_new_customers_only" }, message: str },
      },
      fits_region: { type: ["boolean", "null"], description: "Whether the size fits in the region now; null when no region was given" },
    }),
  ),
  ResizeOptionsResponse: {
    type: "object",
    required: ["object", "data", "custom"],
    additionalProperties: false,
    properties: {
      object: { const: "list" },
      data: { type: "array", items: ref("ResizeOption") },
      custom: {
        type: ["object", "null"],
        description: "Custom sizes this server can move to; null while custom sizes are not on sale",
        required: ["available", "unavailable_reason", "limits", "min"],
        additionalProperties: false,
        properties: {
          available: { type: "boolean", description: "False for dedicated-CPU servers, or when no custom size is big enough for the disk and image" },
          unavailable_reason: nullableStr,
          limits: ref("CustomSizeLimits"),
          min: { ...obj({ vcpu: int, ram_gb: int, disk_gb: int }), description: "The smallest size allowed for this server (its disk cannot shrink; Windows starts at 2 vCPU and 2 GB)" },
        },
      },
    },
  },
  ResizeQuoteResponse: wrapped(
    obj({
      custom: bool,
      name: str,
      vcpu: int,
      memory_mb: int,
      disk_gb: int,
      bandwidth_gb: int,
      fits: { type: "boolean", description: "The server's machine has room for the new size now" },
      price: ref("ResizePrice"),
    }),
  ),

  // Request bodies
  ServerCreateRequest: {
    type: "object",
    required: ["name", "region", "image"],
    oneOf: [{ required: ["plan"] }, { required: ["custom"] }],
    properties: {
      name: { type: "string", description: "Lowercase letters, digits and hyphens, 1-63 characters. Also used as the hostname." },
      region: { type: "string", description: "Region slug from GET /compute/regions" },
      image: { type: "string", description: "Image slug from GET /compute/images" },
      plan: { type: "string", description: "Plan slug from GET /compute/plans. Give plan or custom, not both." },
      custom: { ...ref("CustomSize"), description: "A custom size instead of a plan (GET /compute/custom-sizes). Shared CPU; Windows starts at 2 vCPU and 2 GB." },
      coupon: { type: "string", description: "A coupon code. Without one, the best automatic offer that fits applies (GET /compute/offers)." },
      extra_ips: { type: "integer", minimum: 0, maximum: 9, default: 0, description: "Extra public IPv4 addresses, on top of the one included" },
      ssh_keys: { type: "array", items: { type: "string" }, description: "SSH key ids or SHA256 fingerprints from GET /compute/ssh-keys" },
    },
  },
  ServerAction: {
    type: "object",
    required: ["type"],
    properties: {
      type: { type: "string", enum: ["start", "stop", "reboot", "force_stop", "reinstall"] },
      image: { type: "string", description: "reinstall only (required): image slug" },
      ssh_keys: { type: "array", items: { type: "string" }, description: "reinstall only: SSH key ids or fingerprints to install" },
    },
  },
  FirewallRequest: {
    type: "object",
    required: ["enabled", "rules"],
    properties: {
      enabled: { type: "boolean" },
      rules: {
        type: "array",
        maxItems: 50,
        description: "Each rule: protocol (tcp, udp, icmp, any), port_range (tcp/udp: 22 or 8000-8100), source_cidr (IPv4 address or range, default 0.0.0.0/0), note",
        items: { type: "object", required: ["protocol"], additionalProperties: false, properties: ruleFields },
      },
    },
  },
} as const;

// ── Webhooks (Cloud VPS events) ──────────────────────────────────────────────
//
// Deliveries are POSTed to the customer's endpoint (see /docs/webhooks), signed with Inrent-Signature.
// The server object is built by packages/services/src/vps/events.ts: never passwords, node names or
// hypervisor ids.

const SERVER_EVENTS = ["server.created", "server.ready", "server.failed", "server.suspended", "server.resumed", "server.deleted", "server.resized"] as const;
const COPY_EVENTS = ["backup.completed", "backup.failed", "snapshot.completed"] as const;
const copyFields = { id: uuid, name: str, size_gb: { type: "number", description: "0 for a backup that failed" }, created_at: dateTime } as const;
const eventEnvelope = (types: readonly string[], data: Record<string, unknown>) => ({
  type: "object",
  required: ["id", "type", "created", "organization_id", "data"],
  additionalProperties: false,
  properties: {
    id: { type: "string", description: "Event id (evt_…), also sent as Inrent-Event-Id. Use it to deduplicate." },
    type: { type: "string", enum: types },
    created: { type: "integer", description: "Unix time in seconds" },
    organization_id: uuid,
    data,
  },
});

const webhookSchemas = {
  WebhookServer: obj({
    id: uuid,
    name: str,
    hostname: str,
    status: serverFields.status,
    region: { type: "string", description: "Region slug" },
    plan: { type: ["string", "null"], description: "Plan slug; null for a custom size" },
    custom: { type: "boolean", description: "A custom size (vCPU, memory and SSD chosen by you): plan is null" },
    image: { type: "string", description: "Image slug" },
    ipv4: nullableStr,
    vcpu: int,
    memory_mb: int,
    disk_gb: int,
    backups_enabled: bool,
  }),
  ServerWebhookEvent: eventEnvelope(SERVER_EVENTS, {
    type: "object",
    required: ["server"],
    additionalProperties: false,
    properties: {
      server: ref("WebhookServer"),
      reason: {
        type: "string",
        enum: ["billing", "org", "admin", "requested", "staff", "suspended_expired"],
        description: "server.suspended: billing (its renewal was not paid), org (workspace suspended) or admin (INRENT staff). server.deleted: requested (by you), staff, or suspended_expired (left suspended with its renewal unpaid until its deletion date).",
      },
      scheduled_deletion_at: { type: ["string", "null"], format: "date-time", description: "server.suspended only: when the server is deleted if the wallet does not cover it again; null when it is not scheduled for deletion." },
      operation: { type: "string", enum: ["provision", "reinstall", "delete", "resume"], description: "server.failed only: what could not be done." },
      previous: {
        type: ["object", "null"],
        description: "server.resized only: the size before the resize (server holds the new one).",
        properties: { plan: nullableStr, custom: bool, vcpu: int, memory_mb: int, disk_gb: int },
      },
    },
  }),
  BackupWebhookEvent: eventEnvelope(COPY_EVENTS, {
    type: "object",
    required: ["server"],
    additionalProperties: false,
    properties: {
      server: ref("WebhookServer"),
      backup: { ...obj({ ...copyFields, automatic: bool }), description: "backup.completed and backup.failed" },
      snapshot: { ...obj(copyFields), description: "snapshot.completed" },
    },
  }),
} as const;

const webhookOperation = (event: string, summary: string, schema: string) => ({
  post: {
    tags: ["Webhooks"],
    operationId: `webhook_${event.replace(".", "_")}`,
    summary,
    description: "Sent to your webhook endpoint when subscribed. Respond with any 2xx within 10 seconds.",
    requestBody: { required: true, content: { "application/json": { schema: ref(schema) } } },
    responses: { "200": { description: "Received" } },
  },
});

const webhooks = {
  "server.created": webhookOperation("server.created", "A server was ordered and is being built", "ServerWebhookEvent"),
  "server.ready": webhookOperation("server.ready", "A server finished building and is running", "ServerWebhookEvent"),
  "server.failed": webhookOperation("server.failed", "A server could not be built, rebuilt, resumed or deleted, and is in the error state", "ServerWebhookEvent"),
  "server.suspended": webhookOperation("server.suspended", "A server was powered off by a suspension", "ServerWebhookEvent"),
  "server.resumed": webhookOperation("server.resumed", "A suspended server was started again", "ServerWebhookEvent"),
  "server.deleted": webhookOperation("server.deleted", "A server was deleted with its disk, snapshots and backups", "ServerWebhookEvent"),
  "server.resized": webhookOperation("server.resized", "A server moved to another plan", "ServerWebhookEvent"),
  "backup.completed": webhookOperation("backup.completed", "A backup finished", "BackupWebhookEvent"),
  "backup.failed": webhookOperation("backup.failed", "A backup failed", "BackupWebhookEvent"),
  "snapshot.completed": webhookOperation("snapshot.completed", "A snapshot finished", "BackupWebhookEvent"),
} as const;

export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "INRENT API",
    version: "1.0.0",
    description:
      "One API for every AI model, plus Cloud VPS management. The AI endpoints are OpenAI-compatible: point any OpenAI SDK at the INRENT base URL and use your INRENT API key.",
    contact: { name: "INRENT", url: "https://inrent.ai/support" },
  },
  servers: [{ url: "https://api.inrent.ai/v1", description: "Production" }],
  security: [{ bearerAuth: [] }],
  tags: [
    { name: "Chat", description: "Text generation" },
    { name: "Embeddings" },
    { name: "Images" },
    { name: "Models", description: "Model discovery (no key required)" },
    { name: "Management", description: "Keys, usage and logs — requires keys with management permissions" },
    {
      name: "Cloud VPS",
      description:
        "Servers, firewalls, snapshots, backups and SSH keys. Needs compute:read or compute:write. Requests act as the person who created the key. Servers belong to the organization, not the key's project, and are paid monthly from the organization wallet: a key's spend limit, model allowlist and project budget apply to AI requests only, so keys with a spend limit cannot order, resize, add IP addresses or turn on backups.",
    },
  ],
  paths: {
    "/chat/completions": {
      post: {
        tags: ["Chat"],
        operationId: "createChatCompletion",
        summary: "Create a chat completion",
        description: "OpenAI-compatible chat completions with streaming (SSE), tools and structured output.",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ChatCompletionRequest" } } } },
        responses: {
          "200": {
            description: "Completion, or a text/event-stream when stream=true",
            headers: {
              "x-request-id": { schema: { type: "string" } },
              "x-inrent-provider": { schema: { type: "string" } },
              "x-inrent-fallbacks": { schema: { type: "integer" } },
            },
            content: { "application/json": { schema: { $ref: "#/components/schemas/ChatCompletion" } }, "text/event-stream": { schema: { type: "string" } } },
          },
          ...errorResponses,
        },
      },
    },
    "/completions": {
      post: {
        tags: ["Chat"],
        operationId: "createCompletion",
        summary: "Create a text completion (legacy)",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["model", "prompt"], properties: { model: { type: "string" }, prompt: { type: "string" }, max_tokens: { type: "integer" }, temperature: { type: "number" }, stream: { type: "boolean" } } } } },
        },
        responses: { "200": { description: "Completion" }, ...errorResponses },
      },
    },
    "/responses": {
      post: {
        tags: ["Chat"],
        operationId: "createResponse",
        summary: "Create a response (Responses API subset)",
        description: "Text and message input, non-streaming. Use chat completions for streaming.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["model", "input"], properties: { model: { type: "string" }, input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] }, instructions: { type: "string" }, max_output_tokens: { type: "integer" } } } } },
        },
        responses: { "200": { description: "Response object" }, ...errorResponses },
      },
    },
    "/embeddings": {
      post: {
        tags: ["Embeddings"],
        operationId: "createEmbedding",
        summary: "Create embeddings",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["model", "input"], properties: { model: { type: "string" }, input: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] }, dimensions: { type: "integer" }, encoding_format: { type: "string", enum: ["float", "base64"] } } } } },
        },
        responses: { "200": { description: "Embedding list" }, ...errorResponses },
      },
    },
    "/images/generations": {
      post: {
        tags: ["Images"],
        operationId: "createImage",
        summary: "Generate images",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["model", "prompt"], properties: { model: { type: "string" }, prompt: { type: "string" }, n: { type: "integer", minimum: 1, maximum: 10 }, size: { type: "string" }, response_format: { type: "string", enum: ["url", "b64_json"] } } } } },
        },
        responses: { "200": { description: "Images" }, ...errorResponses },
      },
    },
    "/models": {
      get: {
        tags: ["Models"],
        operationId: "listModels",
        summary: "List models",
        security: [],
        responses: { "200": { description: "Model list", content: { "application/json": { schema: { type: "object", properties: { object: { const: "list" }, data: { type: "array", items: { $ref: "#/components/schemas/Model" } } } } } } } },
      },
    },
    "/models/{model}": {
      get: {
        tags: ["Models"],
        operationId: "retrieveModel",
        summary: "Retrieve a model",
        security: [],
        parameters: [{ name: "model", in: "path", required: true, schema: { type: "string" }, example: "openai/gpt-4.1" }],
        responses: { "200": { description: "Model", content: { "application/json": { schema: { $ref: "#/components/schemas/Model" } } } }, "404": errorResponses["404"] },
      },
    },
    "/key": {
      get: { tags: ["Management"], operationId: "getKey", summary: "Inspect the current API key, limits and balance", responses: { "200": { description: "Key info" }, "401": errorResponses["401"] } },
    },
    "/keys": {
      get: { tags: ["Management"], operationId: "listKeys", summary: "List API keys (keys:read)", responses: { "200": { description: "Keys" }, "403": errorResponses["403"] } },
      post: {
        tags: ["Management"],
        operationId: "createKey",
        summary: "Create an API key (keys:write)",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" }, environment: { type: "string", enum: ["development", "staging", "production"] }, project_id: { type: "string", format: "uuid" }, permissions: { type: "array", items: { type: "string", enum: ["inference", "keys:read", "keys:write", "usage:read", "logs:read"] }, description: "compute:read and compute:write cannot be granted here: create Cloud VPS keys in the console" }, allowed_models: { type: "array", items: { type: "string" } }, spend_limit_inr: { type: "string" }, rpm_limit: { type: "integer" }, expires_at: { type: "string", format: "date-time" } } } } } },
        responses: { "201": { description: "Created — the secret is returned once" }, "403": errorResponses["403"] },
      },
    },
    "/keys/{id}": {
      delete: { tags: ["Management"], operationId: "revokeKey", summary: "Revoke an API key (keys:write)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Revoked" } } },
    },
    "/usage": {
      get: { tags: ["Management"], operationId: "getUsage", summary: "Usage summary (usage:read)", parameters: [{ name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } }], responses: { "200": { description: "Usage" } } },
    },
    "/requests": {
      get: { tags: ["Management"], operationId: "listRequests", summary: "Request logs (logs:read)", parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }, { name: "cursor", in: "query", schema: { type: "string" } }, { name: "status", in: "query", schema: { type: "string", enum: ["success", "error", "cancelled"] } }], responses: { "200": { description: "Requests" } } },
    },
    "/requests/{id}": {
      get: { tags: ["Management"], operationId: "getRequest", summary: "Request detail (logs:read)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Request" } } },
    },
    ...computePaths,
  },
  webhooks,
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "INRENT API key: sk-inrent-<env>-…" } },
    schemas: {
      ...computeSchemas,
      ...webhookSchemas,
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["type", "code", "message"],
            properties: {
              type: { type: "string", example: "rate_limit_error" },
              code: { type: "string", example: "rate_limit_exceeded" },
              message: { type: "string" },
              param: { type: ["string", "null"] },
              request_id: { type: ["string", "null"], example: "req_01J9Z4Q3W6M0Y8R2T5V7X9B1C3" },
            },
          },
        },
      },
      Message: {
        type: "object",
        required: ["role"],
        properties: {
          role: { type: "string", enum: ["system", "developer", "user", "assistant", "tool"] },
          content: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }, { type: "null" }] },
          tool_calls: { type: "array", items: { type: "object" } },
          tool_call_id: { type: "string" },
        },
      },
      ChatCompletionRequest: {
        type: "object",
        required: ["model", "messages"],
        properties: {
          model: { type: "string", example: "openai/gpt-4.1" },
          messages: { type: "array", items: { $ref: "#/components/schemas/Message" } },
          stream: { type: "boolean" },
          stream_options: { type: "object", properties: { include_usage: { type: "boolean" } } },
          temperature: { type: "number", minimum: 0, maximum: 2 },
          top_p: { type: "number" },
          max_tokens: { type: "integer" },
          max_completion_tokens: { type: "integer" },
          stop: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
          tools: { type: "array", items: { type: "object" } },
          tool_choice: {},
          response_format: { type: "object" },
          seed: { type: "integer" },
          user: { type: "string" },
          inrent: routing,
        },
      },
      ChatCompletion: {
        type: "object",
        properties: {
          id: { type: "string" },
          object: { const: "chat.completion" },
          created: { type: "integer" },
          model: { type: "string" },
          provider: { type: "string", description: "Provider that served the request" },
          choices: { type: "array", items: { type: "object" } },
          usage: { type: "object", properties: { prompt_tokens: { type: "integer" }, completion_tokens: { type: "integer" }, total_tokens: { type: "integer" } } },
        },
      },
      Model: {
        type: "object",
        properties: {
          id: { type: "string", example: "openai/gpt-4.1" },
          object: { const: "model" },
          owned_by: { type: "string" },
          name: { type: "string" },
          context_length: { type: ["integer", "null"] },
          capabilities: { type: "array", items: { type: "string" } },
          availability: { type: "string", enum: ["platform", "byok", "unavailable"] },
          pricing: { type: ["object", "null"], properties: { currency: { type: "string" }, unit: { type: "string" }, input: { type: ["string", "null"] }, output: { type: ["string", "null"] } } },
        },
      },
    },
  },
} as const;
