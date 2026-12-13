-- Cloud VPS abuse monitoring: per-minute connection and packet counts from the collector on the
-- hypervisor (metadata only, never contents), the record of which customer held each public IP and
-- when (kept 5 years for CERT-In), each server's abuse standing, the abuse log, blocklist checks and
-- complaints. Instance and organization ids in the history tables carry no foreign key, so the
-- history stays when a server or customer is deleted.

-- CreateEnum
CREATE TYPE "VpsAbuseLevel" AS ENUM ('GREEN', 'YELLOW', 'RED');

-- CreateEnum
CREATE TYPE "VpsAbuseEventKind" AS ENUM ('SIGNAL', 'ALERT', 'QUARANTINE', 'RELEASE', 'SUSPEND', 'UNSUSPEND', 'BLOCKLIST_LISTED', 'BLOCKLIST_CLEARED', 'COMPLAINT', 'NOTE', 'COLLECTOR');

-- CreateEnum
CREATE TYPE "IpBlocklistState" AS ENUM ('LISTED', 'CLEAN', 'ERROR', 'REFUSED');

-- CreateEnum
CREATE TYPE "VpsAbuseCategory" AS ENUM ('SPAM', 'SCAN', 'BRUTE_FORCE', 'DDOS', 'PHISHING', 'MALWARE', 'COPYRIGHT', 'OTHER');

-- CreateEnum
CREATE TYPE "VpsAbuseComplaintStatus" AS ENUM ('OPEN', 'ACTIONED', 'DISMISSED');

-- CreateTable
CREATE TABLE "VpsNetflowSample" (
    "minute" TIMESTAMP(3) NOT NULL,
    "ip" TEXT NOT NULL,
    "instanceId" UUID,
    "nodeId" UUID,
    "outNew" INTEGER NOT NULL,
    "outTcpNew" INTEGER NOT NULL,
    "outUdpNew" INTEGER NOT NULL,
    "outDistinctDst" INTEGER NOT NULL,
    "inNew" INTEGER NOT NULL,
    "inDistinctSrc" INTEGER NOT NULL,
    "ports" JSONB NOT NULL,
    "topOutPorts" JSONB NOT NULL,
    "topInPorts" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsNetflowSample_pkey" PRIMARY KEY ("ip","minute")
);

-- CreateTable
CREATE TABLE "VpsTapSample" (
    "minute" TIMESTAMP(3) NOT NULL,
    "nodeId" UUID NOT NULL,
    "vmid" TEXT NOT NULL,
    "instanceId" UUID,
    "txPackets" BIGINT NOT NULL,
    "txBytes" BIGINT NOT NULL,
    "rxPackets" BIGINT NOT NULL,
    "rxBytes" BIGINT NOT NULL,
    "smtpDrops" INTEGER NOT NULL,
    "quarantineDrops" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsTapSample_pkey" PRIMARY KEY ("nodeId","vmid","minute")
);

