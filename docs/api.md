# API

The INRENT API is OpenAI-compatible. The base URL is `https://api.inrent.ai/v1` (local: `http://localhost:8080/v1`). The full customer-facing reference lives at `/docs` in the web app, and the machine-readable spec at `GET /openapi.json`.

## Authentication

```http
Authorization: Bearer sk-inrent-prod-…
```

Key format: `sk-inrent-{dev|stg|prod}-` followed by 43 base62 characters. Keys are shown once at creation and stored only as peppered HMAC-SHA256 hashes. Each key belongs to one project and environment, carries a set of permissions, and can have its own model allowlist, spend limit, RPM/TPM limits and expiry.

| Permission                 | Grants                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `inference`                | `/chat/completions`, `/completions`, `/responses`, `/embeddings`, `/images/generations`              |
| `keys:read` / `keys:write` | `GET /keys`, `POST /keys`, `DELETE /keys/{id}`. A key can never mint a key with permissions it lacks |
| `usage:read`               | `GET /usage`                                                                                         |
| `logs:read`                | `GET /requests`, `GET /requests/{id}` (metadata only; payloads are dashboard-only)                   |
| `compute:read`             | `GET /compute/*`: regions, images, plans, servers, metrics, firewall, snapshots, SSH keys            |
| `compute:write`            | Everything under `/compute/*`, including create, delete and actions. Includes `compute:read`         |

`GET /key` (any valid key) returns the calling key's limits, balance and spend.

## Endpoints

