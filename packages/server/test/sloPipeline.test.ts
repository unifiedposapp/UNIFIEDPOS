import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// ─── SLO persistence pipeline (§39 / SLA §2, §3, §6) ─────────────────────────
// This is the half that writes the numbers the Service Level Agreement is
// measured against, so the tests are written as claims a customer's lawyer could
// quote: traffic the SLA excludes really is excluded, a logged incident really
// does fold into availability, an hour of fast failure really does raise the
// paging alert, and a credit really is the published fraction of money actually
// paid. Prisma is replaced with a small in-memory table set that keeps only the
// query shapes these functions issue, which lets the ledger be exercised
// end-to-end (write, roll up, read back) without a database.

const { prismaMock } = vi.hoisted(() => ({ prismaMock: {} as any }));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));

import {
  DAY_MS,
  HOUR_MS,
  latencyBudgetMs,
} from '../src/services/slo';
import {
  createIncident,
  endIncident,
  ensureSloTargets,
  getTargets,
  latestSlo,
  latencyPercentiles,
  listCredits,
  listIncidents,
  probeSummary,
  proposeCredits,
  purgeReliabilityHistory,
  recordProbe,
  recentProbes,
  rollupSlo,
  sampleSli,
  setCreditStatus,
  sloHistory,
} from '../src/services/sloPipeline';
import { getSloCache, metricsMiddleware, recordPayment, sampleWindow } from '../src/services/observability';
import { createCharge } from '../src/services/paymentProvider';

type Row = Record<string, any>;

const store: Record<string, Row[]> = {
  sliSample: [],
  sloTarget: [],
  sloSnapshot: [],
  sloIncident: [],
  uptimeProbe: [],
  slaCredit: [],
  organization: [],
  platformPayment: [],
};

const nowMs = () => Date.now();

function normalize(v: any): any {
  return v instanceof Date ? v.getTime() : v;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const ops = cond as Row;
      if ('gte' in ops || 'lte' in ops || 'gt' in ops || 'lt' in ops) {
        const v = normalize(row[key]);
        if (ops.gte !== undefined && !(v >= normalize(ops.gte))) return false;
        if (ops.gt !== undefined && !(v > normalize(ops.gt))) return false;
        if (ops.lte !== undefined && !(v <= normalize(ops.lte))) return false;
        if (ops.lt !== undefined && !(v < normalize(ops.lt))) return false;
        continue;
      }
      if (Array.isArray(ops.in)) {
        if (!ops.in.map(normalize).includes(normalize(row[key]))) return false;
        continue;
      }
      // Relation filter, e.g. { platformPlan: { code: 'enterprise' } }.
      const nested = row[key];
      if (!nested || typeof nested !== 'object' || !matches(nested, ops)) return false;
      continue;
    }
    if (normalize(row[key]) !== normalize(cond)) return false;
  }
  return true;
}

/** findUnique on either a plain id or a composite `scope_sli_bucketStart` key. */
function findUnique(table: string, where: Row): Row | null {
  for (const [key, cond] of Object.entries(where)) {
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(key in (store[table][0] || {}))) {
      const compound = store[table].find((r) => matches(r, cond as Row));
      return compound ? { ...compound } : null;
    }
    const exact = store[table].find((r) => normalize(r[key]) === normalize(cond));
    return exact ? { ...exact } : null;
  }
  return null;
}

let idSeq = 0;

function defaultsFor(table: string, data: Row): Row {
  const row: Row = { id: `${table}-${++idSeq}`, ...data };
  if (table === 'sliSample') {
    row.scope ??= 'PLATFORM';
    row.source ??= 'process';
    row.createdAt ??= new Date(nowMs());
  }
  if (table === 'sloSnapshot' && row.computedAt === undefined) row.computedAt = new Date(nowMs());
  if (table === 'slaCredit') {
    row.status ??= 'PROPOSED';
    row.tierCode ??= 'enterprise';
  }
  if (table === 'sloIncident') {
    row.scope ??= 'PLATFORM';
    row.durationMs ??= 0;
    row.severity ??= 'SEV2';
    row.slaCreditEligible ??= false;
  }
  if (table === 'uptimeProbe') {
    row.scope ??= 'PLATFORM';
    row.source ??= 'outside-in';
    row.latencyMs ??= 0;
  }
  if (table === 'sloTarget') row.windowDays ??= 30;
  return row;
}

function makeTable(table: string) {
  const rowsOf = () => store[table];
  return {
    findMany: vi.fn(async (args: any = {}) => {
      let out = rowsOf().filter((r) => matches(r, args.where));
      const orderBy = args.orderBy;
      if (orderBy) {
        const [key, dir] = Object.entries(orderBy)[0] as [string, string];
        out = out.slice().sort((a, b) => {
          const av = normalize(a[key]);
          const bv = normalize(b[key]);
          return (av < bv ? -1 : av > bv ? 1 : 0) * (dir === 'desc' ? -1 : 1);
        });
      }
      if (args.take) out = out.slice(0, args.take);
      return out.map((r) => ({ ...r }));
    }),
    findFirst: vi.fn(async (args: any = {}) => {
      const hit = rowsOf().find((r) => matches(r, args.where));
      return hit ? { ...hit } : null;
    }),
    findUnique: vi.fn(async (args: any = {}) => findUnique(table, args.where || {})),
    create: vi.fn(async (args: any) => {
      const row = defaultsFor(table, args.data);
      rowsOf().push(row);
      return { ...row };
    }),
    update: vi.fn(async (args: any) => {
      const row = findUnique(table, args.where);
      const target = rowsOf().find((r) => r.id === row!.id);
      Object.assign(target!, args.data);
      return { ...target! };
    }),
    upsert: vi.fn(async (args: any) => {
      const existing = findUnique(table, args.where);
      if (existing) {
        const target = rowsOf().find((r) => r.id === existing.id)!;
        Object.assign(target, args.update || {});
        return { ...target };
      }
      const row = defaultsFor(table, args.create);
      rowsOf().push(row);
      return { ...row };
    }),
    deleteMany: vi.fn(async (args: any = {}) => {
      const before = rowsOf().length;
      store[table] = rowsOf().filter((r) => !matches(r, args.where));
      return { count: before - rowsOf().length };
    }),
  };
}

