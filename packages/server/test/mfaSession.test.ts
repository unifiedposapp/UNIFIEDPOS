import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/client.js';
import { idempotencyMiddleware } from '../src/middleware/idempotency.js';
import authRoutes from '../src/routes/auth.js';
import realtimeRoutes from '../src/routes/realtime.js';
import { getJwtSecret, totpCode, verifyTotp } from '../src/services/crypto.js';
import { SESSION_COOKIE } from '../src/services/session.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    employee: { findUnique: vi.fn() },
    idempotencyKey: { findUnique: vi.fn() },
  },
}));
vi.mock('../src/middleware/rateLimiter.js', () => ({
  authRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  loginRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const app = express();
app.use(express.json(), cookieParser(), idempotencyMiddleware());
app.use('/api/auth', authRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/realtime', realtimeRoutes);

const claims = { id: 'test-user', email: 'owner@example.test', role: 'OWNER' };
const session = () => jwt.sign(claims, getJwtSecret(), { expiresIn: '5m' });
const challenge = () => jwt.sign({ id: claims.id, scope: 'mfa' }, getJwtSecret(), { expiresIn: '5m' });
const secret = 'JBSWY3DPEHPK3PXP';
const user = { ...claims, name: 'Test Owner', isActive: true, authVersion: 0, password: 'test-hash', mfaEnabled: true, mfaSecret: secret };

// Session verification reads the account row, so every request needs one.
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(prisma.user.findUnique).mockResolvedValue(user as any);
});

describe('MFA session boundary', () => {
  it('rejects challenges in bearer, cookie and realtime session auth', async () => {
    const token = challenge();
    await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
    await request(app).get('/api/auth/me').set('Cookie', `${SESSION_COOKIE}=${token}`).expect(401);
    await request(app).get('/api/realtime/status').query({ token }).expect(401);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('requires session claims and rejects scoped tokens even when they have those claims', async () => {
    for (const payload of [{ id: claims.id }, { ...claims, scope: 'receipt-share' }]) {
      const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '5m' });
      await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
    }
  });

  it('issues a usable session only after a valid challenge and TOTP', async () => {
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null);
    const code = totpCode(secret);
    const wrongCode = ['000000', '111111', '222222', '333333']
      .find((candidate) => !verifyTotp(secret, candidate));
    await request(app).post('/api/auth/mfa/verify').send({ mfaToken: session(), code }).expect(401);
    await request(app).post('/api/auth/mfa/verify').send({ mfaToken: challenge(), code: wrongCode }).expect(401);
    const response = await request(app).post('/api/auth/mfa/verify').send({ mfaToken: challenge(), code }).expect(200);
    // The console's "last login" column must fill in for MFA accounts too, not only
    // for password-only sign-ins, because these are two separate response paths.
    const stamp = vi.mocked(prisma.user.update).mock.calls
      .map(([args]) => args.data)
      .find((data: any) => 'lastLoginAt' in data);
    expect(stamp).toMatchObject({ lastLoginIp: expect.any(String) });
    expect((stamp as any).lastLoginAt).toBeInstanceOf(Date);
    const profile = await request(app).get('/api/auth/me')
      .set('Cookie', `${SESSION_COOKIE}=${response.body.data.token}`).expect(200);
    expect(profile.body.data).toMatchObject({ id: user.id, mfaEnabled: true });
    expect(profile.body.data).not.toHaveProperty('mfaSecret');
  });
});

describe('MFA enrollment', () => {
  it('only provisions against disabled MFA and never caches the setup secret', async () => {
    vi.mocked(prisma.user.updateMany).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const bearer = `Bearer ${session()}`;
    await request(app).post('/api/auth/mfa/setup').set('Authorization', bearer).expect(409);
    const response = await request(app).post('/api/v1/auth/mfa/setup')
      .set('Authorization', bearer).set('Idempotency-Key', 'test-setup').expect('Cache-Control', 'no-store').expect(200);
    expect(prisma.idempotencyKey.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenLastCalledWith({
      where: { id: user.id, mfaEnabled: false },
      data: { mfaSecret: response.body.data.secret },
    });
  });

  it('does not enable a pending enrollment if the verified secret has changed', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...user, mfaEnabled: false } as any);
    vi.mocked(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    await request(app).post('/api/auth/mfa/enable')
      .set('Authorization', `Bearer ${session()}`).send({ code: totpCode(secret) }).expect(409);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: user.id, mfaEnabled: false, mfaSecret: secret },
      data: { mfaEnabled: true },
    });
  });
});
