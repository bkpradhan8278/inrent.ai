# Deployment

Production runs as **Docker Compose on one VM**: VM 110 (`inrent-app`, Ubuntu 24.04) on the Proxmox node.
Traffic reaches it only through Cloudflare Tunnel. Deploys go through `scripts/deploy-compose.sh`, run from a
laptop or from the manual **Deploy (Compose)** GitHub Actions workflow. Both use SSH over the tailnet.
Moving the server into a data centre (VM 110 keeps `192.168.1.220`): [colocation-runbook.md](colocation-runbook.md).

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

| Path                          | What                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `/opt/inrent/app`             | the running release (a `git archive` of one commit; its `REVISION` file names the commit)                   |
| `/opt/inrent/app.prev`        | the release before it, kept for rollback                                                                    |
| `/opt/inrent/app.rolled-back` | the release the last rollback replaced, kept for inspection                                                 |
| `/opt/inrent/.env.production` | secrets (never in Git)                                                                                      |
| `/opt/inrent/backups`         | database dumps, `last-success`, `last-failure`, `last-restore-test` ([Database backups](#database-backups)) |
| `/opt/inrent/bin`             | `backup-db.sh` and `restore-db-test.sh`, run by the `inrent-db-*` systemd timers                            |
| `/opt/inrent/backup.env`      | off-site copy and heartbeat settings, mode 600 (never in Git; optional)                                     |
| `/opt/inrent/deploy`          | deploy helper, uploaded archives, job logs (`logs/`), lock                                                  |
| `/etc/inrent/cloudflared`     | tunnel credentials                                                                                          |

## One-time setup

The VM already has the layout above. For a new host, or to enable scripted deploys on the current one:

1. **Backups:** run `scripts/install-db-backup.sh` (see [Database backups](#database-backups)). It installs the
   nightly timer and `/usr/local/bin/inrent-backup`, which a deploy runs first; a deploy refuses to start without it.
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
   2. runs `/usr/local/bin/inrent-backup` (`backup-db.sh --pre-deploy`) and **aborts if the backup fails**;
   3. unpacks the release into `/opt/inrent/app.new` and writes `REVISION`;
   4. tags the images now running as `inrent/<service>:rev-<commit>`, then builds
      `migrate gateway worker console web` from `app.new`, passing the commit (from `REVISION`) as the build
      argument `INRENT_RELEASE`, which the service images report as their version. A failed build changes nothing;
   5. swaps directories: `app` becomes `app.prev` (the old `app.prev` is deleted), and `app.new` becomes `app`;
   6. runs `docker compose run --rm --no-deps -T migrate`, which applies pending migrations and then the
      idempotent catalog seed (plans, flags, catalog rows; no demo data);
   7. runs `docker compose up -d --no-deps --no-build gateway worker console web`. Compose recreates only the
      services whose image or configuration changed, and the log names them. Since every service image carries
      the commit (`INRENT_RELEASE`), a deploy of a new commit restarts all four;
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
| `DEPLOY_PRUNE`          | `1`                  | `0` keeps dangling images and all build cache after a deploy     |
| `DEPLOY_BUILD_CACHE_GB` | `10`                 | build cache kept after a deploy (most recently used first)       |
| `DEPLOY_FORCE`          | `0`                  | `1` rebuilds the commit that is already running                  |

After every successful deploy the build cache is trimmed to `DEPLOY_BUILD_CACHE_GB` (it had grown to
52 GB of the app VM's 77 GB by 3 Dec 2026). Images of the running release and of `app.prev` are never
removed. To free more by hand: `docker builder prune -af --keep-storage 10GB`, then `fstrim -v /` so
Proxmox's thin pool gets the space back.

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

Backups run on the app VM. A systemd timer starts them every night, and a deploy runs one before it changes
anything:

| What                                        | When                                             | Does                                                                          |
| ------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `inrent-db-backup.timer` → `.service`       | every night 21:00 UTC (**02:30 IST**), +0–10 min | `/opt/inrent/bin/backup-db.sh`: dump, verify, prune, off-site copy, heartbeat |
| `/usr/local/bin/inrent-backup`              | before every deploy                              | `backup-db.sh --pre-deploy`: dump, verify, prune (no upload, no heartbeat)    |
| `inrent-db-restore-test.timer` → `.service` | Sundays 22:30 UTC (Monday 04:00 IST)             | `/opt/inrent/bin/restore-db-test.sh`: restore drill (below)                   |

The sources are `scripts/backup-db.sh`, `scripts/restore-db-test.sh`, `scripts/systemd/` and
`infrastructure/backup/inrent-backup.sh`. Settings go in `/opt/inrent/backup.env` (template:
`scripts/backup.env.example`). Without that file the backups run, but only locally.

The timers are `Persistent=true`, so a run missed while the VM was off starts as soon as it is back. Both scripts
run with the lowest CPU and I/O priority. They share the lock `/opt/inrent/backups/.lock`, so a deploy's backup
waits for a nightly run that is still going, and the other way round.

### What a backup does

1. Runs `pg_dump -Fc` inside the compose project's `postgres` container (found by its compose labels). It writes
   `/opt/inrent/backups/inrent-YYYYMMDD-HHMM.dump.tmp`, named in the host's local time, which is UTC on VM 110.
2. **Verifies the dump** before keeping it. `pg_restore --list` must show data for the table `user`, and
   `pg_restore` must read the whole archive to the end. Only then is the file renamed to `.dump` (mode 600, in a
   mode 700 directory). A failed or empty dump leaves no file behind.
3. **Local retention** keeps every dump from the last 14 days (`BACKUP_KEEP_DAILY`), nightly and pre-deploy alike,
   plus the newest dump of each of the 8 ISO weeks before that (`BACKUP_KEEP_WEEKLY`), and deletes the rest. That is
   about ten weeks of history. The newest dump is never deleted, and a failed run deletes nothing. A backup refuses
   to start with less than 1 GB free (`BACKUP_MIN_FREE_MB`), because the database lives on the same disk.
4. **Off-site copy** (nightly runs only, and only when `BACKUP_S3_BUCKET` is set). The dump is encrypted with
   `gpg` to an OpenPGP **public** key, uploaded as `<prefix>/inrent-YYYYMMDD-HHMM.dump.gpg` with a pinned
   `rclone/rclone` container (`docker run`, so nothing is installed on the host), and its size is read back. Copies
   older than 90 days are then deleted (`BACKUP_OFFSITE_KEEP_DAYS`). The private key never touches the server, so
   someone who takes over the VM cannot read the off-site copies. The bucket keys reach the container through its
   environment, never on a command line, and neither the scripts nor the logs ever print them.
5. **Heartbeat** (nightly runs only). The run writes `/opt/inrent/backups/last-success` (first line: UTC
   timestamp, then the file, its size and the off-site object) and fetches `HEALTHCHECK_URL`.

**A failure is never silent.** The script exits 1, and systemd marks `inrent-db-backup.service` as **failed**
(`systemctl --failed`). The run also writes `/opt/inrent/backups/last-failure` with the reason and fetches
`HEALTHCHECK_FAIL_URL`. A missing ping alerts too: the heartbeat monitor raises an alarm when the success ping does
not arrive in time. That covers a VM that is off, a timer that was disabled, or a script that hangs. The app itself
has no admin alert channel that the host could call, so the heartbeat monitor is the alert. Set it up (next
section).

### Installing or updating

The installer runs from a laptop, with the same SSH settings as a deploy. It is idempotent, so run it again after
any change to the backup files. It installs the **committed** versions only:

```sh
export DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy
sh scripts/install-db-backup.sh --dry-run    # host checks + which files would change; installs nothing
sh scripts/install-db-backup.sh              # asks, then installs; --yes skips the question
sh scripts/install-db-backup.sh --run-now    # ...and runs one nightly backup right away, showing its log
```

The installer checks the host for root, systemd, docker, flock, GNU date, the running postgres container, and the
mode of `backup.env`. It then copies the scripts to `/opt/inrent/bin`, the wrapper to `/usr/local/bin/inrent-backup`,
the units to `/etc/systemd/system` and the template to `/opt/inrent/backup.env.example`. It never writes
`backup.env`. It runs `daemon-reload` only when a unit changed, and enables and starts both timers. It retires the
old `/etc/cron.d/inrent-backup` entry and keeps a copy as `/opt/inrent/deploy/cron.d-inrent-backup.retired`.
Finally it runs `backup-db.sh --check-config`.

### Heartbeat monitor (do this once)

UptimeRobot's free plan checks URLs, but it cannot see a file on the VM. Use a heartbeat (cron) monitor instead:
[healthchecks.io](https://healthchecks.io) (free), a Better Stack heartbeat, an UptimeRobot heartbeat (paid plans)
or Cronitor. It has to run off the VM.

1. Create a check named "INRENT database backup" with a period of **1 day** and a grace time of **2 hours**. Put its
   ping URL in `backup.env` as `HEALTHCHECK_URL`. For healthchecks.io and Better Stack, also set
   `HEALTHCHECK_FAIL_URL` to that URL with `/fail` added, so a failure alerts at once.
2. Optionally, add a second check, "INRENT restore drill", with a period of **7 days** and a grace time of 6 hours,
   and set it as `RESTORE_TEST_HEALTHCHECK_URL`.
3. Route its alerts to the owner (email or phone).

### Off-site copy to Cloudflare R2 (step by step)

1. **Bucket.** In the Cloudflare dashboard, go to **R2 → Create bucket**. Name it `inrent-db-backups`, pick the
   location hint _Asia-Pacific_, and leave the default jurisdiction. Keep public access **off**: no r2.dev URL and
   no custom domain.
2. **API token.** Go to **R2 → Manage API tokens → Create API token** and choose permission **Object Read &
   Write**, _Apply to specific buckets only_ → `inrent-db-backups`, TTL forever. Note the **Access Key ID**, the
   **Secret Access Key** (shown once) and the S3 endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
3. **Encryption key, on the laptop** (Git Bash ships `gpg`). Choose a strong passphrase when asked:

   ```sh
   gpg --quick-generate-key "INRENT database backups" future-default default never
   FPR=$(gpg --with-colons --list-keys "INRENT database backups" | awk -F: '$1 == "fpr" { print $10; exit }')
   gpg --armor --export "$FPR" > inrent-backup-public.asc
   gpg --armor --export-secret-keys "$FPR" > inrent-backup-PRIVATE.asc
   echo "$FPR"
   ```

   Keep `inrent-backup-PRIVATE.asc` and its passphrase **off the server**, in two places (for example a password
   manager and an offline USB key), then delete the loose file. Without that key the off-site copies cannot be
   read. Never copy it to the VM. The backup refuses to run if it finds a private key there.

4. **Public key to the VM:**
   `scp -i ~/.ssh/inrent_deploy inrent-backup-public.asc root@<app-vm>:/opt/inrent/backup-recipient.asc`
5. **Settings on the VM:**

   ```sh
   install -m 600 -o root -g root /opt/inrent/backup.env.example /opt/inrent/backup.env
   nano /opt/inrent/backup.env   # BACKUP_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY,
                                 # BACKUP_GPG_FINGERPRINT=<FPR>, HEALTHCHECK_URL, HEALTHCHECK_FAIL_URL
   /opt/inrent/bin/backup-db.sh --check-config   # key, bucket and credentials, without uploading
   systemctl start inrent-db-backup.service && journalctl -u inrent-db-backup.service -n 30 --no-pager
   ```

   `gpg` comes with Ubuntu Server. If `--check-config` says it is missing, run `apt-get install -y gnupg`.

6. **Prove it once.** Download the new object from the R2 dashboard and decrypt it on the laptop (see below).
7. **Optional hardening.** Under the bucket's **Settings**:
   - add an _Object lifecycle rule_ that deletes `inrent-db/` objects after, say, 120 days, as a backstop;
   - add a _Bucket lock rule_ on `inrent-db/`, for example 30 days, so that stolen keys cannot delete recent
     copies. Keep the lock shorter than `BACKUP_OFFSITE_KEEP_DAYS`, or the nightly cleanup fails on locked objects.
     If a lifecycle rule handles expiry, you can set `BACKUP_OFFSITE_KEEP_DAYS=0` and give the token write access
     without delete.

Every setting, with its default, is in `scripts/backup.env.example`. Other S3-compatible stores work too: set
`BACKUP_S3_PROVIDER` to the rclone provider name (`AWS`, `Backblaze`, `Wasabi` or `Other`).

### Checking that backups work

```sh
/opt/inrent/bin/backup-db.sh --status          # last success and its age, last failure, last drill, newest dumps, timers
systemctl list-timers 'inrent-db-*'            # next and last run
journalctl -u inrent-db-backup.service -n 50   # the last runs' logs
cat /opt/inrent/backups/last-success           # line 1 = UTC time of the last good nightly backup
```

`--status` exits 1 when the last successful nightly backup is more than 26 hours old (`BACKUP_MAX_AGE_HOURS`), so
other scripts and monitors can use it too.

### Restore drill

`restore-db-test.sh` restores the newest dump, or `--file <dump>`, into the throwaway database
`inrent_restore_test` in the same postgres container, using `pg_restore --exit-on-error`. It prints the row counts of
`user`, `Organization` and `VpsInstance` next to the live ones, then drops the throwaway database, even when the
drill fails. It fails if the restore fails, if a table is missing, or if the copy has no users while the live
database has some. It only reads the live database, checks first that there is room for a second copy, and writes
`/opt/inrent/backups/last-restore-test` when it passes. The timer runs it weekly. To run it by hand:
`systemctl start inrent-db-restore-test.service` or `/opt/inrent/bin/restore-db-test.sh`.

### Restoring production

Restoring the whole database throws away every write made since the dump. For a bad migration, deploy a forward fix
instead (see [Rollback](#rollback)). If a restore is really needed:

1. **Pick the dump.** Run `ls -lt /opt/inrent/backups`. The dump a deploy took just before it changed anything is
   the newest one before that deploy's log time. To use an **off-site copy**, download it on the laptop from the R2
   dashboard (or with rclone), then run
   `gpg --output inrent-YYYYMMDD-HHMM.dump --decrypt inrent-YYYYMMDD-HHMM.dump.gpg`, which asks for the private key's
   passphrase. Copy the result to the VM with
   `scp -i ~/.ssh/inrent_deploy inrent-YYYYMMDD-HHMM.dump root@<app-vm>:/root/`.
2. **Prove it restores:** `/opt/inrent/bin/restore-db-test.sh --file <dump>`.
3. **Save the current state** first: `/usr/local/bin/inrent-backup`.
4. **Stop the writers, restore, start again** (on the VM):

   ```sh
   cd /opt/inrent/app
   dc() { docker compose -p inrent-prod --env-file ../.env.production -f docker-compose.yml -f docker-compose.prod.yml "$@"; }
   dc stop gateway worker console web
   docker exec -i "$(dc ps -q postgres)" pg_restore -U inrent -d inrent --clean --if-exists --single-transaction --exit-on-error < <dump>
   dc up -d --no-deps --no-build gateway worker console web
   curl -fsS http://127.0.0.1:8080/ready
   ```

   `--single-transaction` makes the restore all-or-nothing: if it fails, the database stays as it was. Redis (job
   queues, rate limits) is not part of the dump. Jobs that were queued after the dump was taken are lost, and VPS
   jobs recorded in the database are picked up again by the worker.

### Limits

- There is no point-in-time recovery (WAL archiving) yet. At worst you lose the writes since the last dump: up to a
  day, or less when a deploy took a dump in between.
- Until `backup.env` sets up the off-site copy, the dumps share one disk and one host with the database. Set it up.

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
- [ ] Nightly backups installed, copied off the host (R2), watched by a heartbeat monitor, and a restore drill that passes ([Database backups](#database-backups)).
- [ ] External uptime monitor on `/ready` and `/api/health` ([Uptime monitoring](#uptime-monitoring)).
- [ ] Providers: follow the admin workflow in [provider-routing.md](provider-routing.md) before enabling anything, and set credential references for platform-funded providers.
- [ ] Legal pages reviewed by counsel (they ship as templates).

## Experimental: Kubernetes and Terraform

`infrastructure/kubernetes` (kustomize base, overlays and `deploy.sh`) and `infrastructure/terraform` (a written
plan, no modules) are kept for a possible future move to a cluster. They are **not used in production**, CI does
not apply them, and the manifests have no console Deployment. See the README in each folder.
