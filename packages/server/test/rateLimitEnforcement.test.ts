import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { apiRateLimiter, rateLimiter } from '../src/middleware/rateLimiter.js';
import { prisma } from '../src/db/client.js';

vi.mock('../src/db/client.js', () => ({
  prisma: { rateLimitCounter: { upsert: vi.fn(), deleteMany: vi.fn() } },
}));

// ─── HTTP enforcement of the rate limiter ────────────────────────────────────
// The limiter's decision logic is unit-tested elsewhere; nothing here before this
// file ever proved that an over-budget request actually leaves the process as a
// 429 with a Retry-After the SPA can honour. sendRateLimitResponse deliberately
// no-ops under NODE_ENV=test so the isolation/money-path suites never trip it,
// which means these assertions have to step outside that bypass on purpose.

// Runs a block with NODE_ENV switched off 'test' so the limiter's deliberate
// suite bypass does not swallow the very response we are asserting on, then
// restores the original value whether the block passes or fails.
function outsideTestEnv<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  return (async () => {
    process.env.NODE_ENV = 'production';
    try {
      return await fn();
    } finally {
      process.env.NODE_ENV = previous;
    }
  })();
}

function appWith(middleware: any) {
  const app = express();
  // Without this, req.ip is the loopback peer for every request and the
  // X-Forwarded-For used below would not distinguish one client from another.
  app.set('trust proxy', true);
  app.get('/api/ping', middleware, (_req, res) => res.json({ ok: true }));
  app.get('/api/health', middleware, (_req, res) => res.json({ status: 'ok' }));
  app.get('/assets/chunk.js', middleware, (_req, res) => res.send('console.log(1)'));
  return request(app);
}

it('answers an over-budget burst with 429 and a machine-readable Retry-After', async () => {
  // Unique bucket per test: the in-memory store is module-level.
  const limiter = rateLimiter({ name: 'unit-enforce', maxRequests: 3, windowSeconds: 60 });
  const http = appWith(limiter);

  const allowed: any[] = [];
  await outsideTestEnv(async () => {
    for (let i = 0; i < 3; i += 1) allowed.push(await http.get('/api/ping').expect(200));
  });
  expect(allowed.map((r) => Number(r.headers['x-ratelimit-remaining']))).toEqual([2, 1, 0]);
  expect(Number(allowed[0].headers['x-ratelimit-limit'])).toBe(3);

  const blocked = await outsideTestEnv(async () => http.get('/api/ping').expect(429));
  expect(Number(blocked.headers['x-ratelimit-remaining'])).toBe(0);
  const retryAfter = Number(blocked.headers['retry-after']);
  expect(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 60).toBe(true);
  expect(blocked.body).toMatchObject({
    success: false,
    message: 'Too many requests. Please try again later.',
    retryAfter,
  });
  // The SPA backoff reads the header in seconds; a drifted format silently turns
  // "wait 40s" into "retry immediately", so pin the type explicitly.
  expect(typeof blocked.headers['retry-after']).toBe('string');
});

it('keys the counter per client so one abuser cannot throttle the shop floor', async () => {
  const limiter = rateLimiter({ name: 'unit-perkey', maxRequests: 2, windowSeconds: 60 });
  const http = appWith(limiter);

  await outsideTestEnv(async () => {
    await http.get('/api/ping').set('X-Forwarded-For', '203.0.113.1').expect(200);
    await http.get('/api/ping').set('X-Forwarded-For', '203.0.113.1').expect(200);
    await http.get('/api/ping').set('X-Forwarded-For', '203.0.113.1').expect(429);
    // A different address still has its own full budget.
    await http.get('/api/ping').set('X-Forwarded-For', '198.51.100.7').expect(200);
  });
});

it('keeps limiting when the shared DB counter is unreachable', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(prisma.rateLimitCounter.upsert).mockRejectedValue(new Error('connection pool exhausted'));
  const limiter = rateLimiter({ name: 'unit-degrade', maxRequests: 2, windowSeconds: 60, shared: true });
  const http = appWith(limiter);

  await outsideTestEnv(async () => {
    await http.get('/api/ping').expect(200);
    await http.get('/api/ping').expect(200);
    // DB errors on every call, so the memory fallback must still refuse the fourth.
    await http.get('/api/ping').expect(429);
  });
  expect(errorSpy).toHaveBeenCalled();
  errorSpy.mockRestore();
});

it('counts shared-window requests across instances through one DB counter', async () => {
  let stored = 0;
  vi.mocked(prisma.rateLimitCounter.upsert).mockImplementation(async () => {
    stored += 1;
    return { count: stored } as never;
  });
  const limiter = rateLimiter({ name: 'unit-shared', maxRequests: 3, windowSeconds: 60, shared: true });
  const http = appWith(limiter);

  await outsideTestEnv(async () => {
    for (let i = 0; i < 3; i += 1) await http.get('/api/ping').expect(200);
    await http.get('/api/ping').expect(429);
  });
  expect(stored).toBe(4);
});

it('leaves health probes and static assets out of the abuse budget', async () => {
  const http = appWith(apiRateLimiter);
  await outsideTestEnv(async () => {
    // The global limiter must not consume (or deny) orchestrator probes, and must
    // never throttle the SPA's own chunks — a 429 on a JS chunk reads as "many
    // pages fail to load" rather than as rate limiting.
    const health = await http.get('/api/health').expect(200);
    const asset = await http.get('/assets/chunk.js').expect(200);
    expect(health.headers['x-ratelimit-limit']).toBeUndefined();
    expect(asset.headers['x-ratelimit-limit']).toBeUndefined();
    const apiCall = await http.get('/api/ping').expect(200);
    expect(Number(apiCall.headers['x-ratelimit-limit'])).toBeGreaterThan(0);
  });
});

it('stays inert under NODE_ENV=test, which is what the HTTP suites rely on', async () => {
  const limiter = rateLimiter({ name: 'unit-inert', maxRequests: 1, windowSeconds: 60 });
  const http = appWith(limiter);
  await http.get('/api/ping').expect(200);
  await http.get('/api/ping').expect(200);
  expect(process.env.NODE_ENV).toBe('test');
});
