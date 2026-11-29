# Database backups (server)

`inrent-backup.sh` is installed on the application VM as `/usr/local/bin/inrent-backup` and runs
from `/etc/cron.d/inrent-backup` every night at 02:30:

```
30 2 * * * root /usr/local/bin/inrent-backup >> /var/log/inrent-backup.log 2>&1
```

It writes `/opt/inrent/backups/inrent-YYYYMMDD-HHMM.dump` (pg_dump custom format), keeps 14 days,
and exits non-zero without leaving a file when the dump fails or is empty, so a deploy stops instead of
continuing without a backup. `scripts/deploy-compose.sh` runs it before every deploy (see
[docs/deployment.md](../../docs/deployment.md)). Copy the dumps off the host too:
the VM, its database and the backups otherwise share one disk.

Restore: `docker exec -i inrent-prod-postgres-1 pg_restore -U inrent -d inrent --clean --if-exists < file.dump`
