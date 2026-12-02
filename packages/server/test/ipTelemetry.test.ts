import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';

// ─── IP telemetry runtime (§37 enforcement path) ─────────────────────────────
// This is the module that runs on every request, so its contract is: never throw,
// never query per request, and never let a counter leak into the wrong bucket.
// The database is stubbed here - the point of these tests is the buffering, the
// cache and the enforcement decisions, not SQL. Fake timers give every test its
// own rollup bucket, because the buffers are module-level by design (a restart
// costs telemetry, it must not cost correctness within one process).

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    ipWindow: { upsert: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    securityEvent: { createMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    ipVerdict: { upsert: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
    anomalyAlert: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), groupBy: vi.fn(), count: vi.fn(), deleteMany: vi.fn(), update: vi.fn() },
    securityBaseline: { findMany: vi.fn(), upsert: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));

// Pin the CPU-derived load signal to 0. `eventLoopDelayMs()` is a real perf_hooks
// monitor, so on a contended runner (parallel workers on a shared CPU) its lag can
// push `loadRatio` into the [0.5,1) band and apply a spurious 0.85 `loadFactor`
// (dynamicMax 100->85, 75->64, 25->21). That is a scheduling artifact, not the
// behaviour under test: every `dynamicMax` assertion below checks the VERDICT
// multiplier with the process assumed idle, so we force the one non-deterministic
// input to a neutral 0 and let concurrency/traffic (already 0 here) pass through.
vi.mock('../src/services/observability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/observability.js')>();
  return { ...actual, eventLoopDelayMs: () => 0 };
});

import * as telemetry from '../src/services/ipTelemetry';
import { getSecurityGauges } from '../src/services/observability';

const BUCKET = 15 * 60_000;
/** Midnight UTC on a day boundary: an exact multiple of the 15-minute bucket. */
const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);

const ENV_KEYS = [
  'IP_ALLOWLIST_CIDRS',
  'IP_BLOCKLIST_CIDRS',
  'IP_WINDOW_BUCKET_MS',
  'ADAPTIVE_RATE_ENABLED',
  'ADAPTIVE_REFRESH_MS',
  'ADAPTIVE_CAPACITY_INFLIGHT',
  'IP_AUTO_BLOCK',
  'IP_SUSPECT_SCORE',
  'IP_THROTTLE_SCORE',
  'IP_BLOCK_SCORE',
  'ANOMALY_BRUTE_FORCE_FAILS',
  'ANOMALY_DISTRIBUTED_IPS',
  'ANOMALY_DISTRIBUTED_FAILURES',
  'RATE_LIMIT_MAX_PER_MIN',
];

let eventsLoginOk: any[] = [];
let eventsCountries: any[] = [];
let eventsFails: any[] = [];

/** Resets the stub so call-count assertions only see the test's own traffic. */
function resetPrisma(): void {
  for (const group of Object.values(prismaMock)) {
    for (const fn of Object.values(group)) (fn as any).mockReset();
  }
  prismaMock.ipWindow.upsert.mockResolvedValue({});
  prismaMock.ipWindow.findMany.mockResolvedValue([]);
  prismaMock.ipWindow.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.securityEvent.createMany.mockImplementation(async (args: any) => ({ count: args?.data?.length ?? 0 }));
  prismaMock.securityEvent.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.securityEvent.findMany.mockImplementation(async (args: any) => {
    const kind = args?.where?.kind;
    if (kind === 'LOGIN_OK') return eventsLoginOk;
    if (kind && Array.isArray(kind.in)) return eventsFails;
    return eventsCountries;
  });
  prismaMock.ipVerdict.upsert.mockResolvedValue({});
  prismaMock.ipVerdict.findMany.mockResolvedValue([]);
  prismaMock.ipVerdict.findUnique.mockResolvedValue(null);
  prismaMock.ipVerdict.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.ipVerdict.count.mockResolvedValue(0);
  prismaMock.anomalyAlert.create.mockImplementation(async (args: any) => ({ id: 'alert-1', ...args?.data }));
  prismaMock.anomalyAlert.findFirst.mockResolvedValue(null);
  prismaMock.anomalyAlert.findMany.mockResolvedValue([]);
  prismaMock.anomalyAlert.groupBy.mockResolvedValue([]);
  prismaMock.anomalyAlert.count.mockResolvedValue(0);
  prismaMock.anomalyAlert.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.anomalyAlert.update.mockResolvedValue({});
  prismaMock.securityBaseline.findMany.mockResolvedValue([]);
  prismaMock.securityBaseline.upsert.mockResolvedValue({});
  eventsLoginOk = [];
  eventsCountries = [];
  eventsFails = [];
}

let tick = 0;

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const key of ENV_KEYS) delete process.env[key];
  // A refresh interval longer than the test suite's clock travel keeps the verdict
  // cache exactly where each test put it, so nothing reloads behind the assertions.
  process.env.ADAPTIVE_REFRESH_MS = String(24 * 3_600_000);
  // Every test gets a fresh bucket, and the previous test's buffers are drained and
  // dropped before it starts.
  tick++;
  vi.setSystemTime(T0 + tick * BUCKET);
  await telemetry.flushBuffers();
  resetPrisma();
  // The verdict cache is module state too: start every test with it empty.
  await telemetry.refreshVerdicts();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) delete process.env[key];
});

