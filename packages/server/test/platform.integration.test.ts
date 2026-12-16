import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../src/index';
import { prisma } from '../src/db/client';
import { getJwtSecret } from '../src/services/crypto';
import { SESSION_COOKIE } from '../src/services/session';

// ─── Platform console authorization (DB-gated) ──────────────────────────────
// The whole /api/platform surface is cross-tenant, so it MUST be unreachable to
// everyone but a SUPER_ADMIN: anonymous → 401, a normal store OWNER → 403,
// SUPER_ADMIN → 200. This proves the privilege boundary, not the data logic.
//
// Skipped by default; run against a disposable database with:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... npx vitest run platform

const RUN = process.env.RUN_DB_TESTS === '1';
const suite = RUN ? describe : describe.skip;

const rand = () => crypto.randomBytes(6).toString('hex');

const PROTECTED_GETS = [
  '/api/platform/overview',
  '/api/platform/organizations',
  '/api/platform/users',
  '/api/platform/plans',
  '/api/platform/payments',
  '/api/platform/revenue',
  '/api/platform/history',
];

suite('platform console authorization (DB-gated)', () => {
  let ownerToken: string;
  let superToken: string;
  let superUserId: string;
  let tenantOrg: string;

  beforeAll(async () => {
    // A real store OWNER (self-service registration path).
    const reg = await request(app).post('/api/auth/register').send({
      name: 'Plat Guard',
      email: `plat-guard-${rand()}@platform.test`,
      password: 'Plat_Guard_2026',
      organizationName: `Plat Guard Corp ${rand()}`,
      country: 'United States',
      countryCode: 'US',
      currency: 'USD',
    });
    expect(reg.status).toBe(201);
    ownerToken = reg.body.data.token;
    tenantOrg = reg.body.data.organization.id;

    // A platform operator created directly (SUPER_ADMIN is never self-service).
    const email = `plat-root-${rand()}@platform.test`;
    const created = await prisma.user.create({
      data: { email, name: 'Platform Root', password: await bcrypt.hash('Plat_Root_2026', 10), role: 'SUPER_ADMIN', isActive: true },
      select: { id: true },
    });
    superUserId = created.id;
    const login = await request(app).post('/api/auth/login').send({ email, password: 'Plat_Root_2026' });
    expect(login.status).toBe(200);
    superToken = login.body.data.token;
  }, 60_000);

  afterAll(async () => {
    try {
      if (superUserId) await prisma.user.delete({ where: { id: superUserId } }).catch(() => undefined);
      if (tenantOrg) {
        const userIds = (await prisma.user.findMany({ where: { employee: { organizationId: tenantOrg } }, select: { id: true } })).map((u) => u.id);
        await prisma.auditEvent.deleteMany({ where: { organizationId: tenantOrg } });
        await prisma.$executeRawUnsafe(`SET session_replication_role = 'replica'`).catch(() => undefined);
        await prisma.employee.deleteMany({ where: { organizationId: tenantOrg } }).catch(() => undefined);
        if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
        await prisma.organization.delete({ where: { id: tenantOrg } }).catch(() => undefined);
        await prisma.$executeRawUnsafe(`SET session_replication_role = 'origin'`).catch(() => undefined);
      }
    } catch (error) {
      console.warn('[platform.integration] teardown skipped:', (error as Error).message);
    }
    await prisma.$disconnect();
  });

  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  it('rejects anonymous callers with 401', async () => {
    for (const path of PROTECTED_GETS) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(401);
    }
  });

  it('refuses a store OWNER 403 on every cross-tenant endpoint', async () => {
    for (const path of PROTECTED_GETS) {
      const res = await request(app).get(path).set(bearer(ownerToken));
      expect(res.status, path).toBe(403);
    }
    // And a write path too.
    const write = await request(app).post('/api/platform/organizations/x/suspend').set(bearer(ownerToken));
    expect(write.status).toBe(403);
  });

  it('grants a SUPER_ADMIN 200 on every endpoint', async () => {
    for (const path of PROTECTED_GETS) {
      const res = await request(app).get(path).set(bearer(superToken));
      expect(res.status, path).toBe(200);
      expect(res.body.success, path).toBe(true);
    }
  });

  it.each(['platform', 'SCIM delete', 'SCIM patch', 'SCIM put', 'SCIM create inactive'])(
    'revokes payment access across reactivation after %s deactivation',
    async (source) => {
      const email = `revocation-${rand()}@platform.test`;
      const password = 'Plat_Staff_2026';
      const created = await request(app).post('/api/auth/users')
        .set(bearer(ownerToken)).send({ email, password, name: 'Staff', role: 'CASHIER' });
      expect(created.status).toBe(201);
      const id = created.body.data.id;
      const scim = `/api/sso/scim/Users/${id}`;
      const login = () => request(app).post('/api/auth/login').send({ email, password });
      const list = (token: string) => request(app).get('/api/payments').set(bearer(token));

      const signedIn = await login();
      expect(signedIn.status).toBe(200);
      const token = signedIn.body.data.token;
      // A session already in circulation before the migration has no version.
      const employee = await prisma.employee.findUniqueOrThrow({ where: { userId: id } });
      const legacy = jwt.sign({ id, email, role: 'CASHIER', organizationId: tenantOrg, employeeId: employee.id },
        getJwtSecret(), { expiresIn: '5m' });
      expect((await list(token)).status).toBe(200);
      expect((await list(legacy)).status).toBe(200);

      const key = rand();
      const replay = () => request(app).post('/api/payments/refund').set(bearer(token)).set('Idempotency-Key', key);
      await prisma.idempotencyKey.create({
        data: {
          scope: `${tenantOrg}:${id}`, idempotencyKey: key, method: 'POST', path: '/api/payments/refund',
          status: 'COMPLETED', responseStatus: 201, responseBody: '{"success":true}',
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      try {
        expect((await replay()).status).toBe(201);
        if (source === 'platform') {
          expect((await request(app).post(`/api/platform/users/${id}/deactivate`).set(bearer(superToken))).status).toBe(200);
        } else if (source === 'SCIM delete') {
          expect((await request(app).delete(scim).set(bearer(ownerToken))).status).toBe(204);
        } else if (source === 'SCIM create inactive') {
          expect((await request(app).post('/api/sso/scim/Users').set(bearer(ownerToken)).send({ userName: email, active: false })).status).toBe(201);
        } else {
          const update = source === 'SCIM put' ? request(app).put(scim) : request(app).patch(scim);
          expect((await update.set(bearer(ownerToken)).send({ active: false })).status).toBe(200);
        }

        expect((await list(token)).status).toBe(401);
        expect((await request(app).get('/api/realtime/status').query({ token })).status).toBe(401);
        expect((await request(app).get('/api/payments').set('Cookie', `${SESSION_COOKIE}=${token}`)).status).toBe(401);
        for (const path of ['/api/payments/process', '/api/payments/refund']) {
          expect((await request(app).post(path).set(bearer(token)).send({})).status).toBe(401);
        }
        expect((await replay()).status).toBe(401);

        expect((await request(app).patch(scim).set(bearer(ownerToken)).send({ active: true })).status).toBe(200);
        expect((await list(token)).status).toBe(401);
        expect((await list(legacy)).status).toBe(401);
        expect((await replay()).status).toBe(401);
        const fresh = await login();
        expect(fresh.status).toBe(200);
        expect((await list(fresh.body.data.token)).status).toBe(200);
      } finally {
        await prisma.idempotencyKey.deleteMany({ where: { idempotencyKey: key, scope: `${tenantOrg}:${id}` } });
      }
    },
  );
});
