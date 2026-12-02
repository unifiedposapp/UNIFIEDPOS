-- Payments-operations follow-up: per-tenant pre-dispute webhook secret and
-- per-partner clawback overrides. All columns are nullable with no default, so
-- an existing row inherits the current behaviour (env-global policy) until an
-- operator opts it in.

-- AlterTable
ALTER TABLE "channel_partners" ADD COLUMN     "chargebackFee" DECIMAL(8,2),
ADD COLUMN     "reservePercent" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "merchant_applications" ADD COLUMN     "preDisputeSecretEncrypted" TEXT;