const now = () => Date.now();
const at = (offset = 0) => new Date(now() + offset);

const req = (over: Record<string, any> = {}): Request =>
  ({
    headers: {},
    ip: '203.0.113.7',
    socket: { remoteAddress: '203.0.113.7' },
    originalUrl: '/api/orders',
    url: '/api/orders',
    ...over,
  }) as unknown as Request;

const makeRes = () => {
  const res: any = { headers: {}, writes: [] as any[], code: 0 };
  res.setHeader = (k: string, v: any) => {
    res.headers[k] = v;
  };
  res.status = (code: number) => {
    res.code = code;
    return res;
  };
  res.json = (body: any) => {
    res.writes.push(body);
    return res;
  };
  return res;
};

const windowUpsert = () => prismaMock.ipWindow.upsert.mock.calls.at(-1)?.[0] as any;

describe('clientIp', () => {
  it('trusts the proxy header the edge sets, ahead of the socket', () => {
    expect(telemetry.clientIp(req({ headers: { 'x-real-ip': '198.51.100.9' }, ip: '10.0.0.5' }))).toBe('198.51.100.9');
  });

  it('falls back to req.ip and then to the socket address', () => {
    expect(telemetry.clientIp(req({ ip: '198.51.100.8', headers: {} }))).toBe('198.51.100.8');
    expect(telemetry.clientIp(req({ ip: undefined, socket: { remoteAddress: '198.51.100.6' } }))).toBe('198.51.100.6');
  });

  it('canonicalizes what it is given, so the allow-list can actually match it', () => {
    expect(telemetry.clientIp(req({ headers: { 'x-real-ip': '203.0.113.7:54321' } }))).toBe('203.0.113.7');
    expect(telemetry.clientIp(req({ headers: { 'x-real-ip': '::ffff:203.0.113.7' } }))).toBe('203.0.113.7');
    expect(telemetry.clientIp(req({ headers: { 'x-real-ip': '2001:0DB8:0:0:0:0:0:1' } }))).toBe('2001:db8::1');
  });

  it('is empty rather than undefined when nothing reported an address', () => {
    expect(telemetry.clientIp(req({ ip: undefined, socket: undefined, headers: {} }))).toBe('');
  });
});

describe('isAllowlisted / isDenied', () => {
  it('matches nothing until an operator pins a range', () => {
    expect(telemetry.isAllowlisted('203.0.113.7')).toBe(false);
    expect(telemetry.isDenied('203.0.113.7')).toBe(false);
  });

  it('treats a pinned range as a pass for everything inside it', () => {
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/24 198.51.100.7';
    expect(telemetry.isAllowlisted('203.0.113.44')).toBe(true);
    expect(telemetry.isAllowlisted('198.51.100.7')).toBe(true);
    expect(telemetry.isAllowlisted('198.51.100.8')).toBe(false);
  });

  it('picks up an edited list without a restart', () => {
    // This is the operational behaviour that matters: an operator fixing a
    // self-inflicted block edits the variable and the next request honours it.
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/24';
    expect(telemetry.isAllowlisted('203.0.113.9')).toBe(true);
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/28';
    expect(telemetry.isAllowlisted('203.0.113.9')).toBe(true);
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/29';
    // .0-/29 covers .0 to .7 only, so the edited list narrows the pass.
    expect(telemetry.isAllowlisted('203.0.113.9')).toBe(false);
    expect(telemetry.isAllowlisted('203.0.113.2')).toBe(true);
    process.env.IP_ALLOWLIST_CIDRS = '';
    expect(telemetry.isAllowlisted('203.0.113.2')).toBe(false);
  });

  it('keeps working when one entry in the list is nonsense', () => {
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/24, garbage, 198.51.100.0/30';
    expect(telemetry.isAllowlisted('198.51.100.1')).toBe(true);
    expect(telemetry.isAllowlisted('203.0.113.1')).toBe(true);
  });

  it('denies a pinned block in either address family', () => {
    process.env.IP_BLOCKLIST_CIDRS = '198.51.100.0/24 2001:db8::/32';
    expect(telemetry.isDenied('198.51.100.77')).toBe(true);
    expect(telemetry.isDenied('2001:db8::abcd')).toBe(true);
    expect(telemetry.isDenied('203.0.113.7')).toBe(false);
  });
});

describe('bucketMs', () => {
  it('defaults to a fifteen minute rollup', () => {
    expect(telemetry.bucketMs()).toBe(BUCKET);
  });

  it('is configurable, but never below one minute', () => {
    process.env.IP_WINDOW_BUCKET_MS = '60000';
    expect(telemetry.bucketMs()).toBe(60_000);
    // A one-second bucket would write a row per request and bury the tables.
    process.env.IP_WINDOW_BUCKET_MS = '1000';
    expect(telemetry.bucketMs()).toBe(60_000);
    process.env.IP_WINDOW_BUCKET_MS = '';
    expect(telemetry.bucketMs()).toBe(BUCKET);
  });
});

