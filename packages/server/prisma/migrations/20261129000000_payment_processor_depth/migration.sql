-- AlterTable
ALTER TABLE "disputes" ADD COLUMN     "caseId" TEXT;

-- AlterTable
ALTER TABLE "payouts" ADD COLUMN     "arrivalAt" TIMESTAMP(3),
ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "bankReference" TEXT,
ADD COLUMN     "destinationId" TEXT,
ADD COLUMN     "fee" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "grossAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "method" TEXT NOT NULL DEFAULT 'STANDARD',
ADD COLUMN     "nextRetryAt" TIMESTAMP(3),
ADD COLUMN     "reserveWithheld" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "settlementBatchId" TEXT;

-- CreateTable
CREATE TABLE "processing_plans" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "model" TEXT NOT NULL DEFAULT 'INTERCHANGE_PLUS',
    "markupBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "perTransaction" DECIMAL(8,4) NOT NULL DEFAULT 0,
    "monthlyFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "pciFee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "statementFee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "batchFee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "chargebackFee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "acquirerCode" TEXT,
    "volumeTiers" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedBy" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "processing_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "card_cost_lines" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "planId" TEXT,
    "cardBrand" TEXT,
    "cardType" TEXT,
    "regulated" BOOLEAN NOT NULL DEFAULT false,
    "level" INTEGER NOT NULL DEFAULT 1,
    "interchange" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "scheme" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "acquirerFee" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "platformFee" DECIMAL(10,4) NOT NULL DEFAULT 0,
    "surcharge" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "cashDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "totalCost" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "effectiveBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "estimated" BOOLEAN NOT NULL DEFAULT true,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "card_cost_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "card_charge_details" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "cardBrand" TEXT,
    "cardLast4" TEXT,
    "cardFunding" TEXT,
    "expiryMonth" INTEGER,
    "expiryYear" INTEGER,
    "entryMode" TEXT,
    "authCode" TEXT,
    "aid" TEXT,
    "tvr" TEXT,
    "acquirerRef" TEXT,
    "mid" TEXT,
    "terminalId" TEXT,
    "statementDescriptor" TEXT,
    "cvvResult" TEXT,
    "avsResult" TEXT,
    "threeDSResult" TEXT,
    "liabilityShift" BOOLEAN NOT NULL DEFAULT false,
    "networkToken" BOOLEAN NOT NULL DEFAULT false,
    "accountUpdaterSeq" TEXT,
    "level" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "card_charge_details_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "level_submissions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "lineCount" INTEGER NOT NULL DEFAULT 0,
    "freightAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "dutyAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "taxAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "shippingAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "destinationZip" TEXT,
    "originZip" TEXT,
    "summaryCommodityCode" TEXT,
    "qualifiable" BOOLEAN NOT NULL DEFAULT false,
    "savingsBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "provider" TEXT,
    "providerRef" TEXT,
    "rejection" TEXT,

    CONSTRAINT "level_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "card_methods" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "customerId" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'stripe',
    "providerCustomerId" TEXT,
    "providerToken" TEXT NOT NULL,
    "displayBrand" TEXT,
    "last4" TEXT,
    "expiryMonth" INTEGER,
    "expiryYear" INTEGER,
    "funding" TEXT,
    "networkTokenised" BOOLEAN NOT NULL DEFAULT false,
    "cardholderName" TEXT,
    "billingCountry" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "consentSource" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "expiryNotifiedAt" TIMESTAMP(3),

    CONSTRAINT "card_methods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_mandates" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "cardMethodId" TEXT NOT NULL,
    "customerId" TEXT,
    "type" TEXT NOT NULL,
    "interval" TEXT,
    "amountCap" DECIMAL(10,2),
    "firstAmount" DECIMAL(10,2),
    "notificationDays" INTEGER DEFAULT 3,
    "consentText" TEXT NOT NULL,
    "consentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consentIp" TEXT,
    "consentChannel" TEXT,
    "mandateReference" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "revokedAt" TIMESTAMP(3),
    "revokeReason" TEXT,

    CONSTRAINT "payment_mandates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_programs" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "percent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "capPercent" DOUBLE PRECISION NOT NULL DEFAULT 3,
    "fixedAmount" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "appliesToBrands" TEXT[],
    "excludesFunding" TEXT[],
    "blockedRegions" TEXT[],
    "requiresDisclosure" BOOLEAN NOT NULL DEFAULT true,
    "disclosureText" TEXT NOT NULL,
    "receiptLabel" TEXT NOT NULL,
    "defaultCashPrice" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_programs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispute_cases" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "disputeId" TEXT,
    "paymentId" TEXT NOT NULL,
    "network" TEXT,
    "caseNumber" TEXT,
    "reasonCode" TEXT,
    "reasonLabel" TEXT,
    "category" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "fee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "stage" TEXT NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondBy" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "autoResolved" BOOLEAN NOT NULL DEFAULT false,
    "evidenceCount" INTEGER NOT NULL DEFAULT 0,
    "coveragePercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "representments" INTEGER NOT NULL DEFAULT 0,
    "outcomeNote" TEXT,
    "liabilityShifted" BOOLEAN NOT NULL DEFAULT false,
    "metadata" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dispute_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispute_evidence" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "detail" TEXT,
    "payload" JSONB,
    "fileRef" TEXT,
    "included" BOOLEAN NOT NULL DEFAULT true,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispute_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pre_dispute_alerts" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "networkRef" TEXT,
    "providerRef" TEXT,
    "paymentId" TEXT,
    "acquirerRef" TEXT,
    "cardToken" TEXT,
    "last4" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "alertType" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'STANDARD',
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondBy" TIMESTAMP(3),
    "autoRefundEligible" BOOLEAN NOT NULL DEFAULT false,
    "action" TEXT NOT NULL DEFAULT 'NONE',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "refundedPaymentId" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "rawPayload" JSONB,

    CONSTRAINT "pre_dispute_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payout_destinations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'US',
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "identifierKind" TEXT NOT NULL DEFAULT 'ROUTING_ACCOUNT',
    "identifier" TEXT NOT NULL,
    "bankName" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "supportsInstant" BOOLEAN NOT NULL DEFAULT false,
    "instantFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 1.5,
    "instantFeeFixed" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_destinations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payout_policies" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "frequency" TEXT NOT NULL DEFAULT 'DAILY',
    "weekday" INTEGER DEFAULT 1,
    "cutoffTime" TEXT NOT NULL DEFAULT '23:59',
    "cutoffTimezone" TEXT NOT NULL DEFAULT 'UTC',
    "destinationId" TEXT,
    "instantEnabled" BOOLEAN NOT NULL DEFAULT false,
    "instantFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 1.5,
    "instantFeeFixed" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "nextDayEnabled" BOOLEAN NOT NULL DEFAULT false,
    "nextDayFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "minimumAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reservePercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "reserveDays" INTEGER NOT NULL DEFAULT 0,
    "reserveCap" DECIMAL(12,2),
    "holidayCalendar" JSONB,
    "failedRetryDays" JSONB,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reserve_holds" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "payoutId" TEXT,
    "settlementId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "reason" TEXT NOT NULL DEFAULT 'ROLLING_RESERVE',
    "heldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releaseAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'HELD',
    "releasedAt" TIMESTAMP(3),
    "appliedTo" TEXT,

    CONSTRAINT "reserve_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acquirer_catalog" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "connector" TEXT NOT NULL DEFAULT 'none',
    "countries" TEXT[],
    "cardBrands" TEXT[],
    "supports" TEXT[],
    "markupBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "settledInDays" INTEGER NOT NULL DEFAULT 2,
    "riskTiers" TEXT[],
    "monthlyMinimum" DECIMAL(10,2),
    "status" TEXT NOT NULL DEFAULT 'AVAILABLE',

    CONSTRAINT "acquirer_catalog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acquirer_routes" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "acquirerCode" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "weight" INTEGER NOT NULL DEFAULT 100,
    "mccAllow" TEXT[],
    "brandAllow" TEXT[],
    "countryAllow" TEXT[],
    "monthlyVolumeCap" DECIMAL(14,2),
    "markupBpsOverride" DOUBLE PRECISION,
    "healthStatus" TEXT NOT NULL DEFAULT 'HEALTHY',
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastProbedAt" TIMESTAMP(3),
    "failedOverAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acquirer_routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merchant_applications" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "legalName" TEXT NOT NULL,
    "tradingName" TEXT,
    "entityType" TEXT NOT NULL DEFAULT 'LLC',
    "country" TEXT NOT NULL,
    "taxId" TEXT NOT NULL,
    "registrationNumber" TEXT,
    "mcc" TEXT NOT NULL,
    "mccName" TEXT,
    "vertical" TEXT,
    "estimatedMonthlyVolume" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "averageTicket" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "ticketMax" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "onlineSharePercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "cardNotPresentPercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "establishedMonths" INTEGER NOT NULL DEFAULT 0,
    "beneficialOwners" JSONB,
    "principals" JSONB,
    "bankAccount" TEXT,
    "riskTier" TEXT DEFAULT 'LOW',
    "score" INTEGER DEFAULT 0,
    "declineReasons" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "submittedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "decisionNote" TEXT,
    "mid" TEXT,
    "acquirerCode" TEXT,
    "assignedPlanId" TEXT,
    "screening" JSONB,
    "recheckDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merchant_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "terminal_models" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "formFactor" TEXT NOT NULL DEFAULT 'SMART_TERMINAL',
    "connectivity" TEXT[],
    "os" TEXT,
    "contactless" BOOLEAN NOT NULL DEFAULT true,
    "pinPad" BOOLEAN NOT NULL DEFAULT true,
    "checkedBalance" BOOLEAN NOT NULL DEFAULT false,
    "p2pe" BOOLEAN NOT NULL DEFAULT true,
    "ptsVersion" TEXT,
    "serialFormat" TEXT,
    "msrp" DECIMAL(10,2),
    "monthlyLease" DECIMAL(8,2),
    "warrantyMonths" INTEGER NOT NULL DEFAULT 12,
    "supportedAcquirers" TEXT[],
    "documentationUrl" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ORDERABLE',

    CONSTRAINT "terminal_models_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "terminal_units" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "modelCode" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "assetTag" TEXT,
    "firmware" TEXT,
    "publicKeyRef" TEXT,
    "locationId" TEXT,
    "registerId" TEXT,
    "readerId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'IN_STOCK',
    "provisionedAt" TIMESTAMP(3),
    "activatedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "batteryPercent" INTEGER,
    "warrantyEndsAt" TIMESTAMP(3),
    "leased" BOOLEAN NOT NULL DEFAULT false,
    "monthlyFee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "terminal_units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rma_cases" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "caseNumber" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "symptom" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "shipBy" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "replacementSerial" TEXT,
    "replacementUnitId" TEXT,
    "advanceExchange" BOOLEAN NOT NULL DEFAULT false,
    "chargeable" BOOLEAN NOT NULL DEFAULT false,
    "fee" DECIMAL(8,2) NOT NULL DEFAULT 0,
    "disposition" TEXT,
    "notes" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rma_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_partners" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'ISO',
    "externalRef" TEXT,
    "contactEmail" TEXT,
    "residualBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "tierTable" JSONB,
    "revenueSharePercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "paymentTerms" TEXT NOT NULL DEFAULT 'MONTHLY',
    "payoutThreshold" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "parentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channel_partners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "partner_merchants" (
    "id" TEXT NOT NULL,
    "partnerId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'REFERRAL',
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "volumeBasis" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "partner_merchants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "residual_accruals" (
    "id" TEXT NOT NULL,
    "partnerId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "organizationIds" TEXT[],
    "volume" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "qualifiedVolume" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "bps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "gross" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "chargebackDeductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reserveHeld" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "net" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "status" TEXT NOT NULL DEFAULT 'CALCULATED',
    "approvedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "paymentRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "residual_accruals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "isv_revenue_events" (
    "id" TEXT NOT NULL,
    "partnerId" TEXT,
    "appCode" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "grossAmount" DECIMAL(12,2) NOT NULL,
    "sharePercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "netAmount" DECIMAL(12,2) NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'SUBSCRIPTION',
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAccrualId" TEXT,

    CONSTRAINT "isv_revenue_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "processing_plans_organizationId_status_effectiveFrom_idx" ON "processing_plans"("organizationId", "status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "card_cost_lines_organizationId_createdAt_idx" ON "card_cost_lines"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "card_cost_lines_organizationId_cardBrand_idx" ON "card_cost_lines"("organizationId", "cardBrand");

