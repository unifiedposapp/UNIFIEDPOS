import { describe, it, expect, afterEach } from 'vitest';
import {
  DAY_MS,
  HOUR_MS,
  SLI_KINDS,
  aggregateSamples,
  availabilityFromDowntime,
  budgetConsumed,
  budgetRemaining,
  budgetSpentInWindow,
  bucketStart,
  burnRate,
  burnThresholds,
  combineAvailability,
  computeSlo,
  countWithinBudget,
  creditAmountFor,
  errorBudgetRatio,
  histogramFromTimings,
  histogramTotal,
  incidentDowntimeSeconds,
  latencyBudgetMs,
  latencyCreditRatio,
  latencyShortfall,
  latencySli,
  mergeBuckets,
  percentileFromBuckets,
  probeAvailability,
  sliRatio,
  slaCreditLadder,
  sloAlertsFor,
  sloDefaults,
  sloStatus,
  sloWindow,
  creditRatioFor,
} from '../src/services/slo';

// ─── SLO arithmetic (§36 service levels) ────────────────────────────────────
// Everything the reliability dashboard, /api/slo and the SLA document quote is
// produced by these functions, so they are tested against the arithmetic a SRE
// would do by hand: a wrong error budget is a legal commitment that does not
// match the measurement, and a wrong burn rate is a paging alert that either
// never fires or fires forever.
//
// The environment knobs are exercised by setting process.env and are restored in
// afterEach, because sloDefaults() reads it on every call (that is what makes an
// operator-visible change to an objective possible without a deploy).

const MINUTE_MS = 60_000;

const ENV_KEYS = [
  'SLO_AVAILABILITY',
  'SLO_PROBE_AVAILABILITY',
  'SLO_LATENCY_OBJECTIVE',
  'SLO_PAYMENT_SUCCESS',
  'SLO_WINDOW_DAYS',
  'SLO_LATENCY_P95_MS',
  'SLO_BURN_FAST',
  'SLO_BURN_SLOW',
  'SLO_BURN_FAST_HOURS',
  'SLO_BURN_SLOW_HOURS',
  'SLA_LATENCY_CREDIT_RATIO',
];

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

/** A 30-day window in seconds, for the downtime maths. */
const MONTH_SECONDS = Math.round((30 * DAY_MS) / 1000);

describe('sloDefaults', () => {
  it('publishes one target per SLI kind', () => {
    const targets = sloDefaults();
    expect(targets.map((t) => t.sli).sort()).toEqual([...SLI_KINDS].sort());
    expect(targets.every((t) => t.windowDays === 30)).toBe(true);
  });

  it('matches the numbers the SLA document advertises', () => {
    const bySli = Object.fromEntries(sloDefaults().map((t) => [t.sli, t.objective]));
    expect(bySli.availability).toBeCloseTo(0.999, 10);
    expect(bySli.probe_availability).toBeCloseTo(0.999, 10);
    expect(bySli.latency_p95).toBeCloseTo(0.99, 10);
    expect(bySli.payment_success).toBeCloseTo(0.995, 10);
  });

  it('honours an operator override and ignores an impossible one', () => {
    process.env.SLO_AVAILABILITY = '0.9999';
    process.env.SLO_WINDOW_DAYS = '7';
    // Outside (0, 1] is not a service level at all, so the fallback stands.
    process.env.SLO_PAYMENT_SUCCESS = '1.5';
    process.env.SLO_PROBE_AVAILABILITY = '0';
    process.env.SLO_LATENCY_OBJECTIVE = 'nonsense';
    const targets = sloDefaults();
    expect(targets.find((t) => t.sli === 'availability')).toEqual({ sli: 'availability', objective: 0.9999, windowDays: 7 });
    expect(targets.find((t) => t.sli === 'payment_success')!.objective).toBeCloseTo(0.995, 10);
    expect(targets.find((t) => t.sli === 'probe_availability')!.objective).toBeCloseTo(0.999, 10);
    expect(targets.find((t) => t.sli === 'latency_p95')!.objective).toBeCloseTo(0.99, 10);
  });
});

describe('latencyBudgetMs', () => {
  it('defaults to 400ms, which is what /legal/sla promises', () => {
    expect(latencyBudgetMs()).toBe(400);
  });

  it('takes the configured value', () => {
    process.env.SLO_LATENCY_P95_MS = '250';
    expect(latencyBudgetMs()).toBe(250);
  });

  it('refuses a budget so small that every request would fail the objective', () => {
    process.env.SLO_LATENCY_P95_MS = '1';
    expect(latencyBudgetMs()).toBe(10);
  });

  it('falls back when the value is not a number', () => {
    process.env.SLO_LATENCY_P95_MS = 'fast';
    expect(latencyBudgetMs()).toBe(400);
  });
});

describe('burnThresholds', () => {
  it('uses the SRE-workbook multi-window pair', () => {
    expect(burnThresholds()).toEqual({ fast: 14.4, slow: 6, fastHours: 1, slowHours: 6 });
  });

  it('is tunable per deployment', () => {
    process.env.SLO_BURN_FAST = '20';
    process.env.SLO_BURN_SLOW = '8';
    process.env.SLO_BURN_FAST_HOURS = '2';
    process.env.SLO_BURN_SLOW_HOURS = '12';
    expect(burnThresholds()).toEqual({ fast: 20, slow: 8, fastHours: 2, slowHours: 12 });
  });
});

