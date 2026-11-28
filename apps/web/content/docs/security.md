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

## Anti-phishing code

Phishing emails copy a company's logo and wording to trick you into signing in on a fake page. An anti-phishing code is a short code that only you and INRENT know, so a fake is easy to spot.

- **What it is**: 4 to 20 letters and digits you choose. Once it is set, emails INRENT sends to your address show it in a box labelled **Anti-phishing code** at the top: sign-in codes and links, password resets, invitations, receipts, server and billing notices.
- **How to set it**: open **Settings → Security**, choose **Set a code** and confirm it's you. You can show, change or remove it there at any time; each of these asks you to confirm it's you (unless you did in the last 10 minutes), and we email you after every change.
- **If an email has the wrong code**: it is not from us. Delete it.
- **If the code is missing**: don't click its links or open its attachments; open INRENT by typing the address yourself.
- **Invitations**: a correct code proves the email came from INRENT. Invitations also show workspace and person names that other users chose, so only follow links that go to inrent.ai.
- INRENT will never ask you for your anti-phishing code. Text messages (such as SMS sign-in codes) don't include it, and accounts that sign in with a phone number only have no emails to protect.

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
