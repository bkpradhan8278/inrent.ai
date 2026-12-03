#!/bin/sh
# INRENT Compose deploy helper. Runs ON the application VM (VM 110), never on a laptop.
#
# scripts/deploy-compose.sh and scripts/rollback-compose.sh upload it to /opt/inrent/deploy/ on every
# run and call it over SSH. Deploys and rollbacks run detached on the host (logs in
# /opt/inrent/deploy/logs), so a dropped SSH connection never leaves a release half switched.
#
#   compose-remote.sh preflight          read-only checks; exits non-zero when a deploy would fail
#   compose-remote.sh status             prints "current <rev>" and "previous <rev>"
#   compose-remote.sh start deploy <sha> starts a deploy of releases/<sha>.tar.gz in the background
#   compose-remote.sh start rollback     starts a rollback to app.prev in the background
#   compose-remote.sh follow <log> [n]   streams a job log from byte n, then "__INRENT_STATUS__ <code>"
#   compose-remote.sh deploy <sha>       the deploy itself (foreground; "start deploy" runs this)
#   compose-remote.sh rollback           the rollback itself (foreground)
#
# Host layout (see docs/deployment.md):
#   /opt/inrent/app             running release (compose project "inrent-prod"), REVISION = commit
#   /opt/inrent/app.prev        previous release, kept for rollback
#   /opt/inrent/app.rolled-back the release a rollback replaced, kept for inspection
#   /opt/inrent/.env.production secrets (never in the repo)
#   /usr/local/bin/inrent-backup database dump; a deploy aborts when it fails
#
# Job exit codes: 0 done; 1 failed before anything changed (production untouched); 2 failed and
# rolled back to the previous release, which is healthy; 3 needs a human (rollback failed or is
# unhealthy, or there was nothing to roll back to).
set -eu

ROOT=${INRENT_ROOT:-/opt/inrent}
APP=$ROOT/app
PREV=$ROOT/app.prev
NEW=$ROOT/app.new
OLD=$ROOT/app.rolled-back
DEPLOY_DIR=$ROOT/deploy
RELEASES=$DEPLOY_DIR/releases
LOGS=$DEPLOY_DIR/logs
LOCK=$DEPLOY_DIR/lock
ENV_FILE=${INRENT_ENV_FILE:-$ROOT/.env.production}
BACKUP_CMD=${INRENT_BACKUP_CMD:-/usr/local/bin/inrent-backup}
PROJECT=${INRENT_COMPOSE_PROJECT:-inrent-prod}
# Image names come from docker-compose.yml (image: inrent/<service>:local).
IMAGE_PREFIX=${INRENT_IMAGE_PREFIX:-inrent/}
# Long-running app services. postgres, redis and cloudflared are never restarted by a deploy.
SERVICES="gateway worker console web"
IMAGES="migrate $SERVICES"
HEALTH_URLS=${DEPLOY_HEALTH_URLS:-"http://127.0.0.1:8080/ready http://127.0.0.1:3000/api/health http://127.0.0.1:8380/health https://api.inrent.ai/ready https://inrent.ai/api/health"}
# The gateway's /ready, read for workerHeartbeatAgeSeconds when the worker was restarted.
READY_URL=${DEPLOY_READY_URL:-http://127.0.0.1:8080/ready}
HEALTH_TIMEOUT=${DEPLOY_HEALTH_TIMEOUT:-180}
POLL=${DEPLOY_POLL_SECONDS:-5}
# Minimum seconds between `up` and "healthy": long enough for a container that crashes at startup to
# have crashed and been restarted, which the container check then sees.
STABLE_SECONDS=${DEPLOY_STABLE_SECONDS:-20}
MIN_FREE_MB=${DEPLOY_MIN_FREE_MB:-3072}
PRUNE=${DEPLOY_PRUNE:-1}
# Build cache kept after a successful deploy (most recently used first), so the next build stays fast
# while old layers stop filling the disk. Only applies with DEPLOY_PRUNE=1.
BUILD_CACHE_GB=${DEPLOY_BUILD_CACHE_GB:-10}
SELF=$0

HAVE_LOCK=0

say() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
step() { printf '\n[%s] ==> %s\n' "$(date -u +%H:%M:%S)" "$*"; }
warn() { printf '[%s] WARNING: %s\n' "$(date -u +%H:%M:%S)" "$*"; }
err() { printf '[%s] ERROR: %s\n' "$(date -u +%H:%M:%S)" "$*"; }

# docker compose for the release in directory $1, always under the production project name.
# INRENT_RELEASE (the release's commit, from its REVISION file) is a build argument: the images
# report it from their health endpoints and in their logs. The shell's value wins over the env file.
compose_at() {
  dir=$1
  shift
  release=$(revision_of "$dir")
  (cd "$dir" && INRENT_RELEASE=$release docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f docker-compose.yml -f docker-compose.prod.yml "$@")
}

revision_of() {
  if [ -s "$1/REVISION" ]; then
    tr -dc '0-9a-f' < "$1/REVISION" | cut -c1-40
  else
    echo manual
  fi
}

# Image tag that keeps a release's images after :local moves on, e.g. inrent/web:rev-36e8252a1b2c.
rev_tag() { printf 'rev-%s' "$(printf '%s' "$1" | cut -c1-12)"; }

container_of() { compose_at "$APP" ps -a -q "$1" 2>/dev/null | head -n 1; }

container_ids() {
  for s in $SERVICES; do
    printf '%s=%s ' "$s" "$(container_of "$s")"
  done
}

free_mb() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }

