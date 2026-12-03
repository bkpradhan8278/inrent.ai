#!/bin/sh
# shellcheck disable=SC2016,SC2034 # check() evals single-quoted conditions, which use rc, head and friends
# Tests for the Compose deploy scripts (scripts/deploy-compose.sh, scripts/rollback-compose.sh and
# scripts/lib/compose-remote.sh). Runs against fake docker/curl/ssh/backup commands in a temporary
# directory; never touches Docker, the network or a real host.
#
#   sh scripts/test/deploy-compose.test.sh
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
HELPER=$REPO/scripts/lib/compose-remote.sh
OLD_SHA=1111111111111111111111111111111111111111
NEW_SHA=2222222222222222222222222222222222222222
SERVICES="gateway worker console web"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); printf 'ok    %s\n' "$1"; }
not_ok() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s\n' "$1"
  # Everything the test ran, not only its last command (see remote()).
  if [ -n "${2:-}" ] && [ -f "$T/all.log" ]; then
    sed 's/^/      | /' "$T/all.log" | tail -n 60
  elif [ -n "${2:-}" ] && [ -f "$2" ]; then
    sed 's/^/      | /' "$2" | tail -n 40
  fi
}
check() { # check <name> <shell condition> [log to show on failure]
  if eval "$2"; then ok "$1"; else not_ok "$1" "${3:-}"; fi
}

# Fresh fake host: /opt/inrent equivalent with a running release OLD_SHA.
setup() {
  T=$(mktemp -d "${TMPDIR:-/tmp}/inrent-deploy-test.XXXXXX")
  ROOT=$T/root
  FAKE_STATE=$T/state
  mkdir -p "$ROOT/app" "$T/bin" "$FAKE_STATE/containers"
  for f in docker curl ssh inrent-backup; do
    tr -d '\r' < "$HERE/fakes/$f" > "$T/bin/$f"
    chmod +x "$T/bin/$f"
  done
  printf 'services: {}\n' > "$ROOT/app/docker-compose.yml"
  printf 'services: {}\n' > "$ROOT/app/docker-compose.prod.yml"
  echo "$OLD_SHA" > "$ROOT/app/REVISION"
  echo "SECRET=x" > "$ROOT/.env.production"
  : > "$FAKE_STATE/refs"
  i=0
  for s in migrate $SERVICES; do
    echo "inrent/$s:local img-111111111111-$s" >> "$FAKE_STATE/refs"
    if [ "$s" != migrate ]; then
      i=$((i + 1))
      echo "old$i img-111111111111-$s" > "$FAKE_STATE/containers/$s"
    fi
  done
  echo "pg img-postgres" > "$FAKE_STATE/containers/postgres"
  PATH="$T/bin:$ORIG_PATH"
  INRENT_ROOT=$ROOT
  INRENT_BACKUP_CMD=$T/bin/inrent-backup
  export PATH INRENT_ROOT INRENT_BACKUP_CMD FAKE_STATE
  export DEPLOY_HEALTH_TIMEOUT=1 DEPLOY_POLL_SECONDS=0 DEPLOY_MIN_FREE_MB=1 DEPLOY_STABLE_SECONDS=0
  export DEPLOY_HEALTH_URLS="http://a/ready http://b/api/health" DEPLOY_READY_URL="http://a/ready"
  unset FAKE_HEALTH FAKE_BAD_REV FAKE_BUILD_FAIL FAKE_MIGRATE_FAIL FAKE_UP_FAIL FAKE_UNCHANGED FAKE_BACKUP_FAIL FAKE_SSH_FAIL DEPLOY_FORCE
  unset FAKE_CRASH_IMAGE FAKE_CRASH_STATE FAKE_DOWN_URL FAKE_BEAT FAKE_STALE_BEATS
  OUT=$T/out.log
}
teardown() { rm -rf "$T"; }

