# Security

This document describes the security controls that are **implemented in this codebase**. It is not a certification or compliance claim. INRENT does not currently hold SOC 2, ISO 27001 or similar attestations.

## Secrets

| Secret                                   | Storage                                                                                                              | Notes                                                                                                                                                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer API keys                        | `ApiKey.keyHash` = HMAC-SHA256(key, `API_KEY_PEPPER`)                                                                | Shown once; only prefix and last four characters are kept for display. Lookups use the hash; comparisons are constant-time.                                                                                                                                       |
| BYOK provider keys                       | AES-256-GCM envelope `v1.<keyId>.<iv>.<tag>.<ciphertext>`                                                            | Additional authenticated data binds the ciphertext to the organization and provider, so a ciphertext can't be replayed into another tenant. Decrypted only inside the gateway at request time; never returned by any API. Deleting a key destroys the ciphertext. |
| Webhook signing secrets, MCP auth tokens | Same envelope, purpose-specific AAD                                                                                  | Webhook secrets are shown once; rotation is supported.                                                                                                                                                                                                            |
| Platform provider credentials            | **Not in the database.** `Provider.credentialRef` stores a reference (`env:NAME`, `vault:…`, `aws-sm:…`, `gcp-sm:…`) | The admin UI rejects anything that looks like a raw secret. Credentials never reach the browser.                                                                                                                                                                  |
| Encryption keyring                       | `INRENT_ENCRYPTION_KEYS` (`id:base64,…`)                                                                             | The first key encrypts and every key decrypts, so rotation is "add new key first, re-encrypt, remove old".                                                                                                                                                        |

Production start-up refuses development secrets (values containing `dev-only` / `change-me`), the mock provider and private webhook targets. The web app also refuses a weak `BETTER_AUTH_SECRET` when `INRENT_ENV=production`.

## Authentication and sessions

- Dashboard: Better Auth (email + password with scrypt hashing, magic links, optional GitHub/Google OAuth). Sessions use HTTP-only, `SameSite=Lax` cookies, secure in production, with the `inrent` cookie prefix. Sign-in, sign-up, magic-link and password-reset endpoints have strict rate limits.
- API: bearer keys (above). Failed authentication attempts are rate-limited per IP (`auth_rate_limited`).
- Playground: the web server signs a short-lived (120 s) HMAC assertion for the user's active project. The browser never holds an API key.

### Two-factor authentication, re-authentication and the admin lockdown

