#!/bin/sh
# INRENT PostgreSQL backup. Runs ON the application VM (VM 110) as root, never on a laptop.
# Installed as /opt/inrent/bin/backup-db.sh by scripts/install-db-backup.sh. Runs every night from
# inrent-db-backup.timer (21:00 UTC = 02:30 IST) and, as /usr/local/bin/inrent-backup (--pre-deploy),
# before every deploy. Full description: docs/deployment.md, "Database backups".
#
#   backup-db.sh                 nightly: dump, verify, prune, off-site copy (when configured), heartbeat
#   backup-db.sh --pre-deploy    dump, verify, prune; no off-site copy, no heartbeat (a deploy neither waits
#                                for nor fails on the off-site upload)
#   backup-db.sh --status        last success, newest dumps; exits 1 when the last success is too old
#   backup-db.sh --check-config  checks /opt/inrent/backup.env, the encryption key and the bucket; changes nothing
#
# A run:
#   1. takes /opt/inrent/backups/.lock (a deploy's backup and the nightly one never overlap);
#   2. pg_dump -Fc inside the compose postgres container into inrent-YYYYMMDD-HHMM.dump.tmp (host
#      local time; UTC on VM 110), then checks it: pg_restore --list must show data for table "user",
#      and pg_restore must read the whole archive; only then is it renamed to .dump (mode 600);
#   3. keeps every dump of the last BACKUP_KEEP_DAILY days (default 14) and the newest dump of each of
#      the BACKUP_KEEP_WEEKLY (default 8) ISO weeks before that; deletes the rest. The newest dump is
#      never deleted;
#   4. nightly only, when /opt/inrent/backup.env sets BACKUP_S3_BUCKET: encrypts the dump with gpg to
#      the PUBLIC key in BACKUP_GPG_RECIPIENT_FILE (the server cannot decrypt its own off-site copies),
#      uploads it with a pinned rclone container, checks its size, and deletes off-site copies older
#      than BACKUP_OFFSITE_KEEP_DAYS (default 90; 0 = never, e.g. with an R2 lifecycle rule instead);
#   5. nightly only: writes /opt/inrent/backups/last-success and pings HEALTHCHECK_URL. A failure exits
#      1 (systemd marks inrent-db-backup.service failed), writes last-failure and pings
#      HEALTHCHECK_FAIL_URL when set. Secrets are never printed.
set -eu
umask 077

ROOT=${INRENT_ROOT:-/opt/inrent}
DIR=${BACKUP_DIR:-$ROOT/backups}
ENV_FILE=${BACKUP_ENV_FILE:-$ROOT/backup.env}
PROJECT=${INRENT_COMPOSE_PROJECT:-inrent-prod}
DB_USER=${INRENT_DB_USER:-inrent}
DB_NAME=${INRENT_DB_NAME:-inrent}
# A table every real INRENT database has data for; a dump without it is the wrong database or broken.
VERIFY_TABLE=${BACKUP_VERIFY_TABLE:-user}
DEFAULT_RCLONE_IMAGE=rclone/rclone:1.75.2@sha256:2687085f718d3c628f7fdfb77c52a1d344332aed543110bb88088f2c70d43eb5

MODE=nightly
for arg in "$@"; do
  case "$arg" in
    --pre-deploy) MODE=pre-deploy ;;
    --status) MODE=status ;;
    --check-config) MODE=check-config ;;
    -h | --help) sed -n '2,${/^#/!q;p;}' "$0"; exit 0 ;;
    *) printf 'backup-db: unknown option %s (see --help)\n' "$arg" >&2; exit 2 ;;
  esac
done

say() { printf 'backup-db: %s\n' "$*"; }
warn() { printf 'backup-db: WARNING: %s\n' "$*" >&2; }
FAIL_REASON=""
die() {
  FAIL_REASON=$*
  printf 'backup-db: ERROR: %s\n' "$*" >&2
  exit 1
}