check_disk() {
  ok=0
  for d in "$ROOT" "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"; do
    [ -d "$d" ] || continue
    mb=$(free_mb "$d")
    if [ -n "$mb" ] && [ "$mb" -lt "$MIN_FREE_MB" ]; then
      err "only ${mb} MB free on $d; a build needs at least ${MIN_FREE_MB} MB (DEPLOY_MIN_FREE_MB)"
      ok=1
    fi
  done
  return $ok
}

lock_holder() { cat "$LOCK/owner" 2>/dev/null || echo "unknown"; }

acquire_lock() {
  mkdir -p "$DEPLOY_DIR"
  if ! mkdir "$LOCK" 2>/dev/null; then
    err "another deploy or rollback holds $LOCK ($(lock_holder))."
    err "If no deploy is running (check: ps aux | grep compose-remote), inspect the last log in $LOGS, then remove $LOCK."
    exit 1
  fi
  HAVE_LOCK=1
  printf 'pid %s, %s, started %s\n' "$$" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOCK/owner"
}

on_exit() {
  rc=$1
  if [ "$HAVE_LOCK" = 1 ]; then rm -rf "$LOCK"; fi
  if [ -n "${INRENT_JOB_LOG:-}" ]; then printf '%s\n' "$rc" > "$INRENT_JOB_LOG.status"; fi
}

# Value of <key> in a "key=value key=value" list.
field_of() { printf '%s' "$1" | tr ' ' '\n' | sed -n "s/^$2=//p"; }

# Set by restart_services, read by wait_healthy: when `up` ran, the services it recreated, the
# container of each service afterwards, and the restart count each container may have (0 for a
# recreated one, the count from before `up` for one compose left alone).
UP_AT=""
CHANGED=""
CIDS=""
BASE_RESTARTS=""