# Upload-equivalent: a release archive for <sha> in deploy/releases.
make_release() {
  mkdir -p "$T/src" "$ROOT/deploy/releases"
  printf 'services: {}\n' > "$T/src/docker-compose.yml"
  printf 'services: {}\n' > "$T/src/docker-compose.prod.yml"
  echo "release $1" > "$T/src/README.md"
  tar -czf "$ROOT/deploy/releases/$1.tar.gz" -C "$T/src" .
}

remote() {
  sh "$HELPER" "$@" > "$OUT" 2>&1
  _rc=$?
  { echo "--- remote $* (exit $_rc)"; cat "$OUT"; } >> "$T/all.log"
  return $_rc
}
rev() { cat "$1/REVISION" 2>/dev/null; }
ref() { awk -v r="$1" '$1 == r { print $2 }' "$FAKE_STATE/refs" | tail -n 1; }
calls() { cat "$FAKE_STATE/calls.log" 2>/dev/null; }
line_of() { grep -n "$1" "$FAKE_STATE/calls.log" | head -n 1 | cut -d: -f1; }
cid() { awk '{ print $1 }' "$FAKE_STATE/containers/$1"; }

ORIG_PATH=$PATH

echo "# remote helper"

setup
remote preflight
rc=$?
check "preflight passes on a healthy host" '[ $rc -eq 0 ] && grep -q "ok    postgres is running and healthy" "$OUT"' "$OUT"
teardown

setup
rm "$T/bin/inrent-backup"
remote preflight
rc=$?
check "preflight fails without the backup command" '[ $rc -ne 0 ] && grep -q "FAIL  backup command" "$OUT"' "$OUT"
teardown

setup
rm "$ROOT/.env.production"
mkdir -p "$ROOT/deploy/lock"
remote preflight
rc=$?
check "preflight reports a missing env file and a held lock" '[ $rc -ne 0 ] && grep -q "FAIL  .*\.env\.production exists" "$OUT" && grep -q "FAIL  no deploy or rollback is running" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
echo "inrent/gateway:rev-deadbeef0000 img-old-gateway" >> "$FAKE_STATE/refs"
remote deploy "$NEW_SHA"
rc=$?
check "deploy succeeds" '[ $rc -eq 0 ]' "$OUT"
check "deploy switches app to the new release and keeps the old one as app.prev" '[ "$(rev "$ROOT/app")" = "$NEW_SHA" ] && [ "$(rev "$ROOT/app.prev")" = "$OLD_SHA" ] && [ ! -d "$ROOT/app.new" ]'
check "deploy backs up before it builds, and builds before it migrates and restarts" '[ "$(line_of "^backup")" -lt "$(line_of "compose.* build")" ] && [ "$(line_of "compose.* build")" -lt "$(line_of "compose.* run --rm --no-deps -T migrate")" ] && [ "$(line_of "compose.* run")" -lt "$(line_of "compose.* up")" ]'
check "deploy builds all five images from app.new" 'calls | grep -q "^app.new | docker compose .* build migrate gateway worker console web$"'
check "deploy builds the images with the release commit (INRENT_RELEASE)" '[ "$(tail -n 1 "$FAKE_STATE/build-releases")" = "$NEW_SHA" ]'
check "deploy restarts services without building or touching dependencies" 'calls | grep -q "compose .* up -d --no-deps --no-build gateway worker console web$"'
check "deploy keeps the old images under the old revision tag" '[ "$(ref inrent/web:rev-111111111111)" = img-111111111111-web ] && [ "$(ref inrent/migrate:rev-111111111111)" = img-111111111111-migrate ]'
check "deploy prunes revision tags of older releases" '[ -z "$(ref inrent/gateway:rev-deadbeef0000)" ]'
check "deploy trims the build cache to 10 GB" 'calls | grep -q "docker builder prune -af --keep-storage 10GB$"'
check "deploy removes the uploaded archive and releases the lock" '[ ! -f "$ROOT/deploy/releases/$NEW_SHA.tar.gz" ] && [ ! -d "$ROOT/deploy/lock" ]'
check "deploy checks the health URLs" 'calls | grep -q "^curl .*http://a/ready" && calls | grep -q "^curl .*http://b/api/health"'
teardown

