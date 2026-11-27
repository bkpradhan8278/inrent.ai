-- CreateEnum
CREATE TYPE "VpsDriver" AS ENUM ('SIMULATOR', 'PROXMOX');

-- CreateEnum
CREATE TYPE "VpsNodeStatus" AS ENUM ('ONLINE', 'OFFLINE', 'MAINTENANCE', 'ERROR');

-- CreateEnum
CREATE TYPE "VpsCategory" AS ENUM ('SHARED', 'DEDICATED');

-- CreateEnum
CREATE TYPE "VpsInstanceStatus" AS ENUM ('PROVISIONING', 'RUNNING', 'STOPPED', 'SUSPENDED', 'REINSTALLING', 'ERROR', 'DELETING', 'DELETED');

-- CreateEnum
CREATE TYPE "VpsIpStatus" AS ENUM ('FREE', 'ASSIGNED', 'RESERVED', 'QUARANTINE');

-- CreateEnum
CREATE TYPE "VpsJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "VpsRegion" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'IN',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsRegion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsNode" (
    "id" UUID NOT NULL,
    "regionId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "driver" "VpsDriver" NOT NULL,
    "apiUrl" TEXT NOT NULL DEFAULT '',
    "credentialsEnc" TEXT,
    "credentialHint" TEXT,
    "driverConfig" JSONB NOT NULL DEFAULT '{}',
    "status" "VpsNodeStatus" NOT NULL DEFAULT 'OFFLINE',
    "accepting" BOOLEAN NOT NULL DEFAULT true,
    "cpuModel" TEXT NOT NULL DEFAULT '',
    "cpuCores" INTEGER NOT NULL DEFAULT 0,
    "cpuThreads" INTEGER NOT NULL DEFAULT 0,
    "ramMb" INTEGER NOT NULL DEFAULT 0,
    "diskGb" INTEGER NOT NULL DEFAULT 0,
    "cpuOvercommit" DOUBLE PRECISION NOT NULL DEFAULT 3,
    "ramOvercommit" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "reservedRamMb" INTEGER NOT NULL DEFAULT 6144,
    "reservedDiskGb" INTEGER NOT NULL DEFAULT 50,
    "lastSeenAt" TIMESTAMP(3),
    "lastError" TEXT,
    "notes" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsNode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsImage" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "minDiskGb" INTEGER NOT NULL DEFAULT 10,
    "defaultUser" TEXT NOT NULL DEFAULT 'root',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsNodeImage" (
    "nodeId" UUID NOT NULL,
    "imageId" UUID NOT NULL,
    "templateRef" TEXT NOT NULL,

    CONSTRAINT "VpsNodeImage_pkey" PRIMARY KEY ("nodeId","imageId")
);