describe('errorBudgetRatio', () => {
  it('is simply one minus the objective', () => {
    expect(errorBudgetRatio(0.999)).toBeCloseTo(0.001, 12);
    expect(errorBudgetRatio(0.99)).toBeCloseTo(0.01, 12);
    expect(errorBudgetRatio(0.5)).toBeCloseTo(0.5, 12);
  });

  it('is zero for a perfect objective and for nonsense', () => {
    expect(errorBudgetRatio(1)).toBe(0);
    expect(errorBudgetRatio(0)).toBe(0);
    expect(errorBudgetRatio(-1)).toBe(0);
    expect(errorBudgetRatio(1.2)).toBe(0);
    expect(errorBudgetRatio(Number.NaN)).toBe(0);
  });
});

describe('sliRatio', () => {
  it('is good over total', () => {
    expect(sliRatio(999, 1000)).toBeCloseTo(0.999, 10);
    expect(sliRatio(0, 100)).toBe(0);
  });

  it('treats a window with no traffic as perfect rather than undefined', () => {
    expect(sliRatio(0, 0)).toBe(1);
    expect(sliRatio(5, 0)).toBe(1);
    expect(sliRatio(5, -10)).toBe(1);
    expect(sliRatio(5, Number.NaN)).toBe(1);
  });

  it('clamps a corrupted counter instead of reporting 103% availability', () => {
    expect(sliRatio(1030, 1000)).toBe(1);
    expect(sliRatio(-5, 1000)).toBe(0);
  });
});

describe('budgetConsumed / budgetRemaining', () => {
  it('is zero when nothing failed and the window is clean', () => {
    expect(budgetConsumed(1000, 1000, 0.999)).toBe(0);
    expect(budgetRemaining(1000, 1000, 0.999)).toBe(1);
  });

  it('spends exactly the whole budget when the objective is missed by its own tolerance', () => {
    // 1 bad request in 1000 against a 0.1% tolerance is one full budget.
    expect(budgetConsumed(999, 1000, 0.999)).toBeCloseTo(1, 6);
    expect(budgetRemaining(999, 1000, 0.999)).toBeCloseTo(0, 6);
  });

  it('can exceed 1 when the budget is overspent, and never goes negative', () => {
    expect(budgetConsumed(990, 1000, 0.999)).toBeCloseTo(10, 4);
    expect(budgetRemaining(990, 1000, 0.999)).toBe(0);
    expect(budgetConsumed(1000, 1000, 0.999)).toBe(0);
  });

  it('has no budget at all for a 100% objective: any failure is a full spend', () => {
    expect(budgetConsumed(1000, 1000, 1)).toBe(0);
    expect(budgetConsumed(999, 1000, 1)).toBe(1);
    expect(budgetRemaining(999, 1000, 1)).toBe(0);
  });

  it('reports nothing consumed for an empty window', () => {
    expect(budgetConsumed(0, 0, 0.999)).toBe(0);
    expect(budgetRemaining(0, 0, 0.999)).toBe(1);
  });
});

describe('burnRate', () => {
  it('reads exactly 1x when failures arrive at the tolerated rate', () => {
    // This is the property the whole alerting design rests on: a service sitting
    // on its objective must not look like it is burning anything.
    expect(burnRate(0.999, 0.999)).toBeCloseTo(1, 3);
    expect(burnRate(0.99, 0.99)).toBeCloseTo(1, 3);
  });

  it('is the multiple of the tolerated bad share', () => {
    expect(burnRate(0.986, 0.999)).toBeCloseTo(14, 1); // 1.4% bad against 0.1%
    expect(burnRate(0.985, 0.999)).toBeCloseTo(15, 1);
    expect(burnRate(0.998, 0.999)).toBe(2);
  });

  it('is 0x when the service is better than its objective', () => {
    expect(burnRate(1, 0.999)).toBe(0);
    expect(burnRate(0.99999, 0.999)).toBeCloseTo(0.01, 3);
  });

  it('is undefined-safe: no budget to divide by, no burn to report', () => {
    expect(burnRate(0.5, 1)).toBe(0);
    expect(burnRate(Number.NaN, 0.999)).toBe(0);
  });

  it('does not depend on the observation window, which is why 14.4x means the same thing over 1h and 6h', () => {
    expect(burnRate(0.985, 0.999)).toBe(burnRate(0.985, 0.999));
    // The window only decides how much of the total budget that burn spends.
    expect(budgetSpentInWindow(14.4, 1, 30)).toBeCloseTo(0.02, 6);
    expect(budgetSpentInWindow(6, 6, 30)).toBeCloseTo(0.05, 6);
    // Burning at the allowed rate for the whole window spends exactly the budget.
    expect(budgetSpentInWindow(1, 30 * 24, 30)).toBeCloseTo(1, 6);
  });

  it('returns 0 for an unusable window instead of dividing by it', () => {
    expect(budgetSpentInWindow(14.4, 0, 30)).toBe(0);
    expect(budgetSpentInWindow(14.4, 1, 0)).toBe(0);
    expect(budgetSpentInWindow(Number.NaN, 1, 30)).toBe(0);
  });
});