setup
make_release "$NEW_SHA"
export FAKE_UNCHANGED="worker console"
remote deploy "$NEW_SHA"
rc=$?
check "deploy restarts only the services whose image changed" '[ $rc -eq 0 ] && [ "$(cid worker)" = old2 ] && [ "$(cid console)" = old3 ] && [ "$(cid gateway)" != old1 ] && [ "$(cid web)" != old4 ] && grep -q "Restarted: gateway web$" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_BACKUP_FAIL=1
remote deploy "$NEW_SHA"
rc=$?
check "deploy aborts with 1 when the backup fails, before building anything" '[ $rc -eq 1 ] && ! calls | grep -q "compose .* build" && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ ! -d "$ROOT/app.prev" ] && grep -q "backup failed" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_BUILD_FAIL=1
remote deploy "$NEW_SHA"
rc=$?
check "deploy aborts with 1 when the build fails and leaves production as it was" '[ $rc -eq 1 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ ! -d "$ROOT/app.new" ] && [ ! -d "$ROOT/app.prev" ] && ! calls | grep -q "compose .* up" && [ "$(ref inrent/gateway:local)" = img-111111111111-gateway ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_MIGRATE_FAIL=1
remote deploy "$NEW_SHA"
rc=$?
check "a failed migration rolls back automatically (exit 2)" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ "$(rev "$ROOT/app.rolled-back")" = "$NEW_SHA" ] && [ "$(ref inrent/gateway:local)" = img-111111111111-gateway ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_HEALTH=bad-rev FAKE_BAD_REV=$NEW_SHA
remote deploy "$NEW_SHA"
rc=$?
check "an unhealthy release rolls back to the saved images without rebuilding (exit 2)" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ "$(cid gateway | cut -c1)" = c ] && [ "$(awk "{print \$2}" "$FAKE_STATE/containers/gateway")" = img-111111111111-gateway ] && [ "$(calls | grep -c "compose .* build")" -eq 1 ] && grep -q "rolled back to $OLD_SHA, which is healthy" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_HEALTH=slow DEPLOY_HEALTH_URLS="http://a/ready"
remote deploy "$NEW_SHA"
rc=$?
check "a release that turns healthy right at the deadline still passes (no rollback)" '[ $rc -eq 0 ] && [ "$(rev "$ROOT/app")" = "$NEW_SHA" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_HEALTH=down
remote deploy "$NEW_SHA"
rc=$?
check "exit 3 when the rollback is unhealthy too" '[ $rc -eq 3 ] && grep -q "Production needs attention now" "$OUT" && [ ! -d "$ROOT/deploy/lock" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_UP_FAIL=1
remote deploy "$NEW_SHA"
rc=$?
check "a failed container start rolls back and reports it" '[ $rc -eq 3 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "starting the new containers failed" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_CRASH_IMAGE=img-222222222222-worker FAKE_CRASH_STATE="restarting 1"
remote deploy "$NEW_SHA"
rc=$?
check "a new worker that keeps restarting rolls back (exit 2) although every URL answers 200" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "worker=restarting,1" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_CRASH_IMAGE=img-222222222222-worker FAKE_CRASH_STATE="running 2"
remote deploy "$NEW_SHA"
rc=$?
check "a new worker that crashed and is running again rolls back too (exit 2)" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "worker=running,2" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_UNCHANGED=worker FAKE_CRASH_IMAGE=img-111111111111-worker FAKE_CRASH_STATE="running 3"
remote deploy "$NEW_SHA"
rc=$?
check "restarts from before the deploy of a container left alone do not fail it" '[ $rc -eq 0 ] && [ "$(rev "$ROOT/app")" = "$NEW_SHA" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
unset DEPLOY_HEALTH_URLS
export DEPLOY_READY_URL=http://127.0.0.1:8080/ready FAKE_DOWN_URL=http://127.0.0.1:8380/health FAKE_BAD_REV=$NEW_SHA
remote deploy "$NEW_SHA"
rc=$?
check "the console is health-checked by default: unreachable, the deploy rolls back (exit 2)" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "http://127.0.0.1:8380/health=000" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_STALE_BEATS=3 DEPLOY_HEALTH_TIMEOUT=60
remote deploy "$NEW_SHA"
rc=$?
check "a heartbeat older than the worker restart is not healthy; the deploy waits for a fresh one" '[ $rc -eq 0 ] && [ "$(cat "$FAKE_STATE/beats")" -ge 5 ] && [ "$(rev "$ROOT/app")" = "$NEW_SHA" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_BEAT=stale-bad-rev FAKE_BAD_REV=$NEW_SHA
remote deploy "$NEW_SHA"
rc=$?
check "a heartbeat that never turns fresh rolls back (exit 2)" '[ $rc -eq 2 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "worker-heartbeat-age=99999" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_UNCHANGED=worker FAKE_BEAT=stale-bad-rev FAKE_BAD_REV=$NEW_SHA
remote deploy "$NEW_SHA"
rc=$?
check "the heartbeat age is not checked when the worker was not restarted" '[ $rc -eq 0 ] && [ ! -f "$FAKE_STATE/beats" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export FAKE_BEAT=none
remote deploy "$NEW_SHA"
rc=$?
check "a /ready without workerHeartbeatAgeSeconds (older gateway) is accepted" '[ $rc -eq 0 ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
export DEPLOY_STABLE_SECONDS=3 DEPLOY_HEALTH_TIMEOUT=60
t0=$(date +%s)
remote deploy "$NEW_SHA"
rc=$?
t1=$(date +%s)
check "healthy is declared no sooner than DEPLOY_STABLE_SECONDS after the restart" '[ $rc -eq 0 ] && [ $((t1 - t0)) -ge 3 ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
echo "oldm img-000000000000-migrate" > "$FAKE_STATE/containers/migrate"
remote deploy "$NEW_SHA"
rc=$?
check "the migrate rollback tag is the :local image, not a stale migrate container" '[ $rc -eq 0 ] && [ "$(ref inrent/migrate:rev-111111111111)" = img-111111111111-migrate ]' "$OUT"
remote rollback
rc=$?
check "after a rollback inrent/migrate:local is the previous release's migrate image" '[ $rc -eq 0 ] && [ "$(ref inrent/migrate:local)" = img-111111111111-migrate ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
echo "oldm img-000000000000-migrate" > "$FAKE_STATE/containers/migrate"
export FAKE_BUILD_FAIL=1
remote deploy "$NEW_SHA"
rc=$?
check "after a failed build inrent/migrate:local still is the running release's migrate image" '[ $rc -eq 1 ] && [ "$(ref inrent/migrate:local)" = img-111111111111-migrate ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
mkdir -p "$ROOT/deploy/lock"
remote deploy "$NEW_SHA"
rc=$?
check "deploy refuses while another job holds the lock, and leaves the lock alone" '[ $rc -eq 1 ] && [ -d "$ROOT/deploy/lock" ] && ! calls | grep -q "^backup" && grep -q "holds" "$OUT"' "$OUT"
teardown