describe('request counters', () => {
  it('writes a window row for one public request', async () => {
    telemetry.recordRequest(req());
    const out = await telemetry.flushBuffers();
    expect(out.windows).toBe(1);
    const args = windowUpsert();
    expect(args.where).toEqual({ ip_bucketStart: { ip: '203.0.113.7', bucketStart: at(0 - (now() % BUCKET)) } });
    expect(args.create).toMatchObject({
      ip: '203.0.113.7',
      requests: 1,
      peakRequestsPerMin: 1,
      scanProbes: 0,
      blockedHits: 0,
      distinctAccounts: 0,
    });
  });

  it('sends only the delta on a second flush', async () => {
    for (let i = 0; i < 3; i++) telemetry.recordRequest(req());
    await telemetry.flushBuffers();
    expect(windowUpsert().update.requests.increment).toBe(3);
    // Nothing new happened: the flush must not write a zero row.
    const before = prismaMock.ipWindow.upsert.mock.calls.length;
    await telemetry.flushBuffers();
    expect(prismaMock.ipWindow.upsert.mock.calls.length).toBe(before);
    for (let i = 0; i < 2; i++) telemetry.recordRequest(req());
    await telemetry.flushBuffers();
    expect(windowUpsert().update.requests.increment).toBe(2);
  });

  it('never tracks a private or loopback address, but still journals its events', async () => {
    const local = req({ ip: '127.0.0.1', headers: { 'x-real-ip': '10.0.0.5' } });
    telemetry.recordRequest(local);
    telemetry.recordLoginFailure(local, { account: 'Staff@Example.com' });
    const out = await telemetry.flushBuffers();
    expect(out.windows).toBe(0);
    expect(prismaMock.ipWindow.upsert).not.toHaveBeenCalled();
    // The event still lands, so an operator investigating a local script can see it.
    const rows = prismaMock.securityEvent.createMany.mock.calls.at(-1)?.[0].data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'LOGIN_FAIL', ip: '10.0.0.5', account: 'staff@example.com' });
  });

  it('fingerprints a scan probe into the window and the event log', async () => {
    telemetry.recordRequest(req({ originalUrl: '/.env' }));
    telemetry.recordRequest(req({ originalUrl: '/api/orders' }));
    await telemetry.flushBuffers();
    expect(windowUpsert().create).toMatchObject({ requests: 2, scanProbes: 1 });
    const events = prismaMock.securityEvent.createMany.mock.calls.at(-1)?.[0].data;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'SCAN_PROBE', path: '/.env', weight: 1 });
  });

  it('caps a stored path so a request line cannot bloat the table', async () => {
    telemetry.recordRequest(req({ originalUrl: `/.env?x=${'a'.repeat(600)}` }));
    await telemetry.flushBuffers();
    const events = prismaMock.securityEvent.createMany.mock.calls.at(-1)?.[0].data;
    expect(events[0].path).toHaveLength(300);
  });

  it('counts distinct accounts once, however they were typed', async () => {
    const r = req();
    telemetry.recordLoginFailure(r, { account: 'user-a' });
    telemetry.recordLoginFailure(r, { account: 'USER-A ' });
    telemetry.recordLoginFailure(r, { account: 'user-b' });
    await telemetry.flushBuffers();
    // Case and stray whitespace are the same person: without normalising, a copied
    // username would inflate the enumeration counter into a real finding.
    expect(windowUpsert().create).toMatchObject({ loginFailures: 3, distinctAccounts: 2 });
  });

  it('separates a pin failure from a password failure but charges both to the address', async () => {
    const r = req();
    telemetry.recordPinFailure(r, { account: 'cashier', organizationId: 'org-1' });
    telemetry.recordLoginSuccess(r, { organizationId: 'org-2' });
    telemetry.recordPaymentAttempt(r, 'org-2');
    await telemetry.flushBuffers();
    expect(windowUpsert().create).toMatchObject({ loginFailures: 1, loginSuccesses: 1, payments: 1, distinctOrganizations: 2 });
    const kinds = prismaMock.securityEvent.createMany.mock.calls.at(-1)?.[0].data.map((e: any) => e.kind);
    expect(kinds).toEqual(['PIN_FAIL', 'LOGIN_OK', 'PAYMENT']);
  });

  it('records the throttle and block counters alongside the events', async () => {
    const r = req();
    telemetry.recordRequest(r);
    telemetry.recordRequest(r);
    telemetry.recordRateLimited(r);
    telemetry.recordBlocked(r);
    await telemetry.flushBuffers();
    expect(windowUpsert().create).toMatchObject({ requests: 2, rateLimited: 1, blockedHits: 1 });
    const kinds = prismaMock.securityEvent.createMany.mock.calls.at(-1)?.[0].data.map((e: any) => e.kind);
    expect(kinds).toEqual(['RATE_LIMIT', 'BLOCKED_REQUEST']);
  });

  it('starts a new window when the bucket rolls, and retires the old one', async () => {
    telemetry.recordRequest(req());
    vi.advanceTimersByTime(BUCKET); // the next request belongs to a new bucket
    telemetry.recordRequest(req());
    const out = await telemetry.flushBuffers();
    expect(out.windows).toBe(2);
    const writes = prismaMock.ipWindow.upsert.mock.calls.map((c: any) => c[0].update.requests.increment);
    expect(writes).toEqual([1, 1]);
    // The live bucket stays in memory; only the finished one was dropped.
    await telemetry.flushBuffers();
    expect(prismaMock.ipWindow.upsert.mock.calls.length).toBe(2);
  });

  it('keeps the whole flush alive when one row cannot be written', async () => {
    telemetry.recordRequest(req());
    telemetry.recordRequest(req({ ip: '198.51.100.9', headers: { 'x-real-ip': '198.51.100.9' } }));
    prismaMock.ipWindow.upsert.mockRejectedValueOnce(new Error('database is down'));
    const out = await telemetry.flushBuffers();
    expect(out.windows).toBe(1);
    expect(console.error).toHaveBeenCalled();
  });

  it('drains the event buffer in one batch, and writes nothing when it is empty', async () => {
    await telemetry.flushBuffers();
    expect(prismaMock.securityEvent.createMany).not.toHaveBeenCalled();
    telemetry.recordRateLimited(req());
    telemetry.recordRateLimited(req());
    const out = await telemetry.flushBuffers();
    expect(out.events).toBe(2);
    expect(prismaMock.securityEvent.createMany.mock.calls).toHaveLength(1);
    await telemetry.flushBuffers();
    expect(prismaMock.securityEvent.createMany.mock.calls).toHaveLength(1);
  });

  it('drops a batch rather than growing memory when the write fails', async () => {
    telemetry.recordRateLimited(req());
    prismaMock.securityEvent.createMany.mockRejectedValueOnce(new Error('write failed'));
    const out = await telemetry.flushBuffers();
    expect(out.events).toBe(0);
    expect(console.error).toHaveBeenCalled();
    // The batch was already taken off the queue: telemetry is best-effort, and a
    // dead security table must not grow memory without limit.
    expect((await telemetry.flushBuffers()).events).toBe(0);
  });
});

