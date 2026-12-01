-- Cloud VPS: the VirtIO drivers ISO (virtio-win) attached beside a Windows ISO on blank servers.
-- Nothing is seeded: staff mark a library ISO as the drivers ISO in Admin -> Cloud VPS -> Images.

-- AlterTable
ALTER TABLE "VpsIso" ADD COLUMN     "drivers" BOOLEAN NOT NULL DEFAULT false;
