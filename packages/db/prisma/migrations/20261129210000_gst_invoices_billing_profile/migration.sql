-- GST-ready billing (switched off by default; see packages/services/src/gst.ts).
--
-- Invoice: one per successful payment, numbered per Indian financial year, with the tax split and
-- copies of the buyer and seller details as issued. The currency defaults change from "usd" to
-- "inr": the wallet has been in rupees since 20261128050249 and every row written since sets it.
-- InvoiceSequence: the per-financial-year counter. BillingProfile: who invoices are made out to.
--
-- No GST settings rows are written: with none, "gst.enabled" reads as false and purchases charge
-- exactly the credit amount, as before.

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "buyer" JSONB,
ADD COLUMN     "cgstCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "description" TEXT,
ADD COLUMN     "financialYear" TEXT,
ADD COLUMN     "igstCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "placeOfSupply" TEXT,
ADD COLUMN     "sacCode" TEXT,
ADD COLUMN     "seller" JSONB,
ADD COLUMN     "sequence" INTEGER,
ADD COLUMN     "sgstCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "taxCharged" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "taxRateBp" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "taxableCents" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "currency" SET DEFAULT 'inr';

-- AlterTable
ALTER TABLE "Payment" ALTER COLUMN "currency" SET DEFAULT 'inr';

-- CreateTable
CREATE TABLE "InvoiceSequence" (
    "financialYear" TEXT NOT NULL,
    "lastNumber" INTEGER NOT NULL,

    CONSTRAINT "InvoiceSequence_pkey" PRIMARY KEY ("financialYear")
);

-- CreateTable
CREATE TABLE "BillingProfile" (
    "organizationId" UUID NOT NULL,
    "legalName" TEXT NOT NULL,
    "gstin" TEXT,
    "addressLine1" TEXT NOT NULL,
    "addressLine2" TEXT,
    "city" TEXT NOT NULL,
    "postalCode" TEXT NOT NULL,
    "stateCode" TEXT NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingProfile_pkey" PRIMARY KEY ("organizationId")
);

-- Rows from before this migration: the whole amount is the taxable value, issued when created.
UPDATE "Invoice" SET "taxableCents" = "amountCents", "issuedAt" = "createdAt";

-- Invoice.paymentId was a loose reference. Drop any that point nowhere, and keep only the oldest
-- invoice per payment as linked, before it becomes a unique foreign key.
UPDATE "Invoice" i SET "paymentId" = NULL
WHERE i."paymentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Payment" p WHERE p."id" = i."paymentId");
UPDATE "Invoice" i SET "paymentId" = NULL
WHERE i."paymentId" IS NOT NULL AND EXISTS (
  SELECT 1 FROM "Invoice" o WHERE o."paymentId" = i."paymentId" AND (o."createdAt", o."id") < (i."createdAt", i."id"));

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_paymentId_key" ON "Invoice"("paymentId");

-- CreateIndex
CREATE INDEX "Invoice_issuedAt_idx" ON "Invoice"("issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_financialYear_sequence_key" ON "Invoice"("financialYear", "sequence");

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingProfile" ADD CONSTRAINT "BillingProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

