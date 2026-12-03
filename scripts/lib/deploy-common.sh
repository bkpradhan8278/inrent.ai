# shellcheck shell=sh
# Shared by scripts/deploy-compose.sh and scripts/rollback-compose.sh (sourced, never run).
# Runs on the machine that deploys (a laptop with Git Bash, or the GitHub Actions runner).
#
# Environment:
#   DEPLOY_HOST          required: user@host or host of the app VM (user defaults to DEPLOY_USER or root)
#   DEPLOY_KEY           required: path to the SSH private key, or the key itself (CI secrets)
#   DEPLOY_KNOWN_HOSTS   optional: known_hosts line(s) for the host; otherwise ~/.ssh/known_hosts.
#                        Unknown or changed host keys are always refused, never accepted.
#   DEPLOY_SSH_PORT      optional, default 22
#   DEPLOY_REMOTE_ROOT   optional, default /opt/inrent
#   Passed through to the host when set: DEPLOY_HEALTH_URLS, DEPLOY_HEALTH_TIMEOUT,
#   DEPLOY_POLL_SECONDS, DEPLOY_MIN_FREE_MB, DEPLOY_FORCE, DEPLOY_PRUNE, DEPLOY_BUILD_CACHE_GB (see scripts/lib/compose-remote.sh).

REMOTE_ROOT=${DEPLOY_REMOTE_ROOT:-/opt/inrent}
RECONNECT_SECONDS=${DEPLOY_RECONNECT_SECONDS:-10}
RECONNECT_TRIES=${DEPLOY_RECONNECT_TRIES:-30}
ASSUME_YES=0
JOB_STATUS=unknown
TARGET=""
KEY_FILE=""
KNOWN_HOSTS_OPT="StrictHostKeyChecking=yes"

info() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

# Single-quote a value for the remote shell.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

need() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"
  done
}

WORK=$(mktemp -d "${TMPDIR:-/tmp}/inrent-deploy.XXXXXX") || die "cannot create a temporary directory"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM

confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  [ -t 0 ] || die "not running in a terminal; pass --yes to confirm"
  printf '%s [y/N] ' "$1"
  read -r answer || answer=""
  case "$answer" in y | Y | yes | YES) ;; *) die "cancelled; nothing was changed" ;; esac
}