-- CreateIndex
CREATE UNIQUE INDEX "card_cost_lines_paymentId_key" ON "card_cost_lines"("paymentId");

-- CreateIndex
CREATE INDEX "card_charge_details_organizationId_createdAt_idx" ON "card_charge_details"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "card_charge_details_paymentId_key" ON "card_charge_details"("paymentId");

-- CreateIndex
CREATE INDEX "level_submissions_organizationId_paymentId_idx" ON "level_submissions"("organizationId", "paymentId");

-- CreateIndex
CREATE INDEX "card_methods_organizationId_status_idx" ON "card_methods"("organizationId", "status");

-- CreateIndex
CREATE INDEX "card_methods_customerId_idx" ON "card_methods"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "card_methods_provider_providerToken_key" ON "card_methods"("provider", "providerToken");

-- CreateIndex
CREATE INDEX "payment_mandates_organizationId_status_idx" ON "payment_mandates"("organizationId", "status");

-- CreateIndex
CREATE INDEX "payment_mandates_cardMethodId_idx" ON "payment_mandates"("cardMethodId");

-- CreateIndex
CREATE INDEX "fee_programs_organizationId_kind_status_idx" ON "fee_programs"("organizationId", "kind", "status");

-- CreateIndex
CREATE INDEX "dispute_cases_organizationId_stage_idx" ON "dispute_cases"("organizationId", "stage");

