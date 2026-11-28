#!/bin/sh
# Nightly INRENT database backup (custom format), keeps 14 days. Runs from cron and before deploys.
# Fails loudly (non-zero exit, message on stderr, no leftover .tmp) when the dump does not succeed,
# so a deploy that runs "inrent-backup && ..." stops instead of continuing without a backup.
set -eu
DIR=/opt/inrent/backups
mkdir -p "$DIR"
F="$DIR/inrent-$(date +%Y%m%d-%H%M).dump"
if ! docker exec inrent-prod-postgres-1 pg_dump -U inrent -d inrent -Fc > "$F.tmp"; then
  rm -f "$F.tmp"
  echo "inrent-backup: pg_dump failed; no backup was written" >&2
  exit 1
fi
if [ ! -s "$F.tmp" ]; then
  rm -f "$F.tmp"
  echo "inrent-backup: dump is empty; no backup was written" >&2
  exit 1
fi
mv "$F.tmp" "$F"
find "$DIR" -name 'inrent-*.dump' -mtime +14 -delete
find "$DIR" -name 'inrent-*.dump.tmp' -mmin +60 -delete
echo "$F"
