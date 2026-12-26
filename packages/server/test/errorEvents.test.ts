import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── "EVERY ERROR AND WHO HIT IT" ────────────────────────────────────────────
// The console can only answer that question if the persistence layer attaches the
// caller, discards normal client behaviour (4xx), survives the database being the
// thing that just broke, and admits when it had to drop rows. All of that lives in
// services/errorEvents.ts and is testable with the client mocked.

const db = vi.hoisted(() => ({
  create: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock('../src/db/client.js', () => ({ prisma: { errorEvent: db } }));

import {
  recordErrorEvent,
  recordRequestError,
  errorEventWriteStats,
  resetErrorEventThrottle,
  pruneErrorEvents,
} from '../src/services/errorEvents';

const fault = (over: Record<string, unknown> = {}) => ({
  method: 'POST',
  path: '/api/orders',
  statusCode: 500,
  message: 'boom',
  ...over,
});

const actor = {
  id: 'user-1',
  email: 'cashier@shop.test',
  role: 'CASHIER',
  organizationId: 'org-1',
  organizationName: 'Corner Shop',
};

describe('recordErrorEvent()', () => {
  beforeEach(() => {
    db.create.mockReset();
    db.create.mockResolvedValue({} as never);
    resetErrorEventThrottle();
  });

  it('stores a server fault with the caller attached', async () => {
    recordErrorEvent({
      ...fault(),
      requestId: 'req-77',
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0',
      stack: 'Error: boom\n  at orders.ts:1',
      actor,
    });
    expect(db.create).toHaveBeenCalledTimes(1);
    const data = db.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      method: 'POST',
      path: '/api/orders',
      statusCode: 500,
      message: 'boom',
      requestId: 'req-77',
      ip: '203.0.113.9',
      userId: 'user-1',
      userEmail: 'cashier@shop.test',
      userRole: 'CASHIER',
      organizationId: 'org-1',
      organizationName: 'Corner Shop',
    });
  });

  it('leaves the attribution empty rather than inventing one for an anonymous caller', async () => {
    recordErrorEvent(fault());
    const data = db.create.mock.calls[0][0].data;
    expect({ id: data.userId, email: data.userEmail, role: data.userRole, organizationId: data.organizationId })
      .toEqual({ id: null, email: null, role: null, organizationId: null });
  });

  it('does not store 4xx responses', async () => {
    // A bad request is normal client behaviour; storing it would bury the real faults.
    for (const statusCode of [400, 401, 403, 404, 409, 429]) {
      recordErrorEvent(fault({ statusCode }));
    }
    expect(db.create).not.toHaveBeenCalled();
  });

  it('truncates oversized fields instead of overflowing the column', async () => {
    recordErrorEvent({
      ...fault(),
      message: 'm'.repeat(5_000),
      stack: 's'.repeat(20_000),
      path: '/api/' + 'p'.repeat(2_000),
      userAgent: 'u'.repeat(2_000),
      requestId: 'r'.repeat(500),
      ip: 'i'.repeat(500),
      method: 'REALLYLONGMETHOD',
    });
    const data = db.create.mock.calls[0][0].data;
    expect(data.message).toHaveLength(500);
    expect(data.stack).toHaveLength(4_000);
    expect(data.path).toHaveLength(300);
    expect(data.userAgent).toHaveLength(250);
    expect(data.requestId).toHaveLength(80);
    expect(data.ip).toHaveLength(64);
    expect(data.method).toHaveLength(10);
  });

  it('throttles a fault storm and counts what it discarded', async () => {
    // 25 in the window, then drops — the feed must be able to say it under-reports.
    for (let i = 0; i < 40; i += 1) recordErrorEvent(fault());
    expect(db.create).toHaveBeenCalledTimes(25);
    expect(errorEventWriteStats().dropped).toBe(15);
  });

  it('never lets a logging failure change the client response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.create.mockRejectedValue(new Error('database is down'));
    expect(() => recordErrorEvent(fault())).not.toThrow();
    // The write is fire-and-forget; give its rejection a tick to settle.
    await new Promise((resolve) => setImmediate(resolve));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[errors]'), 'database is down');
    errorSpy.mockRestore();
  });
});

describe('recordRequestError()', () => {
  beforeEach(() => {
    db.create.mockReset();
    db.create.mockResolvedValue({} as never);
    resetErrorEventThrottle();
  });

  it('derives the record from the request that failed', async () => {
    const err = new Error('validator blew up');
    err.stack = 'Error: validator blew up\n  at x.ts:2';
    recordRequestError(
      {
        method: 'PATCH',
        originalUrl: '/api/v1/inventory/adjust?warehouse=3',
        ip: '198.51.100.4',
        headers: { 'user-agent': 'pos-terminal/7' },
        requestId: 'req-99',
        user: { id: 'u-2', email: 'manager@shop.test', role: 'MANAGER', organizationId: 'org-2' },
      },
      err,
      503,
    );
    const data = db.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/inventory/adjust?warehouse=3',
      statusCode: 503,
      message: 'validator blew up',
      requestId: 'req-99',
      ip: '198.51.100.4',
      userAgent: 'pos-terminal/7',
      userEmail: 'manager@shop.test',
      userRole: 'MANAGER',
      organizationId: 'org-2',
    });
    expect(data.stack).toContain('at x.ts:2');
  });

  it('falls back to req.url and tolerates a request with no user or headers', async () => {
    recordRequestError({ url: '/api/health' }, new Error('nope'), 500);
    const data = db.create.mock.calls[0][0].data;
    expect(data.path).toBe('/api/health');
    expect(data.userId).toBeNull();
    expect(data.userAgent).toBeNull();
  });

  it('ignores a 4xx carried by an error, which is not a platform fault', async () => {
    recordRequestError({ method: 'GET', url: '/api/products' }, new Error('not found'), 404);
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe('pruneErrorEvents()', () => {
  beforeEach(() => {
    db.deleteMany.mockReset();
  });

  it('deletes rows older than the retention window', async () => {
    db.deleteMany.mockResolvedValue({ count: 7 } as never);
    const removed = await pruneErrorEvents(14);
    expect(removed).toBe(7);
    const where = db.deleteMany.mock.calls[0][0].where;
    const ageDays = (Date.now() - where.createdAt.lt.getTime()) / 86_400_000;
    expect(ageDays).toBeGreaterThan(13.9);
    expect(ageDays).toBeLessThan(14.1);
  });

  it('refuses to prune everything because of a zero or negative window', async () => {
    db.deleteMany.mockResolvedValue({ count: 0 } as never);
    await pruneErrorEvents(0);
    const where = db.deleteMany.mock.calls[0][0].where;
    expect(where.createdAt.lt.getTime()).toBeLessThan(Date.now());
  });
});
