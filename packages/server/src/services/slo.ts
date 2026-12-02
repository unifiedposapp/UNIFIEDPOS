// ─── Service level objectives: the measurable half (§39 / SLA) ──────────────
// Pure SLO arithmetic. The pricing page has advertised "99.9% uptime SLA" since
// the platform was written, while nothing in the code could confirm or refute
// it - the in-process counters in observability.ts are per-replica and reset on
// restart, so they cannot carry a 30-day window. This module is the maths that
// turns those counters into an objective, an error budget, a burn rate and (for
// tenants on an SLA tier) a service credit.
//
// Conventions follow the Google SRE workbook so the numbers are recognisable to
// anyone operating Alertmanager: budget = 1 - objective, burn rate = observed
// bad-request ratio divided by the tolerated ratio over the SLO window, and the
// 14.4x/6x multi-hour triggers that page a human before the budget is gone.

export type SliKind = 'availability' | 'latency_p95' | 'payment_success' | 'probe_availability';

export const SLI_KINDS: SliKind[] = ['availability', 'latency_p95', 'payment_success', 'probe_availability'];

export interface Sample {
  totalEvents: number;
  goodEvents: number;
  /** Cumulative histogram: { "10": 120, "25": 190, ... } counts at or below each bound. */
  buckets?: Record<string, number> | null;
  latencyP95Ms?: number | null;
  /** Epoch ms of the sample bucket, when the caller needs windowing. */
  at?: number;
}

export interface SloTarget {
  sli: SliKind;
  objective: number;
  windowDays: number;
}

export interface SloResult {
  sli: SliKind;
  objective: number;
  windowDays: number;
  ratio: number;
  totalEvents: number;
  badEvents: number;
  budgetTotalRatio: number;
  budgetConsumedRatio: number;
  budgetRemainingRatio: number;
  burnRateShort: number;
  burnRateLong: number;
  /**
   * Share of the window's total budget the short (1h) / long (6h) observation
   * windows are spending at the current burn rate. Optional because it is
   * derived, and snapshots read back from the database may predate it.
   */
  budgetSpentShortRatio?: number;
  budgetSpentLongRatio?: number;
  status: SloStatus;
}

export type SloStatus = 'HEALTHY' | 'WATCH' | 'AT_RISK' | 'BREACHED';

// A key that is present but blank (`SLO_WINDOW_DAYS=` in a compose or render
// file) reads as 0 through Number(), which is a valid-looking number and would
// silently zero an objective or a window. Blank therefore means "unset" here.
function envRaw(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return undefined;
  const v = Number(raw);
  return Number.isFinite(v) ? v : undefined;
}

function envNum(name: string, fallback: number): number {
  return envRaw(name) ?? fallback;
}

function envRatio(name: string, fallback: number): number {
  const v = envRaw(name);
  if (v === undefined || v <= 0 || v > 1) return fallback;
  return v;
}

/** The published objectives. /legal/sla quotes these; keep them in step. */
export function sloDefaults(): SloTarget[] {
  return [
    { sli: 'availability', objective: envRatio('SLO_AVAILABILITY', 0.999), windowDays: envNum('SLO_WINDOW_DAYS', 30) },
    { sli: 'probe_availability', objective: envRatio('SLO_PROBE_AVAILABILITY', 0.999), windowDays: envNum('SLO_WINDOW_DAYS', 30) },
    // Latency is expressed as "share of requests faster than the p95 budget".
    { sli: 'latency_p95', objective: envRatio('SLO_LATENCY_OBJECTIVE', 0.99), windowDays: envNum('SLO_WINDOW_DAYS', 30) },
    { sli: 'payment_success', objective: envRatio('SLO_PAYMENT_SUCCESS', 0.995), windowDays: envNum('SLO_WINDOW_DAYS', 30) },
  ];
}

/** p95 budget in ms for the latency SLI (SLO_LATENCY_P95_MS). */
export function latencyBudgetMs(): number {
  return Math.max(10, envNum('SLO_LATENCY_P95_MS', 400));
}

