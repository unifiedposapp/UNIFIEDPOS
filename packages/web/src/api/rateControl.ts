// ═══════════════════════════════════════════════════════════════
// CLIENT-SIDE RATE GOVERNOR — backs off when the server says so
//
// The server runs an adaptive limiter (see packages/server/src/services/
// adaptiveRate.ts): when an address is standing off, or the platform is under
// load, the ceiling for that address drops and the response carries a
// `Retry-After`. A single-page app that ignores that header is the worst
// possible citizen — a throttled till would keep hammering the API with polls,
// sync retries and dashboard refreshes, turning one 429 into a self-inflicted
// denial of service against ourselves.
//
// This module is the missing half: it remembers the server's instruction,
// converts it into a per-endpoint cooldown, and hands the API client a delay to
// wait before the next call. It is deliberately free of React and of `fetch` so
// it can be unit-tested with an injected clock.
// ═══════════════════════════════════════════════════════════════

/** Response codes that mean "slow down" rather than "you failed". */
const THROTTLE_STATUSES = new Set([429, 503]);

/** Hard ceiling on any single computed backoff step. */
export const MAX_BACKOFF_MS = 30_000;

/**
 * Ceiling on how long a caller will actually be held before firing. A long
 * Retry-After is respected as *advice* (the retry budget below decides), but a
 * UI request must not hang for minutes — the caller gets a clear error carrying
 * `retryAfterSeconds` instead.
 */
export const MAX_HOLD_WAIT_MS = 20_000;

/** Automatic retries granted for one safe request. */
export const MAX_AUTO_RETRIES = 2;

export interface RateWindow {
  key: string;
  /** Epoch ms until which requests in this bucket are held back (0 = clear). */
  cooldownUntil: number;
  /** The delay the last throttle response asked for, in ms. */
  retryAfterMs: number;
  /** Consecutive throttle responses observed in this bucket. */
  consecutive: number;
  /** Timestamp of the last observation. */
  observedAt: number;
}

export interface ThrottleSignal {
  status: number;
  /** Raw `Retry-After` header: either seconds or an HTTP date. */
  retryAfter?: string | number | null;
  /** Raw `RateLimit-Reset` header (seconds until the window clears), if present. */
  rateLimitReset?: string | number | null;
  /** Endpoint bucket; defaults to 'default'. */
  key?: string;
}

export interface ObserveResult {
  throttled: boolean;
  /** How long to wait before the next attempt in this bucket. */
  waitMs: number;
  window: RateWindow;
}

/** Exposed for tests and for a UI that wants a deterministic clock. */
export type Clock = () => number;
export type Random = () => number;

const defaultClock: Clock = () => Date.now();
const defaultRandom: Random = Math.random;

/**
 * Parse a `Retry-After` value. RFC 9110 allows either a delay in seconds or an
 * HTTP-date; both are normalized to milliseconds, and anything unparseable (or
 * negative) yields null so the caller can fall back to its own policy.
 */
export function parseRetryAfter(value: string | number | null | undefined, now: number): number | null {
  if (value === null || value === undefined || value === '') return null;
  const raw = String(value).trim();
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return null;
    return Math.round(Math.min(seconds, MAX_BACKOFF_MS / 1000) * 1000);
  }
  const when = Date.parse(raw);
  if (!Number.isFinite(when)) return null;
  const delta = when - now;
  if (delta <= 0) return 0;
  return Math.round(Math.min(delta, MAX_BACKOFF_MS));
}

/**
 * Exponential backoff with full jitter for the case where the server gave no
 * instruction: 500ms, 1s, 2s, 4s … capped at MAX_BACKOFF_MS. `attempt` is the
 * 1-based retry number, so the first retry waits about half a second.
 */
export function backoffDelay(attempt: number, random: Random = defaultRandom, cap = MAX_BACKOFF_MS): number {
  const n = Math.max(1, Math.floor(attempt));
  const ceiling = Math.min(cap, 500 * 2 ** (n - 1));
  return Math.round(ceiling * (0.5 + random() / 2));
}

/**
 * The delay to apply for one throttle observation: always honor the server's
 * `Retry-After` when present, and add jitter only when we had to invent a delay.
 */
export function delayFor(
  signal: { retryAfterMs?: number | null; consecutive: number },
  random: Random = defaultRandom,
): number {
  if (typeof signal.retryAfterMs === 'number' && signal.retryAfterMs > 0) {
    return Math.min(MAX_BACKOFF_MS, Math.round(signal.retryAfterMs));
  }
  return backoffDelay(signal.consecutive, random);
}

