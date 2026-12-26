// ─── Observability (§39) ──────────────────────────────────────────────────
// Env-gated so there are zero hard dependencies and zero cost when unused:
//  • Sentry error tracking — initialised only when SENTRY_DSN is set, loaded via
//    a *variable* dynamic import so TypeScript does not require @sentry/node to
//    be installed to compile. Install it (`npm i @sentry/node`) to activate.
//  • Lightweight in-process request metrics rendered in Prometheus text format
//    at GET /api/metrics (optionally token-gated via METRICS_TOKEN).

import { Request, Response, NextFunction } from 'express';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { latencyBudgetMs } from './slo.js';

let requestsTotal = 0;
let errorsTotal = 0;
const byClass: Record<string, number> = {};
const startedAt = Date.now();

// ─── Latency histogram + load signals (§39 / SLO) ──────────────────────────
// Counters alone cannot answer a p95 objective, and a p95 computed by averaging
// minute-level percentiles is mathematically wrong. These are Prometheus-style
// cumulative buckets, so the SLO rollup can merge a whole window and take ONE
// percentile from it. Bounds in ms, chosen around the published p95 budget.
// The histogram is fed only by *eligible* traffic (see the measurement classes
// below): a health check that answers in 2 ms is not a promise about user
// requests, and a request we refused was never served at all.
const BASE_LATENCY_BOUNDS = [10, 25, 50, 100, 150, 250, 500, 1000, 2500, 5000, 10000];
// The published p95 budget has to be one of the bounds. A request served in
// 300 ms against a 400 ms promise otherwise lands in the 500 ms bucket, and a
// cumulative histogram can only be read at its bounds - so the honest reading
// ("did it beat 400 ms?") collapses to "nothing under 250 ms did", which would
// burn latency error budget on traffic that met the commitment. slo.ts has no
// imports, so taking the arithmetic from it here introduces no cycle.
const BUDGET_BOUND = Math.max(10, Math.round(latencyBudgetMs()));
const LATENCY_BOUNDS = [...new Set([...BASE_LATENCY_BOUNDS, BUDGET_BOUND])].sort((a, b) => a - b);
const latencyCumulative: Record<string, number> = {};
for (const b of LATENCY_BOUNDS) latencyCumulative[String(b)] = 0;
let latencyCount = 0;
let latencySumMs = 0;

let inFlight = 0;
let throttledTotal = 0;
// Orchestrator/CDN probes and metrics scrapes arrive every few seconds per
// node and always succeed. Left in the availability SLI they would flatter the
// number at night, when a handful of probes outvotes real traffic - so they are
// counted separately and excluded from the ratio.
let probeTotal = 0;
const PROBE_PATHS = new Set(['/api/health', '/api/ready', '/api/metrics']);

// Measurement classes required by /legal/sla §2, which promises that monitoring
// endpoints and requests rejected by rate limiting or abuse prevention are
// excluded from measurement. Three mutually exclusive counters make that
// sentence arithmetically true instead of aspirational: if shed traffic and
// probe traffic were merely subtracted from one shared total, an address
// hammering /api/health until it is throttled would double-count the same
// request in both exclusions and could push the eligible denominator negative
// (which reads as "no traffic", i.e. healthy). Every response lands in exactly
// one bucket, decided at finish time, when the status is finally known.
let eligibleTotal = 0; // served or failed user traffic - the SLI denominator
let eligibleGoodTotal = 0; // eligible and not a server-side failure
let shedTotal = 0; // 429 on user traffic - a working control, not downtime
let maintenanceTotal = 0; // 503 from the platform off switch - a decision, not downtime
let probeExcludedTotal = 0; // any response on a monitoring path

function isProbePath(path: string): boolean {
  const bare = path.split('?')[0];
  return (
    PROBE_PATHS.has(bare) ||
    bare === '/api/v1/health' ||
    bare === '/api/v1/ready' ||
    bare === '/api/v1/metrics' ||
    // The status probe is how the SPA learns maintenance ended. Counting it as user
    // traffic would make a maintenance window look *healthy* here and an outage in
    // the tenant ratio at the same time, which is the opposite of honest.
    bare === '/api/status' ||
    bare === '/api/v1/status'
  );
}
// Rolling per-minute traffic, so the adaptive limiter can see 429 pressure
// without a database round trip on every request.
const minuteRing: Array<{ minute: number; requests: number; throttled: number }> = [];
const RING_MINUTES = 10;