for (const table of Object.keys(store)) {
  prismaMock[table] = table === 'platformPayment' ? {} : makeTable(table);
}

prismaMock.platformPayment.aggregate = vi.fn(async (args: any) => {
  const rows = store.platformPayment.filter((r) => matches(r, args.where));
  return { _sum: { amount: rows.reduce((s, r) => s + Number(r.amount), 0) } };
});

// ─── Traffic generation ──────────────────────────────────────────────────────
// The SLI is derived from the live counters, so the fixture drives the same
// middleware a real request goes through rather than inventing a counter API.

let hrNanos = 0n;

function fakeResponse(statusCode: number) {
  const handlers: Record<string, Array<() => void>> = {};
  const res: any = {
    statusCode,
    on(event: string, cb: () => void) {
      (handlers[event] ||= []).push(cb);
      return res;
    },
    finish() {
      for (const cb of handlers.finish || []) cb();
    },
  };
  return res;
}

function serve(url: string, statusCode = 200, elapsedMs = 5) {
  const req: any = { originalUrl: url, url, headers: {}, query: {} };
  const res = fakeResponse(statusCode);
  hrNanos = 0n;
  metricsMiddleware(req, res, () => {
    hrNanos = BigInt(Math.round(elapsedMs * 1e6));
    res.finish();
  });
}

/** Offer `n` requests of one kind since the last drain. */
function traffic(spec: Array<{ url?: string; status: number; n: number; ms?: number }>) {
  for (const s of spec) {
    for (let i = 0; i < s.n; i++) serve(s.url || '/api/orders', s.status, s.ms ?? 5);
  }
}

const T0 = Date.UTC(2026, 10, 1, 0, 0, 0); // midnight UTC: an exact hour boundary
const NOW = T0 + 30 * DAY_MS;

function addSliSample(row: Partial<Row> & { sli: string; at: number; totalEvents: number; goodEvents: number }) {
  store.sliSample.push(
    defaultsFor('sliSample', {
      scope: 'PLATFORM',
      sli: row.sli,
      bucketStart: new Date(row.at),
      totalEvents: row.totalEvents,
      goodEvents: row.goodEvents,
      buckets: row.buckets,
      latencyP95Ms: row.latencyP95Ms ?? null,
      source: row.source || 'process',
    } as Row),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => hrNanos);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const key of Object.keys(store)) store[key] = [];
  idSeq = 0;
  sampleWindow(); // drain the process counters so each test writes its own traffic
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sampleSli - what the SLA measures', () => {
  it('writes availability from eligible traffic only', async () => {
    // SLA §2: monitoring endpoints and rate-limit refusals are excluded. 12 real
    // requests of which 2 failed, plus 5 refusals and 3 probes that must not
    // appear anywhere in the row.
    traffic([
      { status: 200, n: 10 },
      { status: 500, n: 2 },
      { status: 429, n: 5 },
      { url: '/api/health', status: 200, n: 3 },
    ]);
    await sampleSli(NOW);
    const row = store.sliSample.find((r) => r.sli === 'availability')!;
    expect(row.totalEvents).toBe(12);
    expect(row.goodEvents).toBe(10);
    expect(row.bucketStart).toEqual(new Date(NOW));
  });

  it('writes nothing when every request was refused or a health check', async () => {
    // A minute of pure abuse is not a minute of service: the row is simply
    // absent, and an absent minute is treated as healthy by the rollup.
    traffic([
      { status: 429, n: 200 },
      { url: '/api/ready', status: 200, n: 20 },
    ]);
    const out = await sampleSli(NOW);
    expect(out.wrote).toBe(0);
    expect(store.sliSample).toEqual([]);
  });

  it('keeps the latency SLI on the same eligible traffic, inside the budget', async () => {
    traffic([
      { status: 200, n: 4, ms: 300 }, // inside the published 400 ms
      { status: 200, n: 1, ms: 900 }, // outside it
      { status: 429, n: 50, ms: 1 }, // never served: excluded from both sides
    ]);
    await sampleSli(NOW);
    const row = store.sliSample.find((r) => r.sli === 'latency_p95')!;
    expect(row.totalEvents).toBe(5);
    expect(row.goodEvents).toBe(4);
    expect(row.buckets[String(latencyBudgetMs())]).toBe(4);
  });

  it('still counts a response slower than the widest bucket', async () => {
    traffic([{ status: 200, n: 1, ms: 40_000 }]);
    await sampleSli(NOW);
    const row = store.sliSample.find((r) => r.sli === 'latency_p95')!;
    expect(row.totalEvents).toBe(1);
    expect(row.goodEvents).toBe(0);
  });

  it('records the money path separately from HTTP traffic', async () => {
    recordPayment('succeeded', { method: 'card', amountCents: 500 });
    recordPayment('succeeded', { method: 'card', amountCents: 500 });
    recordPayment('failed', { method: 'card' });
    traffic([{ status: 200, n: 1 }]);
    await sampleSli(NOW);
    const payments = store.sliSample.find((r) => r.sli === 'payment_success')!;
    expect(payments).toMatchObject({ totalEvents: 3, goodEvents: 2 });
  });

  it('does not charge an issuer decline against the payment objective', async () => {
    // SLA §1 promises payment requests that reach "a terminal, non-infrastructural
    // state (approved, declined, or cleanly failed over) rather than being lost".
    // These charges go through the real classifier rather than a hand-call of
    // recordPayment, because the defect this pins was exactly the seam between
    // them: a card refused at the bank is an answer the Service obtained, so all
    // three of these attempts are good ones even though none was a plain
    // approval. Counting the decline as a failure would let a merchant's bad card
    // day spend our error budget and hand the customer a credit we do not owe.
    delete process.env.STRIPE_SECRET_KEY;
    await createCharge({ amount: 10, currency: 'USD' }); // approved
    await createCharge({ amount: 10, currency: 'USD', paymentMethodId: 'pm_decline' }); // refused by the issuer
    await createCharge({ amount: 10, currency: 'USD', paymentMethodId: 'pm_auth' }); // authorized, capture later
    await sampleSli(NOW);
    const payments = store.sliSample.find((r) => r.sli === 'payment_success')!;
    expect(payments).toMatchObject({ totalEvents: 3, goodEvents: 3 });
  });

  it('still charges a gateway that never answered against the objective', async () => {
    // The other half of the sentence: an attempt lost with no decline code is
    // nobody's answer at all, and is ours to carry.
    recordPayment('declined', { method: 'card' });
    recordPayment('failed', { method: 'card' });
    await sampleSli(NOW);
    const payments = store.sliSample.find((r) => r.sli === 'payment_success')!;
    expect(payments).toMatchObject({ totalEvents: 2, goodEvents: 1 });
  });

  it('skips the money row when no payment was attempted', async () => {
    traffic([{ status: 200, n: 3 }]);
    const out = await sampleSli(NOW);
    expect(out.wrote).toBe(2); // availability + latency
    expect(store.sliSample.some((r) => r.sli === 'payment_success')).toBe(false);
  });

  it('merges a second sample inside the same minute instead of dropping it', async () => {
    // The scheduler samples hourly on some deployments and the job can also be
    // run by hand: two passes in one minute must add up, not overwrite.
    traffic([{ status: 200, n: 4 }]);
    await sampleSli(NOW + 1000);
    traffic([{ status: 500, n: 2 }]);
    const out = await sampleSli(NOW + 2000);
    expect(out.wrote).toBe(2);
    const availability = store.sliSample.filter((r) => r.sli === 'availability');
    expect(availability).toHaveLength(1);
    expect(availability[0]).toMatchObject({ totalEvents: 6, goodEvents: 4 });
  });

  it('keeps the worst latency percentile seen in a minute when merging', async () => {
    traffic([{ status: 200, n: 1, ms: 20 }]);
    await sampleSli(NOW);
    const firstP95 = store.sliSample.find((r) => r.sli === 'latency_p95')!.latencyP95Ms;
    traffic([{ status: 200, n: 1, ms: 5000 }]);
    await sampleSli(NOW + 30_000);
    const row = store.sliSample.filter((r) => r.sli === 'latency_p95');
    expect(row).toHaveLength(1);
    expect(row[0].latencyP95Ms).toBeGreaterThanOrEqual(firstP95 as number);
    expect(row[0].totalEvents).toBe(2);
  });

  it('truncates the bucket to the minute so re-samples land on one row', async () => {
    traffic([{ status: 200, n: 1 }]);
    await sampleSli(NOW + 59_999);
    expect(store.sliSample[0].bucketStart).toEqual(new Date(NOW));
  });

  it('drains the counters, so a minute is only counted once', async () => {
    traffic([{ status: 200, n: 3 }]);
    expect(await sampleSli(NOW)).toMatchObject({ wrote: 2 });
    expect(await sampleSli(NOW + 60_000)).toMatchObject({ wrote: 0 });
  });
});

