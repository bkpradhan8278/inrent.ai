-- Cloud VPS abuse controls.
--
-- Outbound TCP port 25 (SMTP) is now blocked on every server by an INRENT rule at the top of the
-- VM firewall, enforced whatever the customer does with their own rules. Staff can allow it per
-- organization (vpsAllowOutboundSmtp). vpsServerLimit / vpsDailyCreateLimit are per-organization
-- overrides of the ordering limits ("vps.new_org_server_cap" before the first payment, then
-- VPS_MAX_PER_ORG; "vps.daily_create_cap" per rolling 24 hours). vpsNetworkPolicyAt records when
-- staff last changed the SMTP setting, so the janitor can re-push until a push made after it worked.
ALTER TABLE "Organization" ADD COLUMN     "vpsAllowOutboundSmtp" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "vpsDailyCreateLimit" INTEGER,
ADD COLUMN     "vpsNetworkPolicyAt" TIMESTAMP(3),
ADD COLUMN     "vpsServerLimit" INTEGER;

-- Servers built before this migration have no SMTP rule: queue one firewall push for each of them
-- (as the anti-spoofing rollout did). The hourly VPS janitor (reconcileNetworkPolicy) queues it
-- again for any server where no push has succeeded since this migration ran.
INSERT INTO "VpsJob" ("id", "kind", "instanceId", "organizationId", "payload", "maxAttempts")
SELECT gen_random_uuid(), 'firewall.apply', i."id", i."organizationId", '{"reason":"network-policy"}'::jsonb, 12
FROM "VpsInstance" i
WHERE i."deletedAt" IS NULL
  AND i."driverRef" IS NOT NULL
  AND i."status" IN ('RUNNING', 'STOPPED', 'SUSPENDED', 'ERROR');
