import { expect, it, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import authRoutes from '../src/routes/auth.js';
import platformRoutes from '../src/routes/platform.js';
import realtimeRoutes from '../src/routes/realtime.js';
import { prisma } from '../src/db/client.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { generateBase32Secret, totpCode } from '../src/services/crypto.js';
import { SESSION_COOKIE, signSessionToken } from '../src/services/session.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    employee: { findUnique: vi.fn() },
  },
}));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn() }));

it('rejects sessions and MFA challenges across deactivation and reactivation', async () => {
  const user = {
    id: 'tenant-id',
    name: 'Tenant user',
    email: 'tenant@example.test',
    role: 'CASHIER',
    password: await bcrypt.hash('test-password', 4),
    isActive: true,
    authVersion: 0,
    mfaEnabled: true,
    mfaSecret: generateBase32Secret(),
    lockedUntil: null,
    failedLoginAttempts: 0,
  };
  const operator = { id: 'operator-id', email: 'operator@example.test', role: 'SUPER_ADMIN', isActive: true, authVersion: 0 };
  const employee = { id: 'employee-id', organizationId: 'org-id' };
  vi.mocked(prisma.user.findUnique).mockImplementation(async ({ where }: any) => {
    if (where.id === operator.id) return operator as never;
    return { ...user, employee } as never;
  });
  vi.mocked(prisma.user.update).mockImplementation(async ({ data }: any) => {
    // A Prisma partial update touches only the fields present. Assigning every known
    // column unconditionally would silently blank the ones the caller never sent -
    // which is exactly what a last-login stamp (or any future narrow update) exposes.
    if ('isActive' in data) user.isActive = data.isActive;
    if ('authVersion' in data) user.authVersion += data.authVersion?.increment ?? 0;
    if ('failedLoginAttempts' in data) user.failedLoginAttempts = data.failedLoginAttempts;
    if ('lockedUntil' in data) user.lockedUntil = data.lockedUntil;
    if ('lastLoginAt' in data) user.lastLoginAt = data.lastLoginAt;
    if ('lastLoginIp' in data) user.lastLoginIp = data.lastLoginIp;
    return { ...user } as never;
  });
  vi.mocked(prisma.employee.findUnique).mockResolvedValue(employee as never);

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRoutes);
  app.use('/api/platform', platformRoutes);
  app.use('/api/realtime', realtimeRoutes);
  app.get('/api/protected', authMiddleware, (_req, res) => { res.sendStatus(204); });
  const http = request(app);
  const login = () => http.post('/api/auth/login').send({ email: user.email, password: 'test-password' });
  const verify = (mfaToken: string) => http.post('/api/auth/mfa/verify')
    .send({ mfaToken, code: totpCode(user.mfaSecret) });
  const bearer = (token: string) => http.get('/api/protected').set('Authorization', 'Bearer ' + token);
  const cookie = (token: string) => http.get('/api/protected').set('Cookie', SESSION_COOKIE + '=' + token);
  const toggle = (action: string) => http.post('/api/platform/users/' + user.id + '/' + action)
    .set('Authorization', 'Bearer ' + signSessionToken(operator));

  const initialChallenge = (await login().expect(200)).body.data.mfaToken;
  const initialSession = (await verify(initialChallenge).expect(200)).body.data.token;
  const pendingChallenge = (await login().expect(200)).body.data.mfaToken;
  await bearer(initialSession).expect(204);
  await cookie(initialSession).expect(204);
  await bearer(pendingChallenge).expect(401);

  await toggle('deactivate').expect(200);
  const rejected = await verify(pendingChallenge).expect(401);
  expect(rejected.headers['set-cookie']).toBeUndefined();
  expect(rejected.body.data).toBeUndefined();
  await bearer(initialSession).expect(401);
  await cookie(initialSession).expect(401);
  await http.get('/api/realtime/status').query({ token: initialSession }).expect(401);

  await toggle('reactivate').expect(200);
  await verify(pendingChallenge).expect(401);
  await bearer(initialSession).expect(401);
  const newChallenge = (await login().expect(200)).body.data.mfaToken;
  const newSession = (await verify(newChallenge).expect(200)).body.data.token;
  await bearer(newSession).expect(204);
  await http.get('/api/realtime/status').query({ token: newSession }).expect(200);
});
