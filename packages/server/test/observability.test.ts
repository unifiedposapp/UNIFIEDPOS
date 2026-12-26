import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { countWithinBudget, latencyBudgetMs } from '../src/services/slo';
import {
  evaluateAlerts,
  eventLoopDelayMs,
  getAlertRules,
  getMetricsSnapshot,
  getSecurityGauges,
  getSloCache,
  inflightCount,
  metricsAuthorized,
  metricsMiddleware,
  recentTraffic,
  recordPayment,
  recordSync,
  renderMetrics,
  sampleWindow,
  updateSecurityGauges,
  updateSloCache,
} from '../src/services/observability';

// ─── In-process request metrics (§39 / SLA §2) ──────────────────────────────
// These counters are the only thing the availability and latency SLIs are built
// from between scheduler passes, and they decide what the published SLA can
// honestly claim. Two properties matter more than coverage anywhere else in this
// file: every response is classified into exactly one measurement class (so an
// abuse flood cannot both inflate the denominator and dilute the error rate),
// and traffic the SLA says is excluded really never reaches a ratio.
//
// The counters are module-level and cumulative, so every test drains them first
// with sampleWindow() and then asserts on the delta it gets back.

const ALERT_KEYS = ['ALERT_HTTP_5XX', 'ALERT_PAYMENT_FAILURES', 'ALERT_PAYMENT_FAILURE_RATE', 'ALERT_SYNC_FAILURES'];

/** Elapsed time is measured with process.hrtime.bigint, which we drive by hand. */
let hrNanos = 0n;

interface FakeRes {
  statusCode: number;
  /** Set by the maintenance gate on the real response; read at finish time. */
  maintenanceRejection?: boolean;
  on(event: string, cb: () => void): FakeRes;
  finish(): void;
}

function fakeResponse(statusCode: number): FakeRes {
  const handlers: Record<string, Array<() => void>> = {};
  const res: FakeRes = {
    statusCode,
    on(event, cb) {
      (handlers[event] ||= []).push(cb);
      return res;
    },
    finish() {
      for (const cb of handlers.finish || []) cb();
    },
  };
  return res;
}

/**
 * Run one request through the middleware. `elapsedMs` is what the response takes
 * as seen by the monotonic clock, and `complete: false` simulates a request the
 * process never finished answering (client abort mid-stream).
 */
function request(
  url: string,
  statusCode = 200,
  { elapsedMs = 0, complete = true, headers = {}, query = {} as Record<string, string>, stopped = false } = {},
) {
  const req = { originalUrl: url, url, headers, query } as any;
  const res = fakeResponse(statusCode);
  if (stopped) res.maintenanceRejection = true;
  let nextCalls = 0;
  hrNanos = 0n;
  metricsMiddleware(req, res as any, () => {
    nextCalls++;
    if (complete) {
      hrNanos = BigInt(Math.round(elapsedMs * 1e6));
      res.finish();
    }
  });
  return { res, nextCalls };
}

beforeEach(() => {
  vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => hrNanos);
  // Generious thresholds keep unrelated tests from asserting on alert state
  // that earlier traffic in this file legitimately produced.
  process.env.ALERT_HTTP_5XX = '1000000';
  process.env.ALERT_PAYMENT_FAILURES = '1000000';
  process.env.ALERT_PAYMENT_FAILURE_RATE = '1000000';
  process.env.ALERT_SYNC_FAILURES = '1000000';
  delete process.env.METRICS_TOKEN;
  sampleWindow(); // drain
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ALERT_KEYS) delete process.env[key];
  delete process.env.METRICS_TOKEN;
  updateSloCache([]);
  updateSecurityGauges(null as any);
});

