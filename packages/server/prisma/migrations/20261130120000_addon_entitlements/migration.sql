-- Paid add-ons: entitlements gate installation and live adapters; the purchase
-- ledger records platform revenue; the usage models meter USAGE apps. All
-- additive and relation-free so it applies cleanly to a live database.

-- AlterTable: link an installation to its entitlement + snapshot the billing mode
ALTER TABLE "app_installations" ADD COLUMN     "entitlementId" TEXT,
ADD COLUMN     "billingMode" TEXT;

-- CreateTable
CREATE TABLE "app_entitlements" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appCode" TEXT NOT NULL,
    "billingMode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'TRIALING',
    "trialEnd" TIMESTAMP(3),
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "mandateId" TEXT,
    "setupFeePaid" BOOLEAN NOT NULL DEFAULT false,
    "activatedAt" TIMESTAMP(3),
    "deauthorizedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "addon_purchases" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appCode" TEXT NOT NULL,
    "entitlementId" TEXT,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "provider" TEXT NOT NULL DEFAULT 'stripe',
    "providerReference" TEXT,
    "periodCoveredFrom" TIMESTAMP(3),
    "periodCoveredUntil" TIMESTAMP(3),
    "failureCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "addon_purchases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_usage_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appCode" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dedupKey" TEXT,
    "metadata" JSONB,
    "billed" BOOLEAN NOT NULL DEFAULT false,
    "invoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_usage_invoices" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appCode" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL,
    "rate" DECIMAL(14,4) NOT NULL,
    "freeAllowance" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "providerReference" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_usage_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "addon_checkout_sessions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appCode" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "billingMode" TEXT NOT NULL,
    "stripeSessionId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "addon_checkout_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_entitlements_organizationId_appCode_key" ON "app_entitlements"("organizationId", "appCode");

-- CreateIndex
CREATE INDEX "app_entitlements_organizationId_status_idx" ON "app_entitlements"("organizationId", "status");

-- CreateIndex
CREATE INDEX "app_entitlements_currentPeriodEnd_status_idx" ON "app_entitlements"("currentPeriodEnd", "status");

-- CreateIndex
CREATE INDEX "addon_purchases_organizationId_appCode_idx" ON "addon_purchases"("organizationId", "appCode");

-- CreateIndex
CREATE INDEX "addon_purchases_providerReference_idx" ON "addon_purchases"("providerReference");

-- CreateIndex
CREATE UNIQUE INDEX "app_usage_events_organizationId_appCode_dedupKey_key" ON "app_usage_events"("organizationId", "appCode", "dedupKey");

-- CreateIndex
CREATE INDEX "app_usage_events_organizationId_appCode_occurredAt_billed_idx" ON "app_usage_events"("organizationId", "appCode", "occurredAt", "billed");

-- CreateIndex
CREATE INDEX "app_usage_invoices_organizationId_appCode_status_idx" ON "app_usage_invoices"("organizationId", "appCode", "status");

-- CreateIndex
CREATE INDEX "addon_checkout_sessions_stripeSessionId_idx" ON "addon_checkout_sessions"("stripeSessionId");

-- CreateIndex
CREATE INDEX "addon_checkout_sessions_organizationId_appCode_status_idx" ON "addon_checkout_sessions"("organizationId", "appCode", "status");