let loopDelay: ReturnType<typeof monitorEventLoopDelay> | null = null;
try {
  loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
} catch {
  loopDelay = null; // unsupported platform - load shedding falls back to concurrency
}

/** Mean event-loop lag in ms over the recent window (0 when unavailable). */
export function eventLoopDelayMs(): number {
  if (!loopDelay) return 0;
  // A histogram that has not sampled yet - immediately after boot, or on a
  // platform whose timer never ticks while the process is idle - reports NaN.
  // NaN is not a legal Prometheus sample value: written into the exposition it
  // invalidates the whole /api/metrics scrape, which would take the SLO and
  // security gauges down with it exactly when an operator needs them.
  const mean = Number(loopDelay.mean);
  if (!Number.isFinite(mean)) return 0;
  return Number((mean / 1_000_000).toFixed(2));
}

function recordMinute(outcome: 'request' | 'throttled'): void {
  const minute = Math.floor(Date.now() / 60_000);
  let last = minuteRing[minuteRing.length - 1];
  if (!last || last.minute !== minute) {
    minuteRing.push({ minute, requests: 0, throttled: 0 });
    last = minuteRing[minuteRing.length - 1];
    while (minuteRing.length > RING_MINUTES) minuteRing.shift();
  }
  if (outcome === 'request') last.requests++;
  else last.throttled++;
}

/** Traffic over the last `minutes` whole minutes (used by the adaptive ceiling). */
export function recentTraffic(minutes = 1): { requests: number; throttled: number } {
  const cutoff = Math.floor(Date.now() / 60_000) - Math.max(1, minutes) + 1;
  let requests = 0;
  let throttled = 0;
  for (const m of minuteRing) {
    if (m.minute < cutoff) continue;
    requests += m.requests;
    throttled += m.throttled;
  }
  return { requests, throttled };
}

/** Requests currently being served by this process. */
export function inflightCount(): number {
  return inFlight;
}

/**
 * The cumulative counters at one instant. sampleWindow() diffs two of these,
 * so the shape has to carry every class the SLA needs - including the four
 * measurement classes. Keeping it as a named type rather than `ReturnType<typeof
 * sampleWindow>` matters: the delta shape is not the cumulative shape, and
 * confusing them silently produced NaN on the first sample after boot.
 */
type Cumulative = {
  requests: number;
  errors5xx: number;
  throttled: number;
  probes: number;
  eligible: number;
  eligibleGood: number;
  shed: number;
  maintenance: number;
  probeExcluded: number;
  byClass: Record<string, number>;
  latencyBuckets: Record<string, number>;
  latencyCount: number;
  latencySumMs: number;
  payments: { total: number; failures: number };
  sync: { received: number; applied: number; failed: number };
};

function cumulativeNow(): Cumulative {
  return {
    requests: requestsTotal,
    errors5xx: errorsTotal,
    throttled: throttledTotal,
    probes: probeTotal,
    eligible: eligibleTotal,
    eligibleGood: eligibleGoodTotal,
    shed: shedTotal,
    maintenance: maintenanceTotal,
    probeExcluded: probeExcludedTotal,
    byClass: { ...byClass },
    latencyBuckets: { ...latencyCumulative },
    latencyCount,
    latencySumMs,
    payments: { total: paymentsTotal, failures: paymentFailuresTotal },
    sync: { received: syncReceivedTotal, applied: syncAppliedTotal, failed: syncFailedTotal },
  };
}

/**
 * Deltas since the previous call - the durable-SLI hook. Counters here are
 * cumulative and process-local, so anything that needs a 30-day window has to
 * be flushed out of them periodically; this is that seam. First call returns
 * everything since boot.
 */
