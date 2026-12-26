import { beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import authRoutes from '../src/routes/auth.js';
import { prisma } from '../src/db/client.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { getJwtSecret } from '../src/services/crypto.js';
import { SESSION_COOKIE, signSessionToken } from '../src/services/session.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    employee: { findUnique: vi.fn() },
  },
}));
vi.mock('../src/services/audit.js', () => ({ createAuditEvent: vi.fn() }));

// ─── Session revocation (§37) ───────────────────────────────────────────────
// verifySessionToken refuses a stale authVersion on every protected route, but a
// refusal needs something to refuse. These are the two account-controlled moments
// that must bump it: signing out, and taking the account back by resetting the
// password. Both are asserted at the HTTP edge so a future handler that clears
// cookies "like logout always has" fails here instead of in an incident.

type MutableUser = {
  id: string; email: string; name: string; role: string; password: string;
  isActive: boolean; authVersion: number; mfaEnabled: boolean;
  lockedUntil: Date | null; failedLoginAttempts: number;
  resetToken: string | null; resetTokenExpires: Date | null;
};

let user: MutableUser;
const employee = { id: 'employee-id', organizationId: 'org-id' };

function buildApp() {
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRoutes);
  app.get('/api/protected', authMiddleware, (_req, res) => { res.sendStatus(204); });
  return request(app);
}

beforeEach(async () => {
  vi.clearAllMocks();
  user = {
    id: 'user-id',
    email: 'staff@example.test',
    name: 'Staff User',
    role: 'CASHIER',
    password: await bcrypt.hash('test-password', 4),
    isActive: true,
    authVersion: 0,
    mfaEnabled: false,
    lockedUntil: null,
    failedLoginAttempts: 0,
    resetToken: null,
    resetTokenExpires: null,
  };
  vi.mocked(prisma.user.findUnique).mockImplementation(async ({ where }: any) =>
    (where.id === user.id || where.email === user.email ? { ...user, employee } : null) as never);
  vi.mocked(prisma.user.findFirst).mockImplementation(async ({ where }: any) =>
    (where.resetToken && where.resetToken === user.resetToken ? { ...user } : null) as never);
  vi.mocked(prisma.user.update).mockImplementation(async ({ data }: any) => {
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (key === 'authVersion') user.authVersion += (value as { increment?: number }).increment ?? 0;
      else (user as unknown as Record<string, unknown>)[key] = value;
    }
    return { ...user } as never;
  });
  vi.mocked(prisma.employee.findUnique).mockResolvedValue(employee as never);
});

it('revokes every issued session when the user signs out', async () => {
  const http = buildApp();
  // Two tokens minted the same way: the one being used to sign out, and a second
  // one representing the same person's other device.
  const thisDevice = signSessionToken(user, employee.organizationId, employee.id);
  const otherDevice = signSessionToken(user, employee.organizationId, employee.id);
  const bearer = (token: string) => http.get('/api/protected').set('Authorization', 'Bearer ' + token);

  await bearer(thisDevice).expect(204);
  await bearer(otherDevice).expect(204);

  const out = await http.post('/api/auth/logout').set('Authorization', 'Bearer ' + thisDevice).expect(200);
  expect(out.body.data.loggedOut).toBe(true);
  expect(user.authVersion).toBe(1);

  await bearer(thisDevice).expect(401);
  await bearer(otherDevice).expect(401);

  // Revocation must not become a lockout: signing in again issues a current token.
  const relogin = await http.post('/api/auth/login').send({ email: user.email, password: 'test-password' }).expect(200);
  await bearer(relogin.body.data.token).expect(204);
});

it('revokes a cookie session on logout, not only a bearer one', async () => {
  const http = buildApp();
  const token = signSessionToken(user, employee.organizationId, employee.id);
  const viaCookie = () => http.get('/api/protected').set('Cookie', SESSION_COOKIE + '=' + token);

  await viaCookie().expect(204);
  await http.post('/api/auth/logout').set('Cookie', SESSION_COOKIE + '=' + token).expect(200);
  await viaCookie().expect(401);
});

it('still clears the cookies when the revocation write fails', async () => {
  const http = buildApp();
  const token = signSessionToken(user, employee.organizationId, employee.id);
  vi.mocked(prisma.user.update).mockRejectedValueOnce(new Error('database unavailable'));

  const out = await http.post('/api/auth/logout').set('Authorization', 'Bearer ' + token).expect(200);
  expect(out.body.data.loggedOut).toBe(true);
  expect(out.headers['set-cookie']?.join(' ')).toContain('pos_session=');
});

it('refuses a purpose-scoped token the power to revoke a real session', async () => {
  const http = buildApp();
  const session = signSessionToken(user, employee.organizationId, employee.id);
  // An intercepted MFA-challenge token must not be able to sign the account out
  // (or, in the other direction, be treated as a session at all).
  const scoped = jwt.sign({ id: user.id, scope: 'mfa', authVersion: user.authVersion }, getJwtSecret(), { expiresIn: '5m' } as any);

  await http.post('/api/auth/logout').set('Authorization', 'Bearer ' + scoped).expect(200);
  expect(user.authVersion).toBe(0);
  await http.get('/api/protected').set('Authorization', 'Bearer ' + session).expect(204);
});

it('anonymously calling logout cannot bump anyone’s version', async () => {
  const http = buildApp();
  const session = signSessionToken(user, employee.organizationId, employee.id);
  await http.post('/api/auth/logout').expect(200);
  expect(user.authVersion).toBe(0);
  await http.get('/api/protected').set('Authorization', 'Bearer ' + session).expect(204);
});

it('revokes existing sessions when the password is reset', async () => {
  const http = buildApp();
  const stolenSession = signSessionToken(user, employee.organizationId, employee.id);
  await http.get('/api/protected').set('Authorization', 'Bearer ' + stolenSession).expect(204);

  const rawToken = crypto.randomBytes(32).toString('hex');
  user.resetToken = crypto.createHash('sha256').update(rawToken).digest('hex');
  user.resetTokenExpires = new Date(Date.now() + 15 * 60 * 1000);

  await http.post('/api/auth/reset-password')
    .send({ token: rawToken, password: 'BrandNewPass1' })
    .expect(200);

  // The owner gets back in…
  await http.post('/api/auth/login').send({ email: user.email, password: 'BrandNewPass1' }).expect(200);
  // …and whoever held a session from before the reset does not.
  await http.get('/api/protected').set('Authorization', 'Bearer ' + stolenSession).expect(401);
});