# `compose up` the long-running services of the release in $APP. Compose recreates only the ones
# whose image or configuration changed (every image carries INRENT_RELEASE, so a new commit changes all).
restart_services() {
  before=$(container_ids)
  before_restarts=""
  for s in $SERVICES; do
    cid=$(field_of "$before" "$s")
    n=""
    if [ -n "$cid" ]; then n=$(docker inspect -f '{{.RestartCount}}' "$cid" 2>/dev/null || true); fi
    before_restarts="$before_restarts $s=${n:-0}"
  done
  UP_AT=$(date +%s)
  # shellcheck disable=SC2086 # word splitting of the service list is intended
  compose_at "$APP" up -d --no-deps --no-build $SERVICES || return 1
  CIDS=$(container_ids)
  CHANGED=""
  BASE_RESTARTS=""
  for s in $SERVICES; do
    if [ "$(field_of "$CIDS" "$s")" = "$(field_of "$before" "$s")" ]; then
      BASE_RESTARTS="$BASE_RESTARTS $s=$(field_of "$before_restarts" "$s")"
    else
      CHANGED="$CHANGED $s"
      BASE_RESTARTS="$BASE_RESTARTS $s=0"
    fi
  done
  if [ -n "$CHANGED" ]; then say "Restarted:$CHANGED"; else say "No service needed a restart (images and configuration unchanged)."; fi
}

# Problems with the containers restart_services started: each must be running and must not have
# restarted since (a container that crashes at startup is restarted by Docker, so its RestartCount
# goes up even when it happens to be running when we look). Prints nothing when all is well.
container_problems() {
  for s in $SERVICES; do
    cid=$(field_of "$CIDS" "$s")
    if [ -z "$cid" ]; then
      printf ' %s=no-container' "$s"
      continue
    fi
    state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$cid" 2>/dev/null || true)
    want="running $(field_of "$BASE_RESTARTS" "$s")"
    [ "$state" = "$want" ] || printf ' %s=%s' "$s" "$(printf '%s' "${state:-missing}" | tr ' ' ',')"
  done
}

# After the worker was recreated, the heartbeat /ready reports must have been written since `up`,
# by the new worker: a beat from the old one stays "fresh" for up to 90s and would hide a new worker
# that never started. A gateway whose /ready has no workerHeartbeatAgeSeconds (a release from before
# the heartbeat existed) is not checked.
stale_heartbeat() {
  case " $CHANGED " in *" worker "*) ;; *) return 0 ;; esac
  body=$(curl -sS --max-time 10 -H 'cache-control: no-cache' "$READY_URL" 2>/dev/null) || true
  case "$body" in *'"workerHeartbeatAgeSeconds"'*) ;; *) return 0 ;; esac
  age=$(printf '%s' "$body" | sed -n 's/.*"workerHeartbeatAgeSeconds": *\([0-9][0-9]*\).*/\1/p' | head -n 1)
  # Whole seconds on both sides, so a beat in the same second as `up` counts as new.
  if [ -n "$age" ] && [ "$age" -le $(($(date +%s) - UP_AT)) ]; then return 0; fi
  printf ' worker-heartbeat-age=%s(not-written-since-the-restart)' "${age:-none}"
}

# Healthy means: every URL answers 200, every container started by restart_services is running and
# has not restarted, and (when the worker was recreated) the heartbeat is the new worker's, in two
# rounds in a row (POLL seconds apart), and at least STABLE_SECONDS after `up`. Gives up when a
# round still fails after HEALTH_TIMEOUT seconds.
wait_healthy() {
  start=$(date +%s)
  [ -n "$UP_AT" ] || UP_AT=$start
  deadline=$((start + HEALTH_TIMEOUT))
  good=0
  last_report=$start
  say "Waiting up to ${HEALTH_TIMEOUT}s (and at least ${STABLE_SECONDS}s after the restart) for: $HEALTH_URLS"
  while :; do
    failing=$(container_problems)
    for url in $HEALTH_URLS; do
      code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -H 'cache-control: no-cache' "$url" 2>/dev/null) || true
      [ -n "$code" ] || code=000
      [ "$code" = 200 ] || failing="$failing $url=$code"
    done
    if [ -z "$failing" ]; then failing=$(stale_heartbeat); fi
    now=$(date +%s)
    if [ -z "$failing" ]; then
      good=$((good + 1))
      if [ "$good" -ge 2 ] && [ $((now - UP_AT)) -ge "$STABLE_SECONDS" ]; then
        say "Healthy after $((now - start))s."
        return 0
      fi
    else
      good=0
      if [ $((now - last_report)) -ge 30 ]; then
        say "Still waiting ($((now - start))s):$failing"
        last_report=$now
      fi
    fi
    # A healthy round right at the deadline still gets its confirming round.
    if [ -n "$failing" ] && [ "$now" -ge "$deadline" ]; then
      err "not healthy within ${HEALTH_TIMEOUT}s:$failing"
      return 1
    fi
    sleep "$POLL"
  done
}

