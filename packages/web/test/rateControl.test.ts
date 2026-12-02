import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  MAX_AUTO_RETRIES,
  MAX_BACKOFF_MS,
  MAX_HOLD_WAIT_MS,
  backoffDelay,
  bucketFor,
  createGovernor,
  delayFor,
  describeHoldoff,
  governor,
  parseRetryAfter,
  sleep,
  type ThrottleSignal,
} from '../src/api/rateControl';

// ─── Client-side rate governor (§37 adaptive rate, SPA half) ────────────────
// A single-page POS that ignores Retry-After turns one 429 into a self-inflicted
// denial of service against itself: the dashboard, the sync queue and the polling
// hooks all keep firing. These tests pin the promises the API client relies on -
// the server's instruction always wins, a cooldown never shrinks, and a hold is
// bounded so the till gets an error it can show instead of hanging forever.

const T = 1_700_000_000_000;

afterEach(() => {
  governor.reset();
  vi.useRealTimers();
});

describe('parseRetryAfter', () => {
  it('reads a delay in seconds, which is what the server sends', () => {
    expect(parseRetryAfter('5', T)).toBe(5_000);
    expect(parseRetryAfter(5, T)).toBe(5_000);
    expect(parseRetryAfter(' 7 ', T)).toBe(7_000);
    expect(parseRetryAfter('1.5', T)).toBe(1_500);
    expect(parseRetryAfter('0', T)).toBe(0);
  });

  it('clamps an absurd instruction to the largest delay we will ever sit on', () => {
    // A header asking for an hour would take the register out of service; the
    // caller gets an error it can display long before that.
    expect(parseRetryAfter('120', T)).toBe(MAX_BACKOFF_MS);
    expect(parseRetryAfter('999999', T)).toBe(MAX_BACKOFF_MS);
  });

  it('understands the HTTP-date form as well as the seconds form', () => {
    const when = new Date(T + 10_000).toUTCString();
    expect(parseRetryAfter(when, T)).toBe(10_000);
    // A date already in the past means "now", not "wait forever".
    expect(parseRetryAfter(new Date(T - 60_000).toUTCString(), T)).toBe(0);
    expect(parseRetryAfter(new Date(T + 10 * 60_000).toUTCString(), T)).toBe(MAX_BACKOFF_MS);
  });

  it('returns null for anything it cannot honour, so the caller picks its own policy', () => {
    expect(parseRetryAfter(null, T)).toBeNull();
    expect(parseRetryAfter(undefined, T)).toBeNull();
    expect(parseRetryAfter('', T)).toBeNull();
    expect(parseRetryAfter('soon', T)).toBeNull();
    expect(parseRetryAfter('-5', T)).toBeNull();
    expect(parseRetryAfter(Number.NaN, T)).toBeNull();
    expect(parseRetryAfter('Infinity', T)).toBeNull();
  });
});