setup
make_release "$OLD_SHA"
remote deploy "$OLD_SHA"
rc=$?
check "deploy refuses to redeploy the running commit without DEPLOY_FORCE" '[ $rc -eq 1 ] && ! calls | grep -q "^backup"' "$OUT"
teardown

setup
mkdir -p "$ROOT/deploy/releases"
echo "not a tarball" > "$ROOT/deploy/releases/$NEW_SHA.tar.gz"
remote deploy "$NEW_SHA"
rc=$?
check "a damaged archive aborts with 1 and changes nothing" '[ $rc -eq 1 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ ! -d "$ROOT/app.new" ] && ! calls | grep -q "compose .* build"' "$OUT"
teardown

setup
remote deploy "not-a-sha"
rc=$?
check "deploy rejects a malformed commit" '[ $rc -eq 1 ]' "$OUT"
teardown

setup
remote rollback
rc=$?
check "rollback with no previous release changes nothing (exit 1)" '[ $rc -eq 1 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
remote deploy "$NEW_SHA" && remote rollback
rc=$?
check "manual rollback after a good deploy returns to the previous release" '[ $rc -eq 0 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && [ "$(rev "$ROOT/app.rolled-back")" = "$NEW_SHA" ] && [ ! -d "$ROOT/app.prev" ] && [ "$(ref inrent/web:local)" = img-111111111111-web ]' "$OUT"
remote rollback
rc=$?
check "a second rollback refuses (only one step back is kept)" '[ $rc -eq 1 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ]' "$OUT"
teardown