describe('ensureSloTargets / getTargets', () => {
  it('creates one target per published SLI on first boot', async () => {
    await ensureSloTargets();
    expect(store.sloTarget.map((t) => t.sli).sort()).toEqual(
      ['availability', 'latency_p95', 'payment_success', 'probe_availability'],
    );
    expect(store.sloTarget.find((t) => t.sli === 'availability')).toMatchObject({
      objective: 0.999,
      windowDays: 30,
    });
  });

  it('never overwrites an objective an operator moved', async () => {
    store.sloTarget.push({ id: 't-1', scope: 'PLATFORM', sli: 'availability', objective: 0.9999, windowDays: 60 });
    await ensureSloTargets();
    expect(store.sloTarget.find((t) => t.sli === 'availability')).toMatchObject({ objective: 0.9999, windowDays: 60 });
  });

  it('is idempotent', async () => {
    await ensureSloTargets();
    await ensureSloTargets();
    expect(store.sloTarget).toHaveLength(4);
  });

  it('shares one pass between callers that start together', async () => {
    // The real race: boot calls this while `rollupSlo` (runOnStart) is already
    // inside it. Two concurrent writers on the same (scope, sli) is a read-then-
    // insert race, so the second loses with P2002 and a clean boot logs a stack
    // trace about nothing. Concurrent callers must coalesce into one pass.
    await Promise.all([ensureSloTargets(), ensureSloTargets(), ensureSloTargets()]);
    expect(store.sloTarget).toHaveLength(4);
  });

  it('treats a lost unique race as success, and a real failure as a failure', async () => {
    // Another replica inserted the row between our read and our write, so the
    // conflict is on ONE objective, not on the pass. Swallowing it must let the
    // remaining objectives still be created — otherwise a single lost race on
    // `availability` would leave latency and the money path unmeasured until the
    // next hour.
    const upsert = prismaMock.sloTarget.upsert;
    upsert.mockImplementationOnce(async () => {
      const err: any = new Error('Unique constraint failed on the fields: (`scope`,`sli`)');
      err.code = 'P2002';
      throw err;
    });
    await expect(ensureSloTargets()).resolves.toBeUndefined();
    expect(store.sloTarget).toHaveLength(3); // the conflicted one is the winner's row
    expect(store.sloTarget.map((t) => t.sli)).toEqual(['probe_availability', 'latency_p95', 'payment_success']);

    // A different failure is NOT the race we agreed to ignore, and must surface.
    upsert.mockImplementationOnce(async () => {
      const err: any = new Error('Can\'t reach database server');
      err.code = 'P1001';
      throw err;
    });
    await expect(ensureSloTargets()).rejects.toThrow("Can't reach database server");
  });

  it('falls back to the published defaults before anything is persisted', async () => {
    const targets = await getTargets();
    expect(targets.map((t) => t.sli)).toEqual(['availability', 'probe_availability', 'latency_p95', 'payment_success']);
  });

  it('reads the persisted objectives when they exist', async () => {
    store.sloTarget.push({ id: 't-1', scope: 'PLATFORM', sli: 'availability', objective: 0.995, windowDays: 7 });
    const targets = await getTargets();
    expect(targets).toEqual([{ sli: 'availability', objective: 0.995, windowDays: 7 }]);
  });
});