-- CreateTable
CREATE TABLE "VpsPlan" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "VpsCategory" NOT NULL DEFAULT 'SHARED',
    "vcpu" INTEGER NOT NULL,
    "ramMb" INTEGER NOT NULL,
    "diskGb" INTEGER NOT NULL,
    "bandwidthGb" INTEGER NOT NULL,
    "priceMonthlyCents" INTEGER,
    "tagline" TEXT NOT NULL DEFAULT '',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsInstance" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "createdById" TEXT,
    "nodeId" UUID,
    "regionId" UUID NOT NULL,
    "planId" UUID,
    "imageId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "status" "VpsInstanceStatus" NOT NULL DEFAULT 'PROVISIONING',
    "category" "VpsCategory" NOT NULL DEFAULT 'SHARED',
    "vcpu" INTEGER NOT NULL,
    "ramMb" INTEGER NOT NULL,
    "diskGb" INTEGER NOT NULL,
    "bandwidthGb" INTEGER NOT NULL,
    "driverRef" TEXT,
    "firewallEnabled" BOOLEAN NOT NULL DEFAULT true,
    "suspendedReason" TEXT,
    "lastError" TEXT,
    "priceMonthlyCents" INTEGER NOT NULL,
    "billedThrough" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "VpsInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsIpAddress" (
    "id" UUID NOT NULL,
    "regionId" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "gateway" TEXT,
    "prefixLen" INTEGER NOT NULL DEFAULT 24,
    "version" INTEGER NOT NULL DEFAULT 4,
    "status" "VpsIpStatus" NOT NULL DEFAULT 'FREE',
    "instanceId" UUID,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "rdns" TEXT NOT NULL DEFAULT '',
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsIpAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsSshKey" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsSshKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsInstanceSshKey" (
    "instanceId" UUID NOT NULL,
    "sshKeyId" UUID NOT NULL,

    CONSTRAINT "VpsInstanceSshKey_pkey" PRIMARY KEY ("instanceId","sshKeyId")
);

-- CreateTable
CREATE TABLE "VpsFirewallRule" (
    "id" UUID NOT NULL,
    "instanceId" UUID NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'in',
    "action" TEXT NOT NULL DEFAULT 'accept',
    "protocol" TEXT NOT NULL,
    "portRange" TEXT NOT NULL DEFAULT '',
    "sourceCidr" TEXT NOT NULL DEFAULT '0.0.0.0/0',
    "note" TEXT NOT NULL DEFAULT '',
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsFirewallRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsJob" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "instanceId" UUID,
    "organizationId" UUID,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "status" "VpsJobStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsInstanceMetric" (
    "instanceId" UUID NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cpuPct" DOUBLE PRECISION NOT NULL,
    "ramPct" DOUBLE PRECISION NOT NULL,
    "diskPct" DOUBLE PRECISION NOT NULL,
    "netInKbps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "netOutKbps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "simulated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "VpsInstanceMetric_pkey" PRIMARY KEY ("instanceId","ts")
);

-- CreateTable
CREATE TABLE "VpsNodeMetric" (
    "nodeId" UUID NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cpuPct" DOUBLE PRECISION NOT NULL,
    "ramUsedMb" INTEGER NOT NULL,
    "diskUsedGb" INTEGER NOT NULL,
    "load1" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "simulated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "VpsNodeMetric_pkey" PRIMARY KEY ("nodeId","ts")
);

-- CreateIndex
CREATE UNIQUE INDEX "VpsRegion_slug_key" ON "VpsRegion"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "VpsNode_name_key" ON "VpsNode"("name");

-- CreateIndex
CREATE INDEX "VpsNode_regionId_idx" ON "VpsNode"("regionId");

-- CreateIndex
CREATE UNIQUE INDEX "VpsImage_slug_key" ON "VpsImage"("slug");

-- CreateIndex
CREATE INDEX "VpsNodeImage_imageId_idx" ON "VpsNodeImage"("imageId");

-- CreateIndex
CREATE UNIQUE INDEX "VpsPlan_slug_key" ON "VpsPlan"("slug");

-- CreateIndex
CREATE INDEX "VpsInstance_organizationId_deletedAt_idx" ON "VpsInstance"("organizationId", "deletedAt");

-- CreateIndex
CREATE INDEX "VpsInstance_nodeId_idx" ON "VpsInstance"("nodeId");

-- CreateIndex
CREATE INDEX "VpsInstance_status_idx" ON "VpsInstance"("status");

-- CreateIndex
CREATE UNIQUE INDEX "VpsIpAddress_address_key" ON "VpsIpAddress"("address");

-- CreateIndex
CREATE INDEX "VpsIpAddress_regionId_status_idx" ON "VpsIpAddress"("regionId", "status");

-- CreateIndex
CREATE INDEX "VpsIpAddress_instanceId_idx" ON "VpsIpAddress"("instanceId");

-- CreateIndex
CREATE UNIQUE INDEX "VpsSshKey_organizationId_fingerprint_key" ON "VpsSshKey"("organizationId", "fingerprint");

-- CreateIndex
CREATE INDEX "VpsFirewallRule_instanceId_idx" ON "VpsFirewallRule"("instanceId");

-- CreateIndex
CREATE INDEX "VpsJob_status_runAt_idx" ON "VpsJob"("status", "runAt");

-- CreateIndex
CREATE INDEX "VpsJob_instanceId_status_idx" ON "VpsJob"("instanceId", "status");

-- AddForeignKey
ALTER TABLE "VpsNode" ADD CONSTRAINT "VpsNode_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "VpsRegion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsNodeImage" ADD CONSTRAINT "VpsNodeImage_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "VpsNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsNodeImage" ADD CONSTRAINT "VpsNodeImage_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "VpsImage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "VpsNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "VpsRegion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_planId_fkey" FOREIGN KEY ("planId") REFERENCES "VpsPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "VpsImage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsIpAddress" ADD CONSTRAINT "VpsIpAddress_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "VpsRegion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsIpAddress" ADD CONSTRAINT "VpsIpAddress_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsSshKey" ADD CONSTRAINT "VpsSshKey_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstanceSshKey" ADD CONSTRAINT "VpsInstanceSshKey_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstanceSshKey" ADD CONSTRAINT "VpsInstanceSshKey_sshKeyId_fkey" FOREIGN KEY ("sshKeyId") REFERENCES "VpsSshKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsFirewallRule" ADD CONSTRAINT "VpsFirewallRule_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsJob" ADD CONSTRAINT "VpsJob_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstanceMetric" ADD CONSTRAINT "VpsInstanceMetric_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsNodeMetric" ADD CONSTRAINT "VpsNodeMetric_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "VpsNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