describe('ipGuard', () => {
  it('lets an allow-listed address through before anything else', () => {
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/24';
    process.env.IP_BLOCKLIST_CIDRS = '203.0.113.0/24';
    const next = vi.fn();
    const res = makeRes();
    telemetry.ipGuard(req(), res as any, next);
    expect(next).toHaveBeenCalled();
    expect(res.code).toBe(0);
  });

  it('refuses a pinned deny range with a bucket-length Retry-After', () => {
    process.env.IP_BLOCKLIST_CIDRS = '198.51.100.0/24';
    const next = vi.fn();
    const res = makeRes();
    telemetry.ipGuard(req({ headers: { 'x-real-ip': '198.51.100.44' } }), res as any, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.code).toBe(403);
    expect(res.headers['Retry-After']).toBe(900);
    expect(res.writes[0]).toMatchObject({ success: false, message: 'Access denied from this address.' });
  });

  it('lets an address with no verdict through, and does not echo the state', () => {
    const next = vi.fn();
    const res = makeRes();
    telemetry.ipGuard(req(), res as any, next);
    expect(next).toHaveBeenCalled();
    expect(res.code).toBe(0);
    expect(Object.keys(res.headers)).toEqual([]);
  });

  it('blocks an address whose cached verdict says BLOCKED', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'BLOCKED', ceilingRatio: 0, blockedUntil: at(60_000), manual: false },
    ]);
    await telemetry.refreshVerdicts();
    const next = vi.fn();
    const res = makeRes();
    telemetry.ipGuard(req(), res as any, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.code).toBe(403);
    expect(res.headers['Retry-After']).toBe(60);
    expect(res.writes[0]).toMatchObject({ success: false, retryAfter: 60 });
  });

  it('honours a manual block past its timer, and releases an expired automatic one', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'BLOCKED', ceilingRatio: 0, blockedUntil: at(-1000), manual: true },
      { ip: '198.51.100.7', level: 'BLOCKED', ceilingRatio: 0, blockedUntil: at(-1000), manual: false },
    ]);
    await telemetry.refreshVerdicts();
    const blockedRes = makeRes();
    const blockedNext = vi.fn();
    telemetry.ipGuard(req({ headers: { 'x-real-ip': '203.0.113.7' } }), blockedRes as any, blockedNext);
    expect(blockedRes.code).toBe(403);
    // An operator's decision outlives the timer: only the purge job can lift it.
    expect(blockedNext).not.toHaveBeenCalled();

    const released = makeRes();
    const releasedNext = vi.fn();
    telemetry.ipGuard(req({ headers: { 'x-real-ip': '198.51.100.7' } }), released as any, releasedNext);
    // A block that has timed out must not keep a customer out for the next hour.
    expect(releasedNext).toHaveBeenCalled();
    expect(released.code).toBe(0);
  });

  it('still counts the request for telemetry when it refuses it', async () => {
    process.env.IP_BLOCKLIST_CIDRS = '198.51.100.0/24';
    const r = req({ headers: { 'x-real-ip': '198.51.100.44' } });
    telemetry.ipGuard(r, makeRes() as any, vi.fn());
    await telemetry.flushBuffers();
    // The guard journals the request before it decides, and a refusal is itself a
    // signal: a ban that generates no telemetry is a ban nobody can audit.
    expect(windowUpsert().create).toMatchObject({ requests: 1, blockedHits: 1 });
    expect(getSecurityGauges()).not.toBeNull();
  });
});