describe('backoffDelay', () => {
  const zero = () => 0;
  const full = () => 1;

  it('doublings from half a second, without jitter at the bottom', () => {
    expect(backoffDelay(1, zero)).toBe(250);
    expect(backoffDelay(2, zero)).toBe(500);
    expect(backoffDelay(3, zero)).toBe(1_000);
    expect(backoffDelay(4, zero)).toBe(2_000);
  });

  it('doubles with jitter at the top, which is the full step', () => {
    expect(backoffDelay(1, full)).toBe(500);
    expect(backoffDelay(3, full)).toBe(2_000);
  });

  it('is always inside the half-to-full jitter band', () => {
    for (const r of [0, 0.25, 0.5, 0.75, 1]) {
      for (let attempt = 1; attempt <= 8; attempt++) {
        const ceiling = Math.min(MAX_BACKOFF_MS, 500 * 2 ** (attempt - 1));
        const wait = backoffDelay(attempt, () => r);
        expect(wait).toBeGreaterThanOrEqual(Math.round(ceiling * 0.5));
        expect(wait).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('caps at MAX_BACKOFF_MS however long the outage runs', () => {
    expect(backoffDelay(20, full)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(20, zero)).toBe(MAX_BACKOFF_MS / 2);
  });

  it('treats a nonsense attempt number as the first retry', () => {
    expect(backoffDelay(0, zero)).toBe(250);
    expect(backoffDelay(-3, zero)).toBe(250);
    expect(backoffDelay(1.7, zero)).toBe(250);
  });

  it('accepts a caller-supplied cap, which is how a short-lived request opts down', () => {
    expect(backoffDelay(5, zero, 1_000)).toBe(500);
    expect(backoffDelay(5, full, 1_000)).toBe(1_000);
  });
});

describe('delayFor', () => {
  it('honours the server exactly, with no jitter on top of an instruction', () => {
    // Jitter exists to spread out clients that are guessing; a client following
    // the server's own number must not exceed it.
    expect(delayFor({ retryAfterMs: 3_000, consecutive: 1 }, () => 0.99)).toBe(3_000);
    expect(delayFor({ retryAfterMs: 120_000, consecutive: 1 }, () => 0)).toBe(MAX_BACKOFF_MS);
  });

  it('falls back to exponential backoff when the server said nothing', () => {
    expect(delayFor({ consecutive: 1 }, () => 0)).toBe(250);
    expect(delayFor({ consecutive: 2 }, () => 0)).toBe(500);
    expect(delayFor({ consecutive: 3, retryAfterMs: 0 }, () => 0)).toBe(1_000);
    expect(delayFor({ consecutive: 3, retryAfterMs: null }, () => 0)).toBe(1_000);
  });
});

describe('bucketFor', () => {
  it('buckets by the first path segment so one slow endpoint cannot freeze the till', () => {
    expect(bucketFor('/reports/daily')).toBe('reports');
    expect(bucketFor('/orders?limit=50')).toBe('orders');
    expect(bucketFor('/auth/login')).toBe('auth');
    expect(bucketFor('/registers')).toBe('registers');
  });

  it('falls back to a shared bucket for anything without a path', () => {
    expect(bucketFor('')).toBe('default');
    expect(bucketFor('/')).toBe('default');
    expect(bucketFor('??')).toBe('default');
    expect(bucketFor(undefined as unknown as string)).toBe('default');
  });
});

describe('createGovernor', () => {
  const clock = () => T;
  const noJitter = () => 0;

  const observe = (g: ReturnType<typeof createGovernor>, signal: Partial<ThrottleSignal>) =>
    g.observe({ status: 429, ...signal });

  it('ignores a response that is not a throttle, and clears the hold in progress', () => {
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'orders' });
    expect(g.holdoffMs('orders')).toBe(30_000);
    const ok = g.observe({ status: 200, key: 'orders' });
    expect(ok).toMatchObject({ throttled: false, waitMs: 0 });
    expect(g.holdoffMs('orders')).toBe(0);
    expect(g.get('orders')?.consecutive).toBe(0);
  });

  it('treats a business error as a clear signal rather than a throttle', () => {
    // 404 and 422 mean the address is being served normally; leaving a cooldown
    // running would make an unrelated failure look like rate limiting.
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'orders' });
    for (const status of [400, 401, 404, 422, 500]) {
      expect(g.observe({ status, key: 'orders' }).throttled).toBe(false);
    }
    expect(g.holdoffMs('orders')).toBe(0);
  });

  it('counts both codes that mean slow down', () => {
    const g = createGovernor(clock, noJitter);
    expect(observe(g, { status: 503, key: 'sync' }).throttled).toBe(true);
    expect(observe(g, { status: 429, key: 'sync' }).throttled).toBe(true);
  });

  it('uses Retry-After, and RateLimit-Reset when there is nothing better', () => {
    const g = createGovernor(clock, noJitter);
    expect(observe(g, { retryAfter: '20', rateLimitReset: '60', key: 'a' }).waitMs).toBe(20_000);
    expect(observe(g, { rateLimitReset: '60', key: 'b' }).waitMs).toBe(30_000); // clamped
    expect(observe(g, { key: 'c' }).waitMs).toBe(250); // our own first backoff step
  });

  it('never shortens a cooldown it has already promised', () => {
    // A server that recovers must not make the client start hammering again in
    // the middle of a hold it was told to respect.
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'orders' });
    const second = observe(g, { retryAfter: '5', key: 'orders' });
    expect(second.window.cooldownUntil).toBe(T + 30_000);
    expect(g.holdoffMs('orders')).toBe(30_000);
    expect(second.window.consecutive).toBe(2);
  });

  it('grows its own delay when the server gives no instruction', () => {
    const g = createGovernor(clock, noJitter);
    expect(observe(g, { key: 'sync' }).waitMs).toBe(250);
    expect(observe(g, { key: 'sync' }).waitMs).toBe(500);
    expect(observe(g, { key: 'sync' }).waitMs).toBe(1_000);
    expect(g.holdoffMs('sync')).toBe(1_000);
  });

  it('keeps one bucket per endpoint', () => {
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'reports' });
    expect(g.holdoffMs('orders')).toBe(0);
    expect(g.holdoffFor('/orders')).toBe(0);
    expect(g.holdoffFor('/reports/daily')).toBe(30_000);
  });

  it('defaults the bucket name so a caller cannot bypass the governor', () => {
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '10' });
    expect(g.holdoffMs('default')).toBe(10_000);
    expect(g.holdoffMs()).toBe(10_000);
  });

  it('expires a hold on the clock rather than on a call count', () => {
    let t = T;
    const g = createGovernor(() => t, noJitter);
    g.observe({ status: 429, retryAfter: '10' });
    expect(g.holdoffMs()).toBe(10_000);
    t = T + 4_000;
    expect(g.holdoffMs()).toBe(6_000);
    t = T + 10_000;
    expect(g.holdoffMs()).toBe(0);
    expect(g.snapshot()).toEqual([]);
  });

  it('clears a bucket and can be reset entirely', () => {
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'orders' });
    observe(g, { retryAfter: '30', key: 'sync' });
    g.clear('orders');
    expect(g.holdoffMs('orders')).toBe(0);
    expect(g.holdoffMs('sync')).toBe(30_000);
    expect(g.get('orders')?.consecutive).toBe(0);
    g.reset();
    expect(g.get('sync')).toBeUndefined();
    expect(g.snapshot()).toEqual([]);
  });

  it('snapshots only live buckets, longest first, as copies', () => {
    const g = createGovernor(clock, noJitter);
    observe(g, { retryAfter: '30', key: 'a' });
    observe(g, { retryAfter: '10', key: 'b' });
    g.observe({ status: 200, key: 'b' });
    const snap = g.snapshot();
    expect(snap.map((w) => w.key)).toEqual(['a']);
    // Mutating what the UI was handed must not change the enforcement state.
    snap[0].cooldownUntil = 0;
    expect(g.holdoffMs('a')).toBe(30_000);
    const returned = observe(g, { retryAfter: '30', key: 'a' }).window;
    returned.consecutive = 99;
    expect(g.get('a')?.consecutive).toBe(2);
  });

  it('notifies listeners, and survives one that throws', () => {
    const g = createGovernor(clock, noJitter);
    const seen: number[] = [];
    const unsubscribe = g.subscribe((windows) => {
      seen.push(windows.length);
      throw new Error('a UI render broke');
    });
    g.subscribe(() => {});
    expect(() => observe(g, { retryAfter: '5' })).not.toThrow();
    expect(seen).toEqual([1]);
    unsubscribe();
    observe(g, { retryAfter: '5' });
    expect(seen).toEqual([1]);
    g.reset();
    expect(seen).toEqual([1]);
  });

  it('grants no more than MAX_AUTO_RETRIES of patience to a safe request', () => {
    // The client uses this as its retry budget; a bigger number turns a real
    // outage into a frozen register, and a smaller one gives up too early.
    expect(MAX_AUTO_RETRIES).toBe(2);
    expect(MAX_HOLD_WAIT_MS).toBeLessThanOrEqual(MAX_BACKOFF_MS);
  });
});

