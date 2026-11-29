#!/bin/sh
# Deploy the committed HEAD to production: Docker Compose on the app VM (VM 110), over SSH.
# Full description, host setup and recovery steps: docs/deployment.md.
#
#   DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/deploy-compose.sh --preflight
#   DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/deploy-compose.sh
#
# What it does, in order (each step stops the deploy if it fails):
#   1. refuses uncommitted changes to tracked files; only committed code is shipped (git archive HEAD)
#   2. preflight on the host (docker, disk, env file, backup command, postgres healthy, no other deploy)
#   3. uploads the release, then on the host: /usr/local/bin/inrent-backup (aborts if it fails),
#      builds migrate gateway worker console web, keeps the running release as /opt/inrent/app.prev,
#      runs migrations, restarts only the services whose image or configuration changed
#   4. waits up to 3 minutes for the gateway, web and console health URLs (local and public) to answer
#      200 with every app container running and not restarted, and otherwise rolls back to app.prev
#
# Options: --preflight  checks only, changes nothing
#          --yes        do not ask for confirmation (CI)
# Exit codes: 0 deployed; 1 failed, production untouched; 2 failed and rolled back (healthy);
#             3 needs attention (rollback failed or unhealthy).
set -eu

PREFLIGHT=0
YES=0
for arg in "$@"; do
  case "$arg" in
    --preflight) PREFLIGHT=1 ;;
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
need git ssh gzip tr sed

dirty=$(git status --porcelain --untracked-files=no)
if [ -n "$dirty" ]; then
  printf 'ERROR: refusing to deploy with uncommitted changes to tracked files:\n%s\n' "$dirty" >&2
  printf 'Only committed code is deployed. Commit or stash these first.\n' >&2
  exit 1
fi
sha=$(git rev-parse HEAD)
short=$(git rev-parse --short=12 HEAD)
subject=$(git log -1 --format=%s HEAD)
if [ -z "$(git branch -r --contains "$sha" 2>/dev/null)" ]; then
  warn "$short is not on any remote branch. Push it, so the code running in production can always be found."
fi

setup_ssh
step "Connecting to $TARGET ($REMOTE_ROOT)"
upload_helper || die "cannot reach $TARGET over SSH, or cannot write to $REMOTE_ROOT/deploy"

step "Preflight on the host"
remote_helper preflight || die "preflight failed on the host (see above); nothing was changed"

state=$(remote_helper status | tr -d '\r')
current=$(printf '%s\n' "$state" | sed -n 's/^current //p')
previous=$(printf '%s\n' "$state" | sed -n 's/^previous //p')
step "Release"
info "Running now:  $current (kept as app.prev for rollback; replaces $previous)"
info "Deploying:    $sha  $subject"
if [ "$current" = "$sha" ]; then
  if [ "${DEPLOY_FORCE:-0}" != 1 ]; then
    info "This commit is already running; nothing to do (set DEPLOY_FORCE=1 to rebuild it)."
    exit 0
  fi
elif git cat-file -e "$current^{commit}" 2>/dev/null; then
  if git merge-base --is-ancestor "$current" "$sha"; then
    info "Commits in this deploy:"
    git log --oneline --no-decorate "$current..$sha" | head -n 40
  else
    warn "$short does not contain the running release ${current}. Make sure this is the commit you mean."
  fi
else
  info "(The running release $current is not in this clone, so the change list is not shown.)"
fi

if [ "$PREFLIGHT" = 1 ]; then
  info ""
  info "Preflight passed; nothing was changed."
  exit 0
fi

confirm "Deploy $short to production on $TARGET?"

step "Packing $short"
archive=$WORK/release.tar.gz
# core.autocrlf=false: ship the committed bytes (LF), never a Windows checkout's CRLF.
git -c core.autocrlf=false archive --format=tar.gz -o "$archive" "$sha" || die "git archive failed"
info "$(wc -c < "$archive" | tr -d ' ') bytes"

step "Uploading"
releases=$(shq "$REMOTE_ROOT/deploy/releases")
remote "cat > $releases/$sha.tar.gz.part && gzip -t $releases/$sha.tar.gz.part && mv -f $releases/$sha.tar.gz.part $releases/$sha.tar.gz" < "$archive" ||
  die "upload failed; nothing was changed"

run_job deploy "$sha"
finish_job "Deploy of $short"
