-- Payments-operations depth, part 2.
-- The first pass (20261129000000) created the tables; these are the columns and the
-- one remaining table that the implementation work then needed: card evidence fields
-- on the charge detail (the EMV application cryptogram, which connector issued it and
-- when it was captured), the tiered/flat pricing columns on a processing plan, the
-- gateway provenance a renewal invoice must carry to be refundable, the KYB document
-- set an application is judged on, and the per-merchant tender policy (cash back,
-- cheque guarantee, restricted benefit programs) that the counter enforces.
-- Generated against the shadow database with:
--   npx prisma migrate diff --from-migrations prisma/migrations \
--     --to-schema-datamodel prisma/schema.prisma --shadow-database-url <shadow> --script

-- AlterTable
ALTER TABLE "card_charge_details" ADD COLUMN     "applicationCryptogram" TEXT,
ADD COLUMN     "capturedAt" TIMESTAMP(3),
ADD COLUMN     "provider" TEXT;

-- AlterTable
ALTER TABLE "merchant_applications" ADD COLUMN     "description" TEXT,
ADD COLUMN     "documents" JSONB,
ADD COLUMN     "processingHistory" JSONB,
ADD COLUMN     "terms" JSONB,
ADD COLUMN     "websiteUrl" TEXT;

-- AlterTable
ALTER TABLE "processing_plans" ADD COLUMN     "flatPerTransaction" DECIMAL(8,4),
ADD COLUMN     "flatRatePercent" DECIMAL(6,3),
ADD COLUMN     "midRatePercent" DECIMAL(6,3),
ADD COLUMN     "otherRatePercent" DECIMAL(6,3),
ADD COLUMN     "qualifiedRatePercent" DECIMAL(6,3);

-- AlterTable
ALTER TABLE "subscription_invoices" ADD COLUMN     "cardMethodId" TEXT,
ADD COLUMN     "failureCode" TEXT,
ADD COLUMN     "failureReason" TEXT,
ADD COLUMN     "mandateId" TEXT,
ADD COLUMN     "provider" TEXT,
ADD COLUMN     "providerReference" TEXT;

-- CreateTable
CREATE TABLE "tender_policies" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "cashBack" JSONB,
    "check" JSONB,
    "enabledTenders" TEXT[],
    "requireEligibility" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tender_policies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tender_policies_organizationId_key" ON "tender_policies"("organizationId");