describe('sloStatus', () => {
  const base = {
    ratio: 0.9999,
    objective: 0.999,
    burnShort: 1,
    burnLong: 1,
    totalEvents: 10_000,
    budgetConsumedRatio: 0.1,
  };

  it('calls a clean window HEALTHY', () => {
    expect(sloStatus(base)).toBe('HEALTHY');
  });

  it('calls a window with no traffic HEALTHY rather than breached', () => {
    // An empty sample set must never page; the dashboard reads totalEvents 0 and
    // says "no data" instead.
    expect(sloStatus({ ...base, ratio: 0.5, burnShort: 500, burnLong: 500, budgetConsumedRatio: 0, totalEvents: 0 })).toBe('HEALTHY');
  });

  it('still warns about a confirmed outage that produced no traffic at all', () => {
    // Downtime recorded through an incident is real downtime: the budget is spent
    // even though no request failed, so this is AT_RISK and not HEALTHY.
    expect(sloStatus({ ...base, budgetConsumedRatio: 1.2, totalEvents: 0 })).toBe('AT_RISK');
  });

  it('BREACHes only when the objective is missed AND the budget is gone', () => {
    expect(sloStatus({ ...base, ratio: 0.998, budgetConsumedRatio: 1.2 })).toBe('BREACHED');
    expect(sloStatus({ ...base, ratio: 0.998, budgetConsumedRatio: 0.9 })).toBe('WATCH');
    // Budget exhausted while still above the objective (downtime folded in) is a
    // warning about the next window, not a breach of this one.
    expect(sloStatus({ ...base, budgetConsumedRatio: 1.5 })).toBe('AT_RISK');
  });

  it('goes AT_RISK the moment the short window is burning at the paging rate', () => {
    expect(sloStatus({ ...base, burnShort: 14.4 })).toBe('AT_RISK');
    expect(sloStatus({ ...base, burnShort: 14.39 })).toBe('WATCH');
  });

  it('WATCHes on the slower signals', () => {
    expect(sloStatus({ ...base, burnShort: 6 })).toBe('WATCH');
    expect(sloStatus({ ...base, burnShort: 1, burnLong: 14.4 })).toBe('WATCH');
    expect(sloStatus({ ...base, budgetConsumedRatio: 0.75 })).toBe('WATCH');
  });

  it('follows the configured thresholds, not a hard-coded pair', () => {
    process.env.SLO_BURN_FAST = '4';
    process.env.SLO_BURN_SLOW = '2';
    expect(sloStatus({ ...base, burnShort: 4 })).toBe('AT_RISK');
    expect(sloStatus({ ...base, burnShort: 2 })).toBe('WATCH');
  });
});

describe('aggregateSamples / mergeBuckets', () => {
  it('folds minute-grain samples into one good/total pair', () => {
    expect(
      aggregateSamples([
        { totalEvents: 100, goodEvents: 99 },
        { totalEvents: 50, goodEvents: 50 },
        { totalEvents: 10, goodEvents: 5 },
      ]),
    ).toEqual({ good: 154, total: 160 });
  });

  it('survives missing, null and negative counters', () => {
    // Negative counters (a counter reset by a restarting replica) clamp to zero,
    // so they can never subtract from a window's good or total events.
    expect(
      aggregateSamples([
        { totalEvents: 10, goodEvents: 10 },
        { totalEvents: 5, goodEvents: null as unknown as number },
        { totalEvents: -100, goodEvents: -100 },
      ]),
    ).toEqual({ good: 10, total: 15 });
    expect(aggregateSamples([])).toEqual({ good: 0, total: 0 });
  });

  it('adds cumulative histograms across samples, keeping every bound', () => {
    const merged = mergeBuckets([
      { totalEvents: 2, goodEvents: 2, buckets: { '10': 1, '100': 2 } },
      { totalEvents: 3, goodEvents: 3, buckets: { '10': 2, '100': 5 } },
      { totalEvents: 0, goodEvents: 0 },
    ]);
    expect(merged).toEqual({ '10': 3, '100': 7 });
  });
});

describe('percentileFromBuckets', () => {
  it('interpolates inside the bucket that wins, rather than returning its bound', () => {
    const buckets = { '10': 50, '25': 80, '100': 100 };
    // rank 95 of 100 lands in the 25..100 bucket, 15 of its 20 observations in.
    expect(percentileFromBuckets(buckets, 0.95)).toBe(81);
    // rank 50 is the last observation of the first bucket.
    expect(percentileFromBuckets(buckets, 0.5)).toBe(10);
    expect(percentileFromBuckets(buckets, 0.1)).toBe(2);
  });

  it('never reports a value above the winning bucket bound', () => {
    expect(percentileFromBuckets({ '10': 100 }, 0.99)).toBe(10);
    expect(percentileFromBuckets({ '10': 100 }, 0.9999)).toBe(10);
  });

  it('returns null when there is no distribution to read', () => {
    expect(percentileFromBuckets({}, 0.95)).toBeNull();
    expect(percentileFromBuckets({ '10': 0, '100': 0 }, 0.95)).toBeNull();
    expect(percentileFromBuckets({ '0': 5, '-5': 9, nope: 3 }, 0.95)).toBeNull();
  });

  it('ignores unusable bounds but keeps the rest', () => {
    // Only the 10ms bound is usable, so the percentile is that bucket's own value.
    expect(percentileFromBuckets({ '0': 5, nope: 3, '10': 10 }, 0.9)).toBe(9);
  });

  it('interpolates from zero inside the lowest bucket', () => {
    // rank 2 of the 20 observations in the window sits 2/10 of the way into the
    // 10ms bucket, and the first bucket is measured from zero.
    expect(percentileFromBuckets({ '10': 10, '100': 20 }, 0.1)).toBe(2);
    expect(percentileFromBuckets({ '10': 1000 }, 0.5)).toBe(5);
  });

  it('is stable when buckets arrive in a random order', () => {
    const a = percentileFromBuckets({ '100': 100, '10': 50, '25': 80 }, 0.95);
    const b = percentileFromBuckets({ '25': 80, '100': 100, '10': 50 }, 0.95);
    expect(a).toBe(b);
  });
});