setup_ssh() {
  [ -n "${DEPLOY_HOST:-}" ] || die "DEPLOY_HOST is not set (for example root@<app-vm>)"
  case "$DEPLOY_HOST" in *[!A-Za-z0-9@._:-]* | -*) die "DEPLOY_HOST has unexpected characters" ;; esac
  case "$DEPLOY_HOST" in *@*) TARGET=$DEPLOY_HOST ;; *) TARGET=${DEPLOY_USER:-root}@$DEPLOY_HOST ;; esac
  case "$REMOTE_ROOT" in /*) ;; *) die "DEPLOY_REMOTE_ROOT must be an absolute path" ;; esac
  case "$REMOTE_ROOT" in *[!A-Za-z0-9._/-]*) die "DEPLOY_REMOTE_ROOT has unexpected characters" ;; esac
  [ -n "${DEPLOY_KEY:-}" ] || die "DEPLOY_KEY is not set (path to the deploy SSH private key, or the key itself)"
  if [ -f "$DEPLOY_KEY" ]; then
    KEY_FILE=$DEPLOY_KEY
  else
    case "$DEPLOY_KEY" in
      *"PRIVATE KEY"*)
        KEY_FILE=$WORK/deploy_key
        (umask 077 && printf '%s\n' "$DEPLOY_KEY" | tr -d '\r' > "$KEY_FILE")
        ;;
      *) die "DEPLOY_KEY is neither a readable file nor a private key" ;;
    esac
  fi
  if [ -n "${DEPLOY_KNOWN_HOSTS:-}" ]; then
    printf '%s\n' "$DEPLOY_KNOWN_HOSTS" | tr -d '\r' > "$WORK/known_hosts"
    KNOWN_HOSTS_OPT="UserKnownHostsFile=$WORK/known_hosts"
  fi
}

# remote <command string> — runs one command on the host; stdin is passed through.
remote() {
  ssh -i "$KEY_FILE" -p "${DEPLOY_SSH_PORT:-22}" \
    -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o "$KNOWN_HOSTS_OPT" \
    -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 \
    "$TARGET" "$1"
}

# remote_helper <args...> — runs scripts/lib/compose-remote.sh (as uploaded) on the host.
remote_helper() {
  cmd="INRENT_ROOT=$(shq "$REMOTE_ROOT")"
  for var in DEPLOY_HEALTH_URLS DEPLOY_HEALTH_TIMEOUT DEPLOY_POLL_SECONDS DEPLOY_MIN_FREE_MB DEPLOY_FORCE DEPLOY_PRUNE DEPLOY_BUILD_CACHE_GB; do
    eval "isset=\${$var+x} value=\${$var-}"
    # shellcheck disable=SC2154 # isset and value are assigned by the eval above
    [ -z "$isset" ] || cmd="$cmd $var=$(shq "$value")"
  done
  cmd="$cmd sh $(shq "$REMOTE_ROOT/deploy/compose-remote.sh")"
  for arg in "$@"; do cmd="$cmd $(shq "$arg")"; done
  remote "$cmd"
}

# Upload the helper (LF line endings, whatever the local checkout uses) next to the releases.
upload_helper() {
  d=$(shq "$REMOTE_ROOT/deploy")
  tr -d '\r' < "$REPO/scripts/lib/compose-remote.sh" |
    remote "mkdir -p $d/releases $d/logs && cat > $d/compose-remote.sh.part && mv -f $d/compose-remote.sh.part $d/compose-remote.sh"
}

# run_job deploy <sha> | run_job rollback — starts the job on the host and streams its log until it
# ends. A dropped connection does not stop the job; the log is re-attached where it left off.
run_job() {
  log=$(remote_helper start "$@" | tail -n 1 | tr -d '\r')
  case "$log" in "$REMOTE_ROOT"/deploy/logs/*.log) ;; *) die "could not start the $1 job on the host" ;; esac
  info "Job log on the host: $log"
  local_log=$WORK/job.log
  : > "$local_log"
  tries=0
  while :; do
    offset=$(wc -c < "$local_log" | tr -d ' ')
    remote_helper follow "$log" "$offset" | tee -a "$local_log" | sed '/^__INRENT_STATUS__ /d'
    JOB_STATUS=$(sed -n 's/^__INRENT_STATUS__ //p' "$local_log" | tail -n 1 | tr -d '\r')
    [ -z "$JOB_STATUS" ] || break
    tries=$((tries + 1))
    if [ "$tries" -gt "$RECONNECT_TRIES" ]; then
      JOB_STATUS=unknown
      warn "could not reattach to the job; it may still be running. Check $log on the host."
      break
    fi
    warn "lost the connection; the job keeps running on the host. Reattaching in ${RECONNECT_SECONDS}s ($tries/$RECONNECT_TRIES)."
    sleep "$RECONNECT_SECONDS"
  done
}

# Exit with the job's status, after saying what it means.
finish_job() {
  what=$1
  case "$JOB_STATUS" in
    0) info "" && info "$what finished." && exit 0 ;;
    1) printf '\n%s failed before anything changed; production is untouched.\n' "$what" >&2 && exit 1 ;;
    2) printf '\n%s failed and was rolled back automatically; the previous release is serving and healthy.\n' "$what" >&2 && exit 2 ;;
    3) printf '\n%s needs attention: the rollback failed or is unhealthy. See the log above.\n' "$what" >&2 && exit 3 ;;
    *) printf '\n%s ended without a status (%s). Check the job log on the host.\n' "$what" "$JOB_STATUS" >&2 && exit 3 ;;
  esac
}