describe('dynamicMax', () => {
  it('is the static ceiling when adaptive limiting is off', () => {
    process.env.ADAPTIVE_RATE_ENABLED = 'false';
    expect(telemetry.dynamicMax(req(), 100)).toBe(100);
  });

  it('is the static ceiling for an allow-listed address, verdict or no verdict', async () => {
    process.env.IP_ALLOWLIST_CIDRS = '203.0.113.0/24';
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'BLOCKED', ceilingRatio: 0, blockedUntil: at(600_000), manual: true },
    ]);
    await telemetry.refreshVerdicts();
    expect(telemetry.dynamicMax(req(), 100)).toBe(100);
  });

  it('hands the limiter the verdict multiplier on an idle process', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'SUSPECT', ceilingRatio: 0.75, blockedUntil: null, manual: false },
      { ip: '198.51.100.7', level: 'THROTTLE', ceilingRatio: 0.5, blockedUntil: null, manual: false },
      { ip: '198.51.100.8', level: 'BLOCKED', ceilingRatio: 0, blockedUntil: at(600_000), manual: false },
    ]);
    await telemetry.refreshVerdicts();
    expect(telemetry.dynamicMax(req(), 100)).toBe(75);
    expect(telemetry.dynamicMax(req({ headers: { 'x-real-ip': '198.51.100.7' } }), 100)).toBe(50);
    expect(telemetry.dynamicMax(req({ headers: { 'x-real-ip': '198.51.100.8' } }), 100)).toBe(0);
    // An address nobody has judged keeps everything.
    expect(telemetry.dynamicMax(req({ headers: { 'x-real-ip': '198.51.100.9' } }), 100)).toBe(100);
  });

  it('tells the caller why the ceiling moved, for the response and the audit log', async () => {
    const r = req();
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'SUSPECT', ceilingRatio: 0.75, blockedUntil: null, manual: false },
    ]);
    await telemetry.refreshVerdicts();
    expect(telemetry.dynamicMax(r, 100)).toBe(75);
    expect((r as any)._adaptiveReasons).toEqual(['verdict:SUSPECT@0.75']);
  });

  it('never caches a verdict for a private address it does not track', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'SUSPECT', ceilingRatio: 0.75, blockedUntil: null, manual: false },
    ]);
    await telemetry.refreshVerdicts();
    // The lookup is keyed on the canonical client address, not on any header value.
    expect(telemetry.dynamicMax(req({ headers: { 'x-real-ip': '203.0.113.7:1234' } }), 100)).toBe(75);
  });
});

describe('verdict cache and gauges', () => {
  it('publishes the enforcement picture for /metrics', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'SUSPECT', ceilingRatio: 0.75, blockedUntil: null, manual: false },
      { ip: '198.51.100.7', level: 'THROTTLE', ceilingRatio: 0.25, blockedUntil: null, manual: true },
    ]);
    await telemetry.refreshVerdicts();
    const gauges = getSecurityGauges()!;
    expect(gauges.levels).toEqual({ LOW: 0, SUSPECT: 1, THROTTLE: 1, BLOCKED: 0 });
    expect(gauges.anomalies).toEqual({});
    expect(gauges.escalations).toBe(0);
    expect(gauges.trackedIps).toBeGreaterThanOrEqual(0);
  });

  it('survives a database outage by keeping the last known verdicts', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', level: 'THROTTLE', ceilingRatio: 0.25, blockedUntil: null, manual: false },
    ]);
    await telemetry.refreshVerdicts();
    expect(telemetry.dynamicMax(req(), 100)).toBe(25);
    prismaMock.ipVerdict.findMany.mockRejectedValueOnce(new Error('connection lost'));
    await telemetry.refreshVerdicts();
    // Fail closed on stale state rather than throwing every ban away.
    expect(telemetry.dynamicMax(req(), 100)).toBe(25);
    expect(console.error).toHaveBeenCalled();
  });

  it('gives an awaited caller a real read, every time', async () => {
    // The bound below applies to the REQUEST path only. The detect job and
    // `POST /api/security/run-detect` await this right after writing verdicts, and
    // must see those rows rather than something cached — otherwise an operator
    // would pin an address and the console would still show it as clean.
    const baseline = prismaMock.ipVerdict.findMany.mock.calls.length;
    await telemetry.refreshVerdicts();
    await telemetry.refreshVerdicts();
    expect(prismaMock.ipVerdict.findMany.mock.calls.length).toBe(baseline + 2);
  });

  it('does not turn every request into a database scan while the database is down', async () => {
    // The regression this guards: the "is it stale?" test was satisfied only by a
    // SUCCESS, so while the database was unreachable the cache stayed stale
    // forever and every single request fired another `findMany(take: 5000)` —
    // maximum query load precisely when the database could least take it, issued
    // from the flood path that is supposed to be the cheapest code in the system.
    // Attempts, not successes, now set the pace: a stale cache costs one query per
    // floor per replica, whatever the traffic.
    process.env.ADAPTIVE_REFRESH_MS = '1000';
    prismaMock.ipVerdict.findMany.mockRejectedValue(new Error('connection lost'));
    vi.advanceTimersByTime(6_000); // the cache is stale and the floor has passed

    telemetry.ipGuard(req(), makeRes() as any, vi.fn());
    const afterFirst = prismaMock.ipVerdict.findMany.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    // Ninety-nine more requests in the same instant: none of them re-queries.
    for (let i = 0; i < 99; i++) telemetry.ipGuard(req(), makeRes() as any, vi.fn());
    expect(prismaMock.ipVerdict.findMany.mock.calls.length).toBe(afterFirst);

    // Past the retry floor, exactly one attempt goes out — still not one per request.
    vi.advanceTimersByTime(6_000);
    telemetry.ipGuard(req(), makeRes() as any, vi.fn());
    expect(prismaMock.ipVerdict.findMany.mock.calls.length).toBe(afterFirst + 1);
    for (let i = 0; i < 49; i++) telemetry.ipGuard(req(), makeRes() as any, vi.fn());
    expect(prismaMock.ipVerdict.findMany.mock.calls.length).toBe(afterFirst + 1);
  });
});