export function sampleWindow(): {
  requests: number;
  errors5xx: number;
  throttled: number;
  probes: number;
  /** Mutually exclusive classes of responses, the ones the SLA actually measures. */
  measurement: {
    /** Eligible user traffic: the availability SLI denominator. */
    eligible: number;
    /** Eligible traffic that did not fail server-side. */
    eligibleGood: number;
    /** Eligible traffic that failed server-side (429s and probes never appear here). */
    eligibleBad: number;
    shed: number;
    /** Requests stopped by the platform maintenance switch: excluded, per /legal/sla section 4. */
    maintenance: number;
    probe: number;
  };
  byClass: Record<string, number>;
  latencyBuckets: Record<string, number>;
  latencyCount: number;
  latencySumMs: number;
  payments: { total: number; failures: number };
  sync: { received: number; applied: number; failed: number };
} {
  const prev = previousSample;
  const now = cumulativeNow();
  previousSample = now;

  const classDeltas: Record<string, number> = {};
  for (const [cls, n] of Object.entries(now.byClass)) classDeltas[cls] = n - (prev.byClass[cls] || 0);
  const bucketDeltas: Record<string, number> = {};
  for (const [le, n] of Object.entries(now.latencyBuckets)) bucketDeltas[le] = n - (prev.latencyBuckets[le] || 0);

  const eligible = now.eligible - prev.eligible;
  const eligibleGood = now.eligibleGood - prev.eligibleGood;

  return {
    requests: now.requests - prev.requests,
    errors5xx: now.errors5xx - prev.errors5xx,
    throttled: now.throttled - prev.throttled,
    probes: now.probes - prev.probes,
    measurement: {
      eligible,
      eligibleGood,
      eligibleBad: Math.max(0, eligible - eligibleGood),
      shed: now.shed - prev.shed,
      maintenance: now.maintenance - prev.maintenance,
      probe: now.probeExcluded - prev.probeExcluded,
    },
    byClass: classDeltas,
    latencyBuckets: bucketDeltas,
    latencyCount: now.latencyCount - prev.latencyCount,
    latencySumMs: Number((now.latencySumMs - prev.latencySumMs).toFixed(2)),
    payments: {
      total: now.payments.total - prev.payments.total,
      failures: now.payments.failures - prev.payments.failures,
    },
    sync: {
      received: now.sync.received - prev.sync.received,
      applied: now.sync.applied - prev.sync.applied,
      failed: now.sync.failed - prev.sync.failed,
    },
  };
}

function emptySample(): Cumulative {
  return {
    requests: 0,
    errors5xx: 0,
    throttled: 0,
    probes: 0,
    eligible: 0,
    eligibleGood: 0,
    shed: 0,
    maintenance: 0,
    probeExcluded: 0,
    byClass: {},
    latencyBuckets: Object.fromEntries(LATENCY_BOUNDS.map((b) => [String(b), 0])),
    latencyCount: 0,
    latencySumMs: 0,
    payments: { total: 0, failures: 0 },
    sync: { received: 0, applied: 0, failed: 0 },
  };
}
let previousSample: Cumulative = emptySample();

/** Initialise Sentry if configured. Safe no-op otherwise. */
export async function initObservability(): Promise<void> {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  try {
    // Variable specifier => TS leaves this as a runtime-only dynamic import.
    const moduleName = process.env.SENTRY_MODULE || '@sentry/node';
    const Sentry: any = await import(moduleName);
    Sentry.init({
      dsn,
      environment: process.env.NODE_ENV || 'development',
      tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0),
    });
    console.log('[observability] Sentry initialized');
  } catch {
    console.warn('[observability] SENTRY_DSN is set but the Sentry SDK could not be loaded. Run: npm i @sentry/node');
  }
}

/**
 * Report an uncaught error to Sentry (no-op when unconfigured). The optional
 * context attaches the acting account, request id and route, so a Sentry issue
 * answers "who hit it" the same way the /api/platform/errors feed does instead of
 * showing an anonymous stack.
 */
export function captureException(
  err: unknown,
  context?: {
    user?: { id?: string | null; email?: string | null; role?: string | null } | null;
    requestId?: string | null;
    method?: string;
    path?: string;
    statusCode?: number;
  },
): void {
  if (!process.env.SENTRY_DSN) return;
  const moduleName = process.env.SENTRY_MODULE || '@sentry/node';
  import(moduleName).then((S: any) => {
    const tags: Record<string, string> = {};
    if (context?.requestId) tags.requestId = String(context.requestId);
    if (context?.method) tags.method = String(context.method);
    if (context?.path) tags.route = String(context.path).split('?')[0];
    if (context?.statusCode) tags.statusCode = String(context.statusCode);
    const user = context?.user;
    if (!user?.id && !Object.keys(tags).length) {
      S.captureException?.(err);
      return;
    }
    if (typeof S.withScope !== 'function') {
      S.captureException?.(err);
      return;
    }
    S.withScope((scope: any) => {
      if (user?.id) scope.setUser?.({ id: user.id, email: user.email ?? undefined });
      if (Object.keys(tags).length) scope.setTags?.(tags);
      if (user?.role) scope.setTag?.('userRole', String(user.role));
      S.captureException?.(err);
    });
  }).catch(() => { /* ignore */ });
}