# /opt/inrent/backup.env: KEY=value lines, read as data (never executed). Only known keys are accepted,
# and the file must be readable by its owner only, since it holds the bucket's secret key.
KNOWN_KEYS="BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_PREFIX BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY
BACKUP_S3_PROVIDER BACKUP_S3_REGION BACKUP_GPG_RECIPIENT_FILE BACKUP_GPG_FINGERPRINT BACKUP_OFFSITE_KEEP_DAYS
BACKUP_RCLONE_IMAGE HEALTHCHECK_URL HEALTHCHECK_FAIL_URL BACKUP_KEEP_DAILY BACKUP_KEEP_WEEKLY BACKUP_MIN_FREE_MB
BACKUP_MAX_AGE_HOURS RESTORE_TEST_HEALTHCHECK_URL"
load_env() {
  [ -f "$ENV_FILE" ] || return 0
  mode=$(stat -c %a "$ENV_FILE" 2>/dev/null) || die "cannot read the permissions of $ENV_FILE"
  case "$mode" in
    [0-7]00) ;;
    *) die "$ENV_FILE is readable by others (mode $mode); run: chmod 600 $ENV_FILE" ;;
  esac
  [ "$(stat -c %u "$ENV_FILE")" = "$(id -u)" ] || die "$ENV_FILE must be owned by $(id -un)"
  n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=$(printf '%s' "$line" | tr -d '\r')
    case "$line" in '' | '#'*) continue ;; esac
    case "$line" in 'export '*) line=${line#export } ;; esac
    key=${line%%=*}
    value=${line#*=}
    # Never echo the line itself: it may hold a secret.
    [ "$key" != "$line" ] || die "$ENV_FILE line $n is not KEY=value"
    case "$value" in
      \"*\") value=${value#\"} && value=${value%\"} ;;
      \'*\') value=${value#\'} && value=${value%\'} ;;
    esac
    case " $(printf '%s' "$KNOWN_KEYS" | tr '\n' ' ') " in
      *" $key "*) export "$key=$value" ;;
      *) die "$ENV_FILE line $n: unknown setting '$key' (see /opt/inrent/backup.env.example)" ;;
    esac
  done < "$ENV_FILE"
}

is_count() { case "$1" in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac; }

settings() {
  load_env
  KEEP_DAILY=${BACKUP_KEEP_DAILY:-14}
  KEEP_WEEKLY=${BACKUP_KEEP_WEEKLY:-8}
  MIN_FREE_MB=${BACKUP_MIN_FREE_MB:-1024}
  MAX_AGE_HOURS=${BACKUP_MAX_AGE_HOURS:-26}
  OFFSITE_KEEP_DAYS=${BACKUP_OFFSITE_KEEP_DAYS:-90}
  if ! is_count "$KEEP_DAILY" || [ "$KEEP_DAILY" -lt 1 ]; then die "BACKUP_KEEP_DAILY must be a whole number of at least 1"; fi
  is_count "$KEEP_WEEKLY" || die "BACKUP_KEEP_WEEKLY must be a whole number"
  is_count "$MIN_FREE_MB" || die "BACKUP_MIN_FREE_MB must be a whole number"
  is_count "$MAX_AGE_HOURS" || die "BACKUP_MAX_AGE_HOURS must be a whole number"
  is_count "$OFFSITE_KEEP_DAYS" || die "BACKUP_OFFSITE_KEEP_DAYS must be a whole number (0 = keep forever)"
  OFFSITE=0
  [ -z "${BACKUP_S3_BUCKET:-}" ] || OFFSITE=1
}

# Pinging a heartbeat URL: given to curl on stdin, so the URL (a secret of sorts) is not in `ps`.
ping_url() {
  [ -n "$1" ] || return 0
  if printf 'url = "%s"\n' "$1" | curl -fsS -o /dev/null --max-time 15 --retry 3 -K - 2>/dev/null; then
    return 0
  fi
  warn "the heartbeat URL did not answer"
  return 1
}

