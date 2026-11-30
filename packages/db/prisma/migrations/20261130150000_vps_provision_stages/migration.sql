-- Step-by-step build progress for Cloud VPS servers (a new server or a reinstall).
--
-- VpsInstance.provisionStage: the current step (Queued, Preparing disk, Configuring, Starting,
-- First-boot setup, Ready). provisionStartedAt: when the build was requested. provision: a JSON
-- ProvisionTrack (packages/core/src/vpsProvision.ts) with each step's start time, the estimate made
-- when the build started and how the first-boot setup ended.
-- Servers built before this stay null and show no progress bar; a build that is running while this
-- is deployed records the steps it still goes through.
CREATE TYPE "VpsProvisionStage" AS ENUM ('QUEUED', 'PREPARING_DISK', 'CONFIGURING', 'STARTING', 'FIRST_BOOT', 'READY');

ALTER TABLE "VpsInstance" ADD COLUMN     "provision" JSONB,
ADD COLUMN     "provisionStage" "VpsProvisionStage",
ADD COLUMN     "provisionStartedAt" TIMESTAMP(3);