/** The burn-rate multipliers that raise an alert (workbook defaults). */
export function burnThresholds(): { fast: number; slow: number; fastHours: number; slowHours: number } {
  return {
    fast: envNum('SLO_BURN_FAST', 14.4),
    slow: envNum('SLO_BURN_SLOW', 6),
    fastHours: envNum('SLO_BURN_FAST_HOURS', 1),
    slowHours: envNum('SLO_BURN_SLOW_HOURS', 6),
  };
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** Tolerated bad-event share for an objective (0.999 -> 0.001). */
export function errorBudgetRatio(objective: number): number {
  if (!Number.isFinite(objective) || objective <= 0 || objective > 1) return 0;
  return Math.max(0, 1 - objective);
}

/** Good/total, treated as perfect when there is no traffic to judge. */
export function sliRatio(good: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1;
  const r = good / total;
  return r < 0 ? 0 : r > 1 ? 1 : r;
}

/** Fraction of the window's budget already spent (can exceed 1 = overspent). */
export function budgetConsumed(good: number, total: number, objective: number): number {
  const budget = errorBudgetRatio(objective);
  if (budget <= 0) return sliRatio(good, total) >= 1 ? 0 : 1;
  const ratio = sliRatio(good, total);
  return Math.max(0, (1 - ratio) / budget);
}

export function budgetRemaining(good: number, total: number, objective: number): number {
  return Math.max(0, 1 - budgetConsumed(good, total, objective));
}

/**
 * Burn rate: how many times faster than allowed the failures are arriving.
 *
 * It is dimensionless by construction. The allowed bad *share* of traffic is
 * `1 - objective`; the observed bad share over the short or long window is
 * `1 - ratio`; their quotient is the burn rate. The window length does not
 * appear in the division because it cancels: in a one-hour slice both the
 * observed bad events and the events the budget would have allowed scale with
 * the same request count. What the window length decides is which threshold
 * counts as alarming (14.4x over 1h, 6x over 6h), and how much of the total
 * budget that hour is spending - see budgetSpentInWindow().
 *
 * Getting this right matters: dividing the tolerated share by the number of
 * hours in the window instead would inflate every reading by ~720x for a 30-day
 * SLO, so a service sitting exactly at its 99.9% objective would read as a
 * catastrophic burn and the paging alert would fire forever.
 */
export function burnRate(ratio: number, objective: number): number {
  const budget = errorBudgetRatio(objective);
  // A corrupt reading is not a burn: reporting 0 keeps a NaN counter from being
  // dressed up as an emergency (or, worse, printing "NaNx" on the dashboard).
  if (budget <= 0 || !Number.isFinite(ratio)) return 0;
  const observedBad = Math.max(0, 1 - ratio);
  return Number((observedBad / budget).toFixed(4));
}

/**
 * Share of the whole window's error budget that a given burn rate consumes in
 * `windowHours`. This is the figure a human reads as "how urgent is it": the
 * canonical 14.4x over one hour of a 30-day SLO spends 2% of the month, which
 * is why that pair is the paging threshold and not something larger.
 */
export function budgetSpentInWindow(burn: number, windowHours: number, windowDays: number): number {
  const windowHoursTotal = windowDays * 24;
  if (!Number.isFinite(burn) || windowHoursTotal <= 0 || windowHours <= 0) return 0;
  return Number(((burn * windowHours) / windowHoursTotal).toFixed(6));
}

/**
 * Status ladder. A window with no traffic is HEALTHY, not BREACHED: an empty
 * sample set must not page anyone, but it is reported as `totalEvents: 0` so the
 * dashboard can say "no data" instead of implying coverage it does not have.
 */
export function sloStatus(input: {
  ratio: number;
  objective: number;
  burnShort: number;
  burnLong: number;
  totalEvents: number;
  budgetConsumedRatio: number;
}): SloStatus {
  const { ratio, objective, burnShort, burnLong, totalEvents, budgetConsumedRatio } = input;
  if (totalEvents > 0 && ratio < objective && budgetConsumedRatio >= 1) return 'BREACHED';
  if (budgetConsumedRatio >= 1) return 'AT_RISK';
  const t = burnThresholds();
  if (totalEvents > 0 && burnShort >= t.fast) return 'AT_RISK';
  if (totalEvents > 0 && (burnShort >= t.slow || burnLong >= t.fast || budgetConsumedRatio >= 0.75)) return 'WATCH';
  return 'HEALTHY';
}

/** Fold minute-grain samples into one good/total pair. */
export function aggregateSamples(samples: Sample[]): { good: number; total: number } {
  let good = 0;
  let total = 0;
  for (const s of samples) {
    good += Math.max(0, s.goodEvents || 0);
    total += Math.max(0, s.totalEvents || 0);
  }
  return { good, total };
}

/** Merge cumulative histograms from several samples (keys may arrive as strings). */
export function mergeBuckets(samples: Sample[]): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const s of samples) {
    if (!s.buckets) continue;
    for (const [le, count] of Object.entries(s.buckets)) {
      const key = String(le);
      merged[key] = (merged[key] || 0) + (Number(count) || 0);
    }
  }
  return merged;
}

