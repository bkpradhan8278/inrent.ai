#!/bin/sh
# Database backup installer, host side. Runs ON the application VM (VM 110) as root, never on a laptop.
# scripts/install-db-backup.sh uploads it with the files to install (a "stage" directory holding a
# MANIFEST of "<file> <destination> <mode>" lines) and calls it over SSH:
#
#   db-backup-remote.sh check <stage>   host checks and what would change; changes nothing
#   db-backup-remote.sh apply <stage>   installs what changed, retires the old cron entry, reloads
#                                       systemd when a unit changed, enables and starts the timers
#   db-backup-remote.sh run-now         one nightly backup now (the systemd unit), then its log
#
# Exit codes: 0 ok; 1 a check failed or the install failed.
#
# INRENT_INSTALL_PREFIX (tests only, scripts/test/db-backup.test.sh) puts every host path under a
# temporary directory and skips the root check.
set -eu

P=${INRENT_INSTALL_PREFIX:-}
ROOT=$P/opt/inrent
SYSTEMD_DIR=$P/etc/systemd/system
OLD_CRON=$P/etc/cron.d/inrent-backup
TIMERS="inrent-db-backup.timer inrent-db-restore-test.timer"

say() { printf '%s\n' "$*"; }
ok() { printf 'ok    %s\n' "$*"; }
bad() {
  printf 'FAIL  %s\n' "$*"
  BAD=1
}
note() { printf 'note  %s\n' "$*"; }
BAD=0

# chk <ok text> <fail text> <command...>
chk() {
  okmsg=$1
  failmsg=$2
  shift 2
  if "$@" >/dev/null 2>&1; then ok "$okmsg"; else bad "$failmsg"; fi
}
is_root() { [ -n "$P" ] || [ "$(id -u)" = 0 ]; }
have() { command -v "$1"; }

host_checks() {
  chk "running as root" "not running as root" is_root
  chk "systemd" "systemctl not found (the backup runs from a systemd timer)" have systemctl
  chk "docker" "docker not found" have docker
  chk "flock" "flock not found (apt-get install -y util-linux)" have flock
  chk "GNU date" "date is not GNU date (needed for retention)" date -d 2026-01-05 +%G-W%V
  if have curl >/dev/null 2>&1; then ok "curl"; else note "curl not found: heartbeat URLs cannot be pinged"; fi
  pg=$(docker ps -q --filter label=com.docker.compose.project=inrent-prod --filter label=com.docker.compose.service=postgres 2>/dev/null || true)
  if [ -n "$pg" ]; then ok "postgres container of inrent-prod is running"; else bad "no running postgres container in compose project inrent-prod"; fi
  env_file=$ROOT/backup.env
  if [ -f "$env_file" ]; then
    mode=$(stat -c %a "$env_file")
    case "$mode" in [0-7]00) ok "$env_file exists (mode $mode)" ;; *) bad "$env_file is readable by others (mode $mode): chmod 600 $env_file" ;; esac
    if grep -Eq '^(export )?BACKUP_S3_BUCKET=.+' "$env_file"; then
      note "off-site copy is configured in $env_file"
      chk "gpg (encrypts off-site copies)" "gpg not found: apt-get install -y gnupg" have gpg
    else
      note "off-site copy is off (no BACKUP_S3_BUCKET in $env_file)"
    fi
  else
    note "no $env_file: local backups only (off-site setup: docs/deployment.md, Database backups)"
  fi
  if [ -f "$OLD_CRON" ]; then note "the old cron entry $OLD_CRON will be retired (the systemd timer replaces it)"; fi
}