describe('measurement classes', () => {
  it('counts ordinary successful traffic as eligible and good', () => {
    request('/api/orders', 200);
    const d = sampleWindow();
    expect(d.requests).toBe(1);
    expect(d.measurement).toMatchObject({ eligible: 1, eligibleGood: 1, eligibleBad: 0, shed: 0, probe: 0 });
  });

  it('treats a client error as served traffic, not as downtime', () => {
    // 404/422 are the customer's mistake; charging them to our availability
    // would make a busy but healthy store look like an outage.
    request('/api/orders/999', 404);
    request('/api/checkout', 422);
    const d = sampleWindow();
    expect(d.measurement.eligible).toBe(2);
    expect(d.measurement.eligibleGood).toBe(2);
    expect(d.measurement.eligibleBad).toBe(0);
  });

  it('counts a 5xx as eligible but not good', () => {
    request('/api/orders', 500);
    request('/api/orders', 503);
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ eligible: 2, eligibleGood: 0, eligibleBad: 2 });
    expect(d.errors5xx).toBe(2);
  });

  it('excludes monitoring endpoints from every ratio', () => {
    // The SLA promises health/readiness/metrics never count. Left in, a quiet
    // night with one replica and a 15s orchestrator probe would report the
    // uptime the orchestrator saw rather than the one the customer experienced.
    for (const url of ['/api/health', '/api/ready', '/api/metrics', '/api/v1/health', '/api/v1/ready', '/api/v1/metrics']) {
      request(url, 200);
    }
    const d = sampleWindow();
    expect(d.requests).toBe(6);
    expect(d.measurement.probe).toBe(6);
    expect(d.measurement.eligible).toBe(0);
    expect(d.latencyCount).toBe(0); // and out of the latency histogram as well
    expect(d.probes).toBe(6);
  });

  it('ignores a query string when recognising a monitoring endpoint', () => {
    request('/api/health?verbose=1', 200);
    expect(sampleWindow().measurement.probe).toBe(1);
  });

  it('excludes traffic stopped by the maintenance switch from every ratio', () => {
    // /legal/sla section 4 keeps announced maintenance out of the service levels. If a
    // deliberate 503 landed in the eligible ratio, an operator taking a ten-minute
    // window would burn real error budget, raise burn-rate alerts on their own switch,
    // and could trigger the credit ladder the platform publishes to tenants.
    request('/api/orders', 503, { stopped: true });
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ eligible: 0, eligibleBad: 0, maintenance: 1, shed: 0, probe: 0 });
    expect(d.errors5xx).toBe(0); // a decision, not a fault
    expect(d.latencyCount).toBe(0); // and never a request we undertook to serve
  });

  it('still charges an unplanned 503 to availability', () => {
    // The exclusion is keyed on the gate marking its own refusal, so a gateway or an
    // out-of-memory worker answering 503 cannot hide behind it.
    request('/api/orders', 503);
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ eligible: 1, eligibleGood: 0, eligibleBad: 1, maintenance: 0 });
    expect(d.errors5xx).toBe(1);
  });

  it('counts the platform status probe as monitoring traffic', () => {
    // The SPA polls /api/status while a window is open. Scoring those reads as served
    // traffic would report the outage as uptime, since the probe always answers.
    for (const url of ['/api/status', '/api/v1/status', '/api/status?x=1']) request(url, 200);
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ probe: 3, eligible: 0 });
  });

  it('excludes requests rejected by rate limiting', () => {
    // The rejection is the control working. Counting it as a failure would let
    // a would-be attacker buy service credits by flooding the API.
    request('/api/orders', 429);
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ eligible: 0, shed: 1, probe: 0 });
    expect(d.throttled).toBe(1);
    expect(d.latencyCount).toBe(0);
  });

  it('classifies a throttled monitoring probe only as a probe', () => {
    // Subtracting probes and shed traffic from one shared total would count this
    // single response twice and drive the eligible denominator negative - which
    // reads as "no traffic", i.e. healthy. Mutual exclusion prevents that.
    request('/api/health', 429);
    const d = sampleWindow();
    expect(d.measurement).toMatchObject({ probe: 1, shed: 0, eligible: 0 });
    expect(d.probes).toBe(1);
    expect(d.throttled).toBe(1);
  });

  it('never lets the classes disagree with the eligible total', () => {
    // A flood of probes and refusals on top of real traffic is the case the
    // subtraction approach got wrong, so pin the invariant directly.
    for (let i = 0; i < 5; i++) request('/api/orders', i % 2 ? 200 : 500);
    for (let i = 0; i < 40; i++) request('/api/orders', 429);
    for (let i = 0; i < 40; i++) request('/api/health', 200);
    for (let i = 0; i < 12; i++) request('/api/orders', 503, { stopped: true });
    const d = sampleWindow();
    const m = d.measurement;
    expect(m.eligibleGood + m.eligibleBad).toBe(m.eligible);
    expect(m.eligible).toBe(5);
    expect(m.probe).toBe(40);
    expect(m.shed).toBe(40);
    expect(m.maintenance).toBe(12);
    expect(d.requests).toBe(97);
  });

  it('reports the classes cumulatively in the dashboard snapshot', () => {
    request('/api/orders', 200);
    request('/api/health', 200);
    request('/api/orders', 429);
    request('/api/orders', 503, { stopped: true });
    const snap = getMetricsSnapshot();
    expect(snap.http.measurement.eligible).toBeGreaterThanOrEqual(1);
    expect(snap.http.measurement.shed).toBeGreaterThanOrEqual(1);
    expect(snap.http.measurement.probe).toBeGreaterThanOrEqual(1);
    expect(snap.http.measurement.maintenance).toBeGreaterThanOrEqual(1);
  });
});

