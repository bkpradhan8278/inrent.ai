---
title: Security
description: How INRENT protects keys, secrets and customer data.
---

## Keys and secrets

- **API keys** are random 256-bit tokens, stored only as HMAC-SHA256 digests with a server-side pepper.
- **Provider keys (BYOK), webhook secrets and MCP credentials** are encrypted with AES-256-GCM. Associated data binds each ciphertext to its organization, and the keyring supports rotation.
- **Platform provider credentials** are referenced by name (`env:…`, `vault:…`) and resolved only inside the gateway. They never reach the database or the browser.
- Upstream error messages are scrubbed of anything that looks like a credential.

## Access control

- Organization roles: Owner, Admin, Developer, Billing and Viewer. Each server-side action checks membership and permission.
- Admin console roles: Super Admin, Admin, Support, Finance, Developer and Read Only. Every admin console role must use two-factor authentication.
- **Two-factor authentication**: turn it on in **Settings → Security** with any authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy and others) and keep the ten backup codes somewhere safe. Once it is on, every way of signing in also asks for a code.
- **Confirm it's you**: opening a server console, resetting a root password, reinstalling or deleting a server, creating an API key that can manage servers, and turning two-factor authentication off ask for your password or an authenticator code if you haven't given one in the last 10 minutes.
- **Sessions**: Settings → Security lists where your account is signed in. Sign out any session you don't recognise, or all other sessions at once.
- Projects, keys, logs and webhooks are always scoped to your organization; cross-organization IDs are rejected.

## Network and input safety

- Strict request validation and size limits; unknown fields are dropped.
- Outbound calls to user-supplied URLs (webhooks, MCP) go through an SSRF guard with DNS resolution and private-range blocking.
- The web app sends CSP, HSTS, `X-Frame-Options: DENY` and other security headers. Server actions are origin-checked.

## Abuse and reliability

- Rate limits per IP, key, user and organization, plus throttling of failed authentication.
- Budgets and caps checked before a provider is called.
- Audit logs for security-relevant changes.

## Reporting a vulnerability

Email security@inrent.ai. See `SECURITY.md` in the repository for our disclosure policy.