/** Counts requests, status classes, latency buckets and in-flight load. Mount early. */
export function metricsMiddleware(_req: Request, res: Response, next: NextFunction): void {
  requestsTotal++;
  inFlight++;
  recordMinute('request');
  const probe = isProbePath(_req.originalUrl || _req.url || '');
  if (probe) probeTotal++;
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    inFlight = Math.max(0, inFlight - 1);
    const cls = `${String(res.statusCode)[0]}xx`;
    byClass[cls] = (byClass[cls] || 0) + 1;
    // The gate marks its own rejections, because a 503 that was decided is not a
    // 503 that happened: it must not raise the error rate or burn an error budget.
    const stopped = (res as { maintenanceRejection?: boolean }).maintenanceRejection === true;
    if (res.statusCode >= 500 && !stopped) errorsTotal++;
    if (res.statusCode === 429) {
      throttledTotal++;
      recordMinute('throttled');
    }
    // Exactly one measurement class per response, in the order the SLA states
    // the exclusions: monitoring traffic first, then deliberate rejections.
    if (probe) probeExcludedTotal++;
    else if (stopped) maintenanceTotal++;
    else if (res.statusCode === 429) shedTotal++;
    else {
      eligibleTotal++;
      if (res.statusCode < 500) eligibleGoodTotal++;
    }
    // Duration is recorded for eligible traffic only, so the p95 objective
    // describes requests we actually undertook to serve.
    if (probe || stopped || res.statusCode === 429) return;
    const ms = Number((process.hrtime.bigint() - started) / 1_000_000n);
    latencySumMs += ms;
    latencyCount++;
    for (const b of LATENCY_BOUNDS) {
      if (ms <= b) latencyCumulative[String(b)]++;
    }
  });
  next();
}

/** True when the caller is allowed to scrape /metrics. */
export function metricsAuthorized(req: Request): boolean {
  const token = process.env.METRICS_TOKEN;
  if (!token) return true; // no token configured => open (keep it off the public internet)
  const header = req.headers.authorization;
  if (typeof header === 'string' && header === `Bearer ${token}`) return true;
  return req.query.token === token;
}

// ─── Money-path + offline-sync counters (§39) ─────────────────────────────
// In-process, dependency-free counters for the events that matter most to a
// payments business (authorisations/captures/refunds + settled volume) and the
// offline sync pipeline. Surfaced in Prometheus text at /api/metrics and as a
// JSON snapshot for the observability dashboard.

let paymentsTotal = 0;
let paymentFailuresTotal = 0;
let capturesTotal = 0;
let refundsTotal = 0;
let settledVolumeCents = 0;
let refundedVolumeCents = 0;
let syncReceivedTotal = 0;
let syncAppliedTotal = 0;
let syncFailedTotal = 0;
const paymentsByMethod: Record<string, number> = {};
const paymentsByOutcome: Record<string, number> = {};

/**
 * Gateway outcomes. `declined` is deliberately its own outcome rather than a kind
 * of `failed`. SLA §1 promises payment requests "reaching a terminal,
 * non-infrastructural state (approved, declined, or cleanly failed over)", so a
 * card its issuer refused is an answer the Service produced, not an answer it
 * failed to produce - and only `failed` is charged against that promise. The
 * payment ledger already agrees: declines are stored with status DECLINED, so
 * filing the same event as a failure here would give one outcome two opposite
 * meanings on one screen.
 */
export type PaymentOutcome = 'succeeded' | 'declined' | 'failed' | 'captured' | 'refunded';

/**
 * Record a payment-provider outcome and (optionally) its volume in minor units
 * (cents). Call from the gateway/charge/refund/capture paths so the money flow
 * is observable without adding a metrics dependency.
 */
export function recordPayment(
  outcome: PaymentOutcome,
  opts: { method?: string; amountCents?: number } = {}
): void {
  paymentsTotal++;
  const method = (opts.method || 'unknown').toUpperCase();
  paymentsByMethod[method] = (paymentsByMethod[method] || 0) + 1;
  paymentsByOutcome[outcome] = (paymentsByOutcome[outcome] || 0) + 1;
  if (outcome === 'failed') paymentFailuresTotal++;
  if (outcome === 'captured') capturesTotal++;
  if (outcome === 'refunded') refundsTotal++;
  const cents = Number.isFinite(opts.amountCents) ? Math.round(opts.amountCents as number) : 0;
  if (cents > 0) {
    if (outcome === 'succeeded' || outcome === 'captured') settledVolumeCents += cents;
    if (outcome === 'refunded') refundedVolumeCents += cents;
  }
}