/**
 * A governor keeps one cooldown per endpoint bucket. Buckets matter: a 429 on
 * the report exporter must not freeze the POS checkout, so the client derives a
 * bucket from the first path segment of the endpoint.
 */
export function bucketFor(endpoint: string): string {
  const clean = String(endpoint || '').split('?')[0];
  const seg = clean.replace(/^\/+/, '').split('/')[0];
  return seg || 'default';
}

export interface Governor {
  observe(signal: ThrottleSignal): ObserveResult;
  /** Clears the cooldown for a bucket after a successful response. */
  clear(key?: string): void;
  /** Milliseconds still to wait for a bucket (0 when it is safe to fire). */
  holdoffMs(key?: string): number;
  /** Milliseconds still to wait for the bucket an endpoint belongs to. */
  holdoffFor(endpoint: string): number;
  snapshot(): RateWindow[];
  get(key?: string): RateWindow | undefined;
  subscribe(listener: (windows: RateWindow[]) => void): () => void;
  reset(): void;
}

export function createGovernor(now: Clock = defaultClock, random: Random = defaultRandom): Governor {
  const windows = new Map<string, RateWindow>();
  const listeners = new Set<(w: RateWindow[]) => void>();

  function emit(): void {
    const snap = snapshot();
    for (const l of listeners) {
      try {
        l(snap);
      } catch {
        // A UI listener must never break request handling.
      }
    }
  }

  function get(key = 'default'): RateWindow | undefined {
    return windows.get(key);
  }

  function snapshot(): RateWindow[] {
    const t = now();
    return [...windows.values()]
      .filter((w) => w.cooldownUntil > t)
      .sort((a, b) => b.cooldownUntil - a.cooldownUntil)
      .map((w) => ({ ...w }));
  }

  function observe(signal: ThrottleSignal): ObserveResult {
    const key = signal.key || 'default';
    const t = now();
    const cur = windows.get(key) || { key, cooldownUntil: 0, retryAfterMs: 0, consecutive: 0, observedAt: 0 };

    if (!THROTTLE_STATUSES.has(signal.status)) {
      // Anything else (2xx, 4xx business errors) means the address is not being
      // pushed back any more; drop the cooldown so the till recovers instantly.
      if (cur.cooldownUntil) {
        cur.cooldownUntil = 0;
        cur.consecutive = 0;
        cur.retryAfterMs = 0;
        windows.set(key, cur);
        emit();
      }
      return { throttled: false, waitMs: 0, window: { ...cur } };
    }

    const requested =
      parseRetryAfter(signal.retryAfter, t) ?? parseRetryAfter(signal.rateLimitReset, t);
    cur.retryAfterMs = requested ?? 0;
    cur.consecutive += 1;
    cur.observedAt = t;
    // Overlapping windows: never shrink a cooldown we have already promised.
    const wait = delayFor({ retryAfterMs: cur.retryAfterMs, consecutive: cur.consecutive }, random);
    cur.cooldownUntil = Math.max(cur.cooldownUntil, t + wait);
    windows.set(key, cur);
    emit();
    return { throttled: true, waitMs: wait, window: { ...cur } };
  }

  function clear(key = 'default'): void {
    const cur = windows.get(key);
    if (!cur) return;
    cur.cooldownUntil = 0;
    cur.consecutive = 0;
    cur.retryAfterMs = 0;
    windows.set(key, cur);
  }

  function holdoffMs(key = 'default'): number {
    const cur = windows.get(key);
    if (!cur) return 0;
    const left = cur.cooldownUntil - now();
    return left > 0 ? Math.round(left) : 0;
  }

  function holdoffFor(endpoint: string): number {
    return holdoffMs(bucketFor(endpoint));
  }

  function subscribe(listener: (w: RateWindow[]) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function reset(): void {
    windows.clear();
    emit();
  }

  return { observe, clear, holdoffMs, holdoffFor, snapshot, get, subscribe, reset };
}

/** The process-wide governor the API client uses. */
export const governor = createGovernor();

/** A promise that resolves after `ms`; never used for negative or NaN delays. */
export function sleep(ms: number): Promise<void> {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_HOLD_WAIT_MS) : 0;
  return new Promise((resolve) => setTimeout(resolve, safe));
}

/**
 * Human-readable description of the current throttle state, for the "trying
 * again in Ns" notice the app can show instead of a bare error toast.
 */
export function describeHoldoff(key = 'default'): string | null {
  const ms = governor.holdoffMs(key);
  if (!ms) return null;
  const w = governor.get(key);
  const secs = Math.ceil(ms / 1000);
  const why = w && w.retryAfterMs > 0 ? 'server asked' : 'backing off';
  return `Rate limited (${why}) — retrying in ${secs}s`;
}