describe('latency histogram', () => {
  it('records eligible durations into cumulative buckets', () => {
    request('/api/orders', 200, { elapsedMs: 8 });
    request('/api/orders', 200, { elapsedMs: 120 });
    const d = sampleWindow();
    expect(d.latencyCount).toBe(2);
    // Cumulative: the 10 ms request is counted at every bound of 10 and above.
    expect(d.latencyBuckets['10']).toBe(1);
    expect(d.latencyBuckets['150']).toBe(2);
    expect(d.latencyBuckets['10000']).toBe(2);
    expect(d.latencySumMs).toBeCloseTo(128, 0);
  });

  it('counts a request slower than the widest bound in the sample, not in a bucket', () => {
    // Anything above 10 s fits no bucket. It still has to appear in the
    // denominator, or the slowest - worst - requests would quietly drop out of
    // the latency SLI and make the p95 look better than it is.
    request('/api/reports/daily', 200, { elapsedMs: 30_000 });
    const d = sampleWindow();
    expect(d.latencyCount).toBe(1);
    expect(d.latencyBuckets['10000']).toBe(0);
    expect(d.measurement.eligible).toBe(1);
  });

  it('makes the published budget an addressable bound', () => {
    // A 300 ms response against the promised 400 ms p95 has to be readable as
    // compliant. Without a 400 bucket it can only be judged against 250 ms, and
    // traffic that met the commitment would burn the latency error budget.
    request('/api/orders', 200, { elapsedMs: 300 });
    const d = sampleWindow();
    expect(d.latencyBuckets[String(latencyBudgetMs())]).toBe(1);
    expect(d.latencyBuckets['250']).toBe(0);
    expect(countWithinBudget(d.latencyBuckets, latencyBudgetMs())).toBe(1);
  });

  it('keeps the bucket series monotonic', () => {
    for (const ms of [5, 30, 120, 600, 3000]) request('/api/orders', 200, { elapsedMs: ms });
    const d = sampleWindow();
    const bounds = Object.keys(d.latencyBuckets).map(Number).sort((a, b) => a - b);
    let previous = 0;
    for (const b of bounds) {
      const count = d.latencyBuckets[String(b)];
      expect(count).toBeGreaterThanOrEqual(previous);
      previous = count;
    }
    expect(previous).toBe(5);
  });

  it('leaves refused and probe traffic out of the percentile', () => {
    // A 429 is written in about a millisecond. Mixing it in would pull the
    // measured p95 down and "improve" latency by serving customers worse.
    request('/api/orders', 200, { elapsedMs: 900 });
    request('/api/orders', 429, { elapsedMs: 1 });
    request('/api/health', 200, { elapsedMs: 1 });
    const d = sampleWindow();
    expect(d.latencyCount).toBe(1);
    expect(d.latencyBuckets['1000']).toBe(1);
    expect(d.latencyBuckets['500']).toBe(0);
  });
});