describe('detectAndEscalate', () => {
  const window = (over: Record<string, any> = {}) => ({
    ip: '203.0.113.7',
    bucketStart: at(-BUCKET),
    lastSeenAt: at(-1000),
    requests: 100,
    rateLimited: 0,
    loginFailures: 0,
    loginSuccesses: 0,
    distinctAccounts: 0,
    distinctOrganizations: 0,
    payments: 0,
    scanProbes: 0,
    blockedHits: 0,
    peakRequestsPerMin: 4,
    ...over,
  });

  it('does nothing at all when no windows were written', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([]);
    expect(await telemetry.detectAndEscalate(now())).toEqual({ ips: 0, alerts: 0, escalated: 0 });
    expect(prismaMock.ipVerdict.upsert).not.toHaveBeenCalled();
  });

  it('turns a brute-force window into a verdict and one alert', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([window({ loginFailures: 30 })]);
    const out = await telemetry.detectAndEscalate(now());
    expect(out).toEqual({ ips: 1, alerts: 1, escalated: 1 });
    const verdict = prismaMock.ipVerdict.upsert.mock.calls.at(-1)![0] as any;
    expect(verdict.where).toEqual({ ip: '203.0.113.7' });
    expect(verdict.create).toMatchObject({ score: 40, level: 'SUSPECT', hits: 1, autoBlocked: false, ceilingRatio: 0.75 });
    const alert = prismaMock.anomalyAlert.create.mock.calls.at(-1)![0].data as any;
    expect(alert).toMatchObject({
      rule: 'BRUTE_FORCE',
      severity: 'MEDIUM',
      ip: '203.0.113.7',
      score: 40,
      autoAction: 'NONE',
      message: `30 failed sign-ins in 15m from 203.0.113.7.`,
    });
  });

  it('does not let a single sighting block, even on a maximum score', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([
      window({ loginFailures: 200, distinctAccounts: 40, scanProbes: 60, requests: 4000, rateLimited: 3900 }),
    ]);
    const out = await telemetry.detectAndEscalate(now());
    const verdict = prismaMock.ipVerdict.upsert.mock.calls.at(-1)![0] as any;
    // Every rule fires at once and the score is capped at 100, yet one sighting is
    // not enough to throttle, still less to ban: the ceiling stays at SUSPECT and a
    // human still has to make the call.
    expect(verdict.create.score).toBe(100);
    expect(verdict.create.level).toBe('SUSPECT');
    expect(verdict.create.autoBlocked).toBe(false);
    expect(verdict.create.blockedUntil).toBeNull();
    expect(out.ips).toBe(1);
  });

  it('blocks on a repeated sighting once an operator enables auto-blocking', async () => {
    process.env.IP_AUTO_BLOCK = 'true';
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([window({ loginFailures: 200, distinctAccounts: 40 })]);
    prismaMock.ipVerdict.findUnique.mockResolvedValueOnce({
      ip: '203.0.113.7',
      score: 60,
      level: 'THROTTLE',
      hits: 2,
      manual: false,
      autoBlocked: false,
      blockedUntil: null,
      reasons: [],
      lastSeenAt: at(0),
    });
    const out = await telemetry.detectAndEscalate(now());
    const verdict = prismaMock.ipVerdict.upsert.mock.calls.at(-1)![0] as any;
    expect(verdict.create.level).toBe('BLOCKED');
    expect(verdict.create.autoBlocked).toBe(true);
    expect(verdict.create.blockedUntil.getTime()).toBeGreaterThan(now());
    expect(out.escalated).toBe(1);
    const alert = prismaMock.anomalyAlert.create.mock.calls.at(-1)![0].data as any;
    expect(alert.autoAction).toBe('BLOCK');
  });

  it('does not write a second alert for a rule that is still open', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([window({ loginFailures: 30 })]);
    prismaMock.anomalyAlert.findFirst.mockResolvedValueOnce({ id: 'already-open' });
    const out = await telemetry.detectAndEscalate(now());
    expect(out.alerts).toBe(0);
    expect(prismaMock.anomalyAlert.create).not.toHaveBeenCalled();
    // The verdict is still updated, so the score does not get lost with the alert.
    expect(prismaMock.ipVerdict.upsert).toHaveBeenCalled();
  });

  it('catches distributed guessing that no per-IP rule can see', async () => {
    const ips = Array.from({ length: 6 }, (_, i) => `198.51.100.${i + 1}`);
    prismaMock.ipWindow.findMany.mockResolvedValueOnce(ips.map((ip) => window({ ip, requests: 5, loginFailures: 1 })));
    eventsFails = Array.from({ length: 10 }, (_, i) => ({
      account: 'owner@example.com',
      ip: ips[i % 6],
      organizationId: 'org-9',
    }));
    const out = await telemetry.detectAndEscalate(now());
    // Nothing crossed a per-IP threshold, which is precisely the point.
    expect(out.ips).toBe(0);
    expect(prismaMock.ipVerdict.upsert).not.toHaveBeenCalled();
    expect(out.alerts).toBe(1);
    const alert = prismaMock.anomalyAlert.create.mock.calls.at(-1)![0].data as any;
    expect(alert).toMatchObject({
      rule: 'DISTRIBUTED_GUESS',
      account: 'owner@example.com',
      organizationId: 'org-9',
      severity: 'MEDIUM',
      score: 55,
      autoAction: 'NONE',
      message: '10 failed sign-ins for one account across 6 addresses - distributed guessing.',
    });
  });

  it('applies a newly escalated verdict to the cache immediately', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([window({ loginFailures: 30 })]);
    await telemetry.detectAndEscalate(now());
    expect(telemetry.dynamicMax(req(), 100)).toBe(75);
  });
});