export type SyncOutcome = 'received' | 'applied' | 'failed';

/** Record offline-sync transaction outcomes (batch-friendly via `count`). */
export function recordSync(outcome: SyncOutcome, count = 1): void {
  const n = Math.max(1, Math.round(count));
  if (outcome === 'received') syncReceivedTotal += n;
  else if (outcome === 'applied') syncAppliedTotal += n;
  else if (outcome === 'failed') syncFailedTotal += n;
}

// ─── Alert thresholds (§39) ───────────────────────────────────────────────
// Evaluated on each /api/metrics scrape and in /api/system/observability. A
// rule "fires" when its metric breaches an env-tunable threshold, so ops can
// tighten limits without a code change and point Alertmanager at pos_alert{}.

export interface AlertRule {
  name: string;
  help: string;
  threshold: number;
  /** 'gte' fires when value >= threshold; 'rate' fires when value/denominator >= threshold. */
  op: 'gte' | 'rate';
  value: () => number;
  denominator?: () => number;
}

export interface FiringAlert {
  name: string;
  help: string;
  value: number;
  threshold: number;
}

// A key that is present but blank (`ALERT_HTTP_5XX=` in a compose or render
// file) reads as 0 through Number(), and a zero threshold makes every rule fire
// on every scrape - so blank is treated as "unset" and the default applies.
function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** The active alert rules with their (env-tunable) thresholds. */
export function getAlertRules(): AlertRule[] {
  return [
    { name: 'payment_failures', help: 'Payment attempts lost to infrastructure failure reached the threshold (issuer declines are not counted).', op: 'gte', threshold: envNum('ALERT_PAYMENT_FAILURES', 5), value: () => paymentFailuresTotal },
    { name: 'payment_failure_rate', help: 'Share of payment attempts lost to infrastructure failure is above the threshold.', op: 'rate', threshold: envNum('ALERT_PAYMENT_FAILURE_RATE', 0.2), value: () => paymentFailuresTotal, denominator: () => paymentsTotal },
    { name: 'sync_failures', help: 'Offline-sync failures reached the threshold.', op: 'gte', threshold: envNum('ALERT_SYNC_FAILURES', 10), value: () => syncFailedTotal },
    { name: 'http_5xx', help: 'Server 5xx responses reached the threshold.', op: 'gte', threshold: envNum('ALERT_HTTP_5XX', 10), value: () => errorsTotal },
  ];
}

/** Evaluate all rules and return those currently firing. */
export function evaluateAlerts(): FiringAlert[] {
  const firing: FiringAlert[] = [];
  for (const rule of getAlertRules()) {
    if (rule.op === 'gte') {
      const v = rule.value();
      if (v >= rule.threshold) firing.push({ name: rule.name, help: rule.help, value: v, threshold: rule.threshold });
    } else {
      const denom = rule.denominator ? rule.denominator() : 0;
      if (denom > 0) {
        const ratio = rule.value() / denom;
        if (ratio >= rule.threshold) firing.push({ name: rule.name, help: rule.help, value: Number(ratio.toFixed(4)), threshold: rule.threshold });
      }
    }
  }
  return firing;
}

/** JSON snapshot of counters + firing alerts for the observability dashboard. */
export function getMetricsSnapshot() {
  return {
    uptimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    http: {
      requestsTotal,
      errorsTotal,
      throttledTotal,
      probeTotal,
      maintenanceTotal,
      // What the published SLA actually measures, and what it leaves out.
      measurement: {
        eligible: eligibleTotal,
        eligibleGood: eligibleGoodTotal,
        eligibleBad: Math.max(0, eligibleTotal - eligibleGoodTotal),
        shed: shedTotal,
        maintenance: maintenanceTotal,
        probe: probeExcludedTotal,
      },
      inFlight,
      eventLoopDelayMs: eventLoopDelayMs(),
      p95LatencyMs: percentileFromCumulative(latencyCumulative, 0.95),
      meanLatencyMs: latencyCount > 0 ? Number((latencySumMs / latencyCount).toFixed(1)) : 0,
      byClass: { ...byClass },
    },
    payments: {
      total: paymentsTotal,
      failures: paymentFailuresTotal,
      // Reported apart, because it is not part of `failures`: a refusal by the
      // card's issuer is a completed transaction attempt, and operators need to
      // see the two volumes to tell a provider incident from a bad card day.
      declines: paymentsByOutcome.declined || 0,
      captures: capturesTotal,
      refunds: refundsTotal,
      settledVolumeCents,
      refundedVolumeCents,
      byMethod: { ...paymentsByMethod },
      byOutcome: { ...paymentsByOutcome },
    },
    sync: { received: syncReceivedTotal, applied: syncAppliedTotal, failed: syncFailedTotal },
    alerts: evaluateAlerts(),
    // Latest rolled-up objectives, when the SLO rollup job has run on this
    // process (§39). Empty until then, which is honest: no numbers, no promise.
    slo: getSloCache(),
  };
}

