// ─── SLO persistence pipeline (§39 / SLA) ───────────────────────────────────
// The database half: sample the in-process counters into a durable minute-grain
// ledger, roll those samples up into windowed objectives, ingest outside-in
// probes, and turn a measured shortfall into a proposed service credit. The
// arithmetic lives in slo.ts (pure, unit-tested); nothing here re-derives it.
//
// Single-writer by design: every function here is called from the scheduler,
// which the deployment runs on exactly one instance (SCHEDULER_ENABLED). Other
// replicas still scrape /api/metrics and see the same objectives because the
// snapshots are read from the database, not from process memory.

import { prisma } from '../db/client.js';
import { sampleWindow, updateSloCache, type SloGauge } from './observability.js';
import {
  bucketStart,
  computeSlo,
  countWithinBudget,
  creditAmountFor,
  histogramTotal,
  latencyBudgetMs,
  latencySli,
  probeAvailability,
  sloAlertsFor,
  sloDefaults,
  sloWindow,
  aggregateSamples,
  mergeBuckets,
  percentileFromBuckets,
  incidentDowntimeSeconds,
  latencyCreditRatio,
  latencyShortfall,
  type SloResult,
  type SloTarget,
  type SliKind,
} from './slo.js';

const PLATFORM = 'PLATFORM';

/** Rows in SliSample are keyed by minute; two runs in one minute must merge. */
function mergeJsonCounts(a: Record<string, number> | null | undefined, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] || 0) + (Number(v) || 0);
  return out;
}

/**
 * Create the platform objectives on first boot; never overwrite an operator edit.
 *
 * This runs from two places at almost the same instant in a real deployment: the
 * server boot sequence and `rollupSlo()`, whose job is registered `runOnStart`.
 * Prisma's upsert is a read-then-insert, so two concurrent passes over the same
 * `(scope, sli)` both see no row and one INSERT loses with P2002 — which surfaced
 * as a stack trace on every clean boot, for a non-event (the row exists either
 * way). Two guards, because there are two races: one in-process (shared pending
 * pass) and one across replicas (a lost conflict is the outcome we wanted).
 */
let targetsPass: Promise<void> | null = null;

export function ensureSloTargets(): Promise<void> {
  if (!targetsPass) {
    targetsPass = writeSloTargets().finally(() => {
      // Cleared either way: a genuine failure (database not up yet) must be
      // retryable by the next rollup rather than cached forever as rejected.
      targetsPass = null;
    });
  }
  return targetsPass;
}