setup
make_release "$NEW_SHA"
remote deploy "$NEW_SHA"
grep -v ':rev-' "$FAKE_STATE/refs" > "$FAKE_STATE/refs.tmp" && mv "$FAKE_STATE/refs.tmp" "$FAKE_STATE/refs"
: > "$FAKE_STATE/calls.log"
remote rollback
rc=$?
check "rollback rebuilds the previous release when its images were pruned" '[ $rc -eq 0 ] && calls | grep -q "^app | docker compose .* build migrate gateway worker console web$" && [ "$(ref inrent/gateway:local)" = img-111111111111-gateway ]' "$OUT"
teardown

setup
remote status
check "status prints the running and previous releases" 'grep -q "^current $OLD_SHA$" "$OUT" && grep -q "^previous none$" "$OUT"' "$OUT"
teardown

setup
make_release "$NEW_SHA"
log=$(sh "$HELPER" start deploy "$NEW_SHA")
check "job logs are named by time and the starting shell's pid, so two starts in one second never share one" 'case "$log" in "$ROOT"/deploy/logs/[0-9]*T[0-9]*Z-[0-9]*-deploy.log) true ;; *) false ;; esac'
sh "$HELPER" follow "$log" 0 > "$OUT" 2>&1
check "start runs the job in the background and follow streams it to the end with its status" 'grep -q "Deployed $NEW_SHA" "$OUT" && tail -n 1 "$OUT" | grep -q "^__INRENT_STATUS__ 0$"' "$OUT"
size=$(wc -c < "$log" | tr -d ' ')
sh "$HELPER" follow "$log" "$size" > "$OUT" 2>&1
check "follow resumes from a byte offset (reconnect)" '[ "$(cat "$OUT")" = "__INRENT_STATUS__ 0" ]' "$OUT"
sh "$HELPER" follow "/etc/passwd" 0 > "$OUT" 2>&1
rc=$?
check "follow refuses paths outside the job log directory" '[ $rc -ne 0 ] && grep -q "not a job log" "$OUT"' "$OUT"
teardown

echo "# local drivers (fake ssh runs the host side in a temp directory)"

# A throwaway git repository with the deploy scripts and the compose file names.
make_repo() {
  W=$T/repo
  mkdir -p "$W/scripts/lib"
  for f in deploy-compose.sh rollback-compose.sh lib/deploy-common.sh lib/compose-remote.sh; do
    tr -d '\r' < "$REPO/scripts/$f" > "$W/scripts/$f"
  done
  printf 'services: {}\n' > "$W/docker-compose.yml"
  printf 'services: {}\n' > "$W/docker-compose.prod.yml"
  (cd "$W" && git init -q && git config core.autocrlf false && git -c user.email=t@example.invalid -c user.name=t add -A &&
    git -c user.email=t@example.invalid -c user.name=t -c commit.gpgsign=false commit -q -m "release")
  printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n' > "$T/key"
  export DEPLOY_HOST=root@app-vm DEPLOY_KEY="$T/key" DEPLOY_REMOTE_ROOT="$ROOT" DEPLOY_RECONNECT_SECONDS=0
}
deploy_driver() { (cd "$W" && sh scripts/deploy-compose.sh "$@") > "$OUT" 2>&1; }
rollback_driver() { (cd "$W" && sh scripts/rollback-compose.sh "$@") > "$OUT" 2>&1; }

