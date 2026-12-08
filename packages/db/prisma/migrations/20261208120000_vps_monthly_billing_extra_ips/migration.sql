-- Cloud VPS: servers are paid a month in advance, and may have extra public IPv4 addresses.

-- AlterTable
ALTER TABLE "VpsInstance"
  ADD COLUMN "billingAnchorAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "periodPriceCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "backupsPaidThrough" TIMESTAMP(3),
  ADD COLUMN "backupsPriceCents" INTEGER,
  ADD COLUMN "graceStartedAt" TIMESTAMP(3),
  ADD COLUMN "orderRefundedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "VpsIpAddress"
  ADD COLUMN "paidThrough" TIMESTAMP(3),
  ADD COLUMN "priceMonthlyCents" INTEGER,
  ADD COLUMN "configuredAt" TIMESTAMP(3),
  ADD COLUMN "configNote" TEXT;

-- CreateIndex
CREATE INDEX "VpsInstance_billedThrough_idx" ON "VpsInstance"("billedThrough");

-- Servers from before (deleted ones and free staff test servers): their first month starts where
-- hourly billing stopped.
UPDATE "VpsInstance" SET "billingAnchorAt" = "billedThrough", "periodPriceCents" = "priceMonthlyCents";