async function writeSloTargets(): Promise<void> {
  for (const t of sloDefaults()) {
    try {
      await prisma.sloTarget.upsert({
        where: { scope_sli: { scope: PLATFORM, sli: t.sli } },
        update: {},
        create: { scope: PLATFORM, sli: t.sli, objective: t.objective, windowDays: t.windowDays },
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') continue;
      throw error;
    }
  }
}

export async function getTargets(scope = PLATFORM): Promise<SloTarget[]> {
  const rows = await prisma.sloTarget.findMany({ where: { scope } });
  if (rows.length > 0) {
    return rows.map((r) => ({ sli: r.sli as SliKind, objective: r.objective, windowDays: r.windowDays }));
  }
  // Nothing persisted yet (first boot, before ensureSloTargets has run): fall
  // back to the published defaults so a rollup is still meaningful.
  return sloDefaults();
}

/**
 * Persist one minute of SLI data. Called by the `slo.sample` job.
 *
 * Three SLIs come from process counters (availability from eligible user
 * traffic, latency from the merged histogram, payment success from the money
 * path), and the fourth (probe_availability) comes from outside-in rows, so a
 * single sample pass writes whichever of the first three have data.
 */
export async function sampleSli(now = Date.now()): Promise<{ wrote: number; skipped?: string }> {
  const delta = sampleWindow();
  const minute = bucketStart(now);
  // Eligible traffic, as /legal/sla §2 defines it: monitoring endpoints and
  // requests rejected by rate limiting or abuse prevention are excluded from
  // measurement. The classes are mutually exclusive by construction, which is
  // what makes the exclusion safe: a flood of refused requests can neither
  // inflate the denominator nor dilute the measured error rate, and a probe
  // that is itself throttled is counted once (as a probe) rather than twice.
  const userRequests = delta.measurement.eligible;
  let wrote = 0;

  const upsert = async (
    sli: SliKind,
    data: { totalEvents: number; goodEvents: number; buckets?: Record<string, number>; latencyP95Ms?: number | null },
  ) => {
    if (data.totalEvents <= 0 && data.goodEvents <= 0) return;
    const existing = await prisma.sliSample.findUnique({
      where: { scope_sli_bucketStart: { scope: PLATFORM, sli, bucketStart: new Date(minute) } },
    });
    if (existing) {
      const buckets = mergeJsonCounts(existing.buckets as Record<string, number> | null, data.buckets || {});
      await prisma.sliSample.update({
        where: { id: existing.id },
        data: {
          totalEvents: existing.totalEvents + data.totalEvents,
          goodEvents: existing.goodEvents + data.goodEvents,
          buckets,
          latencyP95Ms:
            data.latencyP95Ms !== undefined
              ? Math.max(Number(existing.latencyP95Ms || 0), Number(data.latencyP95Ms || 0))
              : existing.latencyP95Ms,
        },
      });
    } else {
      await prisma.sliSample.create({
        data: {
          scope: PLATFORM,
          sli,
          bucketStart: new Date(minute),
          totalEvents: data.totalEvents,
          goodEvents: data.goodEvents,
          buckets: data.buckets ?? undefined,
          latencyP95Ms: data.latencyP95Ms ?? null,
          source: 'process',
        },
      });
    }
    wrote++;
  };

  // Availability: eligible requests that did not fail server-side.
  if (userRequests > 0) {
    await upsert('availability', {
      totalEvents: userRequests,
      goodEvents: delta.measurement.eligibleGood,
    });

    const merged = delta.latencyBuckets;
    const p95 = percentileFromBuckets(merged, 0.95);
    const budget = latencyBudgetMs();
    // A response slower than the widest bound falls into no bucket but was still
    // served, so the sampled request count is the floor for the denominator -
    // otherwise the worst outliers would drop out of the latency SLI entirely.
    const total = Math.max(delta.latencyCount, histogramTotal(merged));
    // Latency SLI: requests served inside the published p95 budget. The budget
    // (400 ms by default) is not itself a bucket, so it is read through
    // countWithinBudget rather than as an exact key.
    await upsert('latency_p95', {
      totalEvents: total,
      goodEvents: Math.min(total, countWithinBudget(merged, budget)),
      buckets: merged,
      latencyP95Ms: p95,
    });
  }

  // Payment terminality, per SLA §1: the promise is that a payment request
  // reaches "a terminal, non-infrastructural state (approved, declined, or
  // cleanly failed over)". Only attempts the platform itself failed to carry are
  // in `failures` - a refusal by the card's issuer is recorded as an outcome of
  // its own, precisely so that it is not subtracted here, because the Service did
  // get an answer. A bad-card day therefore costs revenue without costing budget.
  if (delta.payments.total > 0) {
    await upsert('payment_success', {
      totalEvents: delta.payments.total,
      goodEvents: Math.max(0, delta.payments.total - delta.payments.failures),
    });
  }

  return { wrote };
}

async function samplesIn(sli: SliKind, sinceMs: number, untilMs: number) {
  return prisma.sliSample.findMany({
    where: { scope: PLATFORM, sli, bucketStart: { gte: new Date(sinceMs), lte: new Date(untilMs) } },
    orderBy: { bucketStart: 'asc' },
  });
}

function toSlos(rows: Array<{ totalEvents: number; goodEvents: number; buckets: any; latencyP95Ms: number | null; bucketStart: Date }>) {
  return rows.map((r) => ({
    totalEvents: r.totalEvents,
    goodEvents: r.goodEvents,
    buckets: (r.buckets as Record<string, number>) || null,
    latencyP95Ms: r.latencyP95Ms,
    // Carried so the caller can slice short/long burn windows from the same rows.
    at: r.bucketStart.getTime(),
  }));
}

/**
 * Roll the sample ledger up into windowed snapshots, refresh the Prometheus
 * gauge cache and emit an event when an objective is burning its budget too
 * fast. Called by the `slo.rollup` job (hourly).
 */
export async function rollupSlo(now = Date.now()): Promise<{ snapshots: SloResult[]; alerts: string[] }> {
  await ensureSloTargets();
  const targets = await getTargets(PLATFORM);
  const windows = Array.from(new Set([7, ...targets.map((t) => t.windowDays)]));
  const snapshots: SloResult[] = [];
  const alerts: string[] = [];

  const openIncidents = await prisma.sloIncident.findMany({
    where: { scope: PLATFORM, startedAt: { gte: new Date(now - Math.max(...windows) * 24 * 3_600_000) } },
  });
  const probes = await prisma.uptimeProbe.findMany({
    where: { scope: PLATFORM, probedAt: { gte: new Date(now - 30 * 24 * 3_600_000) } },
    orderBy: { probedAt: 'desc' },
    take: 4000,
  });

  for (const target of targets) {
    for (const windowDays of windows.filter((w) => w === target.windowDays || w === 7)) {
      const win = sloWindow(now, windowDays);
      const rows = toSlos(await samplesIn(target.sli, win.windowStart, win.windowEnd));
      const agg = aggregateSamples(rows);

      // Short (1h) and long (6h) burn windows are slices of the same rows, keyed
      // by each sample's minute timestamp.
      const sinceShort = now - 1 * 3_600_000;
      const sinceLong = now - 6 * 3_600_000;
      const shortAgg = aggregateSamples(rows.filter((r) => rowTime(r) >= sinceShort));
      const longAgg = aggregateSamples(rows.filter((r) => rowTime(r) >= sinceLong));

      let good = agg.good;
      let total = agg.total;
      if (target.sli === 'latency_p95') {
        // Percentile is recomputed from the merged histogram where it is read
        // (latestSlo/latencyPercentiles); the snapshot stores only the good/total
        // share that the objective is measured against.
        const lat = latencySli(rows);
        good = lat.good;
        total = lat.total;
      } else if (target.sli === 'probe_availability') {
        const pa = probeAvailability(
          probes.map((p) => ({ ok: p.ok, probedAt: p.probedAt.getTime(), latencyMs: p.latencyMs, source: p.source })),
          now,
        );
        total = pa.total;
        good = pa.ok;
      }

      const downtimeSeconds =
        target.sli === 'availability'
          ? incidentDowntimeSeconds(
              downtimeIncidents(openIncidents).map((i) => ({
                startedAt: i.startedAt.getTime(),
                endedAt: i.endedAt ? i.endedAt.getTime() : null,
              })),
              win.windowStart,
              win.windowEnd,
            )
          : 0;

      const result = computeSlo({
        sli: target.sli,
        objective: target.objective,
        windowDays,
        good,
        total,
        shortGood: shortAgg.good,
        shortTotal: shortAgg.total,
        longGood: longAgg.good,
        longTotal: longAgg.total,
        downtimeSeconds,
        windowSeconds: win.windowSeconds,
      });

      await prisma.sloSnapshot.upsert({
        where: {
          scope_sli_windowDays_windowEnd: {
            scope: PLATFORM,
            sli: target.sli,
            windowDays,
            windowEnd: new Date(win.windowEnd),
          },
        },
        update: {
          objective: result.objective,
          currentRatio: result.ratio,
          totalEvents: result.totalEvents,
          badEvents: result.badEvents,
          downtimeSeconds,
          budgetTotalRatio: result.budgetTotalRatio,
          budgetConsumedRatio: result.budgetConsumedRatio,
          budgetRemainingRatio: result.budgetRemainingRatio,
          burnRateShort: result.burnRateShort,
          burnRateLong: result.burnRateLong,
          status: result.status,
          computedAt: new Date(),
        },
        create: {
          scope: PLATFORM,
          sli: target.sli,
          windowDays,
          windowStart: new Date(win.windowStart),
          windowEnd: new Date(win.windowEnd),
          objective: result.objective,
          currentRatio: result.ratio,
          totalEvents: result.totalEvents,
          badEvents: result.badEvents,
          downtimeSeconds,
          budgetTotalRatio: result.budgetTotalRatio,
          budgetConsumedRatio: result.budgetConsumedRatio,
          budgetRemainingRatio: result.budgetRemainingRatio,
          burnRateShort: result.burnRateShort,
          burnRateLong: result.burnRateLong,
          status: result.status,
        },
      });
      snapshots.push(result);

      if (windowDays === target.windowDays) {
        for (const a of sloAlertsFor(result)) {
          alerts.push(a.name);
          // Platform-scoped alert: it belongs to no single tenant, so it is
          // surfaced through /api/slo (latestSlo recomputes these from the same
          // snapshots) and the Prometheus pos_slo_alert gauge rather than pushed
          // onto the org-scoped business event bus.
        }
      }
    }
  }

  const gauges: SloGauge[] = snapshots.map((s) => ({
    sli: s.sli,
    windowDays: s.windowDays,
    objective: s.objective,
    ratio: s.ratio,
    budgetRemaining: s.budgetRemainingRatio,
    burnRateShort: s.burnRateShort,
    burnRateLong: s.burnRateLong,
    status: s.status,
    totalEvents: s.totalEvents,
  }));
  updateSloCache(gauges);
  return { snapshots, alerts };
}

/** Minute timestamps for the short/long burn windows. */
function rowTime(row: { at?: number }): number {
  return typeof row.at === 'number' ? row.at : Date.now();
}

/** Latest snapshot per SLI/window for the dashboard, with a friendly summary. */
export async function latestSlo(scope = PLATFORM): Promise<{
  targets: SloTarget[];
  snapshots: Array<SloResult & { windowStart: number; windowEnd: number; p95Ms?: number | null }>;
  alerts: Array<{ name: string; severity: string; summary: string }>;
  measuredAt: number | null;
}> {
  const targets = await getTargets(scope);
  const rows = await prisma.sloSnapshot.findMany({
    where: { scope },
    orderBy: { windowEnd: 'desc' },
    take: 40,
  });

  // Keep the newest row for each (sli, windowDays) pair only.
  const seen = new Set<string>();
  const latest = rows.filter((r) => {
    const key = `${r.sli}:${r.windowDays}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const p95s = new Map<string, number | null>();
  for (const r of latest.filter((x) => x.sli === 'latency_p95')) {
    const win = { from: r.windowStart.getTime(), to: r.windowEnd.getTime() };
    const samples = toSlos(await samplesIn('latency_p95', win.from, win.to));
    p95s.set(`${r.sli}:${r.windowDays}`, latencySli(samples).p95Ms);
  }

  const snapshots = latest.map((r) => ({
    sli: r.sli as SliKind,
    objective: r.objective,
    windowDays: r.windowDays,
    ratio: r.currentRatio,
    totalEvents: r.totalEvents,
    badEvents: r.badEvents,
    budgetTotalRatio: r.budgetTotalRatio,
    budgetConsumedRatio: r.budgetConsumedRatio,
    budgetRemainingRatio: r.budgetRemainingRatio,
    burnRateShort: r.burnRateShort,
    burnRateLong: r.burnRateLong,
    status: r.status as SloResult['status'],
    windowStart: r.windowStart.getTime(),
    windowEnd: r.windowEnd.getTime(),
    p95Ms: p95s.get(`${r.sli}:${r.windowDays}`) ?? null,
  }));

  const alerts = snapshots
    .filter((s) => s.windowDays === (targets.find((t) => t.sli === s.sli)?.windowDays ?? 30))
    .flatMap((s) => sloAlertsFor(s).map((a) => ({ name: a.name, severity: a.severity, summary: a.summary })));

  return {
    targets,
    snapshots,
    alerts,
    measuredAt: latest.length ? Math.max(...latest.map((r) => r.computedAt.getTime())) : null,
  };
}

/** Sample series for a chart. */
export async function sloHistory(sli: SliKind, days: number, scope = PLATFORM) {
  const since = Date.now() - days * 24 * 3_600_000;
  const rows = await prisma.sliSample.findMany({
    where: { scope, sli, bucketStart: { gte: new Date(since) } },
    orderBy: { bucketStart: 'asc' },
    take: 5000,
  });
  return rows.map((r) => ({
    at: r.bucketStart.getTime(),
    total: r.totalEvents,
    good: r.goodEvents,
    ratio: r.totalEvents > 0 ? Number((r.goodEvents / r.totalEvents).toFixed(6)) : 1,
    p95Ms: r.latencyP95Ms,
  }));
}

// ─── Incidents ──────────────────────────────────────────────────────────────

/**
 * The incidents whose duration counts as downtime.
 *
 * Marking an incident "not SLA-eligible" is the operator declaring that it did not
 * take the Service down — an internal degradation, or a provider-side failure that
 * SLA 4 excludes from our measurement. Saying so is the only way to be left out:
 * an incident that never states it is counted, because SLA 2 promises that outages
 * "are never under-counted", and silence must never be the cheap option.
 */
function downtimeIncidents<T extends { slaCreditEligible?: boolean | null }>(rows: T[]): T[] {
  return rows.filter((i) => i.slaCreditEligible !== false);
}

export async function createIncident(input: {
  scope?: string;
  startedAt: Date;
  endedAt?: Date | null;
  severity: string;
  summary: string;
  cause?: string;
  customerImpact?: string;
  slaCreditEligible?: boolean;
  reportedById?: string;
}) {
  const durationMs = input.endedAt ? Math.max(0, input.endedAt.getTime() - input.startedAt.getTime()) : 0;
  return prisma.sloIncident.create({
    data: {
      scope: input.scope || PLATFORM,
      startedAt: input.startedAt,
      endedAt: input.endedAt ?? null,
      durationMs,
      severity: input.severity,
      summary: input.summary,
      cause: input.cause ?? null,
      customerImpact: input.customerImpact ?? null,
      slaCreditEligible: input.slaCreditEligible !== false,
      reportedById: input.reportedById ?? null,
    },
  });
}

export async function endIncident(id: string, endedAt: Date) {
  const incident = await prisma.sloIncident.findUnique({ where: { id } });
  if (!incident) return null;
  const durationMs = Math.max(0, endedAt.getTime() - incident.startedAt.getTime());
  return prisma.sloIncident.update({ where: { id }, data: { endedAt, durationMs } });
}

export async function listIncidents(scope = PLATFORM, limit = 50) {
  return prisma.sloIncident.findMany({ where: { scope }, orderBy: { startedAt: 'desc' }, take: limit });
}

// ─── Outside-in probes ──────────────────────────────────────────────────────

export interface ProbeInput {
  region?: string | null;
  source?: string;
  ok: boolean;
  latencyMs: number;
  httpStatus?: number | null;
  checks?: Array<{ name: string; ok: boolean; detail?: string }>;
  error?: string | null;
  certDaysRemaining?: number | null;
  probedAt?: Date;
  scope?: string;
}

export async function recordProbe(input: ProbeInput) {
  return prisma.uptimeProbe.create({
    data: {
      scope: input.scope || PLATFORM,
      region: input.region ?? null,
      source: input.source || 'outside-in',
      ok: !!input.ok,
      latencyMs: Math.max(0, Math.round(input.latencyMs || 0)),
      httpStatus: input.httpStatus ?? null,
      checks: (input.checks as object) ?? [],
      error: input.error ?? null,
      certDaysRemaining: input.certDaysRemaining ?? null,
      probedAt: input.probedAt || new Date(),
    },
  });
}

export async function probeSummary(scope = PLATFORM, hours = 24) {
  const since = new Date(Date.now() - hours * 3_600_000);
  const rows = await prisma.uptimeProbe.findMany({
    where: { scope, probedAt: { gte: since } },
    orderBy: { probedAt: 'desc' },
    take: 4000,
  });
  const now = Date.now();
  const avail = probeAvailability(
    rows.map((r) => ({ ok: r.ok, probedAt: r.probedAt.getTime(), latencyMs: r.latencyMs, source: r.source })),
    now,
  );
  const latencies = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const failures = rows.filter((r) => !r.ok).slice(0, 10);
  const byRegion = new Map<string, { ok: number; total: number }>();
  for (const r of rows) {
    const key = r.region || 'unknown';
    const cur = byRegion.get(key) || { ok: 0, total: 0 };
    cur.total++;
    if (r.ok) cur.ok++;
    byRegion.set(key, cur);
  }
  return {
    windowHours: hours,
    total: rows.length,
    ok: avail.ok,
    availability: Number(avail.ratio.toFixed(6)),
    stale: avail.stale,
    p50Ms: latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : null,
    p95Ms: latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : null,
    lastProbeAt: rows.length ? rows[0].probedAt.getTime() : null,
    minutesSinceLastProbe: rows.length ? Math.round((now - rows[0].probedAt.getTime()) / 60000) : null,
    regions: [...byRegion.entries()].map(([region, v]) => ({ region, ok: v.ok, total: v.total })),
    recentFailures: failures.map((f) => ({
      at: f.probedAt.getTime(),
      region: f.region,
      error: f.error,
      failedChecks: ((f.checks as any[]) || []).filter((c) => c && c.ok === false),
      certDaysRemaining: f.certDaysRemaining,
    })),
  };
}

export async function recentProbes(scope = PLATFORM, limit = 50) {
  return prisma.uptimeProbe.findMany({ where: { scope }, orderBy: { probedAt: 'desc' }, take: limit });
}

// ─── SLA service credits ────────────────────────────────────────────────────

/**
 * Propose service credits for SLA-tier tenants over a billing period, from the
 * measured platform availability in exactly that window.
 *
 * Idempotent: one row per (organization, periodStart). The fee basis is what
 * the tenant actually paid the platform in the period, falling back to the plan
 * price, so a credit is always a fraction of real money rather than a guess.
 *
 * Two remedies are published and both are computed here: the availability
 * ladder (SLA 6) and the latency credit (SLA 7, a breach of the latency
 * service level in two consecutive periods while availability was met). Per
 * SLA 7 they are not stacked - the single higher credit is the one offered.
 */
export async function proposeCredits(input: {
  periodStart: Date;
  periodEnd: Date;
  actorId?: string;
}): Promise<{ created: number; skipped: number; rows: Array<{ organizationId: string; availability: number; ratio: number; amount: number }> }> {
  const targets = await getTargets(PLATFORM);
  const availabilityObjective = targets.find((t) => t.sli === 'availability')?.objective ?? 0.999;
  const latencyObjective = targets.find((t) => t.sli === 'latency_p95')?.objective ?? 0.99;

  const tenants = await prisma.organization.findMany({
    where: { platformPlan: { code: 'enterprise' } },
    select: { id: true, name: true, platformPlan: { select: { priceMonthly: true, code: true } } },
  });

  // Measured availability for the period: samples + incidents in that range.
  const samples = toSlos(await samplesIn('availability', input.periodStart.getTime(), input.periodEnd.getTime()));
  const agg = aggregateSamples(samples);
  // Downtime confirmed by an incident is folded in (SLA 2); an incident the
  // operator explicitly marked not eligible is the only kind left out.
  const incidents = downtimeIncidents(
    await prisma.sloIncident.findMany({
      where: { scope: PLATFORM, startedAt: { gte: input.periodStart, lte: input.periodEnd } },
    }),
  );
  const windowSeconds = Math.max(1, Math.round((input.periodEnd.getTime() - input.periodStart.getTime()) / 1000));
  const downtimeSeconds = incidentDowntimeSeconds(
    incidents.map((i) => ({ startedAt: i.startedAt.getTime(), endedAt: i.endedAt ? i.endedAt.getTime() : null })),
    input.periodStart.getTime(),
    input.periodEnd.getTime(),
  );
  const measured = computeSlo({
    sli: 'availability',
    objective: availabilityObjective,
    windowDays: Math.max(1, Math.round(windowSeconds / 86400)),
    good: agg.good,
    total: agg.total,
    downtimeSeconds,
    windowSeconds,
  });

  // SLA 7 needs the same measurement in two consecutive periods, so the
  // immediately preceding period of the same length is measured the same way.
  const currentLatency = latencyShortfall(
    toSlos(await samplesIn('latency_p95', input.periodStart.getTime(), input.periodEnd.getTime())),
    latencyObjective,
  );
  const previousLatency = latencyShortfall(
    toSlos(await samplesIn('latency_p95', input.periodStart.getTime() - windowSeconds * 1000, input.periodStart.getTime())),
    latencyObjective,
  );
  const latencyBreach = currentLatency.breached && previousLatency.breached;
  const availabilityMet = measured.ratio >= availabilityObjective;
  const latencyCredit = latencyBreach && availabilityMet ? latencyCreditRatio() : 0;

  const rows: Array<{ organizationId: string; availability: number; ratio: number; amount: number }> = [];
  let created = 0;
  let skipped = 0;

  for (const tenant of tenants) {
    const paid = await prisma.platformPayment.aggregate({
      where: { organizationId: tenant.id, createdAt: { gte: input.periodStart, lte: input.periodEnd } },
      _sum: { amount: true },
    });
    const feeBasis = Number(paid._sum?.amount || 0) || Number(tenant.platformPlan?.priceMonthly || 0);
    if (!(feeBasis > 0)) {
      skipped++;
      continue;
    }
    const credit = availabilityMet ? { ratio: 0, amount: 0, label: '' } : creditAmountFor(measured.ratio, feeBasis);
    // Not cumulative beyond the single highest credit (SLA 7).
    const useLatency = latencyCredit > credit.ratio;
    const ratio = useLatency ? latencyCredit : credit.ratio;
    if (ratio <= 0) {
      skipped++;
      continue;
    }
    const existing = await prisma.slaCredit.findUnique({
      where: { organizationId_periodStart: { organizationId: tenant.id, periodStart: input.periodStart } },
    });
    if (existing) {
      skipped++;
      continue;
    }
    const amount = useLatency ? Number((feeBasis * ratio).toFixed(2)) : credit.amount;
    const note = useLatency
      ? `Latency service level missed in two consecutive periods: ${(currentLatency.ratio * 100).toFixed(2)}% of requests served within ${latencyBudgetMs()} ms against a ${(latencyObjective * 100).toFixed(1)}% objective, with availability met at ${(measured.ratio * 100).toFixed(3)}%. ${Math.round(ratio * 100)}% credit per SLA section 7.`
      : `Measured availability ${(measured.ratio * 100).toFixed(3)}% against a ${(availabilityObjective * 100).toFixed(2)}% objective; ${Math.round(downtimeSeconds / 60)} min recorded downtime.`;
    await prisma.slaCredit.create({
      data: {
        organizationId: tenant.id,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        availability: measured.ratio,
        tierCode: tenant.platformPlan?.code || 'enterprise',
        feeBasis,
        creditRatio: ratio,
        creditAmount: amount,
        status: 'PROPOSED',
        note,
        createdByUserId: input.actorId ?? null,
      },
    });
    rows.push({ organizationId: tenant.id, availability: measured.ratio, ratio, amount });
    created++;
  }

  return { created, skipped, rows };
}

export async function listCredits(organizationId?: string | null) {
  const where = organizationId ? { organizationId } : {};
  return prisma.slaCredit.findMany({ where, orderBy: { periodStart: 'desc' }, take: 100 });
}

export async function setCreditStatus(id: string, status: string, actorId?: string) {
  const row = await prisma.slaCredit.findUnique({ where: { id } });
  if (!row) return null;
  return prisma.slaCredit.update({
    where: { id },
    data: { status, createdByUserId: row.createdByUserId ?? actorId ?? null },
  });
}

/** Housekeeping: keep the sample/probe ledgers bounded (same window as security purge). */
export async function purgeReliabilityHistory(days: number): Promise<{ sli: number; probes: number; snapshots: number }> {
  const cutoff = new Date(Date.now() - days * 24 * 3_600_000);
  const [sli, probes, snapshots] = await Promise.all([
    prisma.sliSample.deleteMany({ where: { bucketStart: { lt: cutoff } } }),
    prisma.uptimeProbe.deleteMany({ where: { probedAt: { lt: cutoff } } }),
    prisma.sloSnapshot.deleteMany({ where: { windowEnd: { lt: cutoff } } }),
  ]);
  return { sli: sli.count, probes: probes.count, snapshots: snapshots.count };
}

/** Merged histogram across a window, for the dashboard's latency panel. */
export async function latencyPercentiles(days: number): Promise<{ p50: number | null; p95: number | null; p99: number | null; samples: number }> {
  const rows = toSlos(await samplesIn('latency_p95', Date.now() - days * 24 * 3_600_000, Date.now()));
  const merged = mergeBuckets(rows);
  return {
    p50: percentileFromBuckets(merged, 0.5),
    p95: percentileFromBuckets(merged, 0.95),
    p99: percentileFromBuckets(merged, 0.99),
    samples: rows.reduce((s, r) => s + r.totalEvents, 0),
  };
}