describe('rollupSlo', () => {
  beforeEach(async () => {
    await ensureSloTargets();
  });

  it('snapshots every objective over its own window and the 7-day comparison', async () => {
    const { snapshots } = await rollupSlo(NOW);
    expect(snapshots).toHaveLength(8);
    const keys = snapshots.map((s) => `${s.sli}:${s.windowDays}`).sort();
    expect(keys).toEqual(
      [
        'availability:30', 'availability:7',
        'latency_p95:30', 'latency_p95:7',
        'payment_success:30', 'payment_success:7',
        'probe_availability:30', 'probe_availability:7',
      ].sort(),
    );
    // Nothing measured yet: an empty window is healthy, not breached.
    for (const s of snapshots) {
      expect(s.ratio).toBe(1);
      expect(s.totalEvents).toBe(0);
      expect(s.status).toBe('HEALTHY');
    }
    expect(snapshots.find((s) => s.windowDays === 30)!.windowStart).toBeUndefined();
    // The window boundaries live on the persisted row, which is what the
    // dashboard and the credit calculation read back later.
    const stored30 = store.sloSnapshot.find((r) => r.windowDays === 30)!;
    expect(stored30.windowEnd).toEqual(new Date(NOW));
    expect(stored30.windowStart).toEqual(new Date(NOW - 30 * DAY_MS));
    expect(store.sloSnapshot.find((r) => r.windowDays === 7)!.windowStart).toEqual(new Date(NOW - 7 * DAY_MS));
  });

  it('publishes the results into the Prometheus gauge cache', async () => {
    addSliSample({ sli: 'availability', at: NOW - HOUR_MS, totalEvents: 1000, goodEvents: 1000 });
    await rollupSlo(NOW);
    const gauges = getSloCache();
    expect(gauges.length).toBe(8);
    expect(gauges.find((g) => g.sli === 'availability' && g.windowDays === 30)).toMatchObject({
      ratio: 1,
      objective: 0.999,
      status: 'HEALTHY',
      totalEvents: 1000,
    });
  });

  it('sums the whole window rather than averaging minutes', async () => {
    // 1 bad in 1000 and 1 bad in 10 are not both 0.1% - the arithmetic that
    // quotes a mean of minute ratios would report the quiet minute as equal to
    // the busy one and hide a real breach.
    addSliSample({ sli: 'availability', at: NOW - 2 * HOUR_MS, totalEvents: 1000, goodEvents: 999 });
    addSliSample({ sli: 'availability', at: NOW - HOUR_MS, totalEvents: 10, goodEvents: 9 });
    const { snapshots } = await rollupSlo(NOW);
    const avail = snapshots.find((s) => s.sli === 'availability' && s.windowDays === 30)!;
    expect(avail.totalEvents).toBe(1010);
    expect(avail.badEvents).toBe(2);
    expect(avail.ratio).toBeCloseTo(1008 / 1010, 5);
  });

  it('raises the fast-burn alert and leaves the slow one for the same event', async () => {
    addSliSample({ sli: 'availability', at: NOW - 10 * DAY_MS, totalEvents: 100_000, goodEvents: 99_950 });
    addSliSample({ sli: 'availability', at: NOW - 30 * 60_000, totalEvents: 1000, goodEvents: 980 });
    const { snapshots, alerts } = await rollupSlo(NOW);
    const avail = snapshots.find((s) => s.sli === 'availability' && s.windowDays === 30)!;
    // 2% bad in the last hour against a 0.1% monthly tolerance is 20x the rate.
    expect(avail.burnRateShort).toBe(20);
    expect(avail.status).toBe('AT_RISK');
    expect(alerts).toEqual(['SloBurnFast']);
    // The 7-day window only contains the bad hour, so it is fully breached.
    const week = snapshots.find((s) => s.sli === 'availability' && s.windowDays === 7)!;
    expect(week.status).toBe('BREACHED');
    expect(week.budgetConsumedRatio).toBe(20);
  });

  it('does not page for a bad hour that ended days ago', async () => {
    // The incident is still inside the 30-day window and still costs budget, but
    // nothing is burning right now, and an empty recent slice falls back to the
    // window rate rather than inventing an emergency.
    addSliSample({ sli: 'availability', at: NOW - 9 * DAY_MS, totalEvents: 1000, goodEvents: 980 });
    addSliSample({ sli: 'availability', at: NOW - 2 * DAY_MS, totalEvents: 100_000, goodEvents: 100_000 });
    const { snapshots, alerts } = await rollupSlo(NOW);
    const avail = snapshots.find((s) => s.sli === 'availability' && s.windowDays === 30)!;
    expect(avail.badEvents).toBe(20);
    expect(avail.burnRateShort).toBeLessThan(6);
    expect(avail.burnRateLong).toBeLessThan(6);
    expect(alerts).toEqual([]);
    expect(avail.status).toBe('HEALTHY');
  });

  it('folds a logged incident into availability even when nothing failed', async () => {
    // The SLA promises outages are never under-counted: a twenty-minute incident
    // costs the month 1200 seconds of availability whether or not the counters
    // saw the failures (a full outage answers no request at all).
    addSliSample({ sli: 'availability', at: NOW - 2 * DAY_MS, totalEvents: 10_000, goodEvents: 10_000 });
    store.sloIncident.push({
      id: 'inc-1',
      scope: 'PLATFORM',
      startedAt: new Date(NOW - 5 * DAY_MS),
      endedAt: new Date(NOW - 5 * DAY_MS + 20 * 60_000),
      durationMs: 20 * 60_000,
      severity: 'SEV1',
      summary: 'region unavailable',
    });
    const { snapshots } = await rollupSlo(NOW);
    const avail = snapshots.find((s) => s.sli === 'availability' && s.windowDays === 30)!;
    expect(avail.ratio).toBeCloseTo(1 - 1200 / (30 * 24 * 3600), 6);
    const row = store.sloSnapshot.find((r) => r.sli === 'availability' && r.windowDays === 30)!;
    expect(row.downtimeSeconds).toBe(1200);
    expect(row.currentRatio).toBeCloseTo(1 - 1200 / (30 * 24 * 3600), 6);
    expect(row.totalEvents).toBe(10_000); // the traffic was all good; the downtime still counts
  });

  it('runs an open incident to now', async () => {
    store.sloIncident.push({
      id: 'inc-2',
      scope: 'PLATFORM',
      startedAt: new Date(NOW - 10 * 60_000),
      endedAt: null,
      durationMs: 0,
      severity: 'SEV1',
      summary: 'still down',
    });
    await rollupSlo(NOW);
    const row = store.sloSnapshot.find((r) => r.sli === 'availability' && r.windowDays === 30)!;
    expect(row.downtimeSeconds).toBe(600);
  });

  it('takes latency from the merged histogram, not from the stored good events', async () => {
    addSliSample({
      sli: 'latency_p95',
      at: NOW - HOUR_MS,
      totalEvents: 8,
      goodEvents: 0, // deliberately wrong: the buckets are the source of truth
      buckets: { '10': 0, '50': 0, '100': 0, '250': 0, '400': 8, '1000': 8, '10000': 8 },
    });
    addSliSample({
      sli: 'latency_p95',
      at: NOW - 2 * HOUR_MS,
      totalEvents: 2,
      goodEvents: 0,
      buckets: { '10': 0, '50': 0, '100': 0, '250': 0, '400': 0, '1000': 2, '10000': 2 },
    });
    await rollupSlo(NOW);
    const row = store.sloSnapshot.find((r) => r.sli === 'latency_p95' && r.windowDays === 30)!;
    expect(row.totalEvents).toBe(10);
    expect(row.badEvents).toBe(2);
    expect(row.currentRatio).toBeCloseTo(0.8, 6);
  });

  it('measures outside-in availability from probes and ignores stale ones', async () => {
    store.uptimeProbe.push(
      { id: 'p1', scope: 'PLATFORM', ok: true, latencyMs: 100, probedAt: new Date(NOW - 5 * 60_000), source: 'ci', checks: [] },
      { id: 'p2', scope: 'PLATFORM', ok: true, latencyMs: 100, probedAt: new Date(NOW - 10 * 60_000), source: 'ci', checks: [] },
      { id: 'p3', scope: 'PLATFORM', ok: false, latencyMs: 0, probedAt: new Date(NOW - 15 * 60_000), source: 'ci', checks: [] },
      // A week old: it says nothing about the service as it is now.
      { id: 'p4', scope: 'PLATFORM', ok: false, latencyMs: 0, probedAt: new Date(NOW - 7 * DAY_MS), source: 'ci', checks: [] },
    );
    const { snapshots } = await rollupSlo(NOW);
    const probe = snapshots.find((s) => s.sli === 'probe_availability' && s.windowDays === 30)!;
    expect(probe.totalEvents).toBe(3);
    expect(probe.ratio).toBeCloseTo(2 / 3, 4);
    expect(probe.status).toBe('BREACHED');
  });

  it('is idempotent for a repeated hour, so re-runs do not double-count', async () => {
    addSliSample({ sli: 'availability', at: NOW - HOUR_MS, totalEvents: 100, goodEvents: 99 });
    await rollupSlo(NOW);
    await rollupSlo(NOW);
    expect(store.sloSnapshot).toHaveLength(8);
    const avail = store.sloSnapshot.find((r) => r.sli === 'availability' && r.windowDays === 30)!;
    expect(avail.totalEvents).toBe(100);
  });

  it('moves the window when the clock moves, leaving the earlier snapshot in place', async () => {
    await rollupSlo(NOW);
    await rollupSlo(NOW + HOUR_MS);
    expect(store.sloSnapshot).toHaveLength(16);
    expect(new Set(store.sloSnapshot.map((r) => r.windowEnd.getTime())).size).toBe(2);
  });
});