describe('load signals', () => {
  it('tracks in-flight requests and never goes negative', () => {
    const started = inflightCount();
    const open = request('/api/slow', 200, { complete: false });
    expect(inflightCount()).toBe(started + 1);
    open.res.finish();
    expect(inflightCount()).toBe(started);
    open.res.finish(); // a duplicate finish must not push the gauge negative
    expect(inflightCount()).toBe(started);
  });

  it('always calls next so the request is actually routed', () => {
    expect(request('/api/orders', 200).nextCalls).toBe(1);
  });

  it('windows the per-minute ring for the adaptive ceiling', () => {
    vi.useFakeTimers();
    // Far in the future, so the ring entries the earlier tests in this file left
    // behind sit outside the window instead of polluting the counts.
    vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 12, 0, 0)));
    // The ring counts offered load at arrival, so a refused request is in it
    // too: that is exactly what the adaptive ceiling needs to see.
    request('/api/orders', 200);
    request('/api/orders', 200);
    request('/api/orders', 429);
    expect(recentTraffic(1)).toEqual({ requests: 3, throttled: 1 });
    vi.advanceTimersByTime(60_000);
    request('/api/orders', 200);
    // The current minute plus the previous one are both inside a 2-minute view.
    expect(recentTraffic(2)).toEqual({ requests: 4, throttled: 1 });
    // A 1-minute view counts only the minute the clock now sits in.
    expect(recentTraffic(1)).toEqual({ requests: 1, throttled: 0 });
    vi.useRealTimers();
  });

  it('answers with a finite event-loop lag even before the sampler has data', () => {
    // The sampler reads the same monotonic clock this file drives by hand, and
    // a fresh History reports NaN until it has ticked. Callers graph this
    // number, so "no data yet" has to be a finite zero rather than NaN.
    vi.restoreAllMocks();
    expect(Number.isFinite(eventLoopDelayMs())).toBe(true);
    expect(eventLoopDelayMs()).toBeGreaterThanOrEqual(0);
  });
});

describe('metricsAuthorized', () => {
  it('is open when no token is configured', () => {
    expect(metricsAuthorized({ headers: {}, query: {} } as any)).toBe(true);
  });

  it('accepts the bearer header or the query token', () => {
    process.env.METRICS_TOKEN = 's3cret';
    expect(metricsAuthorized({ headers: { authorization: 'Bearer s3cret' }, query: {} } as any)).toBe(true);
    expect(metricsAuthorized({ headers: {}, query: { token: 's3cret' } } as any)).toBe(true);
  });

  it('rejects a missing or wrong token', () => {
    process.env.METRICS_TOKEN = 's3cret';
    expect(metricsAuthorized({ headers: {}, query: {} } as any)).toBe(false);
    expect(metricsAuthorized({ headers: { authorization: 'Bearer nope' }, query: {} } as any)).toBe(false);
    expect(metricsAuthorized({ headers: { authorization: 's3cret' }, query: {} } as any)).toBe(false);
  });
});