| Method          | Path                                                                      | Notes                                                                                                 |
| --------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| POST            | `/v1/chat/completions`                                                    | Streaming (SSE), tools, JSON mode/structured output, vision; `stream_options.include_usage` supported |
| POST            | `/v1/completions`                                                         | Legacy text completions                                                                               |
| POST            | `/v1/responses`                                                           | Responses API subset (text input/output, streaming)                                                   |
| POST            | `/v1/embeddings`                                                          |                                                                                                       |
| POST            | `/v1/images/generations`                                                  | When an enabled provider supports it                                                                  |
| GET             | `/v1/models`, `/v1/models/{vendor}/{model}`                               | Public; includes `availability` (`platform`, `byok`, `unavailable`) and verified `pricing`            |
| GET             | `/v1/key`                                                                 | Current key info                                                                                      |
| GET/POST/DELETE | `/v1/keys`, `/v1/keys/{id}`                                               | Key management                                                                                        |
| GET             | `/v1/usage?days=30&project_id=`                                           | Usage summary                                                                                         |
| GET             | `/v1/requests?limit=&cursor=&model=&status=`, `/v1/requests/{request_id}` | Request logs                                                                                          |
| GET/POST/…      | `/v1/compute/*`                                                           | Cloud VPS, see [Cloud VPS](#cloud-vps) below                                                          |
| GET             | `/health`, `/ready`, `/metrics`, `/openapi.json`                          | Operational (`/metrics` requires `METRICS_TOKEN` in production)                                       |

Endpoints that are not available yet (for example audio and fine-tuning) return `501 endpoint_not_supported` with a clear message instead of failing silently.

## Cloud VPS

`/v1/compute/*` manages Cloud VPS servers with an API key. It covers the same things as the console: ordering (a plan or a custom size, with a coupon or automatic offer), price quotes, power, reinstall, rename, delete, metrics, firewall, snapshots, backups, resize and SSH keys. Servers are paid a month in advance from the same wallet as the AI API. Code: `apps/gateway/src/routes/compute.ts`, which calls only the exported functions of `@inrent/services/vps`.

### Who a key acts as

The VPS services authorise a user, not a key. So every `/v1/compute` request **acts as the person who created the key** (`ApiKey.createdById`), and both of these must hold on every request:

1. The key has `compute:read` (for `GET`) or `compute:write` (for everything else; write includes read).
2. The creator is still a member of the key's organization, and their role has the same permission (`compute:read`: every role; `compute:write`: Owner, Admin, Developer).

The membership is read from the database on every request, not cached, so removing someone or lowering their role takes effect immediately. The audit log records the creator as the actor, with the user agent `INRENT API key sk-inrent-…` (the key's display prefix) plus the client's own user agent.

| Refusal (403 `permission_error`) | When                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `insufficient_key_permissions`   | The key lacks `compute:read` / `compute:write`                                                                       |
| `key_has_no_user`                | The key was created by another API key, so there is no person to act as                                              |
| `key_creator_not_member`         | The creator left the organization or their account was deleted                                                       |
| `key_creator_forbidden`          | The creator's role no longer has the permission (for example they were changed to Viewer and the request is a write) |
| `key_spend_limit_not_supported`  | The key has a spend limit and the request would add charges (order, resize, IPs, backups on): see below              |

Consequences:

- Create Cloud VPS keys in the console (**API Keys → Create key**, tick "Cloud VPS: read" or "Cloud VPS: manage servers"). `POST /v1/keys` refuses `compute:*` with `400 compute_permission_needs_user`.
- Existing keys keep their permissions. Permissions cannot be edited on an existing key: create a new key to add Cloud VPS access.
- **Rotating** a key makes the person who rotated it the new creator.
- When someone leaves a team, their Cloud VPS keys stop working. Have a remaining member create replacements.
- The internal dashboard playground assertion is not accepted on these routes.

### Billing and key limits

Servers belong to the organization, not to the key's project, and are paid a month in advance from the organization wallet (`packages/services/src/vps/billing.ts`). The key's spend limit, model allowlist and project budget are inference checks (`pipeline/preflight.ts`) and do not apply to Cloud VPS. So that a capped key cannot run up uncapped charges, a key **with a spend limit** (`ApiKey.spendLimitNano` set) is refused with `403 key_spend_limit_not_supported` on the four operations that add charges: `POST /servers`, `POST /servers/{id}/resize`, `POST /servers/{id}/ips` and `PUT /servers/{id}/backups` with `enabled: true` (`refuseSpendLimitedKey` in `compute.ts`), whether the order or resize is for a plan or a custom size. Every other operation works with such a key, including the price quotes, turning backups off, removing extra IP addresses and deleting servers. Project budgets are not checked here: servers are not scoped to a project.

### Conventions

- Lists: `{"object":"list","data":[…]}`. Single objects: `{"data":{…}}` (create and reinstall add a top-level `warning`). Errors: the standard envelope above. The OpenAPI document (`packages/core/src/openapi.ts`) declares these envelopes and every returned field; `apps/gateway/test/unit/compute-routes.test.ts` checks each route's real response against it.
- Ids are UUIDs. A malformed id, or an id from another organization, returns `404 not_found`.
- Operations are asynchronous. `POST /servers` returns `201` with `status: "provisioning"`; actions, snapshots, backups, resize and delete return `202`. Poll `GET /servers/{id}` until `pending_action` is `null`, or poll `GET /servers/{id}/actions/{action_id}`. Only one operation runs at a time per server; a second one gets `409 conflict`.
- Prices are strings in Indian rupees (`"729.00"`), per month. Plan, custom-size and server prices include one public IPv4 address.
- `simulated: true` marks servers and regions on the simulator driver (development and staging only): no real machine exists.

### Custom sizes, coupons and offers

- **Custom size.** `POST /servers` and `POST /servers/{id}/resize` take either `plan` (a slug) or `custom: {vcpu, ram_gb, disk_gb}`, never both (`400`, `param: "plan"`). `GET /custom-sizes` returns whether custom sizes are on sale (`available`), the limits (`vcpu_min`…`disk_gb_step`) and the smallest size's monthly price. Custom sizes are shared CPU; Windows, where offered, starts at 2 vCPU, 2 GB and 40 GB. The price comes from the owner's formula, worked out by the services (`packages/services/src/vps/orderPrice.ts`); the formula's parameters are never returned, and a price sent by the client is never used. A custom server has `plan: null` and `custom: true`.
- **Quotes.** `GET /quote?plan=…` or `?vcpu=&ram_gb=&disk_gb=`, plus optional `image`, `region`, `coupon` and `extra_ips` (0 to 9), returns what `POST /servers` would cost now. `price` holds `list_monthly_inr`, `windows_license_monthly_inr`, the server's `monthly_inr` after the discount, `extra_ip_unit_inr` (`null` while extra addresses are not on sale), `extra_ips_monthly_inr`, `total_monthly_inr`, `due_now_inr` (charged with the order), `renewal_inr` and `renews_at`. Next to it are the `discount` that would apply, `fits_region` and `wallet_shortfall_inr` (what to add to the wallet first; `0.00` = covered). A coupon that cannot be used comes back as `coupon_error: {code, message}` with the price without it (not an error). `GET /servers/{id}/resize/quote` does the same for a resize, with the server's running discount re-applied and `fits` (room on its machine), plus `due_now_inr`, `renewal_inr` and `renews_at`. Both are reads (`compute:read`).
- **Coupons and offers.** `coupon` on `POST /servers` applies a coupon code. Without one, the automatic offer with the largest monthly saving that fits the order applies by itself (`GET /offers` lists the open offers; coupon codes are never listed). One discount per server; it covers the included IPv4 address, never extra addresses or a separate Windows licence charge. A coupon that cannot be used is `400 invalid_request_error` with `param: "coupon"` and one of these codes: `coupon_not_found`, `coupon_inactive`, `coupon_not_started`, `coupon_expired`, `coupon_not_applicable` (not for this plan or for custom sizes), `coupon_used_up`, `coupon_already_used` (by your organization, or by the person ordering in any organization), `coupon_new_customers_only` (neither the organization, the person ordering nor any other organization they belong to ever had a server), `coupon_rate_limited` (too many different failing codes: 10 per 10 minutes per organization and per person; repeating the same code does not count again), `coupon_unavailable` (codes cannot be checked right now).
- **Prices on a server.** `price.monthly_inr` and `plan_monthly_inr` are what is billed now, after any discount. `price.list_monthly_inr` is the price before it, and `price.discount` (`name`, `percent_off`, `saving_monthly_inr`, `ends_at`) describes the running discount, or is `null`. After `ends_at` the server renews at the list price (`ends_at: null` = for the life of the server). A resize keeps a running discount until it ends, unless the coupon is not valid for the new size (not one of its plans, or a custom size it does not allow): the discount then ends with the resize. Resize options carry the same `list_monthly_inr` and `discount`; `GET /servers/{id}/resize` also returns `custom` (the custom sizes this server can move to, with `min` and `unavailable_reason`), or `null` while custom sizes are not on sale.

### Paid month and IP addresses

- **Paid month.** A server's `paid_through` is the end of the month that is paid (it replaces `billed_through`). `renewal_inr` is what the renewal at that moment charges, with backups and extra addresses; `null` when the server will not renew. `price.extra_ips_monthly_inr` and `price.total_monthly_inr` (server, backups and extra addresses) are the regular monthly amounts. A renewal can be lower than the total when part of an extra address's month is already paid. The hourly and deposit fields are gone.
- **Addresses.** `ipv4` is the primary address. `ips` lists every address, the primary one first: `{id, address, primary, monthly_inr, paid_through, configured, note}`. `monthly_inr` is `null` for the primary address, which is part of the server price. An extra address with `configured: false` is still being set up while `note` is `null`; otherwise `note` says why it has to be set up by hand inside the server. `GET /regions` returns `free_ipv4`.
- **With the order.** `extra_ips` (0 to 9, default 0) on `POST /servers`. All or nothing: with too few free addresses the order is refused with `503 capacity_unavailable`.
- **Add.** `POST /servers/{id}/ips` with `{count}` (1 to 9, default 1) on a running or stopped server. It charges a full month for each address at once and returns `201` with `addresses`, `charged_inr`, `paid_through` and the `server`. Errors: `400` (bad count, or more than 10 addresses on the server), `402 insufficient_credits` (also when the server's own renewal is due and unpaid), `403 key_spend_limit_not_supported`, `409 conflict` (wrong server state), `503 capacity_unavailable` (too few free, or not on sale).
- **Idempotency.** Send an `Idempotency-Key` header (8 to 100 letters, digits, `-` or `_`; one per purchase) with `POST /servers/{id}/ips`. The same key on the same server returns the first purchase and charges nothing; with another `count` it is `409 conflict`. A refused purchase does not use the key up. Without the header every request is a new purchase.
- **Remove.** `DELETE /servers/{id}/ips/{ip_id}` returns `202` with `status: "removing"`. No refund, and not for the primary address (`400`). It also works on a server suspended for an unpaid renewal, which makes the renewal cheaper.

### Secrets

Nothing secret is returned except the **root password**, once, in the response to `POST /servers` and to a `reinstall` action. Those two responses carry `Cache-Control: no-store` and a `warning`. The password cannot be retrieved later. SSH keys are returned as fingerprints only. Job payloads, hypervisor references and node names are never returned.

### Rate limits

Cloud VPS requests have their own per-minute request buckets, separate from inference: 120 per key (or the key's own requests-per-minute limit when set; `GATEWAY_COMPUTE_KEY_RPM`) and 300 per organization (`GATEWAY_COMPUTE_ORG_RPM`), plus the gateway's per-IP limit. Responses carry `x-ratelimit-*` headers; a `429 rate_limit_exceeded` carries `retry-after`.

### Endpoints

| Method | Path                                               | Permission | Notes                                                                                                                    |
| ------ | -------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/v1/compute/regions`                              | read       | Enabled regions; `available_plans` is what can be ordered there now (empty = no capacity); `custom_available`            |
| GET    | `/v1/compute/images`                               | read       | OS images                                                                                                                |
| GET    | `/v1/compute/plans`                                | read       | Active plans; `on_sale: false` means no price yet                                                                        |
| GET    | `/v1/compute/custom-sizes`                         | read       | Whether custom sizes are on sale, their limits and the smallest one's price                                              |
| GET    | `/v1/compute/offers`                               | read       | Automatic offers open now (no coupon codes)                                                                              |
| GET    | `/v1/compute/quote`                                | read       | `?plan=` or `?vcpu=&ram_gb=&disk_gb=`, plus `image?`, `region?`, `coupon?`, `extra_ips?`: the price of an order          |
| GET    | `/v1/compute/servers`                              | read       |                                                                                                                          |
| POST   | `/v1/compute/servers`                              | write      | `{name, region, image, plan \| custom: {vcpu, ram_gb, disk_gb}, coupon?, extra_ips?, ssh_keys?}`. Charges the first month |
| GET    | `/v1/compute/servers/{id}`                         | read       |                                                                                                                          |
| PATCH  | `/v1/compute/servers/{id}`                         | write      | `{name}`: rename (the hostname inside the server does not change)                                                        |
| DELETE | `/v1/compute/servers/{id}`                         | write      | Destroys the server, its disk, snapshots and backups. No refund for the rest of the month                                |
| GET    | `/v1/compute/servers/{id}/actions`                 | read       | 20 most recent operations                                                                                                |
| GET    | `/v1/compute/servers/{id}/actions/{action_id}`     | read       | One operation's status                                                                                                   |
| POST   | `/v1/compute/servers/{id}/actions`                 | write      | `{type: start\|stop\|reboot\|force_stop}` or `{type: "reinstall", image, ssh_keys?}`                                     |
| POST   | `/v1/compute/servers/{id}/ips`                     | write      | `{count?}` with an `Idempotency-Key` header: buys extra IPv4 addresses, a full month each                                |
| DELETE | `/v1/compute/servers/{id}/ips/{ip_id}`             | write      | Removes an extra IPv4 address. No refund                                                                                 |
| GET    | `/v1/compute/servers/{id}/metrics?range=`          | read       | `1h` (default), `6h`, `24h`, `7d`                                                                                        |
| GET    | `/v1/compute/servers/{id}/firewall`                | read       | Also returns `outbound_smtp`: `blocked` (outbound TCP 25) unless support opened it                                       |
| PUT    | `/v1/compute/servers/{id}/firewall`                | write      | `{enabled, rules: [{protocol, port_range?, source_cidr?, note?}]}` replaces all rules                                    |
| GET    | `/v1/compute/servers/{id}/snapshots`               | read       | Snapshots and backups                                                                                                    |
| POST   | `/v1/compute/servers/{id}/snapshots`               | write      | `{name?}`; the per-server snapshot limit is set by INRENT (403 when reached)                                             |
| POST   | `/v1/compute/servers/{id}/snapshots/{sid}/restore` | write      | Rolls the disk back; works for backups too                                                                               |
| DELETE | `/v1/compute/servers/{id}/snapshots/{sid}`         | write      | Deletes a snapshot or backup                                                                                             |
| PUT    | `/v1/compute/servers/{id}/backups`                 | write      | `{enabled}`; returns the new monthly price and `charged_inr`. Turning on charges the rest of the paid month              |
| POST   | `/v1/compute/servers/{id}/backups`                 | write      | Back up now (backups on; one manual backup per hour)                                                                     |
| GET    | `/v1/compute/servers/{id}/resize`                  | read       | Plans the server can move to, and `custom` (custom sizes it can move to, or `null`)                                      |
| GET    | `/v1/compute/servers/{id}/resize/quote`            | read       | `?plan=` or `?vcpu=&ram_gb=&disk_gb=`: the price after resizing and whether it fits now                                  |
| POST   | `/v1/compute/servers/{id}/resize`                  | write      | `{plan}` or `{custom: {vcpu, ram_gb, disk_gb}}`; the server must be stopped; disks only grow                             |
| GET    | `/v1/compute/ssh-keys`                             | read       |                                                                                                                          |
| POST   | `/v1/compute/ssh-keys`                             | write      | `{name?, public_key}`                                                                                                    |
| DELETE | `/v1/compute/ssh-keys/{id}`                        | write      | Servers that already have the key keep it                                                                                |

Service errors map onto the envelope: `400 validation_error`, `400 coupon_*` (see above; `param: "coupon"`), `402 insufficient_credits`, `403 permission_denied`, `403 server_limit_reached` (the organization is at a server limit; by default 2 servers until its first payment, 10 in all, and 10 created per rolling 24 hours, deleted ones included. The message says which limit applies; support can raise it), `404 not_found`, `409 conflict` (busy, or wrong state such as resizing a running server), `503 capacity_unavailable` (no capacity or public IPv4 left in the region).

### Examples

```bash
export INRENT_API_KEY=sk-inrent-prod-…        # a key with compute:write, created in the console
API=https://api.inrent.ai/v1/compute

# What can be ordered
curl -s $API/regions -H "Authorization: Bearer $INRENT_API_KEY"
curl -s $API/plans   -H "Authorization: Bearer $INRENT_API_KEY"
curl -s $API/custom-sizes -H "Authorization: Bearer $INRENT_API_KEY"
curl -s $API/offers  -H "Authorization: Bearer $INRENT_API_KEY"

# Price a custom size (2 vCPU, 4 GB, 50 GB SSD) with a coupon before ordering
curl -s "$API/quote?vcpu=2&ram_gb=4&disk_gb=50&image=ubuntu-24.04&region=REGION_SLUG&coupon=CODE" -H "Authorization: Bearer $INRENT_API_KEY"

# Add an SSH key, then order a server with it (by id or SHA256 fingerprint)
curl -s $API/ssh-keys -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" \
  -d "{\"name\":\"laptop\",\"public_key\":\"$(cat ~/.ssh/id_ed25519.pub)\"}"

curl -s $API/servers -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"web-1","region":"REGION_SLUG","image":"ubuntu-24.04","plan":"PLAN_SLUG","ssh_keys":["SHA256:…"]}'
# 201 {"data":{"id":"…","status":"provisioning","pending_action":"instance.provision",…,"root_password":"…"},"warning":"Store the root password now…"}

# Or a custom size, with a coupon code (without one, the best automatic offer applies)
curl -s $API/servers -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"web-2","region":"REGION_SLUG","image":"ubuntu-24.04","custom":{"vcpu":2,"ram_gb":4,"disk_gb":50},"coupon":"CODE"}'

# Wait until it is running
curl -s $API/servers/SERVER_ID -H "Authorization: Bearer $INRENT_API_KEY"

# Power and reinstall
curl -s $API/servers/SERVER_ID/actions -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"type":"reboot"}'
curl -s $API/servers/SERVER_ID/actions -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"type":"reinstall","image":"debian-12"}'

# Firewall: allow SSH from one network, HTTPS from anywhere, and ping
curl -s -X PUT $API/servers/SERVER_ID/firewall -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" \
  -d '{"enabled":true,"rules":[{"protocol":"tcp","port_range":"22","source_cidr":"203.0.113.0/24"},{"protocol":"tcp","port_range":"443"},{"protocol":"icmp"}]}'

# Two extra IPv4 addresses (keep the same Idempotency-Key when you retry), then remove one by its id from `ips`
curl -s $API/servers/SERVER_ID/ips -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: web-1-ips-0001" -d '{"count":2}'
curl -s -X DELETE $API/servers/SERVER_ID/ips/IP_ID -H "Authorization: Bearer $INRENT_API_KEY"

# Snapshot, backups, metrics
curl -s $API/servers/SERVER_ID/snapshots -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"name":"before-upgrade"}'
curl -s -X PUT $API/servers/SERVER_ID/backups -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"enabled":true}'
curl -s "$API/servers/SERVER_ID/metrics?range=24h" -H "Authorization: Bearer $INRENT_API_KEY"

