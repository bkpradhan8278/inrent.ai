-- Cloud VPS custom servers and coupons/offers. Custom servers have no plan: they take a priced
-- shared plan's transfer and disk/network limits (limitsPlanId). Servers record their list price
-- and any running discount (cleared by the expiry job when it ends). VpsCoupon holds coupons (a
-- code) and automatic offers (no code); VpsCouponRedemption is one server ordered with one.
-- Additive: existing servers keep NULL (no discount, list price = price).

-- CreateEnum
CREATE TYPE "VpsCouponKind" AS ENUM ('PERCENT', 'FIXED');

-- AlterTable
ALTER TABLE "VpsInstance" ADD COLUMN     "couponId" UUID,
ADD COLUMN     "discountCents" INTEGER,
ADD COLUMN     "discountEndsAt" TIMESTAMP(3),
ADD COLUMN     "discountPct" INTEGER,
ADD COLUMN     "limitsPlanId" UUID,
ADD COLUMN     "listPriceHourlyCents" INTEGER,
ADD COLUMN     "listPriceMonthlyCents" INTEGER;

-- CreateTable
CREATE TABLE "VpsCoupon" (
    "id" UUID NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "kind" "VpsCouponKind" NOT NULL,
    "percentOff" INTEGER,
    "amountOffCents" INTEGER,
    "durationMonths" INTEGER,
    "autoApply" BOOLEAN NOT NULL DEFAULT false,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "maxRedemptions" INTEGER,
    "perOrgLimit" INTEGER NOT NULL DEFAULT 1,
    "newCustomersOnly" BOOLEAN NOT NULL DEFAULT false,
    "planSlugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allowCustom" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VpsCoupon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VpsCouponRedemption" (
    "id" UUID NOT NULL,
    "couponId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" TEXT,
    "instanceId" UUID NOT NULL,
    "kind" "VpsCouponKind" NOT NULL,
    "percentOff" INTEGER,
    "amountOffCents" INTEGER,
    "durationMonths" INTEGER,
    "listMonthlyCents" INTEGER NOT NULL,
    "discountCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VpsCouponRedemption_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VpsCoupon_code_key" ON "VpsCoupon"("code");

-- CreateIndex
CREATE INDEX "VpsCoupon_autoApply_active_idx" ON "VpsCoupon"("autoApply", "active");

-- CreateIndex
CREATE UNIQUE INDEX "VpsCouponRedemption_instanceId_key" ON "VpsCouponRedemption"("instanceId");

-- CreateIndex
CREATE INDEX "VpsCouponRedemption_couponId_organizationId_idx" ON "VpsCouponRedemption"("couponId", "organizationId");

-- CreateIndex
CREATE INDEX "VpsCouponRedemption_couponId_userId_idx" ON "VpsCouponRedemption"("couponId", "userId");

-- CreateIndex
CREATE INDEX "VpsCouponRedemption_organizationId_idx" ON "VpsCouponRedemption"("organizationId");

-- CreateIndex
CREATE INDEX "VpsInstance_discountEndsAt_idx" ON "VpsInstance"("discountEndsAt");

-- CreateIndex
CREATE INDEX "VpsInstance_couponId_idx" ON "VpsInstance"("couponId");

-- CreateIndex
CREATE INDEX "VpsInstance_limitsPlanId_idx" ON "VpsInstance"("limitsPlanId");

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_limitsPlanId_fkey" FOREIGN KEY ("limitsPlanId") REFERENCES "VpsPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "VpsCoupon"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsCouponRedemption" ADD CONSTRAINT "VpsCouponRedemption_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "VpsCoupon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsCouponRedemption" ADD CONSTRAINT "VpsCouponRedemption_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VpsCouponRedemption" ADD CONSTRAINT "VpsCouponRedemption_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "VpsInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