describe('alert rules', () => {
  it('keeps a blank environment value from silently zeroing a threshold', () => {
    // `ALERT_HTTP_5XX=` in a compose or render file is Number('') = 0, and a
    // zero threshold makes the rule fire on every scrape - a pager storm whose
    // root cause is an uncommented line in an env file.
    process.env.ALERT_HTTP_5XX = '';
    process.env.ALERT_PAYMENT_FAILURES = '   ';
    const rules = getAlertRules();
    expect(rules.find((r) => r.name === 'http_5xx')!.threshold).toBe(10);
    expect(rules.find((r) => r.name === 'payment_failures')!.threshold).toBe(5);
  });

  it('still honours an explicit zero, which means "fire on any occurrence"', () => {
    process.env.ALERT_HTTP_5XX = '0';
    expect(getAlertRules().find((r) => r.name === 'http_5xx')!.threshold).toBe(0);
  });

  it('falls back to the default for a value that is not a number', () => {
    process.env.ALERT_SYNC_FAILURES = 'ten';
    expect(getAlertRules().find((r) => r.name === 'sync_failures')!.threshold).toBe(10);
  });

  it('fires a count rule at its threshold and not below', () => {
    // Thresholds are absolute counts since boot, so the rule is armed relative
    // to whatever earlier tests in this file already recorded.
    const base = getMetricsSnapshot().sync.failed;
    process.env.ALERT_SYNC_FAILURES = String(base + 2);
    expect(evaluateAlerts().map((a) => a.name)).not.toContain('sync_failures');
    recordSync('failed');
    expect(evaluateAlerts().map((a) => a.name)).not.toContain('sync_failures');
    recordSync('failed');
    const firing = evaluateAlerts().find((a) => a.name === 'sync_failures');
    expect(firing).toBeTruthy();
    expect(firing!.value).toBe(base + 2);
  });

  it('evaluates a rate rule only when there is a denominator', () => {
    process.env.ALERT_PAYMENT_FAILURE_RATE = '0.2';
    // No payment has been recorded in this process yet, so the ratio has no
    // denominator - and an undefined ratio must never page anyone.
    expect(getMetricsSnapshot().payments.total).toBe(0);
    expect(evaluateAlerts().map((a) => a.name)).not.toContain('payment_failure_rate');
    recordPayment('succeeded');
    recordPayment('succeeded');
    recordPayment('succeeded');
    recordPayment('failed');
    const firing = evaluateAlerts().find((a) => a.name === 'payment_failure_rate');
    expect(firing).toBeTruthy();
    expect(firing!.value).toBe(0.25);
    expect(firing!.threshold).toBe(0.2);
  });

  it('reports the 5xx rule against server failures', () => {
    const base = getMetricsSnapshot().http.errorsTotal;
    process.env.ALERT_HTTP_5XX = String(base + 3);
    request('/api/orders', 500);
    request('/api/orders', 500);
    request('/api/orders', 500);
    request('/api/orders', 429);
    const firing = evaluateAlerts().find((a) => a.name === 'http_5xx');
    expect(firing).toBeTruthy();
    expect(firing!.value).toBe(base + 3);
  });
});

describe('money-path counters', () => {
  it('separates failures, captures, refunds and volume', () => {
    recordPayment('succeeded', { method: 'card', amountCents: 1250 });
    recordPayment('captured', { method: 'CARD', amountCents: 1250 });
    recordPayment('refunded', { method: 'cash', amountCents: 900 });
    recordPayment('failed', { method: 'unknown' });
    const d = sampleWindow();
    expect(d.payments).toEqual({ total: 4, failures: 1 });
    const snap = getMetricsSnapshot();
    expect(snap.payments.captures).toBeGreaterThanOrEqual(1);
    expect(snap.payments.refunds).toBeGreaterThanOrEqual(1);
    expect(snap.payments.byMethod.CARD).toBeGreaterThanOrEqual(2);
    expect(snap.payments.byOutcome.failed).toBeGreaterThanOrEqual(1);
  });

  it('counts an issuer decline as an answer rather than as a failure', () => {
    // SLA §1 promises payment requests reaching "a terminal, non-infrastructural
    // state (approved, declined, or cleanly failed over)", so of these three
    // attempts only the last was lost by us. Declines being absent from
    // `failures` is what makes the payment_success SLI measure the promise: they
    // are in the denominator, and they are not subtracted from the numerator.
    recordPayment('succeeded', { method: 'card', amountCents: 100 });
    recordPayment('declined', { method: 'card' });
    recordPayment('failed', { method: 'card' });
    expect(sampleWindow().payments).toEqual({ total: 3, failures: 1 });
    const snap = getMetricsSnapshot();
    expect(snap.payments.declines).toBeGreaterThanOrEqual(1);
    expect(snap.payments.byOutcome.declined).toBeGreaterThanOrEqual(1);
  });

  it('does not let a wave of refused cards page anyone', () => {
    // A bad-card day is a revenue problem, not a reliability incident: the rule
    // that pages a human reads failures only, so ten declines must not arm it and
    // the eleventh event that actually is ours must.
    const base = getMetricsSnapshot().payments.failures;
    process.env.ALERT_PAYMENT_FAILURES = String(base + 1);
    for (let i = 0; i < 10; i++) recordPayment('declined', { method: 'card' });
    expect(evaluateAlerts().map((a) => a.name)).not.toContain('payment_failures');
    recordPayment('failed', { method: 'card' });
    const firing = evaluateAlerts().find((a) => a.name === 'payment_failures');
    expect(firing).toBeTruthy();
    expect(firing!.value).toBe(base + 1);
  });

  it('ignores a non-numeric amount rather than storing NaN', () => {
    const before = getMetricsSnapshot().payments.settledVolumeCents;
    recordPayment('succeeded', { amountCents: Number.NaN });
    recordPayment('succeeded', { amountCents: undefined });
    expect(getMetricsSnapshot().payments.settledVolumeCents).toBe(before);
  });

  it('aggregates sync batches by their declared count', () => {
    recordSync('received', 25);
    recordSync('applied', 25);
    const d = sampleWindow();
    expect(d.sync).toEqual({ received: 25, applied: 25, failed: 0 });
    recordSync('failed', 0); // a zero/negative batch is still one event
    expect(sampleWindow().sync.failed).toBe(1);
  });
});