/**
 * Percentile from a cumulative histogram, linearly interpolated inside the
 * winning bucket. Merging buckets and then taking one percentile is correct;
 * averaging per-bucket percentiles is not, which is why the samples store the
 * buckets and not just a p95.
 */
export function percentileFromBuckets(buckets: Record<string, number>, p: number): number | null {
  const entries = Object.entries(buckets)
    .map(([le, count]) => ({ le: Number(le), count: Number(count) || 0 }))
    .filter((e) => Number.isFinite(e.le) && e.le > 0)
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
      const value = prevLe + ((e.le - prevLe) * within) / span;
      return Math.round(Math.min(value, e.le));
    }
    prevLe = e.le;
    prevCount = e.count;
  }
  return entries[entries.length - 1].le;
}

/** Build a cumulative histogram from raw durations, for tests and sampling. */
export function histogramFromTimings(timings: number[], bounds: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  const sorted = bounds.slice().sort((a, b) => a - b);
  for (const t of timings) {
    for (const b of sorted) {
      if (t <= b) {
        out[String(b)] = (out[String(b)] || 0) + 1;
        break;
      }
    }
  }
  // Cumulative: each bucket counts everything at or below its bound.
  const cumulative: Record<string, number> = {};
  let running = 0;
  for (const b of sorted) {
    running += out[String(b)] || 0;
    cumulative[String(b)] = running;
  }
  return cumulative;
}

/** Total requests a cumulative histogram accounts for - its widest bucket. */
export function histogramTotal(buckets: Record<string, number> | null | undefined): number {
  const keys = Object.keys(buckets || {})
    .map(Number)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  return keys.length ? Number(buckets?.[String(keys[keys.length - 1])] || 0) : 0;
}

/**
 * Requests served at or inside a latency budget, read from a cumulative
 * histogram. The bounds are fixed buckets, so a budget of 400 ms has to be
 * answered by the largest bound that does not exceed it (250 ms); looking for
 * an exact "400" key finds nothing and would report every request as late.
 */
export function countWithinBudget(buckets: Record<string, number> | null | undefined, budgetMs = latencyBudgetMs()): number {
  let good = 0;
  for (const [le, count] of Object.entries(buckets || {})) {
    if (Number(le) <= budgetMs) good = Math.max(good, Number(count) || 0);
  }
  return good;
}

/** Latency SLI: share of requests that finished inside the p95 budget. */
export function latencySli(samples: Sample[], budgetMs = latencyBudgetMs()): { good: number; total: number; p95Ms: number | null } {
  const merged = mergeBuckets(samples);
  const bucketCount = Object.keys(merged).length;
  if (bucketCount === 0) {
    // No histogram (older rows / probe-only sources): fall back to stored p95s.
    let total = 0;
    let good = 0;
    let p95Max: number | null = null;
    for (const s of samples) {
      total += s.totalEvents;
      if (typeof s.latencyP95Ms === 'number') {
        p95Max = p95Max === null ? s.latencyP95Ms : Math.max(p95Max, s.latencyP95Ms);
        if (s.latencyP95Ms <= budgetMs) good += s.totalEvents;
      }
    }
    return { good, total, p95Ms: p95Max };
  }
  return {
    good: countWithinBudget(merged, budgetMs),
    total: histogramTotal(merged),
    p95Ms: percentileFromBuckets(merged, 0.95),
  };
}

/** Incident overlap with the window, in seconds (an open incident runs to `now`). */
export function incidentDowntimeSeconds(
  incidents: Array<{ startedAt: number; endedAt: number | null }>,
  windowStart: number,
  windowEnd: number,
): number {
  let ms = 0;
  for (const i of incidents) {
    const start = Math.max(i.startedAt, windowStart);
    const end = Math.min(i.endedAt ?? windowEnd, windowEnd);
    if (end > start) ms += end - start;
  }
  return Math.round(ms / 1000);
}

/**
 * Availability from recorded downtime. Used alongside (not instead of) the
 * 5xx-derived SLI, so a partial or mis-detected outage the team has written
 * down still counts against the objective.
 */
export function availabilityFromDowntime(windowSeconds: number, downtimeSeconds: number): number {
  if (windowSeconds <= 0) return 1;
  return Math.max(0, 1 - downtimeSeconds / windowSeconds);
}

/**
 * Combine the sources for one SLI conservatively (the worst wins). A service
 * that looks perfect from inside but 3% of external probes failed is not
 * perfect, and the customer experiences the worst case, not the average.
 */
export function combineAvailability(sources: Array<{ ratio: number; weight?: number }>): number {
  const usable = sources.filter((s) => Number.isFinite(s.ratio));
  if (usable.length === 0) return 1;
  return Math.min(...usable.map((s) => s.ratio));
}

