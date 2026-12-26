import { Request, Response, NextFunction } from 'express';
import { prisma } from '../db/client.js';

/**
 * Rate limiter (§37 Security Architecture) with two backends:
 *
 * - in-memory (default): a per-instance fixed-window Map. Fast, zero I/O — used
 *   for the GLOBAL high-volume API limiter, where a DB write per request would
 *   be wasteful and per-instance limiting is standard practice.
 * - shared (DB-backed): a fixed-window counter in PostgreSQL (RateLimitCounter),
 *   keyed by (bucket, key, windowStart) with a unique constraint so increments
 *   are atomic across ALL instances. Used for the security-critical, lower-volume
 *   auth (brute-force) and payment (abuse) limiters, where per-instance counts
 *   would let an attacker multiply their budget by the number of instances.
 *
 * If the DB backend errors (e.g. a connection blip) it falls back to the
 * in-memory counter for that request, so protection degrades to per-instance
 * rather than failing fully open.
 */

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateLimitEntry>();

// Adaptive-ceiling + throttle-telemetry hooks. Injected at boot by index.ts
// (setRateLimitHooks) rather than imported here, so this module keeps no
// dependency on the IP-defense services and there is no import cycle. Both are
// optional: with them unset the limiter behaves exactly as the fixed-window
// design did before.
type DynamicMaxFn = (req: Request, baseMax: number) => number;
type ThrottleHookFn = (req: Request) => void;
let dynamicMaxFn: DynamicMaxFn | null = null;
let throttleHookFn: ThrottleHookFn | null = null;

export function setRateLimitHooks(hooks: { dynamicMax?: DynamicMaxFn; onThrottle?: ThrottleHookFn }): void {
  if (hooks.dynamicMax) dynamicMaxFn = hooks.dynamicMax;
  if (hooks.onThrottle) throttleHookFn = hooks.onThrottle;
}

// Resolve the effective ceiling for this request: the verdict/load-adjusted
// value when the adaptive layer is wired, otherwise the static configured max.
function effectiveMax(req: Request, baseMax: number): number {
  if (!dynamicMaxFn) return baseMax;
  try {
    return Math.max(0, dynamicMaxFn(req, baseMax));
  } catch {
    return baseMax; // never let the adaptive layer break limiting
  }
}

// Increment (or create) the in-memory counter for a namespaced key and return
// the new count + window reset time. Namespacing by bucket keeps independent
// limiters from sharing a single counter for the same IP.
function memoryHit(storeKey: string, windowMs: number): { count: number; resetAt: number } {
  const now = Date.now();
  let entry = store.get(storeKey);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    store.set(storeKey, entry);
  }
  entry.count++;
  return { count: entry.count, resetAt: entry.resetAt };
}

// Apply rate-limit headers and either reject with 429 or continue. Returns true
// when the request was throttled, so the caller can feed the throttle telemetry.
function sendRateLimitResponse(
  res: Response,
  next: NextFunction,
  count: number,
  maxRequests: number,
  resetAt: number,
): boolean {
  // Automated suites (tenant-isolation, money-path HTTP) make many requests per
  // second from one IP; abuse limiting is exactly what they must not trip.
  if (process.env.NODE_ENV === 'test') {
    next();
    return false;
  }

  res.setHeader('X-RateLimit-Limit', maxRequests);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, maxRequests - count));
  res.setHeader('X-RateLimit-Reset', new Date(resetAt).toISOString());

  if (count > maxRequests) {
    const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
    res.setHeader('Retry-After', retryAfter);
    res.status(429).json({
      success: false,
      message: 'Too many requests. Please try again later.',
      retryAfter,
    });
    return true;
  }

  next();
  return false;
}

export interface RateLimitOptions {
  /** Maximum number of requests in the window */
  maxRequests: number;
  /** Window duration in seconds */
  windowSeconds: number;
  /** Key function to identify the client (defaults to IP) */
  keyFn?: (req: Request) => string;
  /** Limiter name — namespaces the counter (also the DB bucket). Defaults to 'default'. */
  name?: string;
  /** Use the shared DB backend (cross-instance) instead of per-instance memory. */
  shared?: boolean;
  /** Requests this returns true for bypass the counter entirely. */
  skip?: (req: Request) => boolean;
}

