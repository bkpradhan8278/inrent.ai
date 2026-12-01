#!/bin/sh
# /usr/local/bin/inrent-backup: the backup a deploy runs before it changes anything
# (scripts/lib/compose-remote.sh aborts the deploy when this exits non-zero).
# Installed by scripts/install-db-backup.sh. It runs the nightly backup script in --pre-deploy mode:
# dump, verify, prune, no off-site upload. See docs/deployment.md, "Database backups".
exec /opt/inrent/bin/backup-db.sh --pre-deploy "$@"
