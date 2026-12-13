-- When a server's abuse quarantine was last switched on or off (firewall push pending until then).
ALTER TABLE "VpsAbuseState" ADD COLUMN "policyChangedAt" TIMESTAMP(3);
