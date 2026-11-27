-- CreateEnum
CREATE TYPE "VpsSnapshotKind" AS ENUM ('SNAPSHOT', 'BACKUP');

-- CreateEnum
CREATE TYPE "VpsSnapshotStatus" AS ENUM ('CREATING', 'READY', 'RESTORING', 'DELETING', 'ERROR');

-- AlterTable
ALTER TABLE "VpsInstance" ADD COLUMN     "backupsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "VpsSnapshot" (
    "id" UUID NOT NULL,
    "instanceId" UUID NOT NULL,
    "kind" "VpsSnapshotKind" NOT NULL,
    "name" TEXT NOT NULL,
    "status" "VpsSnapshotStatus" NOT NULL DEFAULT 'CREATING',
    "sizeGb" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "driverRef" TEXT,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VpsSnapshot_instanceId_kind_idx" ON "VpsSnapshot"("instanceId", "kind");

-- AddForeignKey
ALTER TABLE "VpsSnapshot" ADD CONSTRAINT "VpsSnapshot_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
