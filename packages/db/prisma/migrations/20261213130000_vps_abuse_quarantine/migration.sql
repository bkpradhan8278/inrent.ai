-- When a server's abuse quarantine was last switched on or off (firewall push pending until then),
-- when staff last released it, and the reasons of the last RED email.
ALTER TABLE "VpsAbuseState" ADD COLUMN "policyChangedAt" TIMESTAMP(3);
ALTER TABLE "VpsAbuseState" ADD COLUMN "releasedAt" TIMESTAMP(3);
ALTER TABLE "VpsAbuseState" ADD COLUMN "lastEmailCodes" JSONB;

-- The newest batch the collector has sent (older resends do not change its state).
ALTER TABLE "VpsAbuseCollector" ADD COLUMN "lastSentAt" TIMESTAMP(3);