describe('histogramFromTimings', () => {
  it('produces a cumulative histogram over the supplied bounds', () => {
    expect(histogramFromTimings([5, 20, 200], [10, 25, 100])).toEqual({ '10': 1, '25': 2, '100': 2 });
  });

  it('sorts the bounds it is given', () => {
    expect(histogramFromTimings([5, 20], [100, 10, 25])).toEqual({ '10': 1, '25': 2, '100': 2 });
  });

  it('leaves timings slower than every bound out of the counts', () => {
    const hist = histogramFromTimings([5, 5000], [10, 100]);
    expect(hist).toEqual({ '10': 1, '100': 1 });
    expect(percentileFromBuckets(hist, 0.95)).toBe(10);
  });

  it('round-trips: a histogram built from a known distribution reports its median', () => {
    const timings = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100 ms
    const bounds = [10, 25, 50, 100];
    const hist = histogramFromTimings(timings, bounds);
    expect(hist).toEqual({ '10': 10, '25': 25, '50': 50, '100': 100 });
    expect(percentileFromBuckets(hist, 0.5)).toBe(50);
    expect(percentileFromBuckets(hist, 0.95)).toBe(95);
  });
});

describe('latencySli', () => {
  it('reads the share inside the budget from the merged histogram', () => {
    const samples: Array<{ totalEvents: number; goodEvents: number; buckets: Record<string, number> }> = [
      { totalEvents: 100, goodEvents: 100, buckets: histogramFromTimings(Array.from({ length: 90 }, () => 50).concat(Array.from({ length: 10 }, () => 900)), [100, 400, 1000]) },
    ];
    const sli = latencySli(samples, 400);
    expect(sli.total).toBe(100);
    expect(sli.good).toBe(90);
    expect(sli.p95Ms).not.toBeNull();
  });

  it('falls back to the stored p95 when the source recorded no histogram', () => {
    const sli = latencySli(
      [
        { totalEvents: 100, goodEvents: 100, latencyP95Ms: 300 },
        { totalEvents: 100, goodEvents: 100, latencyP95Ms: 900 },
      ],
      400,
    );
    expect(sli).toEqual({ good: 100, total: 200, p95Ms: 900 });
  });

  it('reports the worst p95 of the window, not an average of them', () => {
    const sli = latencySli(
      [
        { totalEvents: 10, goodEvents: 10, latencyP95Ms: 5000 },
        { totalEvents: 1000, goodEvents: 1000, latencyP95Ms: 20 },
      ],
      400,
    );
    expect(sli.p95Ms).toBe(5000);
    expect(sli.good).toBe(1000);
  });

  it('has nothing to say about a window with neither buckets nor p95s', () => {
    expect(latencySli([{ totalEvents: 5, goodEvents: 5 }], 400)).toEqual({ good: 0, total: 5, p95Ms: null });
    expect(latencySli([], 400)).toEqual({ good: 0, total: 0, p95Ms: null });
  });

  it('uses the configured budget when the caller does not pass one', () => {
    process.env.SLO_LATENCY_P95_MS = '100';
    const samples = [{ totalEvents: 10, goodEvents: 10, buckets: { '50': 4, '200': 10 } }];
    expect(latencySli(samples).good).toBe(4);
    expect(latencySli(samples, 200).good).toBe(10);
  });
});

describe('incidentDowntimeSeconds', () => {
  const windowStart = Date.parse('2026-10-01T00:00:00Z');
  const windowEnd = windowStart + 30 * DAY_MS;

  it('counts only the part of an incident that overlaps the window', () => {
    const incidents = [{ startedAt: windowStart - DAY_MS, endedAt: windowStart + DAY_MS }];
    expect(incidentDowntimeSeconds(incidents, windowStart, windowEnd)).toBe(24 * 3600);
  });

  it('runs an open incident to the end of the window', () => {
    const incidents = [{ startedAt: windowEnd - 600_000, endedAt: null }];
    expect(incidentDowntimeSeconds(incidents, windowStart, windowEnd)).toBe(600);
  });

  it('sums separate incidents and ignores ones that ended before the window', () => {
    const incidents = [
      { startedAt: windowStart + DAY_MS, endedAt: windowStart + DAY_MS + 120_000 },
      { startedAt: windowStart + 5 * DAY_MS, endedAt: windowStart + 5 * DAY_MS + 60_000 },
      { startedAt: windowStart - 2 * DAY_MS, endedAt: windowStart - DAY_MS },
    ];
    expect(incidentDowntimeSeconds(incidents, windowStart, windowEnd)).toBe(180);
  });

  it('is zero with no incidents', () => {
    expect(incidentDowntimeSeconds([], windowStart, windowEnd)).toBe(0);
  });
});