DUMP_TMP=""
OFFSITE_TMP=""
GPG_HOME=""
cleanup() {
  rc=$1
  [ -z "$DUMP_TMP" ] || rm -f "$DUMP_TMP"
  [ -z "$OFFSITE_TMP" ] || rm -rf "$OFFSITE_TMP"
  [ -z "$GPG_HOME" ] || rm -rf "$GPG_HOME"
  if [ "$rc" != 0 ] && [ "$MODE" = nightly ]; then
    {
      date -u +%Y-%m-%dT%H:%M:%SZ
      printf 'reason=%s\n' "${FAIL_REASON:-exit code $rc}"
    } > "$DIR/last-failure" 2>/dev/null || true
    ping_url "${HEALTHCHECK_FAIL_URL:-}" || true
    printf 'backup-db: FAILED. See: journalctl -u inrent-db-backup.service\n' >&2
  fi
}

# The compose project's postgres container (exactly one, running).
pg_container() {
  if [ -n "${INRENT_PG_CONTAINER:-}" ]; then
    printf '%s\n' "$INRENT_PG_CONTAINER"
    return 0
  fi
  ids=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres") ||
    die "docker is not answering"
  # shellcheck disable=SC2086 # one id per word
  set -- $ids
  [ $# -eq 1 ] || die "expected one running postgres container in compose project $PROJECT, found $#"
  printf '%s\n' "$1"
}

free_mb() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }

# Dumps, newest first (names sort by time).
list_dumps() {
  # shellcheck disable=SC2010 # names are generated by this script and contain no spaces
  ls -1 "$DIR" 2>/dev/null | grep -E '^inrent-[0-9]{8}-[0-9]{4}([0-9]{2})?\.dump$' | sort -r
}

human() { awk -v b="$1" 'BEGIN { split("B KB MB GB TB", u, " "); i = 1; while (b >= 1024 && i < 5) { b /= 1024; i++ }; fmt = (i == 1 ? "%d %s" : "%.1f %s"); printf fmt, b, u[i] }'; }

# check_dump <file> <container>: the archive lists data for VERIFY_TABLE and reads to the end.
check_dump() {
  toc=$(docker exec -i "$2" pg_restore --list < "$1") || { warn "pg_restore --list cannot read the dump"; return 1; }
  if ! printf '%s\n' "$toc" | grep -q " TABLE DATA public $VERIFY_TABLE "; then
    warn "the dump has no data for table public.$VERIFY_TABLE (wrong or broken database?)"
    return 1
  fi
  # Reads every block of the archive (decompressing it) and throws the SQL away.
  docker exec -i "$2" pg_restore -f /dev/null < "$1" || { warn "pg_restore could not read the whole dump"; return 1; }
  TOC_ENTRIES=$(printf '%s\n' "$toc" | grep -c '^[0-9]')
}

# Grandfather-father-son retention over the dumps' dates (from their names).
prune() {
  today_s=$(date -d "$(date +%Y-%m-%d)" +%s)
  newest=""
  weeks=" "
  nweeks=0
  removed=0
  for f in $(list_dumps); do
    if [ -z "$newest" ]; then
      newest=$f
      continue
    fi
    d=$(printf '%s' "$f" | sed 's/^inrent-\([0-9]\{4\}\)\([0-9]\{2\}\)\([0-9]\{2\}\)-.*/\1-\2-\3/')
    if ! s=$(date -d "$d" +%s 2>/dev/null); then
      warn "$f has no valid date in its name; leaving it"
      continue
    fi
    age=$(((today_s - s + 43200) / 86400))
    [ "$age" -lt "$KEEP_DAILY" ] && continue
    week=$(date -d "$d" +%G-W%V)
    case "$weeks" in
      *" $week "*) ;;
      *)
        if [ "$nweeks" -lt "$KEEP_WEEKLY" ]; then
          weeks="$weeks$week "
          nweeks=$((nweeks + 1))
          continue
        fi
        ;;
    esac
    rm -f "$DIR/$f"
    removed=$((removed + 1))
    say "removed $f (retention: ${KEEP_DAILY} days + ${KEEP_WEEKLY} weekly)"
  done
  # Leftovers of runs that were killed (a running backup holds the lock, so these are stale).
  find "$DIR" -maxdepth 1 -name 'inrent-*.dump.tmp' -mmin +60 -exec rm -f {} + 2>/dev/null || true
  say "retention: $(list_dumps | wc -l | tr -d ' ') dumps kept, $removed removed"
}