describe('latestSlo / sloHistory / latencyPercentiles', () => {
  it('returns the newest snapshot per objective and recomputes its alerts', async () => {
    await ensureSloTargets();
    addSliSample({ sli: 'availability', at: NOW - 30 * 60_000, totalEvents: 1000, goodEvents: 980 });
    await rollupSlo(NOW);
    const out = await latestSlo();
    expect(out.snapshots).toHaveLength(8);
    expect(out.targets).toHaveLength(4);
    // A single bad hour against a quiet month spends the whole 0.1% budget, so
    // the honest alert is "budget exhausted" - and the fast-burn alert is
    // deliberately suppressed once nothing is left to burn, so a customer never
    // sees two pages for one event.
    expect(out.alerts.map((a) => a.name)).toEqual(['SloBudgetExhausted']);
    expect(out.snapshots.find((s) => s.sli === 'availability' && s.windowDays === 30)!.budgetRemainingRatio).toBe(0);
    expect(out.measuredAt).toBe(NOW);
  });

  it('recomputes the fast-burn alert while budget is left, from the same rows', async () => {
    await ensureSloTargets();
    addSliSample({ sli: 'availability', at: NOW - 10 * DAY_MS, totalEvents: 100_000, goodEvents: 99_950 });
    addSliSample({ sli: 'availability', at: NOW - 30 * 60_000, totalEvents: 1000, goodEvents: 980 });
    await rollupSlo(NOW);
    const out = await latestSlo();
    expect(out.alerts.map((a) => a.name)).toEqual(['SloBurnFast']);
    expect(out.alerts[0].severity).toBe('warning');
  });

  it('reports no alerts and no measurement before anything exists', async () => {
    const out = await latestSlo();
    expect(out.snapshots).toEqual([]);
    expect(out.alerts).toEqual([]);
    expect(out.measuredAt).toBeNull();
  });

  it('carries the merged window p95 onto the latency rows', async () => {
    addSliSample({
      sli: 'latency_p95',
      at: NOW - HOUR_MS,
      totalEvents: 10,
      goodEvents: 10,
      buckets: { '10': 10, '25': 10, '50': 10, '100': 10, '150': 10, '250': 10, '400': 10, '1000': 10 },
    });
    await ensureSloTargets();
    await rollupSlo(NOW);
    const out = await latestSlo();
    const latency30 = out.snapshots.find((s) => s.sli === 'latency_p95' && s.windowDays === 30)!;
    expect(latency30.p95Ms).toBe(10);
    expect(out.snapshots.filter((s) => s.sli !== 'latency_p95').every((s) => s.p95Ms === null)).toBe(true);
  });

  it('serves a chart series with one ratio per minute', async () => {
    addSliSample({ sli: 'availability', at: NOW - 2 * 60_000, totalEvents: 200, goodEvents: 200 });
    addSliSample({ sli: 'availability', at: NOW - 60_000, totalEvents: 100, goodEvents: 50 });
    const series = await sloHistory('availability', 7);
    expect(series).toHaveLength(2);
    expect(series[0]).toMatchObject({ total: 200, good: 200, ratio: 1 });
    expect(series[1].ratio).toBe(0.5);
    expect(series[1].at).toBe(NOW - 60_000);
  });

  it('treats an empty minute in the chart as perfect rather than dividing by zero', async () => {
    addSliSample({ sli: 'availability', at: NOW - 60_000, totalEvents: 0, goodEvents: 0 });
    const series = await sloHistory('availability', 1);
    expect(series[0].ratio).toBe(1);
  });

  it('merges a window of histograms for the latency panel', async () => {
    // Four requests under 10 ms, six more under 50 ms: one percentile taken
    // from the merged buckets, not an average of two minute-level answers.
    addSliSample({
      sli: 'latency_p95',
      at: NOW - 60_000,
      totalEvents: 4,
      goodEvents: 4,
      buckets: { '10': 4, '50': 4, '100': 4, '1000': 4 },
    });
    addSliSample({
      sli: 'latency_p95',
      at: NOW - 120_000,
      totalEvents: 6,
      goodEvents: 6,
      buckets: { '10': 0, '50': 6, '100': 6, '1000': 6 },
    });
    const out = await latencyPercentiles(7);
    expect(out.samples).toBe(10);
    expect(out.p50).toBe(17);
    expect(out.p95).toBe(50);
    expect(out.p99).toBe(50);
  });

  it('returns nulls instead of a fabricated percentile when there is no data', async () => {
    const out = await latencyPercentiles(7);
    expect(out).toEqual({ p50: null, p95: null, p99: null, samples: 0 });
  });
});