describe('availabilityFromDowntime', () => {
  it('turns 43.2 minutes of downtime in a month into 99.9%', () => {
    expect(availabilityFromDowntime(MONTH_SECONDS, Math.round(43.2 * 60))).toBeCloseTo(0.999, 6);
  });

  it('never reports a negative availability', () => {
    expect(availabilityFromDowntime(3600, 7200)).toBe(0);
  });

  it('treats a zero-length window as available rather than dividing by it', () => {
    expect(availabilityFromDowntime(0, 60)).toBe(1);
  });
});

describe('combineAvailability', () => {
  it('takes the worst source, because the customer experiences the worst case', () => {
    expect(combineAvailability([{ ratio: 1 }, { ratio: 0.97 }])).toBe(0.97);
    expect(combineAvailability([{ ratio: 0.9995 }, { ratio: 0.9999 }])).toBe(0.9995);
  });

  it('is perfect with no sources and skips unreadable ones', () => {
    expect(combineAvailability([])).toBe(1);
    expect(combineAvailability([{ ratio: Number.NaN }, { ratio: 0.999 }])).toBe(0.999);
  });

  it('ignores the weight on purpose: a weighted average would let a perfect internal count hide a failed probe set', () => {
    expect(combineAvailability([{ ratio: 1, weight: 1000 }, { ratio: 0.5, weight: 1 }])).toBe(0.5);
  });
});

describe('probeAvailability', () => {
  const now = Date.parse('2026-10-28T12:00:00Z');

  it('is the share of fresh probes that succeeded', () => {
    const probes = [
      { ok: true, probedAt: now - 60_000 },
      { ok: false, probedAt: now - 120_000 },
      { ok: true, probedAt: now - 180_000 },
    ];
    expect(probeAvailability(probes, now)).toEqual({ ratio: 2 / 3, ok: 2, total: 3, stale: 0 });
  });

  it('drops probes older than the freshness horizon and reports how many', () => {
    const probes = [
      { ok: true, probedAt: now - 60_000 },
      { ok: false, probedAt: now - 5 * HOUR_MS },
      { ok: false, probedAt: now - 9 * HOUR_MS },
    ];
    const result = probeAvailability(probes, now);
    expect(result).toEqual({ ratio: 1, ok: 1, total: 1, stale: 2 });
  });

  it('honours a custom horizon', () => {
    const probes = [{ ok: true, probedAt: now - 60_000 }, { ok: false, probedAt: now - 10 * MINUTE_MS }];
    expect(probeAvailability(probes, now, 5 * MINUTE_MS).total).toBe(1);
  });

  it('says nothing rather than paging nobody: with no fresh probes the ratio is 1 and total is 0', () => {
    expect(probeAvailability([], now)).toEqual({ ratio: 1, ok: 0, total: 0, stale: 0 });
  });
});

describe('computeSlo', () => {
  it('produces a full result for a healthy window', () => {
    const result = computeSlo({ sli: 'availability', objective: 0.999, windowDays: 30, good: 99_990, total: 100_000 });
    expect(result.ratio).toBeCloseTo(0.9999, 6);
    expect(result.totalEvents).toBe(100_000);
    expect(result.badEvents).toBe(10);
    expect(result.budgetTotalRatio).toBeCloseTo(0.001, 6);
    expect(result.budgetConsumedRatio).toBeCloseTo(0.1, 4);
    expect(result.budgetRemainingRatio).toBeCloseTo(0.9, 4);
    // 0.01% bad against a 0.1% tolerance is a tenth of the allowed rate.
    expect(result.burnRateShort).toBeCloseTo(0.1, 4);
    expect(result.status).toBe('HEALTHY');
  });

  it('breaches when the budget is gone', () => {
    const result = computeSlo({ sli: 'availability', objective: 0.999, windowDays: 30, good: 99_500, total: 100_000 });
    expect(result.ratio).toBeCloseTo(0.995, 6);
    expect(result.budgetConsumedRatio).toBeCloseTo(5, 3);
    expect(result.budgetRemainingRatio).toBe(0);
    expect(result.status).toBe('BREACHED');
  });

  it('folds a logged incident into the ratio instead of trusting the 5xx count', () => {
    // Every request answered OK, but an hour of confirmed downtime happened.
    const result = computeSlo({
      sli: 'availability',
      objective: 0.999,
      windowDays: 30,
      good: 100_000,
      total: 100_000,
      downtimeSeconds: 3600,
      windowSeconds: MONTH_SECONDS,
    });
    expect(result.ratio).toBeCloseTo(availabilityFromDowntime(MONTH_SECONDS, 3600), 6);
    expect(result.ratio).toBeLessThan(0.999);
    expect(result.status).toBe('BREACHED');
    // The consumed figure comes from the combined ratio, not from good/total.
    expect(result.budgetConsumedRatio).toBeGreaterThan(1);
  });

  it('leaves a traffic-less window HEALTHY with zero events recorded', () => {
    const result = computeSlo({ sli: 'payment_success', objective: 0.995, windowDays: 30, good: 0, total: 0 });
    expect(result.ratio).toBe(1);
    expect(result.status).toBe('HEALTHY');
    expect(result.totalEvents).toBe(0);
    expect(result.budgetConsumedRatio).toBe(0);
  });

  it('measures the burn from the short and long slices separately', () => {
    const result = computeSlo({
      sli: 'availability',
      objective: 0.999,
      windowDays: 30,
      good: 99_900,
      total: 100_000,
      shortGood: 985,
      shortTotal: 1000, // 1.5% bad in the last hour = 15x the tolerated share
      longGood: 99_800,
      longTotal: 100_000,
    });
    expect(result.burnRateShort).toBeCloseTo(15, 1);
    expect(result.budgetSpentShortRatio).toBeCloseTo((15 * 1) / (30 * 24), 4);
    expect(result.burnRateLong).toBeCloseTo(2, 1);
    expect(result.status).toBe('AT_RISK');
  });

  it('applies the latency objective to the share inside the p95 budget', () => {
    const result = computeSlo({ sli: 'latency_p95', objective: 0.99, windowDays: 30, good: 9_800, total: 10_000 });
    expect(result.ratio).toBe(0.98);
    expect(result.budgetConsumedRatio).toBeCloseTo(2, 3);
    expect(result.status).toBe('BREACHED');
  });
});

