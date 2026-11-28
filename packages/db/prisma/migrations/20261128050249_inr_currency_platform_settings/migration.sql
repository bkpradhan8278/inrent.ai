-- AlterTable
ALTER TABLE "VpsInstance" ADD COLUMN     "priceHourlyCents" INTEGER;

-- AlterTable
ALTER TABLE "VpsPlan" ADD COLUMN     "priceHourlyCents" INTEGER;

-- CreateTable
CREATE TABLE "PlatformSetting" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("key")
);

-- The account currency changes from US dollars to Indian rupees. Every wallet-side amount is
-- converted once at ₹90 per $1 (the initial "fx.usd_inr" rate). Catalog model prices
-- (ModelPrice, currency USD) are provider list prices and stay in dollars; they are converted at
-- the current rate when a request is priced. Payments and invoices keep the amount and currency
-- that was actually charged.
INSERT INTO "PlatformSetting" ("key", "value", "updatedAt") VALUES ('fx.usd_inr', '90', CURRENT_TIMESTAMP);

UPDATE "Organization" SET
  "monthlySpendCapNano"       = "monthlySpendCapNano" * 90,
  "lowBalanceThresholdNano"   = "lowBalanceThresholdNano" * 90,
  "autoRechargeThresholdNano" = "autoRechargeThresholdNano" * 90,
  "autoRechargeAmountNano"    = "autoRechargeAmountNano" * 90;
UPDATE "Membership"        SET "budgetNano" = "budgetNano" * 90 WHERE "budgetNano" IS NOT NULL;
UPDATE "Project"           SET "monthlyBudgetNano" = "monthlyBudgetNano" * 90 WHERE "monthlyBudgetNano" IS NOT NULL;
UPDATE "ApiKey"            SET "spendLimitNano" = "spendLimitNano" * 90 WHERE "spendLimitNano" IS NOT NULL;
UPDATE "AgentVersion"      SET "budgetNano" = "budgetNano" * 90 WHERE "budgetNano" IS NOT NULL;
UPDATE "Request"           SET "providerCostNano" = "providerCostNano" * 90, "userChargeNano" = "userChargeNano" * 90, "marginNano" = "marginNano" * 90;
UPDATE "UsageDaily"        SET "providerCostNano" = "providerCostNano" * 90, "userChargeNano" = "userChargeNano" * 90;
UPDATE "SpendCounter"      SET "spentNano" = "spentNano" * 90;
UPDATE "CreditBalance"     SET "balanceNano" = "balanceNano" * 90;
UPDATE "CreditTransaction" SET "amountNano" = "amountNano" * 90, "balanceAfterNano" = "balanceAfterNano" * 90;
UPDATE "Payment"           SET "creditsNano" = "creditsNano" * 90;
UPDATE "GpuOffer"          SET "pricePerHourNano" = "pricePerHourNano" * 90 WHERE "pricePerHourNano" IS NOT NULL;
UPDATE "Plan"              SET "priceMonthlyCents" = "priceMonthlyCents" * 90 WHERE "priceMonthlyCents" IS NOT NULL;
UPDATE "VpsPlan"           SET "priceMonthlyCents" = "priceMonthlyCents" * 90 WHERE "priceMonthlyCents" IS NOT NULL;
UPDATE "VpsInstance"       SET "priceMonthlyCents" = "priceMonthlyCents" * 90;

-- Cloud VPS launch catalogue, priced by the owner in rupees (paise). Hourly prices are set
-- explicitly; a calendar month never costs more than the monthly price. Older sizes stay in the
-- table for existing servers but can no longer be ordered.
UPDATE "VpsPlan" SET "active" = false
  WHERE "slug" NOT IN ('nano', 'starter', 'basic', 'standard', 'business', 'performance');
INSERT INTO "VpsPlan" ("id", "slug", "name", "category", "vcpu", "ramMb", "diskGb", "bandwidthGb", "priceMonthlyCents", "priceHourlyCents", "tagline", "active", "sortOrder", "updatedAt")
VALUES
  (gen_random_uuid(), 'nano',        'Nano',        'SHARED', 1,  2048,  25,  1000,  52900,   98, 'A sandbox, a bot, a staging box.',            true, 0, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'starter',     'Starter',     'SHARED', 2,  2048,  50,  2000,  87900,  163, 'Small sites and personal projects.',          true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'basic',       'Basic',       'SHARED', 2,  4096,  50,  3000, 104900,  194, 'Production apps with a database alongside.',  true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'standard',    'Standard',    'SHARED', 4,  8192, 100,  5000, 209900,  388, 'Busy APIs, CI runners, small clusters.',      true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'business',    'Business',    'SHARED', 4, 16384, 200,  8000, 349900,  647, 'Databases and memory-hungry services.',       true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'performance', 'Performance', 'SHARED', 8, 32768, 400, 12000, 699900, 1294, 'Analytics, search, inference on CPU.',        true, 5, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name", "category" = EXCLUDED."category", "vcpu" = EXCLUDED."vcpu", "ramMb" = EXCLUDED."ramMb",
  "diskGb" = EXCLUDED."diskGb", "bandwidthGb" = EXCLUDED."bandwidthGb", "priceMonthlyCents" = EXCLUDED."priceMonthlyCents",
  "priceHourlyCents" = EXCLUDED."priceHourlyCents", "tagline" = EXCLUDED."tagline", "active" = true, "sortOrder" = EXCLUDED."sortOrder", "updatedAt" = CURRENT_TIMESTAMP;
UPDATE "VpsPlan" SET "sortOrder" = "sortOrder" + 100 WHERE "active" = false;
