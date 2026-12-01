#!/bin/sh
# shellcheck disable=SC2016,SC2034 # check() evals single-quoted conditions, which use rc, obj and friends
# Tests for the database backup scripts (scripts/backup-db.sh, scripts/restore-db-test.sh). Runs
# against fake docker and curl commands in a temporary directory; never touches Docker, a database or
# the network. The off-site tests need gpg (they are skipped without it).
#
#   sh scripts/test/db-backup.test.sh
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
BACKUP=$REPO/scripts/backup-db.sh
RESTORE=$REPO/scripts/restore-db-test.sh
ORIG_PATH=$PATH
PASS=0
FAIL=0
SKIP=0

ok() { PASS=$((PASS + 1)); printf 'ok    %s\n' "$1"; }
not_ok() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s\n' "$1"
  [ -f "$OUT" ] && sed 's/^/      | /' "$OUT" | tail -n 30
}
skip() { SKIP=$((SKIP + 1)); printf 'skip  %s\n' "$1"; }
check() { if eval "$2"; then ok "$1"; else not_ok "$1"; fi; }

setup() {
  T=$(mktemp -d "${TMPDIR:-/tmp}/inrent-backup-test.XXXXXX")
  ROOT=$T/root
  FAKE_STATE=$T/state
  mkdir -p "$ROOT" "$T/bin" "$FAKE_STATE"
  tr -d '\r' < "$HERE/fakes/backup-docker" > "$T/bin/docker"
  tr -d '\r' < "$HERE/fakes/backup-curl" > "$T/bin/curl"
  chmod +x "$T/bin/docker" "$T/bin/curl"
  PATH="$T/bin:$ORIG_PATH"
  INRENT_ROOT=$ROOT
  export PATH INRENT_ROOT FAKE_STATE
  unset FAKE_NO_PG FAKE_DUMP_FAIL FAKE_NO_USER_TABLE FAKE_READ_FAIL FAKE_RESTORE_FAIL FAKE_UPLOAD_FAIL FAKE_SHORT_UPLOAD
  unset FAKE_PING_FAIL FAKE_RESTORED_COUNTS BACKUP_DIR BACKUP_ENV_FILE INRENT_PG_CONTAINER
  for v in $(set | sed -n 's/^\(BACKUP_[A-Z_]*\|HEALTHCHECK_[A-Z_]*\|RESTORE_TEST_[A-Z_]*\)=.*/\1/p'); do unset "$v"; done
  BK=$ROOT/backups
  OUT=$T/out.log
}
teardown() { rm -rf "$T"; }
run_backup() { sh "$BACKUP" "$@" > "$OUT" 2>&1; }
dumps() { find "$BK" -maxdepth 1 -name 'inrent-*.dump' | wc -l | tr -d ' '; }
# write_env <lines...>: backup.env, owner-only
write_env() {
  : > "$ROOT/backup.env"
  for l in "$@"; do printf '%s\n' "$l" >> "$ROOT/backup.env"; done
  chmod 600 "$ROOT/backup.env"
}
# Can this filesystem express mode 600 (not on Git Bash for Windows)?
PERMS_OK=0
p=$(mktemp "${TMPDIR:-/tmp}/inrent-perm.XXXXXX")
chmod 600 "$p" && [ "$(stat -c %a "$p" 2>/dev/null)" = 600 ] && PERMS_OK=1
rm -f "$p"