// ─── Latency percentile + SLO gauge cache (§39) ─────────────────────────────
// The rollup job writes SloSnapshot rows; it also pushes the results here so a
// Prometheus scrape of /api/metrics can expose them as gauges without a query,
// and this process can answer "what is my p95" from its own histogram.

export interface SloGauge {
  sli: string;
  windowDays: number;
  objective: number;
  ratio: number;
  budgetRemaining: number;
  burnRateShort: number;
  burnRateLong: number;
  status: string;
  totalEvents: number;
}

let sloCache: SloGauge[] = [];

/** Called by the SLO rollup job after each pass. */
export function updateSloCache(rows: SloGauge[]): void {
  sloCache = rows;
}

export function getSloCache(): SloGauge[] {
  return sloCache;
}

// Network-defense state, published the same way as the SLO gauges: the telemetry
// service pushes a snapshot after each verdict refresh / detection pass, so a
// scrape never runs a query and Alertmanager can page on the enforcement tier
// (how many addresses are throttled or blocked, how many alerts are still open)
// rather than only on HTTP symptoms.

export interface SecurityGauges {
  /** Standing verdicts in the enforcement cache, keyed by IpLevel. */
  levels: Record<string, number>;
  /** Anomaly alerts keyed by status (OPEN / ACKNOWLEDGED / RESOLVED). */
  anomalies: Record<string, number>;
  /** Requests refused at the network tier since this process started. */
  blockedResponses: number;
  /** Verdict level changes made by the detectors since boot. */
  escalations: number;
  /** Addresses currently held in the in-memory telemetry buffers. */
  trackedIps: number;
}

let securityGauges: SecurityGauges | null = null;

/** Called by ipTelemetry after each verdict refresh and detection pass. */
export function updateSecurityGauges(gauges: SecurityGauges): void {
  securityGauges = gauges;
}

export function getSecurityGauges(): SecurityGauges | null {
  return securityGauges;
}

/** Percentile from a cumulative bucket map (same maths as slo.ts, local copy
 *  so this module keeps no dependency on the persistence layer). */
function percentileFromCumulative(buckets: Record<string, number>, p: number): number | null {
  const entries = Object.entries(buckets)
    .map(([le, count]) => ({ le: Number(le), count: count || 0 }))
    .filter((e) => Number.isFinite(e.le))
    .sort((a, b) => a.le - b.le);
  if (entries.length === 0) return null;
  const total = entries[entries.length - 1].count;
  if (total <= 0) return null;
  const rank = Math.max(1, Math.ceil(p * total));
  let prevLe = 0;
  let prevCount = 0;
  for (const e of entries) {
    if (e.count >= rank) {
      const span = e.count - prevCount;
      const within = rank - prevCount;
      if (span <= 0) return e.le;
      return Math.round(Math.min(prevLe + ((e.le - prevLe) * within) / span, e.le));
    }
    prevLe = e.le;
    prevCount = e.count;
  }
  return entries[entries.length - 1].le;
}

