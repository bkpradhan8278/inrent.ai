-- Cloud VPS lifecycle policy.
--
-- suspendedAt: when the server's current suspension started. Servers suspended for billing are
-- deleted "vps.suspended_delete_days" (default 14) days after it, with reminders before that.
-- backupsDisabledAt: when backups were turned off. Automatic backups that are still kept are
-- deleted 7 days later unless backups are turned on again.
ALTER TABLE "VpsInstance" ADD COLUMN     "backupsDisabledAt" TIMESTAMP(3),
ADD COLUMN     "suspendedAt" TIMESTAMP(3);

-- Servers that are suspended (or have backups off) today start their clock now, so nobody loses a
-- server or a backup without the full notice period.
UPDATE "VpsInstance" SET "suspendedAt" = now()
WHERE "status" = 'SUSPENDED' AND "deletedAt" IS NULL;

UPDATE "VpsInstance" SET "backupsDisabledAt" = now()
WHERE "backupsEnabled" = false AND "deletedAt" IS NULL;