echo "# nightly backup, no off-site"
setup
run_backup
rc=$?
check "exits 0" '[ "$rc" = 0 ]'
check "writes one dump named inrent-YYYYMMDD-HHMM.dump" '[ "$(dumps)" = 1 ] && ls "$BK" | grep -Eq "^inrent-[0-9]{8}-[0-9]{4}\.dump$"'
check "leaves no .tmp" '! ls "$BK" | grep -q "\.tmp$"'
check "verifies with pg_restore --list and a full read" 'grep -q "pg_restore --list" "$FAKE_STATE/calls.log" && grep -q "pg_restore -f /dev/null" "$FAKE_STATE/calls.log"'
check "finds postgres by the inrent-prod compose labels" 'grep -q "label=com.docker.compose.project=inrent-prod" "$FAKE_STATE/calls.log"'
check "writes last-success with a timestamp and offsite=disabled" 'head -n 1 "$BK/last-success" | grep -Eq "^[0-9]{4}-[0-9]{2}-[0-9]{2}T" && grep -q "^offsite=disabled" "$BK/last-success"'
if [ "$PERMS_OK" = 1 ]; then
  check "dump and directory are owner-only" '[ "$(stat -c %a "$BK")" = 700 ] && [ "$(stat -c %a "$BK"/inrent-*.dump)" = 600 ]'
fi
check "no rclone without a bucket" '! grep -q "docker run" "$FAKE_STATE/calls.log"'
run_backup --status
check "--status exits 0 after a success" '[ $? = 0 ]'
teardown

echo "# pre-deploy"
setup
run_backup --pre-deploy
rc=$?
check "exits 0 and prints the dump path" '[ "$rc" = 0 ] && tail -n 1 "$OUT" | grep -q "/backups/inrent-.*\.dump$"'
check "no last-success, no heartbeat" '[ ! -e "$BK/last-success" ] && [ ! -e "$FAKE_STATE/pings" ]'
run_backup --pre-deploy
check "a second dump in the same minute gets its own name" '[ "$(dumps)" = 2 ]'
run_backup --status
check "--status exits 1 without a nightly success" '[ $? = 1 ]'
infra_wrapper=$REPO/infrastructure/backup/inrent-backup.sh
check "the /usr/local/bin/inrent-backup wrapper runs --pre-deploy" 'grep -q "^exec /opt/inrent/bin/backup-db.sh --pre-deploy" "$infra_wrapper"'
teardown

echo "# failures"
setup
FAKE_DUMP_FAIL=1 run_backup
rc=$?
check "pg_dump failure exits 1 and leaves no file" '[ "$rc" = 1 ] && [ "$(dumps)" = 0 ] && ! ls "$BK" | grep -q "\.tmp$"'
check "writes last-failure with the reason" 'grep -q "reason=pg_dump failed" "$BK/last-failure"'
FAKE_NO_USER_TABLE=1 run_backup
rc=$?
check "a dump without data for table user is refused" '[ "$rc" = 1 ] && [ "$(dumps)" = 0 ] && grep -q "no data for table public.user" "$OUT"'
FAKE_READ_FAIL=1 run_backup
check "a dump pg_restore cannot read to the end is refused" '[ $? = 1 ] && [ "$(dumps)" = 0 ]'
FAKE_NO_PG=1 run_backup
check "no postgres container exits 1" '[ $? = 1 ] && grep -q "expected one running postgres container" "$OUT"'
BACKUP_MIN_FREE_MB=999999999 run_backup
check "refuses to fill the disk" '[ $? = 1 ] && grep -q "free on" "$OUT"'
run_backup
check "a success clears last-failure" '[ $? = 0 ] && [ ! -e "$BK/last-failure" ]'
teardown

echo "# heartbeats"
setup
write_env "HEALTHCHECK_URL=https://hc.example/ping/abc" "HEALTHCHECK_FAIL_URL='https://hc.example/ping/abc/fail'"
if [ "$PERMS_OK" = 1 ]; then
  run_backup
  check "pings HEALTHCHECK_URL on success, via stdin" '[ $? = 0 ] && [ "$(cat "$FAKE_STATE/pings")" = "https://hc.example/ping/abc" ]'
  check "never prints the URL" '! grep -q "hc.example" "$OUT"'
  rm -f "$FAKE_STATE/pings"
  FAKE_DUMP_FAIL=1 run_backup
  check "pings HEALTHCHECK_FAIL_URL on failure (quotes stripped)" '[ $? = 1 ] && [ "$(cat "$FAKE_STATE/pings")" = "https://hc.example/ping/abc/fail" ]'
  rm -f "$FAKE_STATE/pings"
  FAKE_PING_FAIL=1 run_backup
  check "a heartbeat that does not answer does not fail the backup" '[ $? = 0 ] && grep -q "did not answer" "$OUT"'
