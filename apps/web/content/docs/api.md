---
title: API overview
description: Base URL, endpoints, request format, headers and conventions.
---

## Base URL

```text
{{API_BASE_URL}}
```

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| POST | `/chat/completions` | Chat completions, with streaming, tools and structured output |
| POST | `/completions` | Legacy text completions (served through chat) |
| POST | `/responses` | Responses API subset (text/message input, non-streaming) |
| POST | `/embeddings` | Embeddings |
| POST | `/images/generations` | Image generation (models that support it) |
| GET | `/models` | List models (no key required) |
| GET | `/models/{model}` | Retrieve a model |
| GET | `/key` | Inspect the calling key |
| GET/POST | `/keys` | Manage keys (management permissions) |
| DELETE | `/keys/{id}` | Revoke a key |
| GET | `/usage` | Usage summary |
| GET | `/requests` | Request logs |
| GET/POST/PUT/PATCH/DELETE | `/compute/…` | Cloud VPS servers, firewall, snapshots, backups and SSH keys ([below](#cloud-vps)) |

`/audio/transcriptions`, `/audio/speech`, `/batches`, `/rerank`, `/videos` and `/agents` return `501 endpoint_not_supported` until they ship. See the [API reference](/docs/api-reference) for every parameter.

## Cloud VPS

Manage Cloud VPS servers with the same API key and wallet as the AI API. Every endpoint is in the [API reference](/docs/api-reference#listServers) under **Cloud VPS**.

Give the key **Cloud VPS: read** (`compute:read`) or **Cloud VPS: manage servers** (`compute:write`) when you create it. Cloud VPS requests act as the person who created the key: see [Cloud VPS keys](/docs/api-keys#cloud-vps-keys).

Servers belong to the whole workspace, not to the key's project, and are paid a month in advance from the workspace wallet. A key's spend limit, model allowlist and project budget apply only to AI requests, so a key with a spend limit cannot order servers, resize them, add IP addresses or turn on backups (`403 key_spend_limit_not_supported`). See [Billing and limits](/docs/api-keys#billing-and-limits).

### Working with servers

Operations run in the background. Creating a server returns `201` with `status: "provisioning"`, and actions return `202`. Poll the server until `pending_action` is `null`. One operation runs at a time on each server; a second one returns `409`.

A server's `provisioning` object follows its last build (a new server or a reinstall): `stage` is `queued`, `preparing_disk`, `configuring`, `starting`, `first_boot` or `ready`, with when each step started, an `estimated_seconds_remaining` while it runs and `failed: true` if it stopped at a step. The server is `running` from `first_boot`, but log in once `stage` is `ready` (`setup_pending` is then `false`); the `server.ready` webhook is sent at that point.

```bash tab="Catalog"
curl {{API_BASE_URL}}/compute/regions -H "Authorization: Bearer $INRENT_API_KEY"
curl {{API_BASE_URL}}/compute/images  -H "Authorization: Bearer $INRENT_API_KEY"
curl {{API_BASE_URL}}/compute/plans   -H "Authorization: Bearer $INRENT_API_KEY"
curl {{API_BASE_URL}}/compute/custom-sizes -H "Authorization: Bearer $INRENT_API_KEY"
curl {{API_BASE_URL}}/compute/offers -H "Authorization: Bearer $INRENT_API_KEY"
curl "{{API_BASE_URL}}/compute/quote?vcpu=2&ram_gb=4&disk_gb=50&image=ubuntu-24.04&coupon=CODE" -H "Authorization: Bearer $INRENT_API_KEY"
```

```bash tab="Create"
curl {{API_BASE_URL}}/compute/servers \
  -H "Authorization: Bearer $INRENT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"web-1","region":"REGION_SLUG","image":"ubuntu-24.04","plan":"PLAN_SLUG","ssh_keys":["SHA256:…"]}'
```

```bash tab="Status"
curl {{API_BASE_URL}}/compute/servers/SERVER_ID -H "Authorization: Bearer $INRENT_API_KEY"
```

```bash tab="Power"
curl {{API_BASE_URL}}/compute/servers/SERVER_ID/actions \
  -H "Authorization: Bearer $INRENT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"type":"reboot"}'
```

```bash tab="Firewall"
curl -X PUT {{API_BASE_URL}}/compute/servers/SERVER_ID/firewall \
  -H "Authorization: Bearer $INRENT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true,"rules":[{"protocol":"tcp","port_range":"22","source_cidr":"203.0.113.0/24"},{"protocol":"tcp","port_range":"443"},{"protocol":"icmp"}]}'
```

```bash tab="Add IPs"
curl {{API_BASE_URL}}/compute/servers/SERVER_ID/ips \
  -H "Authorization: Bearer $INRENT_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: web-1-ips-0001" \
  -d '{"count":2}'
```

```bash tab="Delete"
curl -X DELETE {{API_BASE_URL}}/compute/servers/SERVER_ID -H "Authorization: Bearer $INRENT_API_KEY"
```

Use the slugs from `GET /compute/regions` and `GET /compute/plans`: a region's `available_plans` lists what can be ordered there right now. An empty list means no plan fits there at the moment; `custom_available` says whether a custom size does. Creating a server takes the whole first month from the wallet; if the wallet is short, the request returns `402 insufficient_credits` and nothing is ordered. Even with a large discount, the wallet must hold at least one day of the list price. Prices are per month and include one public IPv4 address. See [Cloud VPS billing](/docs/cloud-vps#billing) for renewals and refunds.

A server's `paid_through` is the end of the month you have paid, and `renewal_inr` is what the renewal at that moment charges, with backups and extra IP addresses (`null` when the server will not renew).

### IP addresses

`ipv4` is the server's primary address. `ips` lists every address, the primary one first, each with its `id`, `address`, `primary`, `monthly_inr`, `paid_through`, `configured` and `note`. While an extra address has `configured: false`, it is being set up inside the server; if `note` has a text, it says why you have to [set it up by hand](/docs/cloud-vps#set-up-an-extra-address-by-hand).

- **With a new server.** Send `extra_ips` (0 to 9) with `POST /compute/servers`. They are charged with the first month. If the region has too few free addresses, nothing is ordered (`503 capacity_unavailable`).
- **Add.** `POST /compute/servers/{id}/ips` with `{"count": 2}` (1 to 9) on a running or stopped server; 10 addresses per server at most. A full month for each is charged at once. The response gives the new `addresses`, `charged_inr`, `paid_through` and the `server`.
- **Retry safely.** Send an `Idempotency-Key` header with each purchase of addresses (8 to 100 letters, digits, hyphens or underscores). The same key on the same server returns the first purchase and charges nothing; with another `count` it returns `409`. If a purchase was refused, for example with `402 insufficient_credits`, you can use the same key again. Without the header, every request is a new purchase.
- **Remove.** `DELETE /compute/servers/{id}/ips/{ip_id}`. There is no refund for the rest of its month, and the primary address cannot be removed.

Adding and removing need `compute:write`. See [IP addresses](/docs/cloud-vps#ip-addresses) for how they renew.

### Custom sizes, coupons and quotes

- **Custom size.** Instead of `plan`, `POST /compute/servers` takes `custom: {vcpu, ram_gb, disk_gb}` (one or the other, never both). `GET /compute/custom-sizes` says whether custom sizes are on sale (`available`), the sizes allowed and the smallest size's monthly price. Custom sizes are shared CPU; Windows, where offered, starts at 2 vCPU, 2 GB and 40 GB. A custom server has `plan: null` and `custom: true`; it resizes the same way, with `{plan}` or `{custom}` on `POST /compute/servers/{id}/resize`.
- **Quotes.** `GET /compute/quote?plan=PLAN_SLUG` or `?vcpu=2&ram_gb=4&disk_gb=50`, with optional `image`, `region`, `coupon` and `extra_ips`, returns what the order would cost now: the list price, the discount that would apply, the extra IP addresses, what is charged now (`due_now_inr`), the next renewal (`renewal_inr`, `renews_at`), how much your wallet is short (`wallet_shortfall_inr`) and whether the size fits in the region. A coupon that cannot be used is reported in `coupon_error` with the price without it. `GET /compute/servers/{id}/resize/quote` does the same for a resize, with what is charged now.
- **Coupons and offers.** Send `coupon` with `POST /compute/servers` to apply a coupon code. Without one, the automatic offer with the largest monthly saving applies by itself; `GET /compute/offers` lists the offers open now. One discount per server, never on extra IP addresses or a separate Windows licence charge. A coupon that cannot be used returns `400` with `param: "coupon"` and a code such as `coupon_not_found`, `coupon_expired`, `coupon_not_applicable`, `coupon_used_up`, `coupon_already_used`, `coupon_new_customers_only` or `coupon_rate_limited` (too many different codes tried; wait a few minutes).
- **Discounts on a server.** `price.list_monthly_inr` is the price before the discount and `price.discount` describes the running one (`ends_at: null` = for the life of the server). After `ends_at` the server renews at its list price. A resize keeps the discount until it ends, unless the coupon is not valid for the new size; the resize quote shows the price either way.

> [!WARNING]
> The root password is returned once, in the response to creating a server and to a `reinstall` action. Store it then: it cannot be retrieved later. No other secret is returned by the Cloud VPS API.

Cloud VPS requests have their own rate limit, separate from model requests: 120 requests per minute per key (or the key's own requests-per-minute limit) and 300 per workspace.

## Model identifiers

Models are addressed as `vendor/model`, for example `openai/gpt-4.1` or `qwen/qwen3-32b`. The special model `inrent/auto` lets the router choose. Call `GET /models` for the live list.

## Response headers

| Header | Description |
| --- | --- |
| `x-request-id` | Unique request ID (`req_…`). Include it when contacting support. |
| `x-inrent-trace-id` | Trace ID (honours W3C `traceparent`). |
| `x-inrent-provider` | Provider that served the request. |
| `x-inrent-model` | Model that served the request. |
| `x-inrent-fallbacks` | Number of providers tried before success. |
| `x-inrent-billing-mode` | `platform` (INRENT credits) or `byok`. |
| `x-inrent-cost-inr` | Amount charged to your balance (non-streaming). |
| `x-ratelimit-*` | Remaining requests and tokens in the current window. |

Response bodies follow the OpenAI format, with an extra top-level `provider` field.

## INRENT extensions

Requests may include an optional `inrent` object. Other OpenAI-compatible servers ignore it.

```json
{
  "model": "meta/llama-3.3-70b-instruct",
  "messages": [{ "role": "user", "content": "Hi" }],
  "inrent": {
    "route": "lowest_latency",
    "providers": { "order": ["groq"], "ignore": ["fireworks"], "allow_fallbacks": true },
    "fallback_models": ["qwen/qwen3-32b"]
  }
}
```

See [Routing & fallback](/docs/routing).

## Limits

Request bodies are limited to 20 MB. Unknown top-level fields are dropped before forwarding upstream.