lock() {
  command -v flock >/dev/null 2>&1 || {
    warn "flock is not installed; running without the backup lock"
    return 0
  }
  exec 9>"$DIR/.lock"
  flock -w "${BACKUP_LOCK_WAIT:-1800}" 9 || die "another backup or restore test holds $DIR/.lock"
}

# ---- off-site ------------------------------------------------------------------------------------

offsite_settings() {
  for v in BACKUP_S3_ENDPOINT BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
    eval "val=\${$v:-}"
    # shellcheck disable=SC2154 # val is assigned by the eval above
    [ -n "$val" ] || die "BACKUP_S3_BUCKET is set but $v is not ($ENV_FILE)"
  done
  case "$BACKUP_S3_ENDPOINT" in https://* | http://*) ;; *) die "BACKUP_S3_ENDPOINT must start with https://" ;; esac
  case "$BACKUP_S3_BUCKET" in *[!a-z0-9.-]*) die "BACKUP_S3_BUCKET has unexpected characters" ;; esac
  PREFIX=$(printf '%s' "${BACKUP_S3_PREFIX-inrent-db}" | sed 's#^/*##; s#/*$##')
  case "$PREFIX" in *[!A-Za-z0-9._/-]*) die "BACKUP_S3_PREFIX has unexpected characters" ;; esac
  REMOTE_DIR="offsite:$BACKUP_S3_BUCKET${PREFIX:+/$PREFIX}"
  RECIPIENT=${BACKUP_GPG_RECIPIENT_FILE:-$ROOT/backup-recipient.asc}
  RCLONE_IMAGE=${BACKUP_RCLONE_IMAGE:-$DEFAULT_RCLONE_IMAGE}
  command -v gpg >/dev/null 2>&1 || die "gpg is not installed (apt-get install -y gnupg); off-site copies are encrypted with it"
  [ -s "$RECIPIENT" ] || die "the off-site encryption key $RECIPIENT is missing (see docs/deployment.md, Database backups)"
  GPG_HOME=$(mktemp -d "${TMPDIR:-/tmp}/inrent-backup-gpg.XXXXXX")
  keys=$(gpg --homedir "$GPG_HOME" --batch --no-tty --with-colons --show-keys "$RECIPIENT" 2>/dev/null) ||
    die "$RECIPIENT is not an OpenPGP key"
  if printf '%s\n' "$keys" | grep -Eq '^(sec|ssb):'; then
    die "$RECIPIENT holds a PRIVATE key. Put only the public key on the server, and remove this file now."
  fi
  # Field 12 holds a key's capabilities; e or E means it can encrypt.
  printf '%s\n' "$keys" | awk -F: '($1 == "pub" || $1 == "sub") && $12 ~ /[eE]/ { ok = 1 } END { exit !ok }' ||
    die "$RECIPIENT has no key that can encrypt"
  FPR=$(printf '%s\n' "$keys" | awk -F: '$1 == "fpr" { print $10; exit }')
  if [ -n "${BACKUP_GPG_FINGERPRINT:-}" ]; then
    want=$(printf '%s' "$BACKUP_GPG_FINGERPRINT" | tr -d ' ' | tr 'a-f' 'A-F')
    [ "$FPR" = "$want" ] || die "$RECIPIENT is key $FPR, but BACKUP_GPG_FINGERPRINT is $want"
  fi
  # rclone reads its remote "offsite" from these; the two secrets go to docker by name only (-e NAME),
  # so their values never appear on a command line.
  export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID"
  export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY"
}

