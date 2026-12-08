---
title: Webhooks
description: Receive signed events for requests, credits, payments, provider health and Cloud VPS servers.
---

## Events

| Event | When |
| --- | --- |
| `request.completed` | A gateway request succeeded |
| `request.failed` | A request failed after all fallbacks |
| `usage.threshold` | Monthly spend crossed a configured threshold |
| `credit.low` | Balance fell below your low-balance threshold |
| `payment.success` / `payment.failed` | A payment succeeded or failed |
| `model.updated` | A model's availability or pricing changed |
| `provider.down` / `provider.recovered` | Provider health changed |

### Cloud VPS events

| Event | When |
| --- | --- |
| `server.created` | A server was ordered and is being built |
| `server.ready` | A server (new or reinstalled) finished its first-boot setup and can be logged in to. If INRENT cannot confirm the setup, it is sent anyway when it stops waiting: at once for an image it cannot check, after 5 minutes if the server's guest agent does not answer, and otherwise after 15 minutes (25 on Windows). The server's `provisioning.setup_result` says which. It is not sent if the server was switched off before its setup finished, or if the server was built while the workspace was suspended (it is left off) |
| `server.failed` | A server could not be built, rebuilt, resumed or deleted, and is in the error state |
| `server.suspended` | A server was powered off by a suspension: unpaid renewal, suspended workspace or INRENT staff |
| `server.resumed` | A suspended server was started again |
| `server.deleted` | A server was deleted with its disk, snapshots and backups |
| `server.resized` | A server moved to another plan |
| `backup.completed` / `backup.failed` | A backup (daily or taken by hand) finished or failed |
| `snapshot.completed` | A snapshot finished |

## Payload

```json
{
  "id": "evt_01J9Z5…",
  "type": "credit.low",
  "created": 1791000000,
  "organization_id": "…",
  "data": { "balance_inr": "76.500000", "threshold_inr": "100.000000" }
}
```

Request events include IDs, model, provider, tokens, cost and latency — never prompts or responses.

### Server and backup payloads

Every Cloud VPS event carries the server as it is when the event is sent. It never includes passwords or anything about the machine the server runs on.

```json
{
  "id": "evt_01J9Z5…",
  "type": "server.suspended",
  "created": 1791000000,
  "organization_id": "…",
  "data": {
    "server": {
      "id": "6f1c…",
      "name": "web-1",
      "hostname": "web-1",
      "status": "suspended",
      "region": "REGION_SLUG",
      "plan": "PLAN_SLUG",
      "custom": false,
      "image": "ubuntu-24-04",
      "ipv4": "203.0.113.10",
      "vcpu": 2,
      "memory_mb": 4096,
      "disk_gb": 80,
      "backups_enabled": true
    },
    "reason": "billing",
    "scheduled_deletion_at": "2026-12-13T09:00:00.000Z"
  }
}
```

Extra fields by event:

| Event | Field | Meaning |
| --- | --- | --- |
| `server.suspended` | `reason` | `billing` (the wallet did not cover the renewal), `org` (the workspace is suspended) or `admin` (INRENT staff) |
| `server.suspended` | `scheduled_deletion_at` | When a server suspended for an unpaid renewal is deleted, normally 24 hours after the suspension, unless the wallet covers a new month before; `null` otherwise. See [Cloud VPS billing](/docs/cloud-vps#billing) |
| `server.deleted` | `reason` | `requested` (deleted by your team or API key), `staff`, or `suspended_expired` (its renewal was still unpaid at its deletion time) |
| `server.failed` | `operation` | `provision`, `reinstall`, `resume` or `delete` |
| `server.resized` | `previous` | The size before the resize: `plan` (`null` for a custom size), `custom`, `vcpu`, `memory_mb`, `disk_gb` |
| `backup.*` | `backup` | `id`, `name`, `automatic`, `size_gb`, `created_at` |
| `snapshot.completed` | `snapshot` | `id`, `name`, `size_gb`, `created_at` |

`plan` is the plan's slug, or `null` for a custom-size server (you chose its vCPU, memory and SSD); `custom` is then `true`.

`server.deleted` still carries the IPv4 address the server had; the address is released and can be given to another customer at once. The schemas are also in the OpenAPI document at `/openapi.json` (under `webhooks`).

### Catalog-wide `model.updated`

Model prices are shown in rupees, converted from the providers' US-dollar list prices. When INRENT changes its USD→INR rate, every model's rupee price changes at once, so a single catalog-wide `model.updated` event is sent instead of one per model. The new prices appear on `/v1/models` within about 15 seconds.

```json
{
  "type": "model.updated",
  "data": { "model": null, "scope": "catalog", "pricing_changed": true, "reason": "fx_rate", "usd_inr_from": "88", "usd_inr": "90" }
}
```

Treat `"model": null` with `"scope": "catalog"` as "re-fetch the whole catalog".

## Verifying signatures

Every delivery has an `Inrent-Signature` header:

```text
Inrent-Signature: t=1791000000,v1=5f2b…
```

`v1` is the hex HMAC-SHA256 of `"{t}.{raw_body}"` using your endpoint's signing secret (`whsec_…`). Reject deliveries older than five minutes to prevent replays.

```typescript tab="TypeScript"
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret: string, rawBody: string, header: string, toleranceSec = 300) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return parts.v1?.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

```python tab="Python"
import hmac, hashlib, time

def verify(secret: str, raw_body: str, header: str, tolerance: int = 300) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    t = int(parts.get("t", 0))
    if not t or abs(time.time() - t) > tolerance:
        return False
    expected = hmac.new(secret.encode(), f"{t}.{raw_body}".encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))
```

## Delivery and retries

- Deliveries time out after 10 seconds, don't follow redirects, and count any 2xx as success.
- Failed deliveries retry with exponential backoff (30s, 2m, 10m, 30m, 2h, 6h), up to 7 attempts.
- After 25 consecutive failures an endpoint is disabled automatically; re-enable it from the dashboard.
- Each delivery carries `Inrent-Event-Id`. Use it to deduplicate.
- Delivery history (status, attempts, response code, duration) is shown per endpoint.

## Endpoint requirements

Endpoints must use HTTPS on a public host. Private, loopback, link-local and cloud-metadata addresses are rejected when you save the endpoint, and checked again before every delivery.