/** Probe results -> availability, ignoring probes that have gone stale. */
export function probeAvailability(
  probes: Array<{ ok: boolean; probedAt: number; latencyMs?: number; source?: string }>,
  now: number,
  freshMs = 4 * HOUR_MS,
): { ratio: number; ok: number; total: number; stale: number } {
  const fresh = probes.filter((p) => now - p.probedAt <= freshMs);
  const total = fresh.length;
  const ok = fresh.filter((p) => p.ok).length;
  return { ratio: sliRatio(ok, total), ok, total, stale: probes.length - total };
}

/** Compute the full result for one SLI from its samples. */
export function computeSlo(input: {
  sli: SliKind;
  objective: number;
  windowDays: number;
  good: number;
  total: number;
  /** Short-window (e.g. last hour) good/total, when available. */
  shortGood?: number;
  shortTotal?: number;
  longGood?: number;
  longTotal?: number;
  shortHours?: number;
  longHours?: number;
  /** Downtime seconds to fold in (availability only). */
  downtimeSeconds?: number;
  windowSeconds?: number;
}): SloResult {
  const { sli, objective, windowDays } = input;
  const shortHours = input.shortHours ?? burnThresholds().fastHours;
  const longHours = input.longHours ?? burnThresholds().slowHours;

  let ratio = sliRatio(input.good, input.total);
  if (sli === 'availability' && input.downtimeSeconds && input.windowSeconds) {
    ratio = combineAvailability([
      { ratio },
      { ratio: availabilityFromDowntime(input.windowSeconds, input.downtimeSeconds) },
    ]);
  }

  const shortRatio =
    input.shortTotal && input.shortTotal > 0 ? sliRatio(input.shortGood ?? 0, input.shortTotal) : ratio;
  const longRatio = input.longTotal && input.longTotal > 0 ? sliRatio(input.longGood ?? 0, input.longTotal) : ratio;

  const budgetTotalRatio = errorBudgetRatio(objective);
  const budgetConsumedRatio = Number(budgetConsumed(input.good, input.total, objective).toFixed(6));
  const consumedFromRatio = budgetTotalRatio > 0 ? Math.max(0, (1 - ratio) / budgetTotalRatio) : budgetConsumedRatio;
  const budgetRemainingRatio = Math.max(0, Number((1 - Math.max(budgetConsumedRatio, consumedFromRatio)).toFixed(6)));

  const burnRateShort = burnRate(shortRatio, objective);
  const burnRateLong = burnRate(longRatio, objective);

  return {
    sli,
    objective,
    windowDays,
    ratio: Number(ratio.toFixed(6)),
    totalEvents: input.total,
    badEvents: Math.max(0, input.total - input.good),
    budgetTotalRatio: Number(budgetTotalRatio.toFixed(6)),
    budgetConsumedRatio: Number(Math.max(budgetConsumedRatio, consumedFromRatio).toFixed(6)),
    budgetRemainingRatio,
    burnRateShort,
    burnRateLong,
    budgetSpentShortRatio: budgetSpentInWindow(burnRateShort, shortHours, windowDays),
    budgetSpentLongRatio: budgetSpentInWindow(burnRateLong, longHours, windowDays),
    status: sloStatus({
      ratio,
      objective,
      burnShort: burnRateShort,
      burnLong: burnRateLong,
      totalEvents: input.total,
      budgetConsumedRatio: Math.max(budgetConsumedRatio, consumedFromRatio),
    }),
  };
}

// ─── SLA service credits ────────────────────────────────────────────────────
// The ladder published in /legal/sla. Kept as data so the number a tenant is
// actually offered comes from the same table the document describes, and a
// change to one is a visible change to the other.
export interface CreditTier {
  /** Measured availability at or above which this rung applies. */
  minAvailability: number;
  /** Share of the period's fee credited back. */
  creditRatio: number;
  label: string;
}

export function slaCreditLadder(): CreditTier[] {
  return [
    { minAvailability: 0.999, creditRatio: 0, label: 'Met - no credit due' },
    { minAvailability: 0.99, creditRatio: 0.1, label: 'Below 99.9% - 10% credit' },
    { minAvailability: 0.95, creditRatio: 0.25, label: 'Below 99.0% - 25% credit' },
    { minAvailability: 0, creditRatio: 0.5, label: 'Below 95.0% - 50% credit' },
  ];
}

/** The rung that applies to a measured availability. */
export function creditRatioFor(availability: number, ladder = slaCreditLadder()): CreditTier {
  const sorted = ladder.slice().sort((a, b) => b.minAvailability - a.minAvailability);
  for (const tier of sorted) if (availability >= tier.minAvailability) return tier;
  return sorted[sorted.length - 1];
}