describe('SLA service credits', () => {
  it('publishes the four rungs the SLA document lists, in descending order', () => {
    const ladder = slaCreditLadder();
    expect(ladder.map((t) => t.minAvailability)).toEqual([0.999, 0.99, 0.95, 0]);
    expect(ladder.map((t) => t.creditRatio)).toEqual([0, 0.1, 0.25, 0.5]);
  });

  it('pays nothing while the commitment is met', () => {
    expect(creditRatioFor(1).creditRatio).toBe(0);
    expect(creditRatioFor(0.999).creditRatio).toBe(0);
    expect(creditRatioFor(0.999).label).toMatch(/no credit/i);
  });

  it('steps up exactly at the boundaries the document states', () => {
    expect(creditRatioFor(0.9989).creditRatio).toBe(0.1);
    expect(creditRatioFor(0.99).creditRatio).toBe(0.1);
    expect(creditRatioFor(0.9899).creditRatio).toBe(0.25);
    expect(creditRatioFor(0.95).creditRatio).toBe(0.25);
    expect(creditRatioFor(0.9499).creditRatio).toBe(0.5);
    expect(creditRatioFor(0).creditRatio).toBe(0.5);
  });

  it('computes the amount on the fee basis, to the cent', () => {
    expect(creditAmountFor(0.999, 500)).toEqual({ ratio: 0, amount: 0, label: expect.stringMatching(/no credit/i) });
    expect(creditAmountFor(0.995, 500).amount).toBe(50);
    expect(creditAmountFor(0.97, 500).amount).toBe(125);
    expect(creditAmountFor(0.5, 500).amount).toBe(250);
  });

  it('never credits a negative or absent fee basis', () => {
    expect(creditAmountFor(0.5, -100).amount).toBe(0);
    expect(creditAmountFor(0.5, 0).amount).toBe(0);
    expect(creditAmountFor(0.5, null as unknown as number).amount).toBe(0);
  });

  it('can be given a different ladder, so a negotiated Enterprise tier is possible', () => {
    const custom = [{ minAvailability: 0.99, creditRatio: 0.2, label: 'negotiated 20%' }];
    expect(creditRatioFor(0.995, custom).label).toBe('negotiated 20%');
    expect(creditAmountFor(0.995, 100, custom).amount).toBe(20);
  });
});