describe('learned baseline', () => {
  it('summarises a week of windows into per-minute statistics', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([
      { requests: 30, loginFailures: 0, rateLimited: 15, bucketStart: at(-60_000) },
      { requests: 60, loginFailures: 30, rateLimited: 15, bucketStart: at(-30_000) },
    ]);
    expect(await telemetry.buildBaseline(now())).toEqual({ metrics: 3 });
    const writes = prismaMock.securityBaseline.upsert.mock.calls.map((c: any) => c[0].create);
    const byMetric = Object.fromEntries(writes.map((w: any) => [w.metric, w]));
    // 15-minute buckets, so 30 requests is 2/minute and 60 is 4/minute.
    expect(byMetric.requests_per_min).toMatchObject({ mean: 3, stdDev: 1, samples: 2, scope: 'PLATFORM' });
    expect(byMetric.login_failures_per_min).toMatchObject({ mean: 1, stdDev: 1 });
    expect(byMetric.rate_limited_per_min).toMatchObject({ mean: 1, stdDev: 0 });
  });

  it('learns nothing from an empty history, rather than publishing a zero normal', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([]);
    expect(await telemetry.buildBaseline(now())).toEqual({ metrics: 0 });
    expect(prismaMock.securityBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe('manual controls', () => {
  it('bans an address for the configured block period and marks it manual', async () => {
    await telemetry.manualVerdict('203.0.113.7:443', { level: 'BLOCKED', note: 'confirmed abuse', actorId: 'user-1' });
    const write = prismaMock.ipVerdict.upsert.mock.calls.at(-1)![0] as any;
    expect(write.where.ip).toBe('203.0.113.7');
    expect(write.create).toMatchObject({ level: 'BLOCKED', manual: true, score: 100, ceilingRatio: 0, updatedById: 'user-1', note: 'confirmed abuse' });
    expect(write.create.blockedUntil.getTime()).toBeGreaterThan(now());
    expect(telemetry.dynamicMax(req(), 100)).toBe(0);
  });

  it('lifts a ban immediately when an operator clears it', async () => {
    await telemetry.manualVerdict('203.0.113.7', { level: 'BLOCKED' });
    expect(telemetry.dynamicMax(req(), 100)).toBe(0);
    await telemetry.clearVerdict('203.0.113.7', 'user-1');
    expect(prismaMock.ipVerdict.updateMany.mock.calls.at(-1)![0].data).toMatchObject({ level: 'LOW', manual: false, hits: 0 });
    expect(telemetry.dynamicMax(req(), 100)).toBe(100);
  });

  it('normalizes the address it is given before it writes', async () => {
    await telemetry.manualVerdict('2001:0DB8::0001', { level: 'SUSPECT' });
    expect(prismaMock.ipVerdict.upsert.mock.calls.at(-1)![0].where.ip).toBe('2001:db8::1');
  });
});

describe('edge blocklist export', () => {
  it('emits one host prefix per still-banned public address', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', manual: true, blockedUntil: at(-1000) },
      { ip: '198.51.100.9', manual: false, blockedUntil: at(60_000) },
      { ip: '198.51.100.10', manual: false, blockedUntil: at(-1000) },
      { ip: '10.0.0.5', manual: true, blockedUntil: at(60_000) },
      { ip: '2001:db8::1', manual: false, blockedUntil: at(60_000) },
    ]);
    const out = await telemetry.blocklistCidrText();
    expect(out.count).toBe(3);
    expect(out.truncated).toBe(false);
    expect(out.text.split('\n')).toEqual(['203.0.113.7/32', '198.51.100.9/32', '2001:db8::1/128']);
  });

  it('says when the cap cut the list short, so the WAF set is not read as complete', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      { ip: '203.0.113.7', manual: true, blockedUntil: null },
      { ip: '203.0.113.8', manual: true, blockedUntil: null },
    ]);
    const out = await telemetry.blocklistCidrText(2);
    expect(out.count).toBe(2);
    expect(out.truncated).toBe(true);
    expect(prismaMock.ipVerdict.findMany.mock.calls.at(-1)![0].take).toBe(2);
  });
});

