import { beforeEach, describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { authMiddleware, type AuthRequest } from '../src/middleware/auth';
import { prisma } from '../src/db/client';
import { SESSION_COOKIE } from '../src/services/session';
import { getJwtSecret } from '../src/services/crypto';

// ─── Cross-tenant guard for platform operators ──────────────────────────────
// A SUPER_ADMIN signs in WITHOUT an organizationId (no Employee row). The whole
// tenant-data surface assumes that claim exists, so before this guard such a
// token reached a handler and blew up as a null-FK 500. authMiddleware now
// rejects it with a clean 403 everywhere except /auth and /platform. These run
// with a mocked database so the guard sees an active account.

vi.mock('../src/db/client', () => ({ prisma: { user: { findUnique: vi.fn() } } }));

beforeEach(() => {
  vi.mocked(prisma.user.findUnique).mockReset().mockResolvedValue({ isActive: true, authVersion: 0 } as never);
});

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

const TENANT = { ...ORG_LESS_SUPER, role: 'OWNER', organizationId: 'org_1' };

describe('authMiddleware session claims', () => {
  it.each([
    { ...TENANT, scope: 'limited' },
    { ...TENANT, id: '' },
    { ...TENANT, email: undefined },
    { ...TENANT, role: undefined },
    { ...TENANT, organizationId: '  ' },
    { ...TENANT, organizationId: 42 },
  ])('rejects invalid session claims %# before dispatch', async (claims) => {
    const { res, next } = await run({ headers: BEARER(token(claims)), originalUrl: '/api/auth/me' });
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('accepts a completed tenant session from the cookie', async () => {
    const { next } = await run({ headers: {}, cookies: { [SESSION_COOKIE]: token(TENANT) }, originalUrl: '/api/media' });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each(['/api/media', '/api/v1/media/asset', '/api/fx/convert'])('requires a tenant for %s', async (originalUrl) => {
    const { res, next } = await run({ headers: BEARER(token({ ...TENANT, organizationId: undefined })), originalUrl });
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('ORG_CONTEXT_REQUIRED');
    expect(next).not.toHaveBeenCalled();
  });
});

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

describe('session claims', () => {
  const tenant = { ...ORG_LESS_SUPER, role: 'OWNER', organizationId: 'org_1' };

  it.each([
    { scope: 'mfa' }, { scope: 'receipt-share' },
    { id: ' ' }, { email: null }, { organizationId: ' ' },
    { organizationId: {} }, { employeeId: 42 },
  ])('rejects invalid claims %j even with a valid signature', async (claims) => {
    const { res, next } = await run({ headers: BEARER(token({ ...tenant, ...claims })), originalUrl: '/api/cards' });
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('denies tenant roles without an organization even under /auth', async () => {
    const { res, next } = await run({
      headers: BEARER(token({ ...ORG_LESS_SUPER, role: 'OWNER' })), originalUrl: '/api/auth/users',
    });
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('session eligibility', () => {
  const session = () => token({ ...ORG_LESS_SUPER, role: 'OWNER', organizationId: 'org_1' });

  it.each(['bearer', 'cookie'])('rejects a previously accepted %s session after deactivation', async (mode) => {
    const req = mode === 'bearer' ? { headers: BEARER(session()) } : { headers: {}, cookies: { [SESSION_COOKIE]: session() } };
    expect((await run(req)).next).toHaveBeenCalledOnce();

    vi.mocked(prisma.user.findUnique).mockResolvedValue({ isActive: false, authVersion: 0 } as never);
    const { res, next } = await run(req);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('fails closed when the current account cannot be loaded', async () => {
    const error = new Error('database unavailable');
    vi.mocked(prisma.user.findUnique).mockRejectedValue(error);
    const { next } = await run({ headers: BEARER(token(ORG_LESS_SUPER)) });
    expect(next).toHaveBeenCalledExactlyOnceWith(error);
  });
});