/** Render metrics in Prometheus text exposition format. */
export function renderMetrics(): string {
  const mem = process.memoryUsage();
  const uptime = ((Date.now() - startedAt) / 1000).toFixed(1);
  const lines: string[] = [
    '# HELP pos_http_requests_total Total HTTP requests received.',
    '# TYPE pos_http_requests_total counter',
    `pos_http_requests_total ${requestsTotal}`,
    '# HELP pos_http_errors_total Total 5xx responses.',
    '# TYPE pos_http_errors_total counter',
    `pos_http_errors_total ${errorsTotal}`,
  ];
  for (const [cls, n] of Object.entries(byClass)) {
    lines.push(`pos_http_responses_by_class{class="${cls}"} ${n}`);
  }

  // Money path
  lines.push(
    '# HELP pos_payments_total Total payment-provider calls.',
    '# TYPE pos_payments_total counter',
    `pos_payments_total ${paymentsTotal}`,
    '# HELP pos_payment_failures_total Payment attempts lost to infrastructure failure (issuer declines excluded).',
    '# TYPE pos_payment_failures_total counter',
    `pos_payment_failures_total ${paymentFailuresTotal}`,
    '# HELP pos_captures_total Total manual captures.',
    '# TYPE pos_captures_total counter',
    `pos_captures_total ${capturesTotal}`,
    '# HELP pos_refunds_total Total refunds issued.',
    '# TYPE pos_refunds_total counter',
    `pos_refunds_total ${refundsTotal}`,
    '# HELP pos_settled_volume_cents Settled volume in minor units.',
    '# TYPE pos_settled_volume_cents counter',
    `pos_settled_volume_cents ${settledVolumeCents}`,
    '# HELP pos_refunded_volume_cents Refunded volume in minor units.',
    '# TYPE pos_refunded_volume_cents counter',
    `pos_refunded_volume_cents ${refundedVolumeCents}`
  );
  for (const [method, n] of Object.entries(paymentsByMethod)) {
    lines.push(`pos_payments_by_method{method="${method}"} ${n}`);
  }
  for (const [outcome, n] of Object.entries(paymentsByOutcome)) {
    lines.push(`pos_payments_by_outcome{outcome="${outcome}"} ${n}`);
  }

  // Offline sync pipeline
  lines.push(
    '# HELP pos_sync_received_total Offline-sync transactions received.',
    '# TYPE pos_sync_received_total counter',
    `pos_sync_received_total ${syncReceivedTotal}`,
    '# HELP pos_sync_applied_total Offline-sync transactions applied.',
    '# TYPE pos_sync_applied_total counter',
    `pos_sync_applied_total ${syncAppliedTotal}`,
    '# HELP pos_sync_failed_total Offline-sync transactions that failed to apply.',
    '# TYPE pos_sync_failed_total counter',
    `pos_sync_failed_total ${syncFailedTotal}`
  );

  // Alert firing state (1 = firing, 0 = ok)
  const firing = new Set(evaluateAlerts().map((a) => a.name));
  lines.push('# HELP pos_alert Alert firing state (1=firing, 0=ok).', '# TYPE pos_alert gauge');
  for (const rule of getAlertRules()) {
    lines.push(`pos_alert{name="${rule.name}"} ${firing.has(rule.name) ? 1 : 0}`);
  }

  lines.push(
    '# HELP pos_uptime_seconds Process uptime in seconds.',
    '# TYPE pos_uptime_seconds gauge',
    `pos_uptime_seconds ${uptime}`,
    `pos_memory_rss_bytes ${mem.rss}`,
    `pos_memory_heap_used_bytes ${mem.heapUsed}`,
    '# HELP pos_http_request_duration_seconds Request duration histogram (cumulative) for eligible traffic only - monitoring endpoints and 429 rejections are excluded, per the published SLA.',
    '# TYPE pos_http_request_duration_seconds histogram',
  );
  for (const [le, n] of Object.entries(latencyCumulative)) {
    lines.push(`pos_http_request_duration_seconds_bucket{le="${le}"} ${n}`);
  }
  lines.push(`pos_http_request_duration_seconds_sum ${latencySumMs / 1000}`);
  lines.push(`pos_http_request_duration_seconds_count ${latencyCount}`);
  lines.push(
    '# HELP pos_http_inflight_requests Requests currently being served.',
    '# TYPE pos_http_inflight_requests gauge',
    `pos_http_inflight_requests ${inFlight}`,
    '# HELP pos_http_event_loop_delay_seconds Mean event-loop lag.',
    '# TYPE pos_http_event_loop_delay_seconds gauge',
    `pos_http_event_loop_delay_seconds ${eventLoopDelayMs() / 1000}`,
    '# HELP pos_http_throttled_total Responses sent with 429.',
    '# TYPE pos_http_throttled_total counter',
    `pos_http_throttled_total ${throttledTotal}`,
    '# HELP pos_http_probe_total Health/readiness/metrics probe requests (excluded from the availability SLI).',
    '# TYPE pos_http_probe_total counter',
    `pos_http_probe_total ${probeTotal}`,
    '# HELP pos_http_maintenance_total Requests refused by the platform maintenance switch (excluded from the availability SLI).',
    '# TYPE pos_http_maintenance_total counter',
    `pos_http_maintenance_total ${maintenanceTotal}`,
    '# HELP pos_http_measured_requests_total Responses by SLA measurement class (eligible|eligible_good|shed|maintenance|probe).',
    '# TYPE pos_http_measured_requests_total counter',
    `pos_http_measured_requests_total{class="eligible"} ${eligibleTotal}`,
    `pos_http_measured_requests_total{class="eligible_good"} ${eligibleGoodTotal}`,
    `pos_http_measured_requests_total{class="shed"} ${shedTotal}`,
    `pos_http_measured_requests_total{class="maintenance"} ${maintenanceTotal}`,
    `pos_http_measured_requests_total{class="probe"} ${probeExcludedTotal}`,
  );

  // Network-defense enforcement state, when the telemetry service has published
  // a snapshot (it stays absent on a scheduler-less web replica that has served
  // no traffic, which is more honest than exporting a zero that looks healthy).
  if (securityGauges) {
    lines.push(
      '# HELP pos_security_ip_verdicts Standing per-address verdicts in the enforcement cache.',
      '# TYPE pos_security_ip_verdicts gauge',
    );
    for (const [level, n] of Object.entries(securityGauges.levels)) {
      lines.push(`pos_security_ip_verdicts{level="${level}"} ${n}`);
    }
    lines.push(
      '# HELP pos_security_anomaly_alerts Anomaly alerts by status.',
      '# TYPE pos_security_anomaly_alerts gauge',
    );
    for (const [status, n] of Object.entries(securityGauges.anomalies)) {
      lines.push(`pos_security_anomaly_alerts{status="${status}"} ${n}`);
    }
    lines.push(
      '# HELP pos_security_blocked_responses_total Requests refused at the network tier since boot.',
      '# TYPE pos_security_blocked_responses_total counter',
      `pos_security_blocked_responses_total ${securityGauges.blockedResponses}`,
      '# HELP pos_security_escalations_total Verdict level changes applied by the detectors since boot.',
      '# TYPE pos_security_escalations_total counter',
      `pos_security_escalations_total ${securityGauges.escalations}`,
      '# HELP pos_security_tracked_ips Addresses held in the in-memory telemetry buffers.',
      '# TYPE pos_security_tracked_ips gauge',
      `pos_security_tracked_ips ${securityGauges.trackedIps}`,
    );
  }

  // Rolled-up objectives, so Alertmanager can alert on budget burn from a
  // scrape alone (no database access required at alert time).
  if (sloCache.length > 0) {
    lines.push(
      '# HELP pos_slo_objective_ratio Configured SLO objective.',
      '# TYPE pos_slo_objective_ratio gauge',
      '# HELP pos_slo_current_ratio Measured SLI over the SLO window.',
      '# TYPE pos_slo_current_ratio gauge',
      '# HELP pos_slo_budget_remaining_ratio Fraction of the error budget left.',
      '# TYPE pos_slo_budget_remaining_ratio gauge',
      '# HELP pos_slo_burn_rate_short Observed burn rate over the short window.',
      '# TYPE pos_slo_burn_rate_short gauge',
      '# HELP pos_slo_burn_rate_long Observed burn rate over the long window.',
      '# TYPE pos_slo_burn_rate_long gauge',
      '# HELP pos_slo_alert Alert firing state per objective (1=firing, 0=ok).',
      '# TYPE pos_slo_alert gauge',
    );
    for (const s of sloCache) {
      const label = `sli="${s.sli}",window="${s.windowDays}d"`;
      lines.push(`pos_slo_objective_ratio{${label}} ${s.objective}`);
      lines.push(`pos_slo_current_ratio{${label}} ${s.ratio}`);
      lines.push(`pos_slo_budget_remaining_ratio{${label}} ${s.budgetRemaining}`);
      lines.push(`pos_slo_burn_rate_short{${label}} ${s.burnRateShort}`);
      lines.push(`pos_slo_burn_rate_long{${label}} ${s.burnRateLong}`);
      lines.push(`pos_slo_alert{${label},status="${s.status}"} ${s.status === 'BREACHED' || s.status === 'AT_RISK' ? 1 : 0}`);
    }
  }
  return lines.join('\n') + '\n';
}