-- CreateIndex
CREATE INDEX "dispute_cases_respondBy_idx" ON "dispute_cases"("respondBy");

-- CreateIndex
CREATE INDEX "dispute_evidence_caseId_idx" ON "dispute_evidence"("caseId");

-- CreateIndex
CREATE INDEX "pre_dispute_alerts_organizationId_status_idx" ON "pre_dispute_alerts"("organizationId", "status");

-- CreateIndex
CREATE INDEX "pre_dispute_alerts_respondBy_idx" ON "pre_dispute_alerts"("respondBy");

-- CreateIndex
CREATE UNIQUE INDEX "pre_dispute_alerts_provider_networkRef_key" ON "pre_dispute_alerts"("provider", "networkRef");

-- CreateIndex
CREATE INDEX "payout_destinations_organizationId_status_idx" ON "payout_destinations"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payout_policies_organizationId_key" ON "payout_policies"("organizationId");

-- CreateIndex
CREATE INDEX "reserve_holds_organizationId_status_releaseAt_idx" ON "reserve_holds"("organizationId", "status", "releaseAt");

-- CreateIndex
CREATE UNIQUE INDEX "acquirer_catalog_code_key" ON "acquirer_catalog"("code");

-- CreateIndex
CREATE INDEX "acquirer_routes_organizationId_enabled_priority_idx" ON "acquirer_routes"("organizationId", "enabled", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "acquirer_routes_organizationId_acquirerCode_key" ON "acquirer_routes"("organizationId", "acquirerCode");

-- CreateIndex
CREATE UNIQUE INDEX "merchant_applications_reference_key" ON "merchant_applications"("reference");

-- CreateIndex
CREATE INDEX "merchant_applications_organizationId_status_idx" ON "merchant_applications"("organizationId", "status");

-- CreateIndex
CREATE INDEX "merchant_applications_riskTier_idx" ON "merchant_applications"("riskTier");

-- CreateIndex
CREATE UNIQUE INDEX "terminal_models_code_key" ON "terminal_models"("code");

-- CreateIndex
CREATE UNIQUE INDEX "terminal_units_serial_key" ON "terminal_units"("serial");

-- CreateIndex
CREATE INDEX "terminal_units_organizationId_status_idx" ON "terminal_units"("organizationId", "status");

-- CreateIndex
CREATE INDEX "terminal_units_modelCode_idx" ON "terminal_units"("modelCode");

-- CreateIndex
CREATE UNIQUE INDEX "rma_cases_caseNumber_key" ON "rma_cases"("caseNumber");

-- CreateIndex
CREATE INDEX "rma_cases_organizationId_status_idx" ON "rma_cases"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "channel_partners_externalRef_key" ON "channel_partners"("externalRef");

-- CreateIndex
CREATE INDEX "channel_partners_kind_status_idx" ON "channel_partners"("kind", "status");

-- CreateIndex
CREATE INDEX "partner_merchants_organizationId_idx" ON "partner_merchants"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "partner_merchants_partnerId_organizationId_key" ON "partner_merchants"("partnerId", "organizationId");

-- CreateIndex
CREATE INDEX "residual_accruals_status_period_idx" ON "residual_accruals"("status", "period");

-- CreateIndex
CREATE UNIQUE INDEX "residual_accruals_partnerId_period_key" ON "residual_accruals"("partnerId", "period");

-- CreateIndex
CREATE INDEX "isv_revenue_events_appCode_period_idx" ON "isv_revenue_events"("appCode", "period");

-- CreateIndex
CREATE INDEX "isv_revenue_events_partnerId_period_idx" ON "isv_revenue_events"("partnerId", "period");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_idempotencyKey_key" ON "payouts"("idempotencyKey");

-- CreateIndex
CREATE INDEX "payouts_organizationId_status_scheduledAt_idx" ON "payouts"("organizationId", "status", "scheduledAt");