# Tag the images the running containers use, so a rollback can return to them without a rebuild.
tag_running_images() {
  tag=$(rev_tag "$(revision_of "$APP")")
  for s in $IMAGES; do
    id=""
    # migrate only runs as `run --rm`, which compose ps does not list; a migrate service container,
    # if any, is a stale leftover of a hand `up` and must not decide what :rev-<current> means.
    if [ "$s" != migrate ]; then
      cid=$(container_of "$s")
      if [ -n "$cid" ]; then id=$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true); fi
    fi
    if [ -z "$id" ]; then id=$(docker image inspect -f '{{.Id}}' "$IMAGE_PREFIX$s:local" 2>/dev/null || true); fi
    if [ -n "$id" ]; then
      docker tag "$id" "$IMAGE_PREFIX$s:$tag" || warn "could not tag $s's image; a rollback will rebuild it"
    else
      warn "no image found for $s; a rollback will rebuild it"
    fi
  done
  say "Current images tagged :$tag"
}

# Point :local back at the images of revision $1. Prints the services that have no such image (or
# could not be re-tagged), so the caller can rebuild them. Never fails: it runs mid-rollback.
restore_local_tags() {
  tag=$(rev_tag "$1")
  missing=""
  for s in $IMAGES; do
    if docker image inspect "$IMAGE_PREFIX$s:$tag" >/dev/null 2>&1 &&
      docker tag "$IMAGE_PREFIX$s:$tag" "$IMAGE_PREFIX$s:local" >/dev/null 2>&1; then
      :
    else
      missing="$missing $s"
    fi
  done
  printf '%s' "$missing"
}

# Drop rev-* tags of releases that are neither running nor app.prev, then (DEPLOY_PRUNE=1, the
# default) dangling images and build cache beyond DEPLOY_BUILD_CACHE_GB, which is what frees the
# disk. Images of the running release and app.prev are always kept, so a rollback never rebuilds.
prune_images() {
  keep_a=$(rev_tag "$(revision_of "$APP")")
  keep_b=$(rev_tag "$(revision_of "$PREV")")
  docker image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep "^${IMAGE_PREFIX}[a-z]*:rev-" | while read -r ref; do
    case "$ref" in
      *":$keep_a" | *":$keep_b") ;;
      *) docker image rm "$ref" >/dev/null 2>&1 || true ;;
    esac
  done
  if [ "$PRUNE" = 1 ]; then
    docker image prune -f >/dev/null 2>&1 || true
    case "$BUILD_CACHE_GB" in
      '' | *[!0-9]*) warn "DEPLOY_BUILD_CACHE_GB must be a whole number of GB; build cache not pruned." ;;
      *) docker builder prune -af --keep-storage "${BUILD_CACHE_GB}GB" >/dev/null 2>&1 || true ;;
    esac
  fi
}