# Prints "new", "changed" or "unchanged" for each manifest entry; sets CHANGED_UNITS and CHANGED_ANY.
compare() {
  stage=$1
  CHANGED_UNITS=0
  CHANGED_ANY=0
  while read -r file dest mode; do
    [ -n "$file" ] || continue
    dest=$P$dest
    if [ ! -e "$dest" ]; then
      state=new
    elif cmp -s "$stage/$file" "$dest" && [ "$(stat -c %a "$dest")" = "${mode#0}" ]; then
      state=unchanged
    else
      state=changed
    fi
    printf '%-9s %s\n' "$state" "$dest"
    if [ "$state" != unchanged ]; then
      CHANGED_ANY=1
      case "$dest" in "$SYSTEMD_DIR"/*) CHANGED_UNITS=1 ;; esac
    fi
  done < "$stage/MANIFEST"
}

timer_state() {
  for t in $TIMERS; do
    printf '      %s: %s, %s\n' "$t" "$(systemctl is-enabled "$t" 2>/dev/null || echo not-installed)" "$(systemctl is-active "$t" 2>/dev/null || true)"
  done
}

cmd_check() {
  stage=$1
  say "Host checks"
  host_checks
  say ""
  say "Files"
  compare "$stage"
  say ""
  say "Timers now"
  timer_state
  return $BAD
}

cmd_apply() {
  stage=$1
  say "Host checks"
  host_checks
  [ "$BAD" = 0 ] || { say "Host checks failed; nothing was installed."; exit 1; }
  mkdir -p "$ROOT/bin" "$ROOT/backups"
  chmod 700 "$ROOT/backups"
  say ""
  say "Files"
  compare "$stage"
  [ "$CHANGED_ANY" = 1 ] || say "(every file is already up to date)"
  while read -r file dest mode; do
    [ -n "$file" ] || continue
    dest=$P$dest
    if cmp -s "$stage/$file" "$dest" 2>/dev/null && [ "$(stat -c %a "$dest")" = "${mode#0}" ]; then continue; fi
    mkdir -p "$(dirname "$dest")"
    cp "$stage/$file" "$dest.new"
    chmod "$mode" "$dest.new"
    chown root:root "$dest.new" 2>/dev/null || true
    mv -f "$dest.new" "$dest"
  done < "$stage/MANIFEST"
  if [ "$CHANGED_UNITS" = 1 ]; then
    systemctl daemon-reload
    say "systemd reloaded"
  fi
  if [ -f "$OLD_CRON" ]; then
    mkdir -p "$ROOT/deploy"
    mv -f "$OLD_CRON" "$ROOT/deploy/cron.d-inrent-backup.retired"
    say "retired $OLD_CRON (kept as $ROOT/deploy/cron.d-inrent-backup.retired)"
  fi
  # shellcheck disable=SC2086 # two unit names
  systemctl enable --now $TIMERS >/dev/null 2>&1 || { say "FAIL  could not enable $TIMERS"; exit 1; }
  say ""
  say "Timers"
  timer_state
  systemctl list-timers --all --no-pager 'inrent-db-*' || true
  say ""
  say "Configuration ($ROOT/bin/backup-db.sh --check-config)"
  if ! INRENT_ROOT=$ROOT "$ROOT/bin/backup-db.sh" --check-config; then
    say "FAIL  the installed backup's configuration is broken: the next nightly run will fail. Fix $ROOT/backup.env."
    exit 1
  fi
}

cmd_run_now() {
  since=$(date '+%Y-%m-%d %H:%M:%S')
  rc=0
  systemctl start inrent-db-backup.service || rc=$?
  journalctl -u inrent-db-backup.service --since "$since" --no-pager -o cat || true
  if [ "$rc" != 0 ]; then
    say "FAIL  the backup failed (systemctl status inrent-db-backup.service)"
    exit 1
  fi
  "$ROOT/bin/backup-db.sh" --status || true
}

[ $# -ge 1 ] || { sed -n '2,${/^#/!q;p;}' "$0"; exit 1; }
case "$1" in
  check) cmd_check "${2:?stage directory}" ;;
  apply) cmd_apply "${2:?stage directory}" ;;
  run-now) cmd_run_now ;;
  *) say "unknown command '$1'"; exit 1 ;;
esac