describe('incidents', () => {
  it('computes the duration from the window it was given', async () => {
    const row = await createIncident({
      startedAt: new Date(NOW - 10 * 60_000),
      endedAt: new Date(NOW),
      severity: 'SEV1',
      summary: 'checkout down',
      cause: 'bad deploy',
      customerImpact: '42 stores',
      slaCreditEligible: true,
    });
    expect(row.durationMs).toBe(10 * 60_000);
    expect(row.scope).toBe('PLATFORM');
    expect(row.slaCreditEligible).toBe(true);
  });

  it('records an open incident with no duration, and counts it until someone says otherwise', async () => {
    const row = await createIncident({ startedAt: new Date(NOW), severity: 'SEV3', summary: 'degraded' });
    expect(row.durationMs).toBe(0);
    expect(row.endedAt).toBeNull();
    // SLA 2 promises outages are "never under-counted", so an incident that never
    // states its eligibility is treated as downtime. Opting out has to be said.
    expect(row.slaCreditEligible).toBe(true);
  });

  it('honours an explicit declaration that an incident was not Service downtime', async () => {
    const row = await createIncident({
      startedAt: new Date(NOW - 60_000),
      endedAt: new Date(NOW),
      severity: 'SEV3',
      summary: 'card provider outage',
      slaCreditEligible: false,
    });
    expect(row.slaCreditEligible).toBe(false);
  });

  it('ends an incident and rewrites its duration', async () => {
    const row = await createIncident({ startedAt: new Date(NOW - 5 * 60_000), severity: 'SEV2', summary: 'slow' });
    const ended = await endIncident(row.id, new Date(NOW));
    expect(ended!.durationMs).toBe(5 * 60_000);
    expect(ended!.endedAt).toEqual(new Date(NOW));
  });

  it('refuses to end an incident that does not exist', async () => {
    expect(await endIncident('nope', new Date(NOW))).toBeNull();
  });

  it('lists newest first with a limit', async () => {
    for (let i = 0; i < 3; i++) {
      await createIncident({ startedAt: new Date(NOW - i * 60_000), severity: 'SEV2', summary: `i${String(i)}` });
    }
    const all = await listIncidents('PLATFORM', 2);
    expect(all).toHaveLength(2);
    expect(all[0].summary).toBe('i0');
    expect(all[1].summary).toBe('i1');
  });
});