# Deploys never touch postgres, redis or cloudflared. Say so when the new compose files change them.
warn_infra_drift() {
  tunnel_cfg=infrastructure/cloudflared/config.server.yml
  if [ -f "$PREV/$tunnel_cfg" ] && ! cmp -s "$PREV/$tunnel_cfg" "$APP/$tunnel_cfg"; then
    warn "$tunnel_cfg changed in this release; cloudflared picks it up only when restarted (by hand, in a quiet moment)."
  fi
  hashes=$(compose_at "$APP" --profile tunnel config --hash "postgres,redis,cloudflared" 2>/dev/null) || return 0
  printf '%s\n' "$hashes" | while read -r svc hash; do
    [ -n "$svc" ] || continue
    cid=$(container_of "$svc")
    [ -n "$cid" ] || continue
    running=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$cid" 2>/dev/null || true)
    if [ -n "$running" ] && [ "$running" != "$hash" ]; then
      warn "$svc's compose config changed in this release but deploys never restart it. Apply it by hand in a maintenance window: cd $APP && docker compose -p $PROJECT --env-file $ENV_FILE -f docker-compose.yml -f docker-compose.prod.yml --profile tunnel up -d $svc"
    fi
  done
}

# Swap app.prev back in and start its images. Returns 0 when the old release is healthy again.
do_rollback() {
  if [ ! -f "$PREV/docker-compose.yml" ]; then
    err "$PREV does not exist; there is no previous release to roll back to."
    return 1
  fi
  bad=$(revision_of "$APP")
  good=$(revision_of "$PREV")
  step "Rolling back from $bad to $good"
  missing=$(restore_local_tags "$good")
  rm -rf "$OLD"
  if ! mv "$APP" "$OLD"; then
    err "could not move $APP aside"
    return 1
  fi
  if ! mv "$PREV" "$APP"; then
    err "could not move $PREV to $APP; moving the failed release back"
    mv "$OLD" "$APP" || true
    return 1
  fi
  say "$APP is $good again; the replaced release is in $OLD"
  if [ -n "$missing" ]; then
    say "No saved images for:$missing (rebuilding them from $APP)"
    # shellcheck disable=SC2086 # word splitting of the service list is intended
    if ! compose_at "$APP" build $missing; then
      err "rebuilding the previous release failed"
      return 1
    fi
  fi
  if ! restart_services; then
    err "starting the previous release failed"
    return 1
  fi
  say "Database migrations are NOT rolled back (they are forward-only and must stay compatible)."
  wait_healthy
}

# A deploy step failed after production changed: roll back, then exit 2 (healthy) or 3 (not).
fail_and_rollback() {
  err "$1"
  if do_rollback; then
    err "Deploy failed; rolled back to $(revision_of "$APP"), which is healthy."
    exit 2
  fi
  err "Deploy failed AND the rollback did not come back healthy. Production needs attention now:"
  err "  cd $APP && docker compose -p $PROJECT --env-file $ENV_FILE -f docker-compose.yml -f docker-compose.prod.yml ps"
  exit 3
}

