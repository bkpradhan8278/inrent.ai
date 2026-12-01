-- Cloud VPS: ISO library, boot from ISO, blank servers (no image) and rescue mode.
-- Nothing is seeded: staff add ISOs in Admin -> Cloud VPS -> Images.

-- CreateEnum
CREATE TYPE "VpsBootMode" AS ENUM ('DISK', 'ISO', 'RESCUE');

-- CreateEnum
CREATE TYPE "VpsIsoStatus" AS ENUM ('DOWNLOADING', 'READY', 'FAILED', 'DELETING');

-- AlterTable
ALTER TABLE "VpsInstance" ADD COLUMN     "bootMode" "VpsBootMode" NOT NULL DEFAULT 'DISK',
ADD COLUMN     "isoId" UUID,
ALTER COLUMN "imageId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "VpsIso" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "family" TEXT NOT NULL DEFAULT 'linux',
    "url" TEXT NOT NULL,
    "checksumAlgorithm" TEXT NOT NULL DEFAULT '',
    "checksum" TEXT NOT NULL DEFAULT '',
    "fileName" TEXT NOT NULL,
    "visible" BOOLEAN NOT NULL DEFAULT false,
    "rescue" BOOLEAN NOT NULL DEFAULT false,
    "organizationId" UUID,
    "expiresAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsIso_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsNodeIso" (
    "nodeId" UUID NOT NULL,
    "isoId" UUID NOT NULL,
    "status" "VpsIsoStatus" NOT NULL DEFAULT 'DOWNLOADING',
    "volid" TEXT,
    "sizeBytes" BIGINT,
    "error" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsNodeIso_pkey" PRIMARY KEY ("nodeId","isoId")
);

-- CreateIndex
CREATE UNIQUE INDEX "VpsIso_fileName_key" ON "VpsIso"("fileName");

-- CreateIndex
CREATE INDEX "VpsIso_organizationId_idx" ON "VpsIso"("organizationId");

-- CreateIndex
CREATE INDEX "VpsNodeIso_isoId_idx" ON "VpsNodeIso"("isoId");

-- CreateIndex
CREATE INDEX "VpsInstance_isoId_idx" ON "VpsInstance"("isoId");

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_isoId_fkey" FOREIGN KEY ("isoId") REFERENCES "VpsIso"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsIso" ADD CONSTRAINT "VpsIso_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsNodeIso" ADD CONSTRAINT "VpsNodeIso_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "VpsNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsNodeIso" ADD CONSTRAINT "VpsNodeIso_isoId_fkey" FOREIGN KEY ("isoId") REFERENCES "VpsIso"("id") ON DELETE CASCADE ON UPDATE CASCADE;