describe('sloAlertsFor', () => {
  const result = (over: Partial<ReturnType<typeof computeSlo>>) =>
    ({ ...computeSlo({ sli: 'availability', objective: 0.999, windowDays: 30, good: 99_990, total: 100_000 }), ...over } as ReturnType<typeof computeSlo>);

  it('stays quiet when the service is inside its objective', () => {
    expect(sloAlertsFor(result({}))).toEqual([]);
  });

  it('raises a critical once the budget is exhausted', () => {
    const alerts = sloAlertsFor(result({ budgetConsumedRatio: 1.4, budgetRemainingRatio: 0, ratio: 0.998, burnRateLong: 30 }));
    expect(alerts.map((a) => a.name)).toEqual(['SloBudgetExhausted']);
    expect(alerts[0].severity).toBe('critical');
    expect(alerts[0].summary).toContain('30-day error budget');
    expect(alerts[0].summary).toContain('99.800%');
    expect(alerts[0].summary).toContain('99.90%');
  });

  it('pages on the fast burn while any budget is left', () => {
    const alerts = sloAlertsFor(result({ burnRateShort: 20, budgetRemainingRatio: 0.5 }));
    expect(alerts.map((a) => a.name)).toEqual(['SloBurnFast']);
    expect(alerts[0].severity).toBe('warning');
    expect(alerts[0].summary).toContain('20.0x');
    // 20x for one hour of a 30-day window is 20/720 of the month's budget.
    expect(alerts[0].summary).toContain('2.8% of the 30-day budget in that hour');
    expect(alerts[0].summary).toContain('50% of the budget remains');
    expect(alerts[0].burn).toBe(20);
    expect(alerts[0].budgetRemaining).toBe(0.5);
  });

  it('escalates the fast burn to critical when the budget is nearly gone', () => {
    expect(sloAlertsFor(result({ burnRateShort: 20, budgetRemainingRatio: 0.01 }))[0].severity).toBe('critical');
  });

  it('sends the slower burn to a ticket instead, and never both', () => {
    // A fast burn wins whenever it is tripping: the two are alternatives, not
    // duplicates, so an operator never gets paged and ticketed for one event.
    const fast = sloAlertsFor(result({ burnRateShort: 20, burnRateLong: 7, budgetRemainingRatio: 0.4 }));
    expect(fast.map((a) => a.name)).toEqual(['SloBurnFast']);
    const slow = sloAlertsFor(result({ burnRateShort: 3, burnRateLong: 7, budgetRemainingRatio: 0.4 }));
    expect(slow.map((a) => a.name)).toEqual(['SloBurnSlow']);
    expect(slow[0].severity).toBe('warning');
    expect(slow[0].summary).toContain('7.0x the allowed rate for 6h');
    expect(slow[0].summary).toContain('5.8% of the 30-day budget');
  });

  it('does not invent a burn alert for a window that had no traffic', () => {
    expect(sloAlertsFor(result({ burnRateShort: 100, burnRateLong: 100, totalEvents: 0 }))).toEqual([]);
  });
});

describe('sloWindow / bucketStart', () => {
  it('snaps the window so a re-run produces the same row', () => {
    const now = Date.parse('2026-10-28T13:37:42.555Z');
    const win = sloWindow(now, 30);
    expect(win.windowEnd).toBe(Date.parse('2026-10-28T13:00:00.000Z'));
    expect(win.windowStart).toBe(win.windowEnd - 30 * DAY_MS);
    expect(win.windowSeconds).toBe(30 * 24 * 3600);
    // Same hour, different minute -> identical window (the rollup is idempotent).
    expect(sloWindow(win.windowEnd + 59 * MINUTE_MS, 30)).toEqual(win);
  });

  it('supports a 7-day window and a custom snap', () => {
    const now = Date.parse('2026-10-28T13:37:42.555Z');
    expect(sloWindow(now, 7).windowSeconds).toBe(7 * 24 * 3600);
    const snapped = sloWindow(now, 1, MINUTE_MS);
    expect(snapped.windowEnd).toBe(Date.parse('2026-10-28T13:37:00.000Z'));
    expect(snapped.windowSeconds).toBe(24 * 3600);
  });

  it('truncates to the bucket, always backwards', () => {
    expect(bucketStart(61_000)).toBe(60_000);
    expect(bucketStart(59_999)).toBe(0);
    expect(bucketStart(125_000, 10_000)).toBe(120_000);
  });

  it('agrees with the hour/day constants the rest of the maths uses', () => {
    expect(HOUR_MS).toBe(3_600_000);
    expect(DAY_MS).toBe(24 * HOUR_MS);
  });
});

// The histogram bounds in observability.ts are fixed, and the published budget
// (400 ms) is deliberately not one of them, so reading a bucket by exact key
// finds nothing. These two helpers are the only correct way to answer "how many
// requests met the budget" from a cumulative histogram.
const BOUNDS = [10, 25, 50, 100, 150, 250, 500, 1000, 2500, 5000, 10000];

describe('countWithinBudget / histogramTotal', () => {
  const buckets = histogramFromTimings([5, 30, 120, 600], BOUNDS);

  it('reads the largest bound that does not exceed the budget', () => {
    // 400 ms is not a bucket; the honest reading is the 250 ms cumulative count,
    // which is 3 of the 4 timings (600 ms missed).
    expect(countWithinBudget(buckets, 400)).toBe(3);
    expect(histogramTotal(buckets)).toBe(4);
  });

  it('does not report zero when the budget falls between two bounds', () => {
    // The bug this pins: buckets[String(400)] is undefined, and an exact-key
    // lookup made every minute's latency SLI record zero good requests, so the
    // reliability chart showed 0% latency compliance on a fast system.
    expect(buckets['400']).toBeUndefined();
    expect(countWithinBudget(buckets)).toBe(3);
    expect(countWithinBudget(buckets, latencyBudgetMs())).toBe(3);
  });

  it('is exact when the budget coincides with a bound', () => {
    expect(countWithinBudget(buckets, 500)).toBe(3);
    expect(countWithinBudget(buckets, 1000)).toBe(4);
    expect(countWithinBudget(buckets, 10)).toBe(1);
  });

  it('treats a budget below the smallest bound as no headroom at all', () => {
    expect(countWithinBudget(buckets, 5)).toBe(0);
  });

  it('follows the configured budget', () => {
    process.env.SLO_LATENCY_P95_MS = '150';
    expect(countWithinBudget(buckets)).toBe(3);
    process.env.SLO_LATENCY_P95_MS = '100';
    expect(countWithinBudget(buckets)).toBe(2);
  });

  it('survives an empty, missing or non-numeric histogram', () => {
    expect(countWithinBudget({})).toBe(0);
    expect(countWithinBudget(null)).toBe(0);
    expect(countWithinBudget(undefined)).toBe(0);
    expect(histogramTotal({})).toBe(0);
    expect(histogramTotal(null)).toBe(0);
    expect(histogramTotal({ abc: 5, '100': 7 })).toBe(7);
  });

  it('counts everything once the budget clears the widest bound', () => {
    expect(countWithinBudget(buckets, 10_000)).toBe(histogramTotal(buckets));
  });
});