# rclone <args...> in the pinned container; <dir> is mounted read-only at /data.
rclone_in() {
  mount=$1
  shift
  docker run --rm -v "$mount:/data:ro" \
    -e RCLONE_CONFIG_OFFSITE_TYPE=s3 \
    -e "RCLONE_CONFIG_OFFSITE_PROVIDER=${BACKUP_S3_PROVIDER:-Cloudflare}" \
    -e "RCLONE_CONFIG_OFFSITE_ENDPOINT=$BACKUP_S3_ENDPOINT" \
    -e "RCLONE_CONFIG_OFFSITE_REGION=${BACKUP_S3_REGION:-auto}" \
    -e RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true \
    -e RCLONE_CONFIG_OFFSITE_ENV_AUTH=false \
    -e RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID \
    -e RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY \
    "$RCLONE_IMAGE" --config "" --retries 5 --low-level-retries 10 --log-level NOTICE "$@"
}

# offsite_copy <dump path>
offsite_copy() {
  name=$(basename "$1").gpg
  OFFSITE_TMP=$(mktemp -d "$DIR/.offsite.XXXXXX")
  say "encrypting for key $FPR"
  gpg --homedir "$GPG_HOME" --batch --no-tty --quiet --trust-model always --compress-algo none \
    --recipient-file "$RECIPIENT" --output "$OFFSITE_TMP/$name" --encrypt "$1" ||
    die "encrypting the dump failed"
  size=$(wc -c < "$OFFSITE_TMP/$name" | tr -d ' ')
  say "uploading $name ($(human "$size")) to $REMOTE_DIR/"
  rclone_in "$OFFSITE_TMP" copyto "/data/$name" "$REMOTE_DIR/$name" ||
    die "the off-site upload failed (bucket $BACKUP_S3_BUCKET)"
  got=$(rclone_in "$OFFSITE_TMP" lsf --format s "$REMOTE_DIR/$name" | tr -d '\r ') ||
    die "cannot read back the uploaded copy"
  [ "$got" = "$size" ] || die "the off-site copy has $got bytes, expected $size"
  rm -rf "$OFFSITE_TMP"
  OFFSITE_TMP=""
  OFFSITE_NAME="$REMOTE_DIR/$name"
  if [ "$OFFSITE_KEEP_DAYS" -gt 0 ]; then
    empty=$(mktemp -d "$DIR/.offsite.XXXXXX")
    OFFSITE_TMP=$empty
    rclone_in "$empty" delete "$REMOTE_DIR" --max-depth 1 --include 'inrent-*.dump.gpg' --min-age "${OFFSITE_KEEP_DAYS}d" ||
      die "deleting off-site copies older than $OFFSITE_KEEP_DAYS days failed"
    say "off-site retention: copies older than $OFFSITE_KEEP_DAYS days deleted"
  else
    say "off-site retention: off (BACKUP_OFFSITE_KEEP_DAYS=0); the bucket's lifecycle rule decides"
  fi
}

# ---- commands ------------------------------------------------------------------------------------

cmd_status() {
  settings
  rc=0
  if [ -s "$DIR/last-success" ]; then
    last=$(head -n 1 "$DIR/last-success")
    age_h=$((($(date +%s) - $(date -d "$last" +%s)) / 3600))
    say "last success: $last (${age_h}h ago)"
    sed -n '2,$p' "$DIR/last-success" | sed 's/^/            /'
    if [ "$age_h" -ge "$MAX_AGE_HOURS" ]; then
      warn "the last successful nightly backup is older than ${MAX_AGE_HOURS}h"
      rc=1
    fi
  else
    warn "no successful nightly backup recorded ($DIR/last-success is missing)"
    rc=1
  fi
  if [ -s "$DIR/last-failure" ]; then say "last failure: $(tr '\n' ' ' < "$DIR/last-failure")"; fi
  if [ -s "$DIR/last-restore-test" ]; then say "last restore test: $(tr '\n' ' ' < "$DIR/last-restore-test")"; fi
  say "newest dumps in $DIR:"
  list_dumps | head -n 5 | while read -r f; do
    printf '            %s  %s\n' "$f" "$(human "$(wc -c < "$DIR/$f" | tr -d ' ')")"
  done
  say "$(list_dumps | wc -l | tr -d ' ') dumps, $(du -sh "$DIR" 2>/dev/null | cut -f1) in total; off-site: $([ "$OFFSITE" = 1 ] && echo on || echo off)"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl list-timers --all --no-pager 'inrent-db-*' 2>/dev/null || true
  fi
  return $rc
}

