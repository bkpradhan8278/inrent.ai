# Deployment

Production runs as **Docker Compose on one VM**: VM 110 (`inrent-app`, Ubuntu 24.04) on the Proxmox node.
Traffic reaches it only through Cloudflare Tunnel. Deploys go through `scripts/deploy-compose.sh`, run from a
laptop or from the manual **Deploy (Compose)** GitHub Actions workflow. Both use SSH over the tailnet.

The Kubernetes manifests and Terraform plan in `infrastructure/` are **experimental** and not used. See
[the last section](#experimental-kubernetes-and-terraform).

## What runs where

Compose project `inrent-prod`, files `docker-compose.yml` + `docker-compose.prod.yml`, secrets in
`/opt/inrent/.env.production`:

| Service       | Image                    | Reached as                                                              | Restarted by a deploy            |
| ------------- | ------------------------ | ----------------------------------------------------------------------- | -------------------------------- |
| `postgres`    | `postgres:16-alpine`     | compose network only                                                    | never                            |
| `redis`       | `redis:7-alpine`         | compose network only                                                    | never                            |
| `migrate`     | `inrent/migrate:local`   | one-off job: `migrate deploy`, then the idempotent seed (see below)     | runs on every deploy             |
| `gateway`     | `inrent/gateway:local`   | `api.inrent.ai` (`/health`, `/ready`)                                   | when its image or config changed |
| `worker`      | `inrent/worker:local`    | none                                                                    | when its image or config changed |
| `console`     | `inrent/console:local`   | `console.inrent.ai`                                                     | when its image or config changed |
| `web`         | `inrent/web:local`       | `inrent.ai`, `www.`, `app.`, `admin.`, `docs.`, `auth.` (`/api/health`) | when its image or config changed |
| `cloudflared` | `cloudflare/cloudflared` | profile `tunnel`, config `infrastructure/cloudflared/config.server.yml` | never                            |

The seed is idempotent: it creates missing plans, feature flags and AI/GPU/VPS catalog rows and refreshes catalog
descriptions. Demo data is skipped in production, and admin-edited values such as enabled flags and prices are
not overwritten.

Host layout:

| Path                          | What                                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `/opt/inrent/app`             | the running release (a `git archive` of one commit; its `REVISION` file names the commit) |
| `/opt/inrent/app.prev`        | the release before it, kept for rollback                                                  |
| `/opt/inrent/app.rolled-back` | the release the last rollback replaced, kept for inspection                               |
| `/opt/inrent/.env.production` | secrets (never in Git)                                                                    |
| `/opt/inrent/backups`         | database dumps from `/usr/local/bin/inrent-backup`                                        |
| `/opt/inrent/deploy`          | deploy helper, uploaded archives, job logs (`logs/`), lock                                |
| `/etc/inrent/cloudflared`     | tunnel credentials                                                                        |

## One-time setup

The VM already has the layout above. For a new host, or to enable scripted deploys on the current one:

1. **Backups:** install `infrastructure/backup/inrent-backup.sh` as `/usr/local/bin/inrent-backup` with its cron
   entry (see [Database backups](#database-backups)). A deploy refuses to start without it.
2. **Deploy key:** create a dedicated key (`ssh-keygen -t ed25519 -f ~/.ssh/inrent_deploy -C inrent-deploy`) and add
   the public half to `/root/.ssh/authorized_keys` on the VM. You can limit it to the LAN and tailnet with
   `from="192.168.0.0/16,100.64.0.0/10" ssh-ed25519 …`, matching the VM's firewall.
3. **Host key:** the scripts never accept an unknown or changed host key. Connect once by hand and compare the
   fingerprint with one read from the VM itself (Proxmox console, or the guest agent reading
   `/etc/ssh/ssh_host_ed25519_key.pub`). For CI, put that verified line in `DEPLOY_KNOWN_HOSTS`.
4. **Docker:** install Docker Engine with the compose plugin (the current VM already has it; stock Ubuntu does
   not). Ubuntu already ships the other tools the helper needs: `curl`, `tar`, `gzip` and GNU `tail`. Run a
   preflight to confirm.

The current release was copied by hand and has no `REVISION` file, so the scripts call it `manual`. The first
scripted deploy tags its images `:rev-manual`, so you can roll back to it.

## Deploying from a laptop

Use Git Bash on Windows, or any POSIX shell. The VM is reached through the Tailscale subnet route.

```sh
export DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy
sh scripts/deploy-compose.sh --preflight   # read-only checks and the list of commits that would ship
sh scripts/deploy-compose.sh               # asks for confirmation, then deploys HEAD
```

Only **committed** code ships. The script refuses to run while tracked files have uncommitted changes. Files a dev
server rewrites, such as `apps/web/next-env.d.ts`, count as changes: run `git checkout -- <file>` or commit them
first. Untracked files are ignored because they are not shipped. Push the commit too, so the code in production
can always be found again (the script warns if you haven't).

### What a deploy does

1. **Locally:** checks the tree is clean, connects (strict host key checking, batch mode), uploads the helper
   `scripts/lib/compose-remote.sh` to `/opt/inrent/deploy/`, and runs the preflight there. The preflight checks
   docker, the env file, the backup command, that postgres is healthy, free disk (3 GB by default), and that no
   other deploy holds the lock.
2. It runs `git archive` on HEAD with LF line endings (a Windows checkout's CRLF never ships), uploads the archive and
   checks it with `gzip -t`.
3. **On the host**, it starts a background job that survives a dropped SSH connection. The laptop streams the log
   and reattaches where it left off if the connection drops. The job:
   1. takes the lock (`/opt/inrent/deploy/lock`);
   2. runs `/usr/local/bin/inrent-backup` and **aborts if the backup fails**;
   3. unpacks the release into `/opt/inrent/app.new` and writes `REVISION`;
   4. tags the images now running as `inrent/<service>:rev-<commit>`, then builds
      `migrate gateway worker console web` from `app.new`, passing the commit (from `REVISION`) as the build
      argument `INRENT_RELEASE`, which the service images report as their version. A failed build changes nothing;
   5. swaps directories: `app` becomes `app.prev` (the old `app.prev` is deleted), and `app.new` becomes `app`;
   6. runs `docker compose run --rm --no-deps -T migrate`, which applies pending migrations and then the
      idempotent catalog seed (plans, flags, catalog rows; no demo data);
   7. runs `docker compose up -d --no-deps --no-build gateway worker console web`. Compose recreates only the
      services whose image or configuration changed, and the log names them;
   8. waits up to **3 minutes** until, twice in a row and at least 20 seconds after the restart:
      `http://127.0.0.1:8080/ready`, `http://127.0.0.1:3000/api/health`, `http://127.0.0.1:8380/health` (console),
      `https://api.inrent.ai/ready` and `https://inrent.ai/api/health` all answer 200; every app container is
      `running` and has not restarted since step 7 (a container that crashes at startup is restarted by Docker,
      so this catches it even when the URLs answer); and, when the worker was recreated, `/ready` must report a
      `workerHeartbeatAgeSeconds` no older than the restart, so the old worker's last beat cannot pass for the
      new one's (the worker also deletes its heartbeat when it shuts down);
   9. on success, deletes the archive and the `rev-*` tags of older releases, and runs `docker image prune -f`
      (dangling images only).

   If step 6, 7 or 8 fails, the job **rolls back automatically** (see below).

4. If the new compose files change `postgres`, `redis` or the tunnel config, the log warns and prints the command to
   apply the change by hand. Deploys never restart those services.

Exit codes are the same for the laptop, the CI job and the host job:

| Code | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| 0    | deployed and healthy (or the commit was already running)                                     |
| 1    | failed before anything changed: dirty tree, preflight, backup, build, lock held, bad archive |
| 2    | failed after the switch and **rolled back automatically**; the previous release is healthy   |
| 3    | needs a human: the rollback failed or did not become healthy, or the job's status is unknown |

Job logs stay on the host in `/opt/inrent/deploy/logs/` (the newest 30 are kept).

Settings (environment variables on the deploying machine):

| Variable                | Default              | Purpose                                                          |
| ----------------------- | -------------------- | ---------------------------------------------------------------- |
| `DEPLOY_HOST`           | (required)           | `user@host` or `host` (user defaults to `DEPLOY_USER` or `root`) |
| `DEPLOY_KEY`            | (required)           | path to the private key, or the key itself (CI)                  |
| `DEPLOY_KNOWN_HOSTS`    | `~/.ssh/known_hosts` | known_hosts line(s) to trust instead                             |
| `DEPLOY_SSH_PORT`       | `22`                 |                                                                  |
| `DEPLOY_REMOTE_ROOT`    | `/opt/inrent`        |                                                                  |
| `DEPLOY_HEALTH_URLS`    | the five URLs above  | space-separated; every URL must return 200                       |
| `DEPLOY_HEALTH_TIMEOUT` | `180`                | seconds before a rollback                                        |
| `DEPLOY_STABLE_SECONDS` | `20`                 | minimum seconds between the restart and "healthy"                |
| `DEPLOY_MIN_FREE_MB`    | `3072`               | free space required on `/opt/inrent` and Docker's data root      |
| `DEPLOY_PRUNE`          | `1`                  | `0` keeps dangling images after a deploy                         |
| `DEPLOY_FORCE`          | `0`                  | `1` rebuilds the commit that is already running                  |

Docker's build cache is never pruned automatically. If disk gets tight, run `docker builder prune` on the host.

## Deploying from GitHub Actions

`.github/workflows/deploy.yml` (**Deploy (Compose)**) runs only by hand (_Actions → Deploy (Compose) → Run
workflow_). Pick the branch to deploy and an action:

- `preflight` (the default) runs `scripts/deploy-compose.sh --preflight` and changes nothing;
- `deploy` runs `scripts/deploy-compose.sh --yes`;
- `rollback` runs `scripts/rollback-compose.sh --yes`.

The job joins the tailnet with `tailscale/github-action` (`--accept-routes`, tag `tag:ci`) and reaches the VM over
plain SSH through the subnet route. It uses the `production` environment. Give that environment **required
reviewers**, and optionally restrict it to the default branch (_Settings → Environments → production_).

Secrets to create in the `production` environment (none exist yet; the job stops and names any that are missing):

| Secret               | Value                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `TS_OAUTH_CLIENT_ID` | a Tailscale OAuth client with the `auth_keys` scope that may assign `tag:ci`                         |
| `TS_OAUTH_SECRET`    | that client's secret                                                                                 |
| `DEPLOY_HOST`        | `root@<app-vm>`                                                                                      |
| `DEPLOY_SSH_KEY`     | the private deploy key (a separate key from the laptop's is better, so it can be revoked on its own) |
| `DEPLOY_KNOWN_HOSTS` | the VM's verified host key line, e.g. `<app-vm> ssh-ed25519 AAAA…`                                   |

The tailnet also needs `tag:ci` in `tagOwners`, an ACL rule that lets `tag:ci` reach the VM's address on port 22,
and the subnet route that covers the VM, advertised and approved. CI runners are ephemeral nodes and leave the
tailnet when the job ends.

## Rollback

**Automatic:** a deploy that fails at migration, container start or health check swaps `app.prev` back in,
re-tags its saved images as `:local`, starts them and checks health again. It exits 2 if that works and 3 if not.

**By hand**, when a release turns out bad after it went live:

```sh
sh scripts/rollback-compose.sh             # or the workflow with action=rollback
```

The rollback takes the lock, moves `app` to `app.rolled-back` and `app.prev` to `app`, starts the previous
release's saved images (rebuilding any that were pruned), and waits for the same health checks. Only **one step
back** is kept: after a rollback there is no `app.prev` until the next deploy.

**Database migrations are never rolled back.** They are forward-only and must stay compatible with the release
before them (expand → deploy → contract). That is why the previous release can run against the newer schema. If a
migration itself is wrong, deploy a forward fix. Restoring the pre-deploy dump (see below) is the last resort,
because it throws away every write made since the dump.

If the scripts cannot be used, the same rollback by hand on the host is:

```sh
cd /opt/inrent && mv app app.rolled-back && mv app.prev app && cd app
for s in migrate gateway worker console web; do docker tag inrent/$s:rev-<12-char-commit-of-app.prev> inrent/$s:local; done
docker compose -p inrent-prod --env-file ../.env.production -f docker-compose.yml -f docker-compose.prod.yml up -d --no-deps --no-build gateway worker console web
```

If a deploy job died and left `/opt/inrent/deploy/lock` behind, check that no job is running
(`ps aux | grep compose-remote`) and read the last log in `/opt/inrent/deploy/logs/` before you remove the lock.

## Database backups

`infrastructure/backup/inrent-backup.sh` is installed as `/usr/local/bin/inrent-backup`. It runs from cron at
02:30 every night **and before every deploy**. It writes `pg_dump` custom-format files to `/opt/inrent/backups`,
keeps 14 days, and exits non-zero without leaving a file when the dump fails or is empty. That exit is what stops
a deploy. Details and the restore command are in [infrastructure/backup/README.md](../infrastructure/backup/README.md).

Still open: the dumps sit on the same disk and host as the database. Copy them off the host (for example to
object storage), and do a restore drill into a scratch database regularly. There is no point-in-time recovery
(WAL archiving) yet.

## Uptime monitoring

Two endpoints are meant for monitors. The deploy uses the same ones:

- `https://api.inrent.ai/ready` returns 200 `{"status":"ready",…}` when the database and Redis answer and, in
  production, the worker's heartbeat is fresh. Otherwise it returns 503 `{"status":"degraded","checks":{…}}`.
  A monitor should check for HTTP 200 **and** the keyword `ready`, because a stopped worker silently stops VPS jobs,
  billing, backups and email.
- `https://inrent.ai/api/health` returns 200 when the web app can reach the database, and 503 otherwise.

Both, and the gateway's `/health`, carry `"version"`: the commit the running image was built from
(`INRENT_RELEASE`, baked in by the Dockerfile; also the `version` field of every log line and the error reporter's
`release`). Compare it with the deployed commit to see what is live. Images built without the argument, and local
runs, report `dev` (the older variables `INRENT_VERSION` and `APP_VERSION` are still honoured when set).

This repository does not set up a monitor. Point an external service (UptimeRobot, Better Stack, Cloudflare health
checks, or similar) at both URLs every 1–5 minutes and alert the owner. It has to run off the VM, because the
VM, the database and the status page share one host. Prometheus alert rules for the gateway are in
`infrastructure/prometheus/alerts.yml` (compose profile `observability`; no Alertmanager is wired up yet).

## Images

The root `Dockerfile` builds five targets from one cached dependency layer:

| Target    | Contents                                                                                      | Port                       |
| --------- | --------------------------------------------------------------------------------------------- | -------------------------- |
| `gateway` | bundled gateway + pruned production `node_modules` + Prisma engine                            | 8080 (`/health`, `/ready`) |
| `worker`  | bundled worker + pruned production `node_modules`                                             | none                       |
| `console` | console websocket gateway (Cloud VPS browser console)                                         | 8380 (`/health`)           |
| `web`     | Next.js standalone output (`NEXT_PUBLIC_*` compiled in at build time, from `.env.production`) | 3000 (`/api/health`)       |
| `migrate` | workspace with Prisma CLI; compose runs `migrate deploy`, then the idempotent catalog seed    | none                       |

Images contain no secrets and run as the non-root `node` user. Services handle `SIGTERM` gracefully: the gateway
stops accepting connections and gives in-flight streams `GATEWAY_SHUTDOWN_GRACE_MS` to finish and bill. Compose
runs them with `init: true`. CI builds every target on each push, and scans all of them except `migrate` with Trivy.

## Migrations

Migrations are forward-only and must stay compatible with the release that is still running (expand → deploy →
contract). CI checks the schema against the migrations (`migrate diff`) and applies them to a fresh database on
every PR. A deploy applies them after the backup and before any service restarts.

## Configuration checklist (production)

- [ ] `INRENT_ENV=production`. Startup fails on development secrets, the mock provider or private webhook targets.
- [ ] Strong random values for `BETTER_AUTH_SECRET`, `API_KEY_PEPPER`, `INTERNAL_SERVICE_SECRET`, `IP_HASH_SALT`, and a 32-byte `INRENT_ENCRYPTION_KEYS` entry.
- [ ] `TRUST_PROXY=true` only behind your proxy or tunnel. `METRICS_TOKEN` set and Prometheus configured with it.
- [ ] Any proxy in front of the API: response buffering **off**, read timeout ≥ 600 s, body size ≥ 20 MB.
- [ ] Payment providers in live mode with webhooks pointing at `https://inrent.ai/api/webhooks/{stripe|razorpay}`. Credits are in rupees and charged in INR; set the USD→INR rate for AI model prices in Admin → Billing.
- [ ] Email provider configured (`EMAIL_PROVIDER=resend|sendgrid`, `EMAIL_FROM` on a verified domain).
- [ ] `SENTRY_DSN` and `OTEL_EXPORTER_OTLP_ENDPOINT` for error reporting and tracing. Alert rules from `infrastructure/prometheus/alerts.yml`.
- [ ] Nightly backups copied off the host, and a tested restore ([Database backups](#database-backups)).
- [ ] External uptime monitor on `/ready` and `/api/health` ([Uptime monitoring](#uptime-monitoring)).
- [ ] Providers: follow the admin workflow in [provider-routing.md](provider-routing.md) before enabling anything, and set credential references for platform-funded providers.
- [ ] Legal pages reviewed by counsel (they ship as templates).

## Experimental: Kubernetes and Terraform

`infrastructure/kubernetes` (kustomize base, overlays and `deploy.sh`) and `infrastructure/terraform` (a written
plan, no modules) are kept for a possible future move to a cluster. They are **not used in production**, CI does
not apply them, and the manifests have no console Deployment. See the README in each folder.
