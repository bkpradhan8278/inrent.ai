-- Data only: no schema change.
--
-- The VPS firewall now always enforces IP/MAC anti-spoofing (Proxmox ipfilter + macfilter, with the
-- server's own addresses in the ipfilter-net0 IP set), even when a customer turns their rules off.
-- Servers created before that change were configured without it, so queue one firewall push for
-- each of them. The worker runs these like any other job; servers on simulator nodes just accept it.
--
-- Twelve attempts (the back-off doubles from 15 s: about 8.5 hours) so a node that is offline when
-- the worker first picks these up does not fail them all within a minute; the hourly VPS janitor
-- (reconcileAntiSpoofing) queues the push again for any server where none has succeeded since.
-- ERROR servers that still have a VM (a failed delete leaves it running with its address) are
-- included: they need the filter as much as any other.
INSERT INTO "VpsJob" ("id", "kind", "instanceId", "organizationId", "payload", "maxAttempts")
SELECT gen_random_uuid(), 'firewall.apply', i."id", i."organizationId", '{"reason":"anti-spoofing"}'::jsonb, 12
FROM "VpsInstance" i
WHERE i."deletedAt" IS NULL
  AND i."driverRef" IS NOT NULL
  AND i."status" IN ('RUNNING', 'STOPPED', 'SUSPENDED', 'ERROR');
