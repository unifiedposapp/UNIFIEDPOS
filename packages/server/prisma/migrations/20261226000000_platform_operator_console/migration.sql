-- AlterTable
ALTER TABLE "users" ADD COLUMN     "lastLoginAt" TIMESTAMP(3),
ADD COLUMN     "lastLoginIp" TEXT;

-- AlterTable
ALTER TABLE "platform_payments" ADD COLUMN     "refundedAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "refundedAt" TIMESTAMP(3),
ADD COLUMN     "refundedById" TEXT,
ADD COLUMN     "refundReason" TEXT;

-- CreateTable
CREATE TABLE "error_events" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "stack" TEXT,
    "requestId" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "userId" TEXT,
    "userEmail" TEXT,
    "userRole" TEXT,
    "organizationId" TEXT,
    "organizationName" TEXT,
    "ackedAt" TIMESTAMP(3),
    "ackedById" TEXT,

    CONSTRAINT "error_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "error_events_createdAt_idx" ON "error_events"("createdAt");

-- CreateIndex
CREATE INDEX "error_events_statusCode_createdAt_idx" ON "error_events"("statusCode", "createdAt");

-- CreateIndex
CREATE INDEX "error_events_userId_createdAt_idx" ON "error_events"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "error_events_organizationId_createdAt_idx" ON "error_events"("organizationId", "createdAt");
