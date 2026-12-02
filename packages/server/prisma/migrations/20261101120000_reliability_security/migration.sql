-- Reliability + security tier: measurable SLOs, outside-in probes, SLA credits,
-- IP telemetry with anomaly detection and adaptive rate ceilings.
-- Each table below maps 1:1 to a model in schema.prisma.

-- Create model SloTarget
CREATE TABLE "slo_targets" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "sli" TEXT NOT NULL,
  "objective" DOUBLE PRECISION NOT NULL,
  "windowDays" INTEGER NOT NULL DEFAULT 30,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "slo_targets_pkey" PRIMARY KEY ("id")
);

-- Create model SliSample
CREATE TABLE "sli_samples" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "sli" TEXT NOT NULL,
  "bucketStart" TIMESTAMP(3) NOT NULL,
  "totalEvents" INTEGER NOT NULL DEFAULT 0,
  "goodEvents" INTEGER NOT NULL DEFAULT 0,
  "latencyP95Ms" DOUBLE PRECISION,
  "buckets" JSONB,
  "source" TEXT NOT NULL DEFAULT 'process',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "sli_samples_pkey" PRIMARY KEY ("id")
);

-- Create model SloSnapshot
CREATE TABLE "slo_snapshots" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "sli" TEXT NOT NULL,
  "windowDays" INTEGER NOT NULL,
  "windowStart" TIMESTAMP(3) NOT NULL,
  "windowEnd" TIMESTAMP(3) NOT NULL,
  "objective" DOUBLE PRECISION NOT NULL,
  "currentRatio" DOUBLE PRECISION NOT NULL,
  "totalEvents" INTEGER NOT NULL DEFAULT 0,
  "badEvents" INTEGER NOT NULL DEFAULT 0,
  "downtimeSeconds" INTEGER NOT NULL DEFAULT 0,
  "budgetTotalRatio" DOUBLE PRECISION NOT NULL,
  "budgetConsumedRatio" DOUBLE PRECISION NOT NULL,
  "budgetRemainingRatio" DOUBLE PRECISION NOT NULL,
  "burnRateShort" DOUBLE PRECISION NOT NULL,
  "burnRateLong" DOUBLE PRECISION NOT NULL,
  "status" TEXT NOT NULL,
  "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "slo_snapshots_pkey" PRIMARY KEY ("id")
);

-- Create model SloIncident
CREATE TABLE "slo_incidents" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "startedAt" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3),
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "severity" TEXT NOT NULL DEFAULT 'SEV2',
  "summary" TEXT NOT NULL,
  "cause" TEXT,
  "customerImpact" TEXT,
  "slaCreditEligible" BOOLEAN NOT NULL DEFAULT false,
  "reportedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "slo_incidents_pkey" PRIMARY KEY ("id")
);

-- Create model UptimeProbe
CREATE TABLE "uptime_probes" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "region" TEXT,
  "source" TEXT NOT NULL DEFAULT 'outside-in',
  "ok" BOOLEAN NOT NULL,
  "latencyMs" INTEGER NOT NULL DEFAULT 0,
  "httpStatus" INTEGER,
  "checks" JSONB,
  "error" TEXT,
  "certDaysRemaining" INTEGER,
  "probedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "uptime_probes_pkey" PRIMARY KEY ("id")
);

-- Create model SlaCredit
CREATE TABLE "sla_credits" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL,
  "periodEnd" TIMESTAMP(3) NOT NULL,
  "availability" DOUBLE PRECISION NOT NULL,
  "tierCode" TEXT NOT NULL DEFAULT 'enterprise',
  "feeBasis" DECIMAL(14,2) NOT NULL,
  "creditRatio" DOUBLE PRECISION NOT NULL,
  "creditAmount" DECIMAL(14,2) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PROPOSED',
  "note" TEXT,
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "sla_credits_pkey" PRIMARY KEY ("id")
);

-- Create model SecurityEvent
CREATE TABLE "security_events" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT,
  "kind" TEXT NOT NULL,
  "ip" TEXT NOT NULL,
  "country" TEXT,
  "userAgent" TEXT,
  "userId" TEXT,
  "account" TEXT,
  "path" TEXT,
  "weight" INTEGER NOT NULL DEFAULT 1,
  "detail" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "security_events_pkey" PRIMARY KEY ("id")
);

-- Create model IpWindow
CREATE TABLE "ip_windows" (
  "id" TEXT NOT NULL,
  "ip" TEXT NOT NULL,
  "bucketStart" TIMESTAMP(3) NOT NULL,
  "requests" INTEGER NOT NULL DEFAULT 0,
  "rateLimited" INTEGER NOT NULL DEFAULT 0,
  "loginFailures" INTEGER NOT NULL DEFAULT 0,
  "loginSuccesses" INTEGER NOT NULL DEFAULT 0,
  "distinctAccounts" INTEGER NOT NULL DEFAULT 0,
  "distinctOrganizations" INTEGER NOT NULL DEFAULT 0,
  "payments" INTEGER NOT NULL DEFAULT 0,
  "scanProbes" INTEGER NOT NULL DEFAULT 0,
  "blockedHits" INTEGER NOT NULL DEFAULT 0,
  "peakRequestsPerMin" INTEGER NOT NULL DEFAULT 0,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ip_windows_pkey" PRIMARY KEY ("id")
);