# Resize (stop first), then delete
curl -s $API/servers/SERVER_ID/actions -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"type":"stop"}'
curl -s $API/servers/SERVER_ID/resize  -H "Authorization: Bearer $INRENT_API_KEY" -H "Content-Type: application/json" -d '{"plan":"PLAN_SLUG"}'
# or to a custom size: -d '{"custom":{"vcpu":4,"ram_gb":8,"disk_gb":160}}'
curl -s -X DELETE $API/servers/SERVER_ID -H "Authorization: Bearer $INRENT_API_KEY"
```

Locally the base is `http://localhost:8080/v1/compute` (or your `GATEWAY_PORT`), and the simulated region `in-lab-1` exercises the whole flow without a hypervisor (the worker must be running to carry out jobs).

## Routing extension

Optional, and ignored by other OpenAI-compatible servers:

```json
{
  "model": "inrent/auto",
  "messages": [{ "role": "user", "content": "Hi" }],
  "inrent": {
    "route": "lowest_latency",
    "providers": { "order": ["anthropic"], "ignore": ["provider-x"], "allow_fallbacks": true },
    "fallback_models": ["openai/gpt-4.1-mini"]
  }
}
```

`inrent/auto` picks an eligible chat model using the organization's routing policy.

## Response headers

| Header                                                                  | Meaning                                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `x-request-id`                                                          | `req_…`. Quote it in support requests; it appears in logs and the dashboard |
| `x-inrent-provider`, `x-inrent-model`                                   | What actually served the request                                            |
| `x-inrent-fallbacks`                                                    | Number of failed attempts before success                                    |
| `x-inrent-billing-mode`                                                 | `platform` or `byok`                                                        |
| `x-inrent-cost-inr`                                                     | Amount charged (non-streaming responses)                                    |
| `x-ratelimit-limit-*`, `x-ratelimit-remaining-*`, `x-ratelimit-reset-*` | Rate-limit state; `retry-after` on 429                                      |