cmd_check_config() {
  settings
  say "local: $DIR, keep ${KEEP_DAILY} days + ${KEEP_WEEKLY} weekly"
  if [ -f "$ENV_FILE" ]; then say "settings: $ENV_FILE"; else say "settings: none ($ENV_FILE does not exist)"; fi
  if [ "$OFFSITE" = 0 ]; then
    say "off-site copy: off (BACKUP_S3_BUCKET is not set)"
  else
    offsite_settings
    say "off-site copy: $REMOTE_DIR, encrypted to key $FPR, rclone $RCLONE_IMAGE"
    empty=$(mktemp -d "${TMPDIR:-/tmp}/inrent-backup-empty.XXXXXX")
    OFFSITE_TMP=$empty
    rclone_in "$empty" lsf --max-depth 1 "$REMOTE_DIR" > /dev/null || die "cannot list $REMOTE_DIR (endpoint, bucket or key wrong?)"
    say "the bucket answers and the key can list it"
  fi
  [ -z "${HEALTHCHECK_URL:-}" ] || say "heartbeat: HEALTHCHECK_URL is set"
  [ -z "${HEALTHCHECK_FAIL_URL:-}" ] || say "failure ping: HEALTHCHECK_FAIL_URL is set"
  say "configuration OK"
}

cmd_backup() {
  mkdir -p "$DIR"
  chmod 700 "$DIR"
  trap 'cleanup $?' EXIT
  trap 'exit 130' INT TERM
  settings
  [ "$MODE" = pre-deploy ] || [ "$OFFSITE" = 0 ] || offsite_settings
  lock
  mb=$(free_mb "$DIR")
  if [ -n "$mb" ] && [ "$mb" -lt "$MIN_FREE_MB" ]; then
    die "only $mb MB free on $DIR (BACKUP_MIN_FREE_MB=$MIN_FREE_MB); not filling the disk the database lives on"
  fi
  cid=$(pg_container) || die "cannot find the postgres container"
  F=$DIR/inrent-$(date +%Y%m%d-%H%M).dump
  [ ! -e "$F" ] || F=$DIR/inrent-$(date +%Y%m%d-%H%M%S).dump
  DUMP_TMP=$F.tmp
  say "dumping database $DB_NAME ($MODE)"
  start=$(date +%s)
  docker exec "$cid" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$DUMP_TMP" || die "pg_dump failed; no backup was written"
  [ -s "$DUMP_TMP" ] || die "the dump is empty; no backup was written"
  TOC_ENTRIES=0
  check_dump "$DUMP_TMP" "$cid" || die "the new dump failed verification; no backup was written"
  mv -f "$DUMP_TMP" "$F"
  DUMP_TMP=""
  bytes=$(wc -c < "$F" | tr -d ' ')
  say "wrote $F ($(human "$bytes"), $TOC_ENTRIES archive entries, verified) in $(($(date +%s) - start))s"
  prune
  if [ "$MODE" = pre-deploy ]; then
    # deploy-compose.sh's helper reads nothing from here; the path is for whoever reads the log.
    printf '%s\n' "$F"
    return 0
  fi
  OFFSITE_NAME=disabled
  [ "$OFFSITE" = 0 ] || offsite_copy "$F"
  {
    date -u +%Y-%m-%dT%H:%M:%SZ
    printf 'file=%s\nbytes=%s\noffsite=%s\n' "$(basename "$F")" "$bytes" "$OFFSITE_NAME"
  } > "$DIR/last-success.tmp"
  mv -f "$DIR/last-success.tmp" "$DIR/last-success"
  rm -f "$DIR/last-failure"
  ping_url "${HEALTHCHECK_URL:-}" || true
  say "done"
}

case "$MODE" in
  status) cmd_status ;;
  check-config)
    trap 'cleanup $?' EXIT
    cmd_check_config
    ;;
  *) cmd_backup ;;
esac