export function creditAmountFor(availability: number, feeBasis: number, ladder = slaCreditLadder()): { ratio: number; amount: number; label: string } {
  const tier = creditRatioFor(availability, ladder);
  const basis = Math.max(0, feeBasis || 0);
  return { ratio: tier.creditRatio, amount: Number((basis * tier.creditRatio).toFixed(2)), label: tier.label };
}

/**
 * The credit published in /legal/sla 7 for a *latency* breach: 5% of the fee,
 * offered only when the availability level was itself met. It is a separate
 * knob from the availability ladder because the SLA describes it as a different
 * remedy, and setting it to 0 switches the latency remedy off without touching
 * the availability tiers.
 */
export function latencyCreditRatio(): number {
  const raw = envRaw('SLA_LATENCY_CREDIT_RATIO');
  if (raw === undefined || raw < 0 || raw > 1) return 0.05;
  return raw;
}

/**
 * Latency SLI for a period, as the SLA measures it: the share of served
 * requests that finished inside the published budget. A period with no latency
 * measurements is reported as met rather than breached - we do not offer a
 * credit (or claim a failure) on evidence we do not have.
 */
export function latencyShortfall(samples: Sample[], objective: number, budgetMs = latencyBudgetMs()): { ratio: number; total: number; breached: boolean } {
  const { good, total } = latencySli(samples, budgetMs);
  const ratio = sliRatio(good, total);
  return { ratio, total, breached: total > 0 && ratio < objective };
}

/**
 * Alert decisions for one SLI. Returns Prometheus-style names so the same
 * strings can be used as alert identifiers in Alertmanager and in the UI.
 */
export function sloAlertsFor(
  result: SloResult,
): Array<{ name: string; severity: 'warning' | 'critical'; summary: string; burn: number; budgetRemaining: number }> {
  const t = burnThresholds();
  const out: Array<{ name: string; severity: 'warning' | 'critical'; summary: string; burn: number; budgetRemaining: number }> = [];
  const remaining = result.budgetRemainingRatio;

  if (result.budgetConsumedRatio >= 1) {
    out.push({
      name: 'SloBudgetExhausted',
      severity: 'critical',
      summary: `${result.sli} has consumed its ${result.windowDays}-day error budget (measured ${(result.ratio * 100).toFixed(3)}% against a ${(result.objective * 100).toFixed(2)}% objective).`,
      burn: result.burnRateLong,
      budgetRemaining: remaining,
    });
  }
  if (result.totalEvents > 0 && result.burnRateShort >= t.fast && remaining > 0) {
    out.push({
      name: 'SloBurnFast',
      severity: remaining <= 0.02 ? 'critical' : 'warning',
      summary: `${result.sli} is burning error budget ${result.burnRateShort.toFixed(1)}x faster than allowed over ${t.fastHours}h (${(budgetSpentInWindow(result.burnRateShort, t.fastHours, result.windowDays) * 100).toFixed(1)}% of the ${result.windowDays}-day budget in that hour); ${Math.round(remaining * 100)}% of the budget remains.`,
      burn: result.burnRateShort,
      budgetRemaining: remaining,
    });
  } else if (result.totalEvents > 0 && result.burnRateLong >= t.slow && result.burnRateShort < t.fast && remaining > 0) {
    out.push({
      name: 'SloBurnSlow',
      severity: remaining <= 0.1 ? 'warning' : 'warning',
      summary: `${result.sli} has been failing at ${result.burnRateLong.toFixed(1)}x the allowed rate for ${t.slowHours}h (${(budgetSpentInWindow(result.burnRateLong, t.slowHours, result.windowDays) * 100).toFixed(1)}% of the ${result.windowDays}-day budget); ${Math.round(remaining * 100)}% remains.`,
      burn: result.burnRateLong,
      budgetRemaining: remaining,
    });
  }
  return out;
}

/** Window boundaries for a rollup, snapped so repeat runs are idempotent. */
export function sloWindow(now: number, windowDays: number, snapMs = 60 * 60_000): { windowStart: number; windowEnd: number; windowSeconds: number } {
  const windowEnd = Math.floor(now / snapMs) * snapMs;
  const windowStart = windowEnd - windowDays * DAY_MS;
  return { windowStart, windowEnd, windowSeconds: Math.round((windowEnd - windowStart) / 1000) };
}

/** Truncate an epoch ms to a minute bucket. */
export function bucketStart(now: number, bucketMs = 60_000): number {
  return Math.floor(now / bucketMs) * bucketMs;
}
