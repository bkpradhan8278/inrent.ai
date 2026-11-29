-- Cloud VPS job lanes and per-plan limits.
--
-- VpsJob.priority: the worker claims due jobs by priority (higher first), then runAt. Customer
-- actions (provision, power, reinstall, resize, password, firewall, suspend/resume, delete) are
-- 100, snapshot and backup work a customer asked for is 50, background work (automatic backups,
-- network-policy rollouts, lifecycle clean-up) is 10. VpsJob.backup marks jobs that write or read
-- a backup archive; the worker runs at most "vps.backup_concurrency_per_node" (default 1) of them
-- at a time on one node.
ALTER TABLE "VpsJob" ADD COLUMN     "backup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 100;

DROP INDEX "VpsJob_status_runAt_idx";
CREATE INDEX "VpsJob_status_priority_runAt_idx" ON "VpsJob"("status", "priority", "runAt");

-- Jobs still waiting get the lane they would have been queued in.
UPDATE "VpsJob" j SET "backup" = true
WHERE j."status" IN ('QUEUED', 'RUNNING')
  AND (j."kind" = 'backup.restore'
    OR (j."kind" = 'snapshot.create' AND EXISTS (
      SELECT 1 FROM "VpsSnapshot" s WHERE s."id"::text = j."payload"->>'snapshotId' AND s."kind" = 'BACKUP')));

UPDATE "VpsJob" j SET "priority" = CASE
    WHEN j."kind" = 'snapshot.create' AND j."payload"->>'auto' = 'true' THEN 10
    WHEN j."kind" = 'firewall.apply' AND j."payload"->>'reason' IN ('anti-spoofing', 'network-policy', 'smtp-policy') THEN 10
    WHEN j."kind" = 'snapshot.delete' AND j."payload"->>'reason' = 'backups_off' THEN 10
    WHEN j."kind" = 'instance.delete' AND j."payload"->>'reason' = 'suspended_expired' THEN 10
    WHEN j."kind" IN ('snapshot.create', 'snapshot.restore', 'snapshot.delete', 'backup.restore') THEN 50
    ELSE 100
  END
WHERE j."status" = 'QUEUED';

-- Optional per-plan disk and network limits. Null = unlimited, which is what every existing plan
-- keeps until staff set a limit.
ALTER TABLE "VpsPlan" ADD COLUMN     "diskReadIops" INTEGER,
ADD COLUMN     "diskReadMBps" INTEGER,
ADD COLUMN     "diskWriteIops" INTEGER,
ADD COLUMN     "diskWriteMBps" INTEGER,
ADD COLUMN     "netRateMbps" INTEGER;