else
  skip "heartbeat tests (this filesystem cannot make backup.env mode 600)"
fi
teardown

echo "# backup.env"
setup
if [ "$PERMS_OK" = 1 ]; then
  write_env "BACKUP_S3_BUCKET=x"
  chmod 644 "$ROOT/backup.env"
  run_backup
  check "refuses a backup.env others can read" '[ $? = 1 ] && grep -q "chmod 600" "$OUT" && [ "$(dumps)" = 0 ]'
  write_env "BACKUP_S3_SECRET_ACCESS_KEY=supersecretvalue" "BOGUS_KEY=1"
  run_backup
  check "refuses unknown keys" '[ $? = 1 ] && grep -q "unknown setting .BOGUS_KEY." "$OUT"'
  write_env "BACKUP_S3_SECRET_ACCESS_KEY=supersecretvalue" "not a setting"
  run_backup
  check "a malformed line is reported by number, without its content" '[ $? = 1 ] && grep -q "line 2 is not KEY=value" "$OUT" && ! grep -q supersecretvalue "$OUT"'
  write_env 'BACKUP_KEEP_DAILY=$(touch '"$T"'/pwned)'
  run_backup
  check "values are data, never run" '[ ! -e "$T/pwned" ] && grep -q "BACKUP_KEEP_DAILY must be" "$OUT"'
  write_env "BACKUP_S3_BUCKET=bucket"
  run_backup
  check "a bucket without endpoint and keys fails loudly" '[ $? = 1 ] && grep -q "BACKUP_S3_ENDPOINT" "$OUT" && [ "$(dumps)" = 0 ]'
else
  skip "backup.env tests (this filesystem cannot make backup.env mode 600)"
fi
teardown

echo "# retention"
setup
mkdir -p "$BK"
day() { date -d "$(date +%Y-%m-%d) -$1 days" +%Y%m%d; }
# One dump a day for 120 days, two on day 3 (a pre-deploy and a nightly one).
i=1
while [ "$i" -le 120 ]; do
  echo PGDMP > "$BK/inrent-$(day "$i")-0230.dump"
  i=$((i + 1))
done
echo PGDMP > "$BK/inrent-$(day 3)-1415.dump"
echo PGDMP > "$BK/inrent-notadate-0000.dump.bak"
run_backup
rc=$?
check "exits 0" '[ "$rc" = 0 ]'
check "keeps every dump of the last 14 days (today + 13 days + the extra one)" '
  ok=1; i=1; while [ $i -le 13 ]; do [ -e "$BK/inrent-$(day $i)-0230.dump" ] || ok=0; i=$((i + 1)); done
  [ -e "$BK/inrent-$(day 3)-1415.dump" ] || ok=0; [ $ok = 1 ]'
older=$(find "$BK" -maxdepth 1 -name 'inrent-*.dump' | sed 's#.*/inrent-\([0-9]\{8\}\)-.*#\1#' |
  while read -r d; do [ "$d" -lt "$(day 13)" ] && echo "$d"; done | sort -u)
weeks=$(for d in $older; do date -d "$d" +%G-W%V; done | sort -u | wc -l | tr -d ' ')
check "keeps exactly one dump in each of 8 older weeks" '[ "$(printf "%s\n" $older | wc -l | tr -d " ")" = 8 ] && [ "$weeks" = 8 ]'
check "the weekly one is the newest of its week" '
  ok=1; for d in $older; do w=$(date -d "$d" +%G-W%V); i=1
    while [ $i -le 120 ]; do o=$(day $i); [ "$o" -gt "$d" ] && [ "$o" -lt "$(day 13)" ] && [ "$(date -d "$o" +%G-W%V)" = "$w" ] && ok=0; i=$((i + 1)); done
  done; [ $ok = 1 ]'