describe('latencySli against a real histogram', () => {
  it('measures the share served inside the budget from merged buckets', () => {
    const samples = [
      { totalEvents: 3, goodEvents: 3, buckets: histogramFromTimings([5, 30, 120], BOUNDS) },
      { totalEvents: 2, goodEvents: 2, buckets: histogramFromTimings([600, 30], BOUNDS) },
    ];
    const sli = latencySli(samples);
    expect(sli.total).toBe(5);
    expect(sli.good).toBe(4);
    expect(sli.p95Ms).toBeGreaterThan(0);
  });

  it('counts a 300 ms response as compliant once the budget is a bound', () => {
    // This is the histogram shape the platform actually builds: observability.ts
    // adds the published budget to its bounds, so 300 ms lands in the 400 bucket
    // and reads as served inside the promise.
    const bounds = [...BOUNDS, 400].sort((a, b) => a - b);
    const samples = [
      { totalEvents: 10, goodEvents: 10, buckets: histogramFromTimings(new Array(10).fill(300), bounds) },
    ];
    expect(latencySli(samples)).toMatchObject({ total: 10, good: 10 });
  });

  it('is deliberately conservative when the budget is not representable', () => {
    // With no bound between 250 and 500 a 300 ms response cannot be told apart
    // from a 450 ms one, so the reading falls back to the 250 ms count. Wrong in
    // the only direction that cannot cost a customer anything.
    const samples = [
      { totalEvents: 10, goodEvents: 10, buckets: histogramFromTimings(new Array(10).fill(300), BOUNDS) },
    ];
    expect(latencySli(samples)).toMatchObject({ total: 10, good: 0 });
  });

  it('falls back to the stored p95 when a row carries no histogram', () => {
    const sli = latencySli([
      { totalEvents: 4, goodEvents: 4, latencyP95Ms: 210 },
      { totalEvents: 6, goodEvents: 6, latencyP95Ms: 900 },
    ]);
    expect(sli.total).toBe(10);
    expect(sli.good).toBe(4);
    expect(sli.p95Ms).toBe(900);
  });
});

describe('latencyShortfall / latencyCreditRatio (SLA §7)', () => {
  it('calls a period that missed the objective a breach, with the measured share', () => {
    const out = latencyShortfall([{ totalEvents: 1000, goodEvents: 0, buckets: { '400': 980, '1000': 1000 } }], 0.99);
    expect(out).toEqual({ ratio: 0.98, total: 1000, breached: true });
  });

  it('accepts a period that exactly makes the cut', () => {
    // 990 of 1000 inside the budget is the objective itself, and §7 promises a
    // credit only for a *breach*, so a tie goes to the service.
    expect(latencyShortfall([{ totalEvents: 1000, goodEvents: 1000, buckets: { '400': 990, '1000': 1000 } }], 0.99)).toEqual({
      ratio: 0.99,
      total: 1000,
      breached: false,
    });
  });

  it('never calls an unmeasured period a breach', () => {
    // An empty period has no evidence either way, and offering a credit (or
    // claiming compliance) on absent data would be a fabrication in both
    // directions.
    expect(latencyShortfall([], 0.99)).toEqual({ ratio: 1, total: 0, breached: false });
    expect(latencyShortfall([{ totalEvents: 0, goodEvents: 0 }], 0.99).breached).toBe(false);
  });

  it('honours a moved objective and a moved budget', () => {
    const sample = [{ totalEvents: 100, goodEvents: 100, buckets: { '250': 90, '500': 100 } }];
    // 90% of requests inside the published 400 ms budget: comfortable against an
    // 85% objective, a breach against 95%.
    expect(latencyShortfall(sample, 0.85)).toMatchObject({ ratio: 0.9, breached: false });
    expect(latencyShortfall(sample, 0.95)).toMatchObject({ ratio: 0.9, breached: true });
    // Tighten the budget to 200 ms and no bound in this histogram can show a
    // single compliant request.
    expect(latencyShortfall(sample, 0.85, 200)).toMatchObject({ ratio: 0, breached: true });
  });

  it('publishes the 5% credit the SLA promises, and lets an operator retune it', () => {
    expect(latencyCreditRatio()).toBe(0.05);
    process.env.SLA_LATENCY_CREDIT_RATIO = '0.1';
    expect(latencyCreditRatio()).toBe(0.1);
  });

  it('treats zero as a deliberate switch-off and nonsense as unset', () => {
    process.env.SLA_LATENCY_CREDIT_RATIO = '0';
    expect(latencyCreditRatio()).toBe(0);
    process.env.SLA_LATENCY_CREDIT_RATIO = '7';
    expect(latencyCreditRatio()).toBe(0.05);
    process.env.SLA_LATENCY_CREDIT_RATIO = '';
    expect(latencyCreditRatio()).toBe(0.05);
  });
});