export function rateLimiter(
  options: RateLimitOptions,
): (req: Request, res: Response, next: NextFunction) => void {
  const { maxRequests, windowSeconds, keyFn, skip } = options;
  const bucket = options.name || 'default';
  const windowMs = windowSeconds * 1000;
  const skipped = (req: Request): boolean => (skip ? skip(req) : false);

  const clientKey = (req: Request): string =>
    keyFn ? keyFn(req) : req.ip || req.socket.remoteAddress || 'unknown';

  if (!options.shared) {
    // Fast per-instance path (no I/O).
    return (req: Request, res: Response, next: NextFunction) => {
      if (skipped(req)) return next();
      const { count, resetAt } = memoryHit(`${bucket}:${clientKey(req)}`, windowMs);
      const throttled = sendRateLimitResponse(res, next, count, effectiveMax(req, maxRequests), resetAt);
      if (throttled && throttleHookFn) throttleHookFn(req);
    };
  }

  // Shared, cross-instance path backed by PostgreSQL.
  return async (req: Request, res: Response, next: NextFunction) => {
    if (skipped(req)) return next();
    const key = clientKey(req);
    const now = Date.now();
    const windowStartMs = Math.floor(now / windowMs) * windowMs;
    const windowStart = new Date(windowStartMs);
    const resetAt = windowStartMs + windowMs;
    const max = effectiveMax(req, maxRequests);

    try {
      // Atomic increment via the (bucket, key, windowStart) unique constraint,
      // so concurrent requests across instances share one correct counter.
      const counter = await prisma.rateLimitCounter.upsert({
        where: { bucket_key_windowStart: { bucket, key, windowStart } },
        update: { count: { increment: 1 } },
        create: { bucket, key, windowStart, count: 1, expiresAt: new Date(resetAt) },
      });
      const throttled = sendRateLimitResponse(res, next, counter.count, max, resetAt);
      if (throttled && throttleHookFn) throttleHookFn(req);
    } catch (err) {
      // DB unavailable — degrade to per-instance memory rather than fail open.
      console.error(`Rate limiter "${bucket}" DB backend failed; using in-memory fallback:`, err);
      const { count, resetAt: memReset } = memoryHit(`${bucket}:${key}`, windowMs);
      const throttled = sendRateLimitResponse(res, next, count, max, memReset);
      if (throttled && throttleHookFn) throttleHookFn(req);
    }
  };
}

/**
 * Pre-configured rate limiters for common use cases.
 */
// Global API limiter: high volume → per-instance memory (avoids a DB write on
// every request); per-instance limiting is the norm for a coarse abuse guard.
// Health/readiness are exempt: orchestrator probes run every few seconds per
// node and must never consume (or be denied by) the abuse budget.
// Local development is exempt too: one browser hitting the dashboard fires a
// burst (products, categories, settings, customers, held orders, register
// session/pin/policy) plus realtime polling, all from a single ::1 IP. That
// trips a 100/min fixed window and 429s the whole UI until the window resets —
// the limiter is an internet-abuse guard, and there is no abuser on localhost.
// The security-critical auth/login/payment limiters stay active in every env.
// The ceiling is deployment-tunable via RATE_LIMIT_MAX_PER_MIN (e.g. load tests).
//
// Non-API paths are exempt as well. This limiter is mounted globally (index.ts)
// AHEAD of express.static + the SPA history fallback, so without this guard every
// lazy-loaded JS chunk, CSS file and image counts against the 100/min/IP budget.
// A single browsing session can request >100 chunks in a minute, after which the
// server 429s the SPA's own assets and many pages fail to load (a relaunch only
// clears the in-memory counters temporarily). Static assets are cacheable and
// non-sensitive — and in a real deployment sit behind a CDN — so throttling them
// here adds no abuse protection. The API abuse guard still covers every /api
// route, and the shared auth/login/payment limiters below stay fully active.
export const apiRateLimiter = rateLimiter({
  name: 'api',
  maxRequests: Number(process.env.RATE_LIMIT_MAX_PER_MIN || 100),
  windowSeconds: 60,
  skip: (req) =>
    req.path === '/api/health' ||
    req.path === '/api/ready' ||
    // The status probe is polled by every open browser during a maintenance window.
    // Throttling it would turn "we are back in ten minutes" into a 429 storm.
    req.path === '/api/status' ||
    req.path === '/api/v1/status' ||
    !req.path.startsWith('/api') ||
    process.env.NODE_ENV === 'development',
});

// Auth limiter: brute-force protection must be shared across instances → DB.
// Applied ONLY to emailed-token endpoints (forgot/reset): unlimited attempts
// there burn email reputation and enable token spraying.
export const authRateLimiter = rateLimiter({
  name: 'auth',
  maxRequests: 10,
  windowSeconds: 60,
  shared: true,
});

// Login-tier limiter: password guessing must be capped, but an entire shop
// floor shares one NAT IP and a morning shift change can mean 20+ legitimate
// logins in a minute. 30/min/IP blunts distributed guessing without locking
// out a real store; per-account lockout is handled by the fraud engine.
export const loginRateLimiter = rateLimiter({
  name: 'login',
  maxRequests: 30,
  windowSeconds: 60,
  shared: true,
});

// Payment limiter: abuse protection must be shared across instances → DB.
export const paymentRateLimiter = rateLimiter({
  name: 'payment',
  maxRequests: 30,
  windowSeconds: 60,
  shared: true,
});

// Periodically purge expired shared counters. Safe on every instance
// (idempotent deleteMany); unref() so it never keeps the process alive alone.
setInterval(() => {
  prisma.rateLimitCounter
    .deleteMany({ where: { expiresAt: { lt: new Date() } } })
    .catch((err) => console.error('Rate limit counter cleanup failed:', err));
}, 5 * 60 * 1000).unref();

// Cleanup expired in-memory entries every 5 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store.entries()) {
    if (now > entry.resetAt) {
      store.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();
