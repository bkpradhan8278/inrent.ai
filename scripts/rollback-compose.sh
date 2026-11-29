#!/bin/sh
# Roll production back to the previous release (/opt/inrent/app.prev on the app VM), over SSH.
# See docs/deployment.md. A failed deploy already rolls back by itself; use this when a release
# turns out to be bad after it went live.
#
#   DEPLOY_HOST=root@<app-vm> DEPLOY_KEY=~/.ssh/inrent_deploy sh scripts/rollback-compose.sh
#
# It swaps app.prev back in as /opt/inrent/app, starts that release's saved images (rebuilding any
# that were pruned), and waits for the health checks. Database migrations are NOT reverted: they are
# forward-only, so the previous release runs against the newer schema. Only one step back is kept.
#
# Options: --yes  do not ask for confirmation (CI)
# Exit codes: 0 rolled back and healthy; 1 nothing changed (no previous release, or a deploy is
#             running); 3 needs attention (rolled back but not healthy).
set -eu

YES=0
for arg in "$@"; do
  case "$arg" in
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
need ssh tr sed

setup_ssh
step "Connecting to $TARGET ($REMOTE_ROOT)"
upload_helper || die "cannot reach $TARGET over SSH, or cannot write to $REMOTE_ROOT/deploy"

state=$(remote_helper status | tr -d '\r')
current=$(printf '%s\n' "$state" | sed -n 's/^current //p')
previous=$(printf '%s\n' "$state" | sed -n 's/^previous //p')
info "Running now:  $current"
info "Roll back to: $previous"
if [ -z "$previous" ] || [ "$previous" = none ]; then
  die "there is no previous release on the host; nothing was changed"
fi

confirm "Roll production on $TARGET back from $current to $previous?"
run_job rollback
finish_job "Rollback"
