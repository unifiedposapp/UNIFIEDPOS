import { beforeEach, describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { authMiddleware, type AuthRequest } from '../src/middleware/auth';
import { getJwtSecret } from '../src/services/crypto';
import { SESSION_COOKIE } from '../src/services/session';
import { prisma } from '../src/db/client';

vi.mock('../src/db/client', () => ({ prisma: { user: { findUnique: vi.fn() } } }));

const findUser = vi.mocked(prisma.user.findUnique);
beforeEach(() => {
  findUser.mockReset().mockResolvedValue({ isActive: true } as Awaited<ReturnType<typeof findUser>>);
});

// ─── Cross-tenant guard for platform operators ──────────────────────────────
// A SUPER_ADMIN signs in WITHOUT an organizationId (no Employee row). The whole
// tenant-data surface assumes that claim exists, so before this guard such a
// token reached a handler and blew up as a null-FK 500. authMiddleware now
// rejects it with a clean 403 on tenant routes. These tests mock the account lookup.

function token(payload: Record<string, unknown>): string {
  return jwt.sign(payload, getJwtSecret(), { expiresIn: '5m' } as jwt.SignOptions);
}

interface FakeRes {
  statusCode: number;
  body: any;
  status(code: number): FakeRes;
  json(body: any): FakeRes;
}

function mockRes(): FakeRes {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res as FakeRes;
}

async function run(req: Partial<AuthRequest>) {
  const res = mockRes();
  const next = vi.fn();
  await authMiddleware(req as AuthRequest, res as any, next);
  return { res, next };
}

const ORG_LESS_SUPER = { id: 'u1', email: 'root@platform.test', role: 'SUPER_ADMIN' };
const BEARER = (t: string) => ({ authorization: `Bearer ${t}` });

describe('authMiddleware cross-tenant guard', () => {
  it('403s an organization-less SUPER_ADMIN on a tenant endpoint', async () => {
    const { res, next } = await run({
      headers: BEARER(token(ORG_LESS_SUPER)) as any,
      originalUrl: '/api/notifications',
    });
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('ORG_CONTEXT_REQUIRED');
    expect(next).not.toHaveBeenCalled();
  });

  it('treats a compliance write the same way (was a latent 500)', async () => {
    const { res, next } = await run({
      headers: BEARER(token(ORG_LESS_SUPER)) as any,
      originalUrl: '/api/compliance/consent',
    });
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('allows an organization-less SUPER_ADMIN on the platform console', async () => {
    for (const path of ['/api/platform/overview', '/api/v1/platform/organizations']) {
      const { res, next } = await run({ headers: BEARER(token(ORG_LESS_SUPER)) as any, originalUrl: path });
      expect(next, path).toHaveBeenCalledTimes(1);
      expect(res.statusCode, path).toBe(0);
    }
  });

  it('allows an organization-less SUPER_ADMIN on the auth surface', async () => {
    for (const path of ['/api/auth/me', '/api/auth/logout']) {
      const { next } = await run({ headers: BEARER(token(ORG_LESS_SUPER)) as any, originalUrl: path });
      expect(next, path).toHaveBeenCalledTimes(1);
    }
  });

  it('does NOT change behaviour for a normal tenant user (has org)', async () => {
    const { next } = await run({
      headers: BEARER(token({ ...ORG_LESS_SUPER, role: 'OWNER', organizationId: 'org_1' })) as any,
      originalUrl: '/api/notifications',
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does NOT change behaviour for a dual-role operator who also has an org', async () => {
    const { next } = await run({
      headers: BEARER(token({ ...ORG_LESS_SUPER, organizationId: 'org_1' })) as any,
      originalUrl: '/api/retail/dashboard',
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('still 401s with no bearer token at all', async () => {
    const { res, next } = await run({ headers: {} as any, originalUrl: '/api/notifications' });
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('authMiddleware account status', () => {
  const staff = { id: 'u2', email: 'manager@tenant.test', role: 'MANAGER', organizationId: 'org_1' };

  it('checks the current account on each request, including cookie sessions', async () => {
    const session = token(staff);
    const active = await run({ headers: BEARER(session), originalUrl: '/api/products' });
    expect(active.next).toHaveBeenCalledWith();

    findUser.mockResolvedValue({ isActive: false } as Awaited<ReturnType<typeof findUser>>);
    for (const req of [
      { headers: BEARER(session) },
      { headers: {}, cookies: { [SESSION_COOKIE]: session } },
    ]) {
      const { res, next } = await run({ ...req, originalUrl: '/api/products' });
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
    }
    expect(findUser).toHaveBeenCalledTimes(3);
  });

  it('rejects a session for a deleted user', async () => {
    findUser.mockResolvedValue(null);
    const { res, next } = await run({ headers: BEARER(token(staff)), originalUrl: '/api/products' });
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('passes lookup failures to the error handler without authenticating', async () => {
    const error = new Error('database unavailable');
    findUser.mockRejectedValue(error);
    const req = { headers: BEARER(token(staff)), originalUrl: '/api/products' };
    const { next } = await run(req);
    expect(next).toHaveBeenCalledExactlyOnceWith(error);
    expect(req).not.toHaveProperty('user');
  });
});