describe('dashboard and fraud feeds', () => {
  it('answers the overview question without a per-request query', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([
      {
        ip: '203.0.113.7', requests: 1000, rateLimited: 60, loginFailures: 30, loginSuccesses: 2,
        distinctAccounts: 9, distinctOrganizations: 1, payments: 3, scanProbes: 7, blockedHits: 0,
        peakRequestsPerMin: 90, bucketStart: at(-60_000), lastSeenAt: at(-1000),
      },
    ]);
    prismaMock.ipVerdict.count.mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    prismaMock.anomalyAlert.count.mockResolvedValueOnce(7);
    const out = await telemetry.securityOverview(6);
    expect(out).toMatchObject({
      windowHours: 6,
      blocked: 2,
      suspect: 5,
      openAlerts: 7,
      adaptiveEnabled: true,
      autoBlockEnabled: false,
      requests: 1000,
      throttled: 60,
      ips: 1,
    });
    expect(out.topOffenders[0].ip).toBe('203.0.113.7');
    expect(out.topOffenders[0].score).toBeGreaterThan(0);
  });

  it('looks up fraud velocity under the canonical address', async () => {
    prismaMock.ipWindow.findMany.mockResolvedValueOnce([
      { distinctAccounts: 4, payments: 2 },
      { distinctAccounts: 1, payments: 5 },
    ]);
    expect(await telemetry.fraudVelocitySignals('203.0.113.7:443', 60_000)).toEqual({ distinctAccounts: 5, payments: 7 });
    expect(prismaMock.ipWindow.findMany.mock.calls.at(-1)![0].where.ip).toBe('203.0.113.7');
  });

  it('maps stored verdicts into the shape the UI reads', async () => {
    prismaMock.ipVerdict.findMany.mockResolvedValueOnce([
      {
        ip: '203.0.113.7', level: 'THROTTLE', score: 62, hits: 3, manual: false, autoBlocked: false,
        ceilingRatio: 0.25, reasons: [{ rule: 'BRUTE_FORCE' }], note: null, blockedUntil: null, lastSeenAt: at(-5000),
      },
    ]);
    const rows = await telemetry.listVerdicts({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ip: '203.0.113.7', level: 'THROTTLE', blockedUntil: null });
    expect(rows[0].lastSeenAt).toBe(now() - 5000);
    expect(prismaMock.ipVerdict.findMany.mock.calls.at(-1)![0].where).toEqual({ level: { not: 'LOW' } });
  });
});

describe('housekeeping', () => {
  it('deletes each table by its own age and recycles expired auto-blocks', async () => {
    const out = await telemetry.purgeOlderThan(30);
    expect(out).toEqual({ events: 0, windows: 0, alerts: 0 });
    const cutoff = prismaMock.securityEvent.deleteMany.mock.calls.at(-1)![0].where.createdAt.lt.getTime();
    expect(now() - cutoff).toBe(30 * 24 * 3_600_000);
    expect(prismaMock.ipWindow.deleteMany.mock.calls.at(-1)![0].where.bucketStart.lt.getTime()).toBe(cutoff);
    expect(prismaMock.anomalyAlert.deleteMany.mock.calls.at(-1)![0].where).toMatchObject({ status: { in: ['RESOLVED', 'DISMISSED'] } });
    // An expired automatic ban must not linger at BLOCKED with no timer.
    expect(prismaMock.ipVerdict.updateMany.mock.calls.at(-1)![0].where).toMatchObject({
      level: 'BLOCKED',
      autoBlocked: true,
      manual: false,
    });
  });
});