describe('sleep', () => {
  it('waits the requested time, but never longer than a caller may be held', async () => {
    vi.useFakeTimers();
    let settled = false;
    const p = sleep(120_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(MAX_HOLD_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await p;
  });

  it('resolves immediately for a negative or unusable delay', async () => {
    vi.useFakeTimers();
    for (const ms of [-5, Number.NaN, 0, Infinity]) {
      let settled = false;
      const p = sleep(ms).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      await p;
    }
  });
});

describe('describeHoldoff', () => {
  it('says nothing while the address is clear', () => {
    expect(describeHoldoff()).toBeNull();
    expect(describeHoldoff('orders')).toBeNull();
  });

  it('quotes the server when the server asked for the hold', () => {
    governor.observe({ status: 429, retryAfter: '12', key: 'sync' });
    expect(describeHoldoff('sync')).toBe('Rate limited (server asked) — retrying in 12s');
  });

  it('says we are backing off when the delay was our own idea', () => {
    governor.observe({ status: 429, key: 'sync' });
    expect(describeHoldoff('sync')).toMatch(/^Rate limited \(backing off\) — retrying in \d+s$/);
  });

  it('rounds a partial second up, so the countdown never lies about being over', () => {
    governor.observe({ status: 429, retryAfter: '0.4', key: 'sync' });
    expect(describeHoldoff('sync')).toBe('Rate limited (server asked) — retrying in 1s');
  });

  it('is null for a bucket that has already expired', () => {
    governor.observe({ status: 429, retryAfter: '5', key: 'sync' });
    governor.observe({ status: 200, key: 'sync' });
    expect(describeHoldoff('sync')).toBeNull();
  });
});