## Errors

Every error uses the OpenAI-style envelope plus a request ID:

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "model_not_found",
    "message": "…",
    "param": "model",
    "request_id": "req_…"
  }
}
```

| Status          | Typical codes                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| 400             | `invalid_request`, `invalid_json`, `context_length_exceeded`                                                 |
| 401             | `missing_api_key`, `invalid_api_key`, `expired_api_key`, `revoked_api_key`                                   |
| 402             | `insufficient_credits`, `api_key_budget_exceeded`, `project_budget_exceeded`, `organization_budget_exceeded` |
| 403             | `permission_denied`, `model_not_allowed`, `organization_suspended`                                           |
| 404             | `model_not_found`, `not_found`                                                                               |
| 429             | `rate_limit_exceeded`, `auth_rate_limited`                                                                   |
| 501             | `endpoint_not_supported`                                                                                     |
| 502 / 503 / 504 | `upstream_error`, `provider_error`, `model_unavailable`, `upstream_timeout`                                  |

The full catalog, with what each code means and how to fix it, is in `packages/core/src/errors.ts` (`ERROR_CATALOG`) and on `/docs/errors`.

## Webhooks (outbound)

Events: `request.completed`, `request.failed`, `usage.threshold`, `credit.low`, `payment.success`, `payment.failed`, `model.updated`, `provider.down`, `provider.recovered`. Each delivery is signed with `Inrent-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`. Deliveries retry 7 times with backoff (30 s → 6 h). Verification snippets are on the dashboard Webhooks page.

## SDKs

- TypeScript: `packages/sdk` (`@inrent/sdk`)
- Python: `sdks/python` (`inrent`)
- CLI: `packages/cli` (`@inrent/cli`)
