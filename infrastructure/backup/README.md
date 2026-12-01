# Database backups (server)

`inrent-backup.sh` is installed on the application VM as `/usr/local/bin/inrent-backup`, the command a deploy runs
before it changes anything (`scripts/lib/compose-remote.sh` aborts the deploy when it fails). It only runs
`/opt/inrent/bin/backup-db.sh --pre-deploy`: dump, verify, local retention, no off-site upload.

The backup itself (`scripts/backup-db.sh`), the nightly systemd timer, the weekly restore drill, the off-site copy
to Cloudflare R2 and the installer (`scripts/install-db-backup.sh`) are described in
[docs/deployment.md, Database backups](../../docs/deployment.md#database-backups).

Before the timer existed, this file was the whole backup and ran from `/etc/cron.d/inrent-backup`. The installer
retires that cron entry (it keeps a copy as `/opt/inrent/deploy/cron.d-inrent-backup.retired`).