describe('outside-in probes', () => {
  it('stores a probe with sane defaults', async () => {
    const row = await recordProbe({ ok: true, latencyMs: 142.7, region: 'eu', checks: [{ name: 'tls', ok: true }] });
    expect(row).toMatchObject({ scope: 'PLATFORM', source: 'outside-in', ok: true, latencyMs: 143, region: 'eu' });
  });

  it('clamps a nonsense latency and keeps a failure diagnosable', async () => {
    const row = await recordProbe({
      ok: false,
      latencyMs: -50,
      httpStatus: 503,
      error: 'gateway refused',
      certDaysRemaining: 3,
      source: 'ci',
    });
    expect(row.latencyMs).toBe(0);
    expect(row.error).toBe('gateway refused');
    expect(row.certDaysRemaining).toBe(3);
  });

  it('summarises a window by region, percentiles and freshness', async () => {
    const mk = (ok: boolean, latencyMs: number, region: string, at: number, checks: any[] = [], error?: string) => ({
      id: `p-${at}`,
      scope: 'PLATFORM',
      ok,
      latencyMs,
      region,
      probedAt: new Date(at),
      source: 'ci',
      checks,
      error: error ?? null,
      certDaysRemaining: null,
      httpStatus: ok ? 200 : 500,
    });
    store.uptimeProbe.push(
      mk(true, 100, 'us', NOW - 5 * 60_000),
      mk(true, 200, 'us', NOW - 10 * 60_000),
      mk(true, 300, 'eu', NOW - 15 * 60_000),
      mk(false, 400, 'eu', NOW - 20 * 60_000, [{ name: 'api', ok: false, detail: '500' }], 'boom'),
      mk(false, 900, 'ap', NOW - 10 * DAY_MS),
    );
    const out = await probeSummary('PLATFORM', 24);
    expect(out.total).toBe(4); // the 10-day-old probe is outside a 24-hour window
    expect(out.ok).toBe(3);
    expect(out.availability).toBeCloseTo(0.75, 6);
    expect(out.stale).toBe(0);
    expect(out.p50Ms).toBe(300); // four rows: 100, 200, 300, 400
    expect(out.regions).toEqual(
      expect.arrayContaining([
        { region: 'us', ok: 2, total: 2 },
        { region: 'eu', ok: 1, total: 2 },
      ]),
    );
    expect(out.recentFailures).toHaveLength(1);
    expect(out.recentFailures[0]).toMatchObject({ region: 'eu', error: 'boom' });
    expect(out.recentFailures[0].failedChecks).toEqual([{ name: 'api', ok: false, detail: '500' }]);
    expect(out.minutesSinceLastProbe).toBe(5);
  });

  it('says so plainly when no probe has ever reported', async () => {
    const out = await probeSummary('PLATFORM', 24);
    expect(out).toMatchObject({ total: 0, ok: 0, p50Ms: null, p95Ms: null, lastProbeAt: null, minutesSinceLastProbe: null });
    expect(out.availability).toBe(1); // sliRatio with no traffic: no evidence, no blame
  });

  it('returns the raw rows for the operator table', async () => {
    await recordProbe({ ok: true, latencyMs: 10, probedAt: new Date(NOW - 60_000) });
    await recordProbe({ ok: false, latencyMs: 20, probedAt: new Date(NOW) });
    const rows = await recentProbes('PLATFORM', 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
  });
});

describe('proposeCredits', () => {
  const period = { periodStart: new Date(T0), periodEnd: new Date(NOW) };

  it('offers nothing when the objective was met', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 100_000, goodEvents: 99_990 });
    const out = await proposeCredits(period);
    expect(out).toMatchObject({ created: 0, skipped: 1, rows: [] });
    expect(store.slaCredit).toEqual([]);
  });

  it('credits the published fraction of the money actually paid', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    store.platformPayment.push({ organizationId: 'org-1', amount: 2500, createdAt: new Date(T0 + 2 * DAY_MS) });
    // 99.7% measured, which sits in the "below 99.9%, at least 99.0%" rung: 10%.
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 100_000, goodEvents: 99_700 });
    const out = await proposeCredits(period);
    expect(out.created).toBe(1);
    const row = store.slaCredit[0];
    expect(row).toMatchObject({
      organizationId: 'org-1',
      availability: 0.997,
      tierCode: 'enterprise',
      feeBasis: 2500,
      creditRatio: 0.1,
      creditAmount: 250,
      status: 'PROPOSED',
    });
    expect(row.note).toContain('Measured availability 99.700% against a 99.90% objective');
  });

  it('falls back to the plan price when the month carried no charge', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 800 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 940 });
    const out = await proposeCredits(period);
    // 94% falls below the 95% rung, so the ladder tops out at 50% of the fee.
    expect(store.slaCredit[0]).toMatchObject({ feeBasis: 800, creditRatio: 0.5, creditAmount: 400 });
    expect(out.rows[0]).toMatchObject({ organizationId: 'org-1', ratio: 0.5, amount: 400 });
  });

  it('refuses to invent a credit for a tenant that never paid anything', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Free', platformPlan: { code: 'enterprise', priceMonthly: 0 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 500 });
    const out = await proposeCredits(period);
    expect(out).toMatchObject({ created: 0, skipped: 1 });
  });

  it('is idempotent per organization and period', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 985 });
    await proposeCredits(period);
    const second = await proposeCredits(period);
    expect(second.created).toBe(0);
    expect(store.slaCredit).toHaveLength(1);
  });

  it('counts recorded downtime into the credit decision', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    // Perfect counters, but a ten-hour outage written down by the team:
    // 1 - 36000/2592000 = 98.61% -> below 99%, so the 25% rung applies.
    store.sloIncident.push({
      id: 'inc-1',
      scope: 'PLATFORM',
      startedAt: new Date(T0 + 3 * DAY_MS),
      endedAt: new Date(T0 + 3 * DAY_MS + 10 * HOUR_MS),
      durationMs: 10 * HOUR_MS,
      severity: 'SEV1',
      summary: 'region down',
    });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 1000 });
    await proposeCredits(period);
    const row = store.slaCredit[0];
    expect(row.availability).toBeCloseTo(1 - 36000 / (30 * 24 * 3600), 6);
    expect(row.creditRatio).toBe(0.25);
    expect(row.creditAmount).toBe(250);
    expect(row.note).toContain('600 min recorded downtime');
  });

  it('leaves out only the downtime an operator explicitly declared ineligible', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    // The same ten-hour window as the test above, declared a provider-side failure
    // (SLA 4 excludes it) rather than our downtime: with perfect counters, nothing is owed.
    store.sloIncident.push({
      id: 'inc-2',
      scope: 'PLATFORM',
      startedAt: new Date(T0 + 3 * DAY_MS),
      endedAt: new Date(T0 + 3 * DAY_MS + 10 * HOUR_MS),
      durationMs: 10 * HOUR_MS,
      severity: 'SEV3',
      summary: 'card provider outage',
      slaCreditEligible: false,
    });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 1000 });
    const out = await proposeCredits(period);
    expect(out).toMatchObject({ created: 0, skipped: 1 });
    expect(store.slaCredit).toEqual([]);
  });

  // SLA §7: the latency remedy is a separate promise, so it is measured and
  // offered separately from the availability ladder.
  const slow = { '10': 0, '100': 0, '400': 980, '1000': 1000, '10000': 1000 }; // 2% over budget

  it('offers the published latency credit for two consecutive shortfalls', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    store.platformPayment.push({ organizationId: 'org-1', amount: 1000, createdAt: new Date(T0 + DAY_MS) });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 100_000, goodEvents: 99_990 }); // met
    addSliSample({ sli: 'latency_p95', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
    addSliSample({ sli: 'latency_p95', at: T0 - DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
    const out = await proposeCredits(period);
    expect(out.created).toBe(1);
    const row = store.slaCredit[0];
    expect(row).toMatchObject({ creditRatio: 0.05, creditAmount: 50, feeBasis: 1000, availability: 0.9999 });
    expect(row.note).toContain('Latency service level missed in two consecutive periods');
    expect(row.note).toContain('98.00% of requests served within 400 ms');
  });

  it('never offers a latency credit for a single bad period', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 1000 });
    addSliSample({ sli: 'latency_p95', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
    const out = await proposeCredits(period);
    expect(out).toMatchObject({ created: 0, skipped: 1, rows: [] });
  });

  it('treats a period with no latency measurements as met rather than breached', async () => {
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 1000 });
    // Two empty periods: nothing measured, so nothing promised and nothing owed.
    const out = await proposeCredits(period);
    expect(out.created).toBe(0);
    expect(store.slaCredit).toEqual([]);
  });

  it('does not stack the latency credit on top of a higher availability credit', async () => {
    // SLA §7: "not cumulative for the same month beyond the single highest credit".
    await ensureSloTargets();
    store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
    store.platformPayment.push({ organizationId: 'org-1', amount: 1000, createdAt: new Date(T0 + DAY_MS) });
    addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 100_000, goodEvents: 99_700 }); // 10% rung
    addSliSample({ sli: 'latency_p95', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
    addSliSample({ sli: 'latency_p95', at: T0 - DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
    await proposeCredits(period);
    expect(store.slaCredit[0]).toMatchObject({ creditRatio: 0.1, creditAmount: 100 });
    expect(store.slaCredit[0].note).toContain('Measured availability 99.700%');
  });

  it('honours an operator turning the latency remedy off', async () => {
    process.env.SLA_LATENCY_CREDIT_RATIO = '0';
    try {
      await ensureSloTargets();
      store.organization.push({ id: 'org-1', name: 'Tenant', platformPlan: { code: 'enterprise', priceMonthly: 1000 } });
      addSliSample({ sli: 'availability', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 1000 });
      addSliSample({ sli: 'latency_p95', at: T0 + DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
      addSliSample({ sli: 'latency_p95', at: T0 - DAY_MS, totalEvents: 1000, goodEvents: 980, buckets: slow });
      expect((await proposeCredits(period)).created).toBe(0);
    } finally {
      delete process.env.SLA_LATENCY_CREDIT_RATIO;
    }
  });

  it('lists and transitions credits', async () => {
    store.slaCredit.push({ id: 'c-1', organizationId: 'org-1', periodStart: new Date(T0), status: 'PROPOSED' });
    store.slaCredit.push({ id: 'c-2', organizationId: 'org-2', periodStart: new Date(NOW), status: 'PROPOSED' });
    expect(await listCredits()).toHaveLength(2);
    expect(await listCredits('org-1')).toHaveLength(1);
    const applied = await setCreditStatus('c-1', 'APPLIED', 'user-9');
    expect(applied!.status).toBe('APPLIED');
    expect(await setCreditStatus('missing', 'APPLIED')).toBeNull();
  });
});

describe('purgeReliabilityHistory', () => {
  it('keeps the ledgers bounded to the retention window', async () => {
    addSliSample({ sli: 'availability', at: NOW - 10 * DAY_MS, totalEvents: 1, goodEvents: 1 });
    addSliSample({ sli: 'availability', at: NOW - 200 * DAY_MS, totalEvents: 1, goodEvents: 1 });
    store.uptimeProbe.push({ id: 'p1', scope: 'PLATFORM', ok: true, probedAt: new Date(NOW - 200 * DAY_MS) });
    store.uptimeProbe.push({ id: 'p2', scope: 'PLATFORM', ok: true, probedAt: new Date(NOW - DAY_MS) });
    store.sloSnapshot.push({ id: 's1', scope: 'PLATFORM', sli: 'availability', windowEnd: new Date(NOW - 200 * DAY_MS) });
    store.sloSnapshot.push({ id: 's2', scope: 'PLATFORM', sli: 'availability', windowEnd: new Date(NOW - DAY_MS) });
    const out = await purgeReliabilityHistory(120);
    expect(out).toEqual({ sli: 1, probes: 1, snapshots: 1 });
    expect(store.sliSample).toHaveLength(1);
    expect(store.uptimeProbe.map((r) => r.id)).toEqual(['p2']);
    expect(store.sloSnapshot.map((r) => r.id)).toEqual(['s2']);
  });

  it('reports zeros when there is nothing old enough to remove', async () => {
    expect(await purgeReliabilityHistory(120)).toEqual({ sli: 0, probes: 0, snapshots: 0 });
  });
});
