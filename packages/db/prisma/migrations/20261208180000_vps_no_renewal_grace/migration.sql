-- Cloud VPS: no grace period any more. A server whose renewal the wallet does not cover is powered
-- off at once, so nothing has to remember when a grace started.
ALTER TABLE "VpsInstance" DROP COLUMN "graceStartedAt";