- **Two-factor authentication (2FA)** uses Better Auth's `twoFactor` plugin: an authenticator app (TOTP, 6 digits, 30 s) plus ten one-time backup codes, both stored encrypted with `BETTER_AUTH_SECRET` (`two_factor` table). Users manage it in **Settings → Security** (set up with a QR code or key, new backup codes, turn off). Turning it on or off, or replacing the backup codes, emails the account owner and writes an audit entry, whichever way the change is made: `secondFactorGate()` does both in an after-hook on the Better Auth endpoints, so a direct call to `/api/auth/two-factor/*` is covered as well as the security page. The email mentions the admin console only to platform-role users. Email and SMS codes are not offered as a second factor, and there is no "trust this device": every sign-in asks.
- **Every sign-in method respects it.** The plugin only intercepts `/sign-in/email`; `secondFactorGate()` in `apps/web/lib/two-factor.ts` extends the same challenge to magic links, email and SMS codes, OAuth callbacks and email-verification auto sign-in, and to any session-creating endpoint added later (secure by default; only `/two-factor/*` and refreshes of the caller's own session are exempt, see `lib/security-policy.ts`). The first-factor session is deleted at once; JSON endpoints answer `{ twoFactorRedirect: true }` and redirecting ones send the browser to `/sign-in/two-factor?next=…`. A pending sign-in lasts 10 minutes and allows 5 guesses; 10 wrong codes in a row lock 2FA sign-in for 15 minutes; `/two-factor/verify-*` is also limited to 10 requests a minute per client.
- **Admin lockdown.** `requireAdmin()` (every admin page, layout and server action) reads the platform role, `twoFactorEnabled` and the session row from the database. A platform-role user without 2FA is sent to `/dashboard/settings/security?required=admin`, which explains what to do and has the enrolment right there (that page never needs 2FA, so nobody is locked out). A signed-out or revoked session loses admin access immediately, even while its cookie cache is still valid.
- **Re-authentication.** Opening a server console (text or screen), resetting a root password, reinstalling or deleting a server (customer or admin), creating an API key with `compute:write` (or adding that permission to a key, or rotating such a key), and turning 2FA off need a fresh password or authenticator check on the current session within the last 10 minutes (`Session.reauthenticatedAt`, `packages/services/src/reauth.ts`). A password sign-in or the second step of a 2FA sign-in counts. Otherwise the action answers `reauth: true` and the dashboard shows a "Confirm it's you" dialog (password, authenticator or backup code; an emailed code only for accounts with neither a password nor 2FA; phone-only accounts without 2FA sign in again), then retries. Attempts are limited to 10 per user per 10 minutes (Redis; fails closed: while Redis is unreachable the dialog says it can't check right now and to try again in a minute, rather than "too many attempts").
- **Sessions.** Settings → Security lists the account's sessions (device, IP, sign-in time) with "Sign out" per session and "Sign out other sessions". Signed-out sessions end at once for the admin console and sensitive actions, and within five minutes elsewhere (the session cookie cache).
- Development: the seeded `demo@inrent.local` admin needs 2FA like everyone else. Turn it on in Settings → Security (or with any TOTP library) to use the admin console locally.

### Account recovery when 2FA is lost (operator break-glass)

There is no self-service or admin-console reset yet. When someone has lost both their authenticator and their backup codes, an operator with database access on the app VM resets 2FA by hand. The sign-in page only promises that support verifies the request before restoring access, so follow every step.

1. **Verify identity out of band first.** The request must come from the email address on the account, plus a second check: a recent payment, organization details only the owner would know, or a phone call to a number already on record. Never act on a support ticket alone; a stolen mailbox is exactly the case 2FA is meant to survive.
2. **Reset it in one transaction** against the production database (open `psql` on the app VM, for example with `docker compose exec postgres psql …` from the deployment directory). Replace `<id>` with the user's id and `<operator user id>` with your own:

   ```sql
   BEGIN;
   DELETE FROM "two_factor" WHERE "userId" = '<id>';
   UPDATE "user" SET "twoFactorEnabled" = false, "updatedAt" = now() WHERE id = '<id>';
   DELETE FROM "session" WHERE "userId" = '<id>';
   INSERT INTO "AuditLog" (id, "actorType", "actorId", action, "targetType", "targetId", metadata, "createdAt")
   VALUES (gen_random_uuid(), 'ADMIN', '<operator user id>', 'user.two_factor_reset', 'user', '<id>', '{"reason":"lost factor, identity verified out of band"}', now());
   COMMIT;
   ```

   Deleting the sessions signs the user out everywhere, so whoever holds an old session loses it too.
3. **Tell the user** to sign in and set up 2FA again (Settings → Security). If the account has a platform role, `requireAdmin()` keeps the admin console locked until they do.

The owner recovers their own account the same way, through database access on the VM, because nobody else can. Keep the owner's backup codes offline (printed, or in a password manager that does not live on the same phone as the authenticator).

A later improvement: a "Reset 2FA" action in the admin console for `SUPER_ADMIN`, which would need re-authentication, write the audit entry, revoke the user's sessions and email them. It cannot help the owner recover their own account, so this procedure stays.

## Authorization

- **Organization roles** (owner, admin, developer, billing, viewer) map to explicit permissions (`roleCan`). Every service function checks permissions server-side. The UI hiding a button is never the only control.
- **Platform roles** (read-only, developer, support, finance, admin, super admin) gate the admin console per permission (`platformRoleCan`). Only super admins can change roles, and nobody can change their own, and every platform role needs two-factor authentication to open the admin console.
- **API key permissions** scope what a key can do. Keys can't mint keys with broader permissions.
- Workspace selection cookies are preferences only and are re-validated against memberships on every request.

## Abuse and resource protection

- Sliding-window rate limits (Redis) per IP, key and organization for requests and tokens. Plan-level defaults apply, with per-key overrides.
- Request size limits and schema validation on every endpoint (zod).
- Budgets: per-key lifetime, per-project monthly and per-organization monthly caps, plus a balance check against the maximum possible charge **before** any provider is called.
- Account suspension blocks all keys within the cache TTL (≤ 60 s) and immediately on cache misses.

## SSRF protection

Outbound URLs that come from users (webhooks, MCP servers) pass `assertPublicUrl`: `https` only, DNS resolution with every resolved address checked against private, loopback, link-local, CGNAT, multicast and metadata ranges (IPv4 and IPv6, including mapped addresses), and no credentials in URLs. Validation runs again at delivery time to defeat DNS rebinding, and redirects aren't followed. Private targets can only be enabled for local testing (`ALLOW_PRIVATE_WEBHOOK_URLS`), and production rejects that.

## Webhooks

- **Outbound:** HMAC-SHA256 signatures over `timestamp.body` (`Inrent-Signature: t=…,v1=…`). The receiver checks a timestamp tolerance to prevent replay. An endpoint is auto-disabled after 25 consecutive failures.
- **Inbound payments:** Stripe and Razorpay signatures are verified on the raw request body. Events are deduplicated by provider event ID in the same transaction as the credit grant. Bodies over 1 MB are rejected.

## MCP and agents (preview)

Tools are registered **disabled**. Write and destructive tools need approval from an owner or admin, with a typed confirmation, and every approval is audit-logged. A server's maximum permission caps all of its tools. The execution runtime is not yet shipped.

## Data protection and privacy

- Prompt and response logging are **off by default**, per organization. Zero-retention mode forces both off.
- Log retention is configurable within plan limits, and a worker job deletes or scrubs expired data. Billing records are kept in the ledger.
- Logs redact authorization headers, keys, secrets, passwords and payload fields. Client IPs are stored only as salted hashes.
- Data export (CSV/JSON, with spreadsheet formula-injection protection) and account deletion (keys revoked, secrets crypto-shredded, PII anonymized, ledger retained) are self-service.
- Admins can't see customer prompt or response payloads in the admin console.

## Web application hardening

Content-Security-Policy, HSTS (production), `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and frame-ancestors restrictions are set in `next.config.ts`. Server actions re-check authentication and authorization on each call. Data-export responses are `no-store`.

## Auditing

`AuditLog` records security-relevant actions with before/after values where applicable: key creation, rotation and revocation, BYOK changes, webhook changes, member and role changes, settings, data exports, admin provider/model/pricing changes, role grants, suspensions, credit adjustments, flags, incidents and account deletion. Secrets are never recorded.

## Supply chain and CI

CI runs lint, type checks, unit and integration tests, migration drift checks, Gitleaks over the full history, `pnpm audit` (high and critical, production dependencies), CodeQL (JS/TS and Python) and a Trivy image scan. Images run as a non-root user.

## Known gaps and next steps

- No WAF or bot management is included. Add one at the edge.
- The circuit breaker is per instance. A shared (Redis) breaker would converge faster across replicas.
- There is no automated key-rotation scheduler for `INRENT_ENCRYPTION_KEYS` yet (rotation is supported manually).
- SSO/SAML and SCIM for enterprise customers are not implemented, and neither are passkeys or an "enforce 2FA for members" organization setting.
- The admin host is still publicly routed: put `admin.inrent.ai` behind Cloudflare Access (Zero Trust) as well.
- Commission an external penetration test before general availability.