-- CreateTable
CREATE TABLE "VpsIpHolding" (
    "id" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "instanceId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "from" TIMESTAMP(3) NOT NULL,
    "to" TIMESTAMP(3),

    CONSTRAINT "VpsIpHolding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsAbuseState" (
    "instanceId" UUID NOT NULL,
    "score" INTEGER NOT NULL DEFAULT 0,
    "level" "VpsAbuseLevel" NOT NULL DEFAULT 'GREEN',
    "reasons" JSONB NOT NULL DEFAULT '[]',
    "evaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "quarantinedAt" TIMESTAMP(3),
    "quarantineReason" TEXT,
    "quarantinedBy" TEXT,
    "lastAlertLevel" "VpsAbuseLevel",
    "lastAlertAt" TIMESTAMP(3),
    "lastAlertCodes" JSONB,

    CONSTRAINT "VpsAbuseState_pkey" PRIMARY KEY ("instanceId")
);

-- CreateTable
CREATE TABLE "VpsAbuseEvent" (
    "id" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" "VpsAbuseEventKind" NOT NULL,
    "level" "VpsAbuseLevel",
    "instanceId" UUID,
    "organizationId" UUID,
    "ip" TEXT,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "actorUserId" TEXT,

    CONSTRAINT "VpsAbuseEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IpBlocklistStatus" (
    "ip" TEXT NOT NULL,
    "list" TEXT NOT NULL,
    "status" "IpBlocklistState" NOT NULL,
    "detail" TEXT NOT NULL DEFAULT '',
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "listedSince" TIMESTAMP(3),

    CONSTRAINT "IpBlocklistStatus_pkey" PRIMARY KEY ("ip","list")
);

-- CreateTable
CREATE TABLE "VpsAbuseComplaint" (
    "id" UUID NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "occurredAt" TIMESTAMP(3),
    "ip" TEXT NOT NULL,
    "reporter" TEXT NOT NULL,
    "category" "VpsAbuseCategory" NOT NULL,
    "description" TEXT NOT NULL,
    "evidence" TEXT NOT NULL DEFAULT '',
    "status" "VpsAbuseComplaintStatus" NOT NULL DEFAULT 'OPEN',
    "instanceId" UUID,
    "organizationId" UUID,
    "createdBy" TEXT NOT NULL,
    "handledBy" TEXT,
    "handledAt" TIMESTAMP(3),
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsAbuseComplaint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsAbuseCollector" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "lastSeenAt" TIMESTAMP(3),
    "node" TEXT NOT NULL DEFAULT '',
    "logPaused" BOOLEAN NOT NULL DEFAULT false,
    "eventsLostTotal" BIGINT NOT NULL DEFAULT 0,
    "lastLostEventAt" TIMESTAMP(3),
    "silentAlertAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsAbuseCollector_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VpsNetflowSample_instanceId_minute_idx" ON "VpsNetflowSample"("instanceId", "minute");

-- CreateIndex
CREATE INDEX "VpsNetflowSample_minute_idx" ON "VpsNetflowSample"("minute");

-- CreateIndex
CREATE INDEX "VpsTapSample_instanceId_minute_idx" ON "VpsTapSample"("instanceId", "minute");

-- CreateIndex
CREATE INDEX "VpsTapSample_minute_idx" ON "VpsTapSample"("minute");

-- CreateIndex
CREATE INDEX "VpsIpHolding_address_from_idx" ON "VpsIpHolding"("address", "from");

-- CreateIndex
CREATE INDEX "VpsIpHolding_instanceId_idx" ON "VpsIpHolding"("instanceId");

-- CreateIndex
CREATE INDEX "VpsIpHolding_to_idx" ON "VpsIpHolding"("to");

-- CreateIndex
CREATE INDEX "VpsAbuseEvent_createdAt_idx" ON "VpsAbuseEvent"("createdAt");

-- CreateIndex
CREATE INDEX "VpsAbuseEvent_instanceId_createdAt_idx" ON "VpsAbuseEvent"("instanceId", "createdAt");

-- CreateIndex
CREATE INDEX "VpsAbuseEvent_kind_createdAt_idx" ON "VpsAbuseEvent"("kind", "createdAt");

-- CreateIndex
CREATE INDEX "VpsAbuseComplaint_status_receivedAt_idx" ON "VpsAbuseComplaint"("status", "receivedAt");

-- CreateIndex
CREATE INDEX "VpsAbuseComplaint_ip_idx" ON "VpsAbuseComplaint"("ip");

-- CreateIndex
CREATE INDEX "VpsAbuseComplaint_createdAt_idx" ON "VpsAbuseComplaint"("createdAt");

-- AddForeignKey
ALTER TABLE "VpsAbuseState" ADD CONSTRAINT "VpsAbuseState_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Every address held right now gets an open holding, from when its server was created.
INSERT INTO "VpsIpHolding" ("id", "address", "instanceId", "organizationId", "from", "to")
SELECT gen_random_uuid(), a."address", i."id", i."organizationId", i."createdAt", NULL
FROM "VpsIpAddress" a
JOIN "VpsInstance" i ON i."id" = a."instanceId"
WHERE a."status" = 'ASSIGNED';
