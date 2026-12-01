#!/bin/sh
# Install or update the nightly database backup on the app VM (VM 110), over SSH. Idempotent: run it
# again whenever the backup scripts or units change. Same connection settings as deploy-compose.sh.
# Full description: docs/deployment.md, "Database backups".
#
#   DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/install-db-backup.sh --dry-run
#   DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/install-db-backup.sh
#
# Installs the committed (HEAD) versions of:
#   scripts/backup-db.sh                       -> /opt/inrent/bin/backup-db.sh
#   scripts/restore-db-test.sh                 -> /opt/inrent/bin/restore-db-test.sh
#   infrastructure/backup/inrent-backup.sh     -> /usr/local/bin/inrent-backup (the pre-deploy backup)
#   scripts/systemd/inrent-db-*.service|timer  -> /etc/systemd/system/
#   scripts/backup.env.example                 -> /opt/inrent/backup.env.example (never backup.env itself)
# then retires the old /etc/cron.d/inrent-backup entry, reloads systemd when a unit changed, enables and
# starts inrent-db-backup.timer (nightly) and inrent-db-restore-test.timer (weekly), and checks
# /opt/inrent/backup.env with backup-db.sh --check-config.
#
# Options: --dry-run  host checks and the list of files that would change; installs nothing
#          --run-now  after installing, run one backup now and show its log
#          --yes      do not ask for confirmation
# Exit codes: 0 done; 1 failed (see the output; a failed check installs nothing).
set -eu

DRY_RUN=0
RUN_NOW=0
YES=0
for arg in "$@"; do
  case "$arg" in
    --dry-run | -n) DRY_RUN=1 ;;
    --run-now) RUN_NOW=1 ;;
    --yes | -y) YES=1 ;;
    -h | --help) sed -n '2,${/^#/!q;p;}' "$0"; exit 0 ;;
    *) printf 'ERROR: unknown option %s (see --help)\n' "$arg" >&2; exit 1 ;;
  esac
done

REPO=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "ERROR: run this inside the INRENT git checkout" >&2; exit 1; }
cd "$REPO"
# shellcheck source=scripts/lib/deploy-common.sh
. "$REPO/scripts/lib/deploy-common.sh"
ASSUME_YES=$YES
need git ssh tar gzip tr
[ "$REMOTE_ROOT" = /opt/inrent ] || die "the backup scripts and units assume /opt/inrent (DEPLOY_REMOTE_ROOT is $REMOTE_ROOT)"

# <source in the repo> <name in the stage> <destination on the host> <mode>
FILES="scripts/backup-db.sh backup-db.sh /opt/inrent/bin/backup-db.sh 0755
scripts/restore-db-test.sh restore-db-test.sh /opt/inrent/bin/restore-db-test.sh 0755
infrastructure/backup/inrent-backup.sh inrent-backup /usr/local/bin/inrent-backup 0755
scripts/systemd/inrent-db-backup.service inrent-db-backup.service /etc/systemd/system/inrent-db-backup.service 0644
scripts/systemd/inrent-db-backup.timer inrent-db-backup.timer /etc/systemd/system/inrent-db-backup.timer 0644
scripts/systemd/inrent-db-restore-test.service inrent-db-restore-test.service /etc/systemd/system/inrent-db-restore-test.service 0644
scripts/systemd/inrent-db-restore-test.timer inrent-db-restore-test.timer /etc/systemd/system/inrent-db-restore-test.timer 0644
scripts/backup.env.example backup.env.example /opt/inrent/backup.env.example 0644"

step "Packing the committed backup files ($(git rev-parse --short=12 HEAD))"
stage=$WORK/stage
mkdir -p "$stage"
: > "$stage/MANIFEST"
dirty=""
while read -r src name dest mode; do
  git cat-file -e "HEAD:$src" 2>/dev/null || die "$src is not committed"
  # Committed bytes with LF line endings, whatever the checkout uses.
  git -c core.autocrlf=false show "HEAD:$src" > "$stage/$name.crlf" || die "cannot read $src from HEAD"
  tr -d '\r' < "$stage/$name.crlf" > "$stage/$name"
  rm -f "$stage/$name.crlf"
  printf '%s %s %s\n' "$name" "$dest" "$mode" >> "$stage/MANIFEST"
  git diff --quiet HEAD -- "$src" || dirty="$dirty $src"
done <<EOF
$FILES
EOF
tr -d '\r' < "$REPO/scripts/lib/db-backup-remote.sh" > "$stage/db-backup-remote.sh"
if [ -n "$dirty" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    warn "uncommitted changes in:$dirty. The committed versions are compared; commit before installing."
  else
    die "uncommitted changes in:$dirty. Only committed files are installed; commit them first."
  fi
fi
(cd "$stage" && tar -czf "$WORK/stage.tar.gz" .) || die "packing failed"

setup_ssh
step "Uploading to $TARGET (scratch directory $REMOTE_ROOT/deploy/db-backup-stage; nothing is installed yet)"
# INRENT_INSTALL_PREFIX: tests only (the fake ssh runs the "host" in a temporary directory).
d=$(shq "${INRENT_INSTALL_PREFIX:-}$REMOTE_ROOT/deploy/db-backup-stage")
remote "rm -rf $d && mkdir -p $d && tar -xzf - -C $d" < "$WORK/stage.tar.gz" ||
  die "cannot reach $TARGET over SSH, or cannot write to $REMOTE_ROOT/deploy"
helper="sh $d/db-backup-remote.sh"

if [ "$DRY_RUN" = 1 ]; then
  step "Dry run on the host"
  rc=0
  remote "$helper check $d" || rc=$?
  remote "rm -rf $d" || true
  info ""
  if [ "$rc" = 0 ]; then info "Dry run passed; nothing was installed."; else info "Dry run found problems (FAIL above); nothing was installed."; fi
  exit "$rc"
fi

step "Checks on the host"
remote "$helper check $d" || { remote "rm -rf $d" || true; die "host checks failed; nothing was installed"; }
confirm "Install the database backup on $TARGET?"

step "Installing"
rc=0
remote "$helper apply $d" || rc=$?
remote "rm -rf $d" || true
[ "$rc" = 0 ] || die "the install did not finish cleanly (see above)"

if [ "$RUN_NOW" = 1 ]; then
  step "Running one backup now"
  tr -d '\r' < "$REPO/scripts/lib/db-backup-remote.sh" | remote "sh -s run-now" || die "the backup failed (see above)"
fi

info ""
info "Installed. Nightly at 21:00 UTC (02:30 IST); restore drill on Sundays at 22:30 UTC."
info "Check it any time on the host: /opt/inrent/bin/backup-db.sh --status"
