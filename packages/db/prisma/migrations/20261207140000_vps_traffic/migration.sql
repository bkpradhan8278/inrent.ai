-- Monthly transfer of each server, and the owner's allowance (2026-12-07): every size includes
-- 1 TB a month at 200 Mbit/s.
CREATE TABLE "VpsInstanceTraffic" (
    "instanceId" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "usedBytes" BIGINT NOT NULL DEFAULT 0,
    "counterIn" BIGINT NOT NULL DEFAULT 0,
    "counterOut" BIGINT NOT NULL DEFAULT 0,
    "warnedAt" TIMESTAMP(3),
    "slowedAt" TIMESTAMP(3),
    "rateSynced" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsInstanceTraffic_pkey" PRIMARY KEY ("instanceId")
);

ALTER TABLE "VpsInstanceTraffic" ADD CONSTRAINT "VpsInstanceTraffic_instanceId_fkey"
    FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE "VpsPlan" SET "bandwidthGb" = 1000, "netRateMbps" = 200;
UPDATE "VpsInstance" SET "bandwidthGb" = 1000 WHERE "deletedAt" IS NULL;