describe('renderMetrics', () => {
  it('produces parseable Prometheus exposition text', () => {
    request('/api/orders', 200, { elapsedMs: 20 });
    recordPayment('succeeded', { method: 'card', amountCents: 500 });
    const text = renderMetrics();
    expect(text.endsWith('\n')).toBe(true);
    // NaN and Infinity are not legal sample values, and one bad line rejects the
    // entire scrape - losing every SLO gauge at the moment they matter most.
    expect(text).not.toMatch(/\b(NaN|Infinity|-Infinity)\b/);
    const sampleLines = text.split('\n').filter((l) => l && !l.startsWith('#'));
    for (const line of sampleLines) {
      expect(line).toMatch(/^[a-z_][a-z0-9_]*(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? [0-9.eE+-]+$/);
    }
    // Every declared metric has its TYPE line before its samples.
    for (const name of [
      'pos_http_requests_total',
      'pos_http_errors_total',
      'pos_payments_total',
      'pos_http_request_duration_seconds_bucket',
      'pos_http_inflight_requests',
      'pos_http_measured_requests_total',
    ]) {
      expect(text).toContain(name);
      expect(sampleLines.some((l) => l.startsWith(`${name} `) || l.startsWith(`${name}{`))).toBe(true);
    }
  });

  it('exports the measurement classes alongside the raw totals', () => {
    request('/api/orders', 200);
    request('/api/health', 200);
    request('/api/orders', 429);
    request('/api/orders', 503, { stopped: true });
    const text = renderMetrics();
    expect(text).toMatch(/pos_http_measured_requests_total\{class="eligible"\} \d+/);
    expect(text).toMatch(/pos_http_measured_requests_total\{class="shed"\} \d+/);
    expect(text).toMatch(/pos_http_measured_requests_total\{class="maintenance"\} \d+/);
    expect(text).toMatch(/pos_http_measured_requests_total\{class="probe"\} \d+/);
    expect(text).toContain('# TYPE pos_http_measured_requests_total counter');
    // A scrape has to be able to see the switch was engaged without inferring it
    // from an error spike, so the class gets its own series as well.
    expect(text).toContain('# TYPE pos_http_maintenance_total counter');
    const eligible = Number(text.match(/pos_http_measured_requests_total\{class="eligible"\} (\d+)/)![1]);
    const probe = Number(text.match(/pos_http_measured_requests_total\{class="probe"\} (\d+)/)![1]);
    expect(eligible).toBeGreaterThanOrEqual(1);
    expect(probe).toBeGreaterThanOrEqual(1);
  });

  it('emits histogram buckets in ascending order with sum and count', () => {
    request('/api/orders', 200, { elapsedMs: 40 });
    const lines = renderMetrics().split('\n');
    const buckets = lines
      .filter((l) => l.startsWith('pos_http_request_duration_seconds_bucket'))
      .map((l) => Number(l.match(/le="(\d+)"/)![1]));
    expect(buckets).toEqual([...buckets].sort((a, b) => a - b));
    expect(lines.some((l) => l.startsWith('pos_http_request_duration_seconds_sum '))).toBe(true);
    expect(lines.some((l) => l.startsWith('pos_http_request_duration_seconds_count '))).toBe(true);
  });

  it('publishes one pos_alert line per rule so Alertmanager sees every state', () => {
    const text = renderMetrics();
    const ruleNames = getAlertRules().map((r) => r.name);
    for (const name of ruleNames) {
      expect(text).toContain(`pos_alert{name="${name}"}`);
    }
    expect(text).toContain('# TYPE pos_alert gauge');
  });

  it('exports the rolled-up objectives once the rollup job has cached them', () => {
    expect(renderMetrics()).not.toContain('pos_slo_current_ratio');
    updateSloCache([
      {
        sli: 'availability',
        windowDays: 30,
        objective: 0.999,
        ratio: 0.9982,
        budgetRemaining: 0.2,
        burnRateShort: 1.8,
        burnRateLong: 0.9,
        status: 'AT_RISK',
        totalEvents: 50_000,
      },
    ]);
    expect(getSloCache()).toHaveLength(1);
    const text = renderMetrics();
    expect(text).toContain('pos_slo_current_ratio{sli="availability",window="30d"} 0.9982');
    expect(text).toContain('pos_slo_alert{sli="availability",window="30d",status="AT_RISK"} 1');
  });

  it('omits security gauges until the telemetry service has published a snapshot', () => {
    // A replica that has served no traffic has no enforcement view; exporting a
    // zero would look like "healthy" to anyone graphing it.
    updateSecurityGauges(null as any);
    expect(getSecurityGauges()).toBeFalsy();
    expect(renderMetrics()).not.toContain('pos_security_ip_verdicts');
    updateSecurityGauges({
      levels: { BLOCKED: 2, SUSPECT: 5 },
      anomalies: { OPEN: 1 },
      blockedResponses: 17,
      escalations: 3,
      trackedIps: 412,
    });
    const text = renderMetrics();
    expect(text).toContain('pos_security_ip_verdicts{level="BLOCKED"} 2');
    expect(text).toContain('pos_security_blocked_responses_total 17');
    expect(text).toContain('pos_security_tracked_ips 412');
  });
});

describe('the seam the durable ledger reads through', () => {
  it('reports real numbers on the very first sample after boot', async () => {
    // sampleWindow() is a diff of two cumulative snapshots, and on the first call
    // there is no earlier one. If the baseline did not carry the measurement
    // classes, the delta would be NaN - and the SLI writer skips a NaN minute
    // silently (NaN > 0 is false), so the first minute of every deploy, and every
    // restarted replica, would simply go unmeasured.
    vi.resetModules();
    const fresh = await import('../src/services/observability');
    let elapsed = 0n;
    const spy = vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => elapsed);
    const req = { originalUrl: '/api/orders', url: '/api/orders', headers: {}, query: {} } as any;
    const res = fakeResponse(201);
    fresh.metricsMiddleware(req, res as any, () => {
      elapsed = 12_000_000n; // 12 ms
      res.finish();
    });
    const delta = fresh.sampleWindow();
    spy.mockRestore();

    // Every class is spelled out, including maintenance: a class the boot baseline
    // forgot would diff to NaN here, which is the bug this test exists to catch.
    expect(delta.measurement).toEqual({ eligible: 1, eligibleGood: 1, eligibleBad: 0, shed: 0, maintenance: 0, probe: 0 });
    expect(delta.requests).toBe(1);
    expect(delta.latencyCount).toBe(1);
    expect(Number.isFinite(delta.latencySumMs)).toBe(true);
    expect(delta.payments).toEqual({ total: 0, failures: 0 });
    expect(delta.sync).toEqual({ received: 0, applied: 0, failed: 0 });

    // And a second pass with no new traffic reports zero, not NaN or a repeat.
    const quiet = fresh.sampleWindow();
    expect(quiet.measurement).toEqual({ eligible: 0, eligibleGood: 0, eligibleBad: 0, shed: 0, maintenance: 0, probe: 0 });
    expect(quiet.latencyCount).toBe(0);
  });
});
