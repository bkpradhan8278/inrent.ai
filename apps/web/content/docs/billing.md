---
title: Billing & credits
description: How credits, pricing, budgets and auto-recharge work.
---

## Credits

INRENT uses prepaid credits in Indian rupees. Buy credits in **Dashboard → Billing** (₹500, ₹1,000, ₹2,500, ₹5,000, ₹10,000 or a custom amount from ₹100). When online payments are enabled, you pay with UPI, cards or netbanking through Razorpay; until then, contact support to add credits. Credits equal the amount you pay: ₹1,000 adds ₹1,000 to your wallet. Credits are added only after the payment provider's signed webhook confirms the payment — never from a browser redirect.

One wallet pays for everything: AI API requests and Cloud VPS servers.

> [!WARNING]
> Servers are paid a month in advance. Keep enough credits for the next renewal: AI requests spend the same wallet, and a server whose renewal is not covered is powered off when its paid month ends and deleted 24 hours later. See [Cloud VPS billing](/docs/cloud-vps#billing).

## How a request is charged

```text
provider cost = input tokens × input price + output tokens × output price (+ cached / per-image rates)
your charge   = provider cost × (1 + platform fee)
```

- Prices are in rupees per 1M tokens and published on each model page, platform fee included. Providers list their prices in US dollars; INRENT converts them to rupees at a USD→INR rate set by INRENT, rounded up. The rupee price shown on each model page is the price you pay.
- Token counts come from the provider. They are estimated only when a provider omits them, and the request log flags those cases.
- Amounts are calculated server-side with exact integer arithmetic, down to a billionth of a rupee.
- Each request is charged exactly once. Retries of the same request can't double-charge.

## BYOK requests

Requests served with your own provider key are billed by that provider. INRENT records usage and estimated list cost for analytics. Any BYOK fee is shown in your settings before it applies.

## Budgets and caps

| Control | Where |
| --- | --- |
| Organization monthly cap | Billing → Limits |
| Project monthly budget | Projects → Budget |
| API key spend limit | API Keys → Limits |

Before calling a provider, INRENT checks the estimated maximum cost against your balance and every budget. A request that would exceed one fails with `402` and a code that names the limit.

## Auto-recharge

Auto-recharge is **off by default**. If you enable it with a threshold and an amount (for example, "below ₹500, add ₹2,000"), INRENT charges your saved card off-session when your balance falls under the threshold. Auto-recharge needs a card saved during a card (Stripe) checkout; Razorpay payments (UPI, cards, netbanking) don't save a card for automatic charges. A failed charge notifies you and doesn't retry endlessly.

## Low-balance alerts

When your balance falls below your threshold (default ₹100), INRENT creates a dashboard notification and sends a `credit.low` webhook if you subscribe to it. Cloud VPS renewals have their own [daily reminders](/docs/cloud-vps#when-a-renewal-is-not-paid).

## Transactions and exports

Every credit and charge is an immutable ledger entry with the running balance. Export transactions, usage and request logs as CSV or JSON from the dashboard.