-- Create model IpVerdict
CREATE TABLE "ip_verdicts" (
  "id" TEXT NOT NULL,
  "ip" TEXT NOT NULL,
  "score" INTEGER NOT NULL DEFAULT 0,
  "level" TEXT NOT NULL DEFAULT 'LOW',
  "reasons" JSONB,
  "autoBlocked" BOOLEAN NOT NULL DEFAULT false,
  "manual" BOOLEAN NOT NULL DEFAULT false,
  "blockedUntil" TIMESTAMP(3),
  "ceilingRatio" DOUBLE PRECISION NOT NULL DEFAULT 1,
  "hits" INTEGER NOT NULL DEFAULT 0,
  "note" TEXT,
  "updatedById" TEXT,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "ip_verdicts_pkey" PRIMARY KEY ("id")
);

-- Create model AnomalyAlert
CREATE TABLE "anomaly_alerts" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT,
  "rule" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "ip" TEXT,
  "account" TEXT,
  "country" TEXT,
  "score" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "message" TEXT NOT NULL,
  "autoAction" TEXT DEFAULT 'NONE',
  "metadata" JSONB,
  "resolvedById" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "anomaly_alerts_pkey" PRIMARY KEY ("id")
);

-- Create model SecurityBaseline
CREATE TABLE "security_baselines" (
  "id" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'PLATFORM',
  "metric" TEXT NOT NULL,
  "mean" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "stdDev" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "samples" INTEGER NOT NULL DEFAULT 0,
  "windowStart" TIMESTAMP(3) NOT NULL,
  "windowEnd" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "security_baselines_pkey" PRIMARY KEY ("id")
);

-- Indexes / uniqueness (as declared with @@index / @@unique)

CREATE INDEX "slo_targets_scope_idx" ON "slo_targets" ("scope");
CREATE UNIQUE INDEX "slo_targets_scope_sli_key" ON "slo_targets" ("scope", "sli");

CREATE INDEX "sli_samples_sli_bucketStart_idx" ON "sli_samples" ("sli", "bucketStart");
CREATE INDEX "sli_samples_scope_bucketStart_idx" ON "sli_samples" ("scope", "bucketStart");
CREATE UNIQUE INDEX "sli_samples_scope_sli_bucketStart_key" ON "sli_samples" ("scope", "sli", "bucketStart");

CREATE INDEX "slo_snapshots_sli_windowEnd_idx" ON "slo_snapshots" ("sli", "windowEnd");
CREATE INDEX "slo_snapshots_scope_windowDays_idx" ON "slo_snapshots" ("scope", "windowDays");
CREATE UNIQUE INDEX "slo_snapshots_scope_sli_windowDays_windowEnd_key" ON "slo_snapshots" ("scope", "sli", "windowDays", "windowEnd");

CREATE INDEX "slo_incidents_scope_startedAt_idx" ON "slo_incidents" ("scope", "startedAt");
CREATE INDEX "slo_incidents_severity_startedAt_idx" ON "slo_incidents" ("severity", "startedAt");

CREATE INDEX "uptime_probes_scope_probedAt_idx" ON "uptime_probes" ("scope", "probedAt");
CREATE INDEX "uptime_probes_ok_probedAt_idx" ON "uptime_probes" ("ok", "probedAt");

CREATE INDEX "sla_credits_status_periodEnd_idx" ON "sla_credits" ("status", "periodEnd");
CREATE UNIQUE INDEX "sla_credits_organizationId_periodStart_key" ON "sla_credits" ("organizationId", "periodStart");

CREATE INDEX "security_events_ip_createdAt_idx" ON "security_events" ("ip", "createdAt");
CREATE INDEX "security_events_kind_createdAt_idx" ON "security_events" ("kind", "createdAt");
CREATE INDEX "security_events_account_createdAt_idx" ON "security_events" ("account", "createdAt");
CREATE INDEX "security_events_organizationId_createdAt_idx" ON "security_events" ("organizationId", "createdAt");

CREATE INDEX "ip_windows_lastSeenAt_idx" ON "ip_windows" ("lastSeenAt");
CREATE INDEX "ip_windows_bucketStart_idx" ON "ip_windows" ("bucketStart");
CREATE UNIQUE INDEX "ip_windows_ip_bucketStart_key" ON "ip_windows" ("ip", "bucketStart");

CREATE INDEX "ip_verdicts_level_lastSeenAt_idx" ON "ip_verdicts" ("level", "lastSeenAt");
CREATE INDEX "ip_verdicts_blockedUntil_idx" ON "ip_verdicts" ("blockedUntil");
CREATE UNIQUE INDEX "ip_verdicts_ip_key" ON "ip_verdicts" ("ip");

CREATE INDEX "anomaly_alerts_status_createdAt_idx" ON "anomaly_alerts" ("status", "createdAt");
CREATE INDEX "anomaly_alerts_rule_createdAt_idx" ON "anomaly_alerts" ("rule", "createdAt");
CREATE INDEX "anomaly_alerts_ip_createdAt_idx" ON "anomaly_alerts" ("ip", "createdAt");

CREATE INDEX "security_baselines_scope_metric_idx" ON "security_baselines" ("scope", "metric");
CREATE UNIQUE INDEX "security_baselines_scope_metric_windowStart_key" ON "security_baselines" ("scope", "metric", "windowStart");