cmd_deploy() {
  sha=$1
  case "$sha" in
    *[!0-9a-f]* | "") err "deploy needs a full commit sha"; exit 1 ;;
  esac
  [ ${#sha} -eq 40 ] || { err "deploy needs a full 40-character commit sha"; exit 1; }
  tarball=$RELEASES/$sha.tar.gz
  acquire_lock "deploy $sha"
  current=$(revision_of "$APP")
  step "Deploying $sha (running: $current)"
  [ -f "$tarball" ] || { err "release archive $tarball is missing"; exit 1; }
  [ -f "$ENV_FILE" ] || { err "$ENV_FILE is missing"; exit 1; }
  [ -d "$APP" ] || { err "$APP is missing; set up the host first (docs/deployment.md)"; exit 1; }
  if [ "$current" = "$sha" ] && [ "${DEPLOY_FORCE:-0}" != 1 ]; then
    err "$sha is already running. Set DEPLOY_FORCE=1 to rebuild it anyway (app.prev would then hold the same release)."
    exit 1
  fi
  check_disk || exit 1

  step "Backing up the database ($BACKUP_CMD)"
  if ! "$BACKUP_CMD"; then
    err "the database backup failed, so nothing was deployed. Fix the backup first."
    exit 1
  fi

  step "Unpacking the release into $NEW"
  rm -rf "$NEW"
  mkdir -p "$NEW"
  if ! tar -xzf "$tarball" -C "$NEW" || [ ! -f "$NEW/docker-compose.yml" ] || [ ! -f "$NEW/docker-compose.prod.yml" ]; then
    rm -rf "$NEW"
    err "the release archive is damaged or incomplete; nothing was changed"
    exit 1
  fi
  printf '%s\n' "$sha" > "$NEW/REVISION"

  step "Building images: $IMAGES"
  tag_running_images
  # shellcheck disable=SC2086
  if ! compose_at "$NEW" build $IMAGES; then
    missing=$(restore_local_tags "$current")
    [ -z "$missing" ] || warn "could not restore :local for:$missing"
    rm -rf "$NEW"
    err "the image build failed; nothing was changed (the running containers were not touched)"
    exit 1
  fi

  step "Switching $APP to $sha (previous release kept in $PREV)"
  rm -rf "$PREV"
  if ! mv "$APP" "$PREV"; then
    rm -rf "$NEW"
    restore_local_tags "$current" >/dev/null
    err "could not move $APP to $PREV; nothing was changed"
    exit 1
  fi
  if ! mv "$NEW" "$APP"; then
    mv "$PREV" "$APP" || true
    restore_local_tags "$current" >/dev/null
    err "could not move $NEW to $APP; the previous release is back in place"
    exit 1
  fi

  step "Running database migrations"
  if ! compose_at "$APP" run --rm --no-deps -T migrate </dev/null; then
    fail_and_rollback "the migration failed. The backup taken above is the newest in /opt/inrent/backups; check 'prisma migrate status' before deploying again"
  fi

  step "Restarting services whose image or configuration changed"
  if ! restart_services; then
    fail_and_rollback "starting the new containers failed"
  fi
  warn_infra_drift

  step "Health checks"
  if ! wait_healthy; then
    fail_and_rollback "the new release did not become healthy"
  fi

  rm -f "$tarball"
  prune_images
  step "Deployed $sha. Previous release ($current) is in $PREV; roll back with scripts/rollback-compose.sh."
}

cmd_rollback() {
  acquire_lock "rollback"
  if [ ! -f "$PREV/docker-compose.yml" ]; then
    err "$PREV does not exist; there is no previous release to roll back to. Nothing was changed."
    exit 1
  fi
  if do_rollback; then
    step "Rolled back to $(revision_of "$APP"). The replaced release is in $OLD."
    exit 0
  fi
  err "The rollback did not come back healthy. Production needs attention now:"
  err "  cd $APP && docker compose -p $PROJECT --env-file $ENV_FILE -f docker-compose.yml -f docker-compose.prod.yml ps"
  exit 3
}

cmd_preflight() {
  bad=0
  check() {
    if eval "$2" >/dev/null 2>&1; then
      say "ok    $1"
    else
      say "FAIL  $1"
      bad=1
    fi
  }
  check "docker is installed" "command -v docker"
  check "docker compose plugin works" "docker compose version"
  check "curl is installed (health checks)" "command -v curl"
  check "tar and gzip are installed" "command -v tar && command -v gzip"
  check "GNU tail (log streaming)" "tail --version"
  check "$APP holds a release" "[ -f '$APP/docker-compose.yml' ] && [ -f '$APP/docker-compose.prod.yml' ]"
  check "$ENV_FILE exists" "[ -f '$ENV_FILE' ]"
  check "backup command $BACKUP_CMD is executable" "[ -x '$BACKUP_CMD' ]"
  check "no deploy or rollback is running" "[ ! -d '$LOCK' ]"
  check "compose configuration is valid" "compose_at '$APP' config -q"
  pg=$(container_of postgres)
  check "postgres is running and healthy" "[ -n '$pg' ] && [ \"\$(docker inspect -f '{{.State.Health.Status}}' '$pg')\" = healthy ]"
  if check_disk >/dev/null 2>&1; then say "ok    at least ${MIN_FREE_MB} MB free for the build"; else say "FAIL  less than ${MIN_FREE_MB} MB free (see df -h)"; bad=1; fi
  if [ -d "$LOCK" ]; then say "      lock holder: $(lock_holder)"; fi
  say "      running release:  $(revision_of "$APP")"
  if [ -d "$PREV" ]; then say "      previous release: $(revision_of "$PREV")"; else say "      previous release: none (no rollback possible yet)"; fi
  compose_at "$APP" ps --format '      {{.Service}}: {{.Status}}' 2>/dev/null || true
  return $bad
}

cmd_status() {
  echo "current $(revision_of "$APP")"
  if [ -d "$PREV" ]; then echo "previous $(revision_of "$PREV")"; else echo "previous none"; fi
}

cmd_start() {
  action=$1
  shift
  case "$action" in deploy | rollback) ;; *) err "start: unknown job '$action'"; exit 1 ;; esac
  mkdir -p "$LOGS"
  # The pid of this shell keeps two jobs started in the same second apart (a laptop and a CI deploy
  # are not in one concurrency group); the loser of the lock then fails in its own log.
  log=$LOGS/$(date -u +%Y%m%dT%H%M%SZ)-$$-$action.log
  (
    set -C
    : > "$log"
  ) 2>/dev/null || { err "job log $log already exists"; exit 1; }
  # setsid puts the job in its own session so the SSH session ending cannot signal it.
  if command -v setsid >/dev/null 2>&1; then
    INRENT_JOB_LOG=$log nohup setsid sh "$SELF" "$action" "$@" </dev/null >>"$log" 2>&1 &
  else
    INRENT_JOB_LOG=$log nohup sh "$SELF" "$action" "$@" </dev/null >>"$log" 2>&1 &
  fi
  i=0
  while [ ! -s "$log.pid" ] && [ "$i" -lt 50 ]; do
    sleep 0.2 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  [ -s "$log.pid" ] || { err "the $action job did not start; see $log"; exit 1; }
  # Keep the newest 30 job logs.
  # shellcheck disable=SC2012 # log names are generated above and contain no spaces
  ls -1t "$LOGS"/*.log 2>/dev/null | tail -n +31 | while read -r f; do rm -f "$f" "$f.pid" "$f.status"; done
  echo "$log"
}

cmd_follow() {
  log=$1
  off=${2:-0}
  case "$log" in "$LOGS"/*.log) ;; *) err "follow: not a job log: $log"; exit 1 ;; esac
  case "$off" in *[!0-9]* | "") off=0 ;; esac
  [ -f "$log" ] || { echo "__INRENT_STATUS__ unknown"; exit 0; }
  pid=$(tr -dc '0-9' < "$log.pid" 2>/dev/null || true)
  if [ -n "$pid" ] && [ "$pid" != 0 ]; then
    tail -c "+$((off + 1))" -f --pid="$pid" "$log" 2>/dev/null || true
  else
    pid=0
    tail -c "+$((off + 1))" "$log" 2>/dev/null || true
  fi
  if [ -f "$log.status" ]; then
    echo "__INRENT_STATUS__ $(cat "$log.status")"
  elif [ "$pid" = 0 ] || ! kill -0 "$pid" 2>/dev/null; then
    echo "__INRENT_STATUS__ unknown"
  fi
}

[ $# -ge 1 ] || { sed -n '2,${/^#/!q;p;}' "$SELF"; exit 1; }
command=$1
shift
case "$command" in
  deploy | rollback)
    if [ -n "${INRENT_JOB_LOG:-}" ]; then echo "$$" > "$INRENT_JOB_LOG.pid"; fi
    trap 'on_exit $?' EXIT
    trap 'exit 130' INT TERM
    trap '' HUP
    if [ "$command" = deploy ]; then cmd_deploy "${1:-}"; else cmd_rollback; fi
    ;;
  preflight) cmd_preflight ;;
  status) cmd_status ;;
  start) cmd_start "$@" ;;
  follow) cmd_follow "$@" ;;
  *) err "unknown command '$command'"; exit 1 ;;
esac
