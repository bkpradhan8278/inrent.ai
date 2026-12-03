-- Cloud VPS storage levels: each node metric also records the size of the VM disk storage and the
-- used/total of the backup storage, so placement, snapshots and backups can stop before a storage
-- fills up, and staff are alerted. Additive: older rows keep NULL.

-- AlterTable
ALTER TABLE "VpsNodeMetric" ADD COLUMN     "backupTotalGb" INTEGER,
ADD COLUMN     "backupUsedGb" INTEGER,
ADD COLUMN     "diskTotalGb" INTEGER;