check "leaves files that are not dumps alone" '[ -e "$BK/inrent-notadate-0000.dump.bak" ]'
total=$(dumps)
check "22 or 23 dumps remain (14 days + 8 weeks)" '[ "$total" -ge 22 ] && [ "$total" -le 23 ]'
teardown

setup
mkdir -p "$BK"
echo PGDMP > "$BK/inrent-20200101-0230.dump"
FAKE_DUMP_FAIL=1 run_backup
check "a failed backup deletes nothing" '[ -e "$BK/inrent-20200101-0230.dump" ]'
BACKUP_KEEP_WEEKLY=0 run_backup
check "an old dump goes once a new one exists" '[ $? = 0 ] && [ ! -e "$BK/inrent-20200101-0230.dump" ] && [ "$(dumps)" = 1 ]'
teardown

echo "# off-site"
if command -v gpg >/dev/null 2>&1 && [ "$PERMS_OK" = 1 ]; then
  setup
  G=$T/gnupg
  mkdir -p "$G"
  chmod 700 "$G"
  if gpg --homedir "$G" --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "INRENT backup test" future-default default never >/dev/null 2>&1; then
    gpg --homedir "$G" --armor --export > "$ROOT/backup-recipient.asc"
    fpr=$(gpg --homedir "$G" --with-colons --list-keys 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')
    write_env "BACKUP_S3_ENDPOINT=https://acct.r2.cloudflarestorage.com" "BACKUP_S3_BUCKET=inrent-backups" \
      "BACKUP_S3_ACCESS_KEY_ID=AKIDTEST" "BACKUP_S3_SECRET_ACCESS_KEY=supersecretvalue" "BACKUP_GPG_FINGERPRINT=$fpr"
    run_backup
    rc=$?
    obj=$(ls "$FAKE_STATE/bucket")
    check "uploads one encrypted copy" '[ "$rc" = 0 ] && printf "%s" "$obj" | grep -Eq "^inrent-[0-9]{8}-[0-9]{4}\.dump\.gpg$"'
    check "the copy decrypts with the private key to the local dump" '
      gpg --homedir "$G" --batch --quiet --decrypt "$FAKE_STATE/bucket/$obj" 2>/dev/null | cmp -s - "$BK/${obj%.gpg}"'
    check "the copy is not the plain dump" '! cmp -s "$FAKE_STATE/bucket/$obj" "$BK/${obj%.gpg}"'
    check "the secret never reaches a command line or the log" '! grep -q supersecretvalue "$FAKE_STATE/calls.log" "$OUT"'
    check "applies off-site retention (90 days)" 'grep -q "min-age 90d" "$FAKE_STATE/offsite-deletes.log"'
    check "records the off-site object in last-success" 'grep -q "^offsite=offsite:inrent-backups/inrent-db/$obj$" "$BK/last-success"'
    check "removes the local encrypted copy" '! ls -a "$BK" | grep -q "^\.offsite"'
    run_backup --check-config
    check "--check-config passes" '[ $? = 0 ] && grep -q "configuration OK" "$OUT"'
    run_backup --pre-deploy
    check "pre-deploy uploads nothing" '[ $? = 0 ] && [ "$(ls "$FAKE_STATE/bucket" | wc -l | tr -d " ")" = 1 ]'
    FAKE_UPLOAD_FAIL=1 run_backup
    check "an upload failure exits 1" '[ $? = 1 ] && grep -q "off-site upload failed" "$OUT"'
    FAKE_SHORT_UPLOAD=1 run_backup
    check "a short off-site copy exits 1" '[ $? = 1 ] && grep -q "expected" "$OUT"'
    printf 'BACKUP_OFFSITE_KEEP_DAYS=0\n' >> "$ROOT/backup.env"
    rm -f "$FAKE_STATE/offsite-deletes.log"
    run_backup
    check "BACKUP_OFFSITE_KEEP_DAYS=0 deletes nothing off-site" '[ $? = 0 ] && [ ! -e "$FAKE_STATE/offsite-deletes.log" ]'
    write_env "BACKUP_S3_ENDPOINT=https://acct.r2.cloudflarestorage.com" "BACKUP_S3_BUCKET=inrent-backups" \
      "BACKUP_S3_ACCESS_KEY_ID=AKIDTEST" "BACKUP_S3_SECRET_ACCESS_KEY=supersecretvalue" "BACKUP_GPG_FINGERPRINT=0000000000000000000000000000000000000000"
    run_backup
    check "a recipient key with the wrong fingerprint is refused" '[ $? = 1 ] && grep -q "but BACKUP_GPG_FINGERPRINT is" "$OUT"'
    write_env "BACKUP_S3_ENDPOINT=https://acct.r2.cloudflarestorage.com" "BACKUP_S3_BUCKET=inrent-backups" \
      "BACKUP_S3_ACCESS_KEY_ID=AKIDTEST" "BACKUP_S3_SECRET_ACCESS_KEY=supersecretvalue"
    gpg --homedir "$G" --batch --armor --export-secret-keys > "$ROOT/backup-recipient.asc" 2>/dev/null
    before=$(dumps)
    run_backup
    check "a PRIVATE key on the server is refused before dumping" '[ $? = 1 ] && grep -q "holds a PRIVATE key" "$OUT" && [ "$(dumps)" = "$before" ]'
  else
    skip "off-site tests (gpg cannot create a key here)"
  fi
  teardown
else
  skip "off-site tests (need gpg and a filesystem with Unix permissions)"
fi

echo "# installer (scripts/install-db-backup.sh over a fake ssh)"
if [ "$PERMS_OK" = 1 ] && git -C "$REPO" cat-file -e HEAD:scripts/backup-db.sh 2>/dev/null; then
  setup
  tr -d '
' < "$HERE/fakes/ssh" > "$T/bin/ssh"
  tr -d '
' < "$HERE/fakes/backup-systemctl" > "$T/bin/systemctl"
  chmod +x "$T/bin/ssh" "$T/bin/systemctl"
  H=$T/host
  mkdir -p "$H/opt/inrent/deploy" "$H/etc/cron.d"
  echo "30 2 * * * root /usr/local/bin/inrent-backup" > "$H/etc/cron.d/inrent-backup"
  echo "key" > "$T/key"
  run_install() { (cd "$REPO" && INRENT_INSTALL_PREFIX=$H DEPLOY_HOST=root@vm DEPLOY_KEY=$T/key sh scripts/install-db-backup.sh "$@") > "$OUT" 2>&1; }
  run_install --dry-run
  rc=$?
  check "--dry-run passes and lists the files as new" '[ "$rc" = 0 ] && grep -q "^new  *$H/opt/inrent/bin/backup-db.sh" "$OUT" && grep -q "old cron entry" "$OUT"'
  check "--dry-run installs nothing and leaves no stage" '[ ! -e "$H/opt/inrent/bin" ] && [ ! -e "$H/etc/systemd" ] && [ ! -e "$H/opt/inrent/deploy/db-backup-stage" ] && [ -e "$H/etc/cron.d/inrent-backup" ] && ! grep -Eqs "^systemctl (enable|daemon-reload)" "$FAKE_STATE/systemctl.log"'
  run_install --yes
  rc=$?
  check "install succeeds" '[ "$rc" = 0 ]'
  check "installs the scripts, wrapper, units and example" '[ -x "$H/opt/inrent/bin/backup-db.sh" ] && [ -x "$H/opt/inrent/bin/restore-db-test.sh" ] && [ -x "$H/usr/local/bin/inrent-backup" ] && [ -f "$H/etc/systemd/system/inrent-db-backup.timer" ] && [ -f "$H/etc/systemd/system/inrent-db-restore-test.service" ] && [ -f "$H/opt/inrent/backup.env.example" ]'
  check "installed files are the committed ones with LF endings" 'git -C "$REPO" show HEAD:scripts/backup-db.sh | tr -d "
" | cmp -s - "$H/opt/inrent/bin/backup-db.sh" && ! grep -q "$(printf "
")" "$H/etc/systemd/system/inrent-db-backup.service"'
  check "never installs backup.env" '[ ! -e "$H/opt/inrent/backup.env" ]'
  check "retires the old cron entry" '[ ! -e "$H/etc/cron.d/inrent-backup" ] && [ -e "$H/opt/inrent/deploy/cron.d-inrent-backup.retired" ]'
  check "reloads systemd and enables both timers" 'grep -q "daemon-reload" "$FAKE_STATE/systemctl.log" && [ -e "$FAKE_STATE/enabled/inrent-db-backup.timer" ] && [ -e "$FAKE_STATE/enabled/inrent-db-restore-test.timer" ]'
  check "checks the configuration" 'grep -q "configuration OK" "$OUT"'
  : > "$FAKE_STATE/systemctl.log"
  run_install --yes
  rc=$?
  check "a second install changes nothing and does not reload systemd" '[ "$rc" = 0 ] && grep -q "already up to date" "$OUT" && ! grep -q "daemon-reload" "$FAKE_STATE/systemctl.log"'
  check "removes its stage" '[ ! -e "$H/opt/inrent/deploy/db-backup-stage" ]'
  teardown
else
  skip "installer tests (need Unix permissions and the backup files committed)"
fi

echo "# restore drill"
setup
mkdir -p "$BK"
echo PGDMP > "$BK/inrent-20261101-0230.dump"
echo PGDMP > "$BK/inrent-20261102-0230.dump"
sh "$RESTORE" > "$OUT" 2>&1
rc=$?
check "exits 0" '[ "$rc" = 0 ]'
check "restores the newest dump into inrent_restore_test" 'grep -q "inrent_restore_test" "$FAKE_STATE/restores.log" && grep -q "restoring inrent-20261102-0230.dump" "$OUT"'
check "creates and then drops the throwaway database" 'grep -q "CREATE DATABASE inrent_restore_test" "$FAKE_STATE/psql.log" && [ ! -e "$FAKE_STATE/testdb" ] && tail -n 1 "$FAKE_STATE/psql.log" | grep -q "DROP DATABASE IF EXISTS inrent_restore_test"'
check "prints the counts" 'grep -Eq "user +3 +4" "$OUT"'
check "writes last-restore-test" 'grep -q "users=3 organizations=2 servers=1" "$BK/last-restore-test"'
check "never writes to the live database" '! grep -E "^inrent \| (CREATE|DROP|INSERT|UPDATE|DELETE)" "$FAKE_STATE/psql.log"'
FAKE_RESTORE_FAIL=1 sh "$RESTORE" > "$OUT" 2>&1
rc=$?
check "a failed restore exits 1 and still drops the database" '[ "$rc" = 1 ] && grep -q "does NOT restore" "$OUT" && [ ! -e "$FAKE_STATE/testdb" ]'
FAKE_RESTORED_COUNTS="0 0 0" sh "$RESTORE" > "$OUT" 2>&1
check "a restore with no users while live has some exits 1" '[ $? = 1 ] && grep -q "no users" "$OUT"'
sh "$RESTORE" --file "$BK/inrent-20261101-0230.dump" > "$OUT" 2>&1
check "--file restores the given dump" '[ $? = 0 ] && grep -q "restoring inrent-20261101-0230.dump" "$OUT"'
rm -f "$BK"/inrent-*.dump
sh "$RESTORE" > "$OUT" 2>&1
check "no dumps exits 1" '[ $? = 1 ] && grep -q "no dumps" "$OUT"'
teardown

printf '\n%s passed, %s failed, %s skipped\n' "$PASS" "$FAIL" "$SKIP"
[ "$FAIL" = 0 ]