setup
make_repo
echo "changed" >> "$W/docker-compose.yml"
deploy_driver --yes
rc=$?
check "deploy-compose.sh refuses a dirty tree before connecting" '[ $rc -eq 1 ] && grep -q "uncommitted changes" "$OUT" && ! calls | grep -q "^ssh"' "$OUT"
teardown

setup
make_repo
unset DEPLOY_KEY
deploy_driver --yes
rc=$?
check "deploy-compose.sh requires DEPLOY_KEY" '[ $rc -eq 1 ] && grep -q "DEPLOY_KEY is not set" "$OUT"' "$OUT"
teardown

setup
make_repo
export FAKE_SSH_FAIL=1
deploy_driver --yes
rc=$?
check "deploy-compose.sh stops when the host is unreachable" '[ $rc -eq 1 ] && grep -q "cannot reach root@app-vm" "$OUT"' "$OUT"
teardown

setup
make_repo
deploy_driver --preflight
rc=$?
check "--preflight checks the host and changes nothing" '[ $rc -eq 0 ] && grep -q "Preflight passed; nothing was changed" "$OUT" && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && ! calls | grep -q "^backup"' "$OUT"
teardown

setup
make_repo
deploy_driver < /dev/null
rc=$?
check "deploy-compose.sh needs --yes when there is no terminal to confirm in" '[ $rc -eq 1 ] && grep -q "pass --yes" "$OUT" && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ]' "$OUT"
teardown

setup
make_repo
head=$(cd "$W" && git rev-parse HEAD)
deploy_driver --yes
rc=$?
check "deploy-compose.sh deploys HEAD end to end" '[ $rc -eq 0 ] && [ "$(rev "$ROOT/app")" = "$head" ] && [ "$(rev "$ROOT/app.prev")" = "$OLD_SHA" ] && grep -q "Deploy of .* finished" "$OUT"' "$OUT"
check "the shipped release and the uploaded helper have LF line endings" '! grep -q "$(printf "\r")" "$ROOT/app/docker-compose.yml" && ! grep -q "$(printf "\r")" "$ROOT/deploy/compose-remote.sh"'
check "ssh gets the deploy key, batch mode and strict host key checking" 'calls | grep "^ssh-args" | grep -q -- "-i $T/key .*-o BatchMode=yes -o StrictHostKeyChecking=yes"'
deploy_driver --yes
rc=$?
check "deploying the running commit again is a no-op" '[ $rc -eq 0 ] && grep -q "already running; nothing to do" "$OUT" && [ "$(rev "$ROOT/app.prev")" = "$OLD_SHA" ]' "$OUT"
rollback_driver --yes
rc=$?
check "rollback-compose.sh rolls back to the previous release" '[ $rc -eq 0 ] && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ] && grep -q "Rollback finished" "$OUT"' "$OUT"
rollback_driver --yes
rc=$?
check "rollback-compose.sh refuses when there is nothing to roll back to" '[ $rc -eq 1 ] && grep -q "no previous release" "$OUT"' "$OUT"
teardown

setup
make_repo
export FAKE_HEALTH=bad-rev FAKE_BAD_REV
FAKE_BAD_REV=$(cd "$W" && git rev-parse HEAD)
deploy_driver --yes
rc=$?
check "deploy-compose.sh exits 2 and says so when the release was rolled back" '[ $rc -eq 2 ] && grep -q "rolled back automatically" "$OUT" && [ "$(rev "$ROOT/app")" = "$OLD_SHA" ]' "$OUT"
teardown

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
