-- Windows Server for Cloud VPS (staff-only until INRENT holds a Microsoft SPLA licence).
--
-- VpsNodeImage.license: how the OS in a template is licensed. EVALUATION templates (built from
-- Microsoft's evaluation media) may only run staff test servers; LICENSED ones may be offered to
-- customers once "vps.windows.customer_enabled" is turned on. Existing (Linux) mappings stay NONE.
-- VpsImage.minRamMb: smallest plan memory an image runs on (Windows Server 2048 MB).
-- VpsPlan.windowsLicenseMonthlyCents: the SPLA licence add-on per month in paise; null = Windows
-- not sold on that plan. Nothing is priced here.
-- VpsInstance.staffTest: free staff acceptance-test servers; guestSetupStartedAt/guestSetupNote:
-- Windows first-boot setup still running (the server page says so) and how it ended.
CREATE TYPE "VpsImageLicense" AS ENUM ('NONE', 'EVALUATION', 'LICENSED');

ALTER TABLE "VpsImage" ADD COLUMN     "minRamMb" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "VpsInstance" ADD COLUMN     "guestSetupNote" TEXT,
ADD COLUMN     "guestSetupStartedAt" TIMESTAMP(3),
ADD COLUMN     "staffTest" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "VpsNodeImage" ADD COLUMN     "license" "VpsImageLicense" NOT NULL DEFAULT 'NONE';

ALTER TABLE "VpsPlan" ADD COLUMN     "windowsLicenseMonthlyCents" INTEGER;

-- Staff test servers made before the column existed: free servers the admin console created.
UPDATE "VpsInstance" i SET "staffTest" = true
WHERE i."priceMonthlyCents" = 0
  AND EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."action" = 'vps.admin_test_server' AND a."targetId" = i."id"::text);

-- The Windows Server 2022 image. Without a template mapping it cannot be ordered anywhere, and
-- customers never see it unless Windows is opened to them (see docs/cloud-vps.md, "Windows Server").
INSERT INTO "VpsImage" ("id", "slug", "name", "family", "version", "minDiskGb", "minRamMb", "defaultUser", "enabled", "sortOrder", "createdAt")
VALUES (gen_random_uuid(), 'windows-server-2022', 'Windows Server 2022', 'windows', '2022', 40, 2048, 'Administrator', true, 100, now())
ON CONFLICT ("slug") DO NOTHING;
