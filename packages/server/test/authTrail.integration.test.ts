import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { app } from '../src/index';
import { prisma } from '../src/db/client';

// ─── THE SIGN-IN TRAIL (DB-gated) ────────────────────────────────────────────
// The audit asked whether the operator can see "the last time they logged in" and
// "a log of everything changed". Both answers depend on the auth path actually
// recording the fact: a stamp on the account, and an event for a sign-in, a failed
// guess and a sign-out. Without these, the console would be showing an empty column
// and calling it history.
//
// Skipped by default; run against a disposable database with:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... npx vitest run integration

const RUN = process.env.RUN_DB_TESTS === '1';
const suite = RUN ? describe : describe.skip;

const rand = () => crypto.randomBytes(6).toString('hex');
const PASSWORD = 'Trail_Pass_2026';

suite('authentication trail (DB-gated)', () => {
  let email: string;
  let userId: string;
  let orgId: string;

  beforeAll(async () => {
    email = `trail-${rand()}@auth.test`;
    const reg = await request(app).post('/api/auth/register').send({
      name: 'Trailblazer Owner',
      email,
      password: PASSWORD,
      organizationName: `Trail Co ${rand()}`,
      country: 'United States',
      countryCode: 'US',
      currency: 'USD',
    });
    expect(reg.status).toBe(201);
    orgId = reg.body.data.organization.id;
    userId = reg.body.data.user.id;
    // Sign out of the registration session so every assertion below is about a
    // deliberate sign-in rather than the token the signup handed back.
    await request(app).post('/api/auth/logout').set({ Authorization: `Bearer ${reg.body.data.token}` });
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(`SET session_replication_role = 'replica'`).catch(() => undefined);
      await prisma.auditEvent.deleteMany({ where: { organizationId: orgId } }).catch(() => undefined);
      await prisma.employee.deleteMany({ where: { organizationId: orgId } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
      await prisma.organization.delete({ where: { id: orgId } }).catch(() => undefined);
      await prisma.$executeRawUnsafe(`SET session_replication_role = 'origin'`).catch(() => undefined);
    } catch (error) {
      console.warn('[authTrail.integration] teardown skipped:', (error as Error).message);
    }
    await prisma.$disconnect();
  });

  const events = (action: string) => prisma.auditEvent.findMany({
    where: { organizationId: orgId, action },
    orderBy: { createdAt: 'desc' },
  });

  it('stamps when and from where an account signed in, and records the event', async () => {
    const before = await prisma.user.findUnique({ where: { id: userId }, select: { lastLoginAt: true } });
    expect(before?.lastLoginAt).toBeNull();

    const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);

    const after = await prisma.user.findUnique({
      where: { id: userId },
      select: { lastLoginAt: true, lastLoginIp: true, failedLoginAttempts: true },
    });
    expect(after?.lastLoginAt).toBeTruthy();
    expect(after!.lastLoginAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(after?.lastLoginIp).toBeTruthy();
    // A successful sign-in also clears any earlier strike count.
    expect(after?.failedLoginAttempts).toBe(0);

    const rows = await events('USER_LOGIN');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]).toMatchObject({ resourceType: 'USER', resourceId: userId });
    expect((rows[0].metadata as { ip?: string })?.ip).toBeTruthy();
  });

  it('records each failed guess and locks the account after five', async () => {
    for (let i = 0; i < 5; i += 1) {
      const bad = await request(app).post('/api/auth/login').send({ email, password: `Wrong_${i}_Password_2026` });
      expect(bad.status).toBe(401);
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { failedLoginAttempts: true, lockedUntil: true } });
    expect(user?.failedLoginAttempts).toBe(5);
    expect(user?.lockedUntil && user.lockedUntil.getTime()).toBeGreaterThan(Date.now());

    // The lockout holds even against the correct credential, and it is a 423 rather
    // than a misleading "invalid credentials".
    const whileLocked = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(whileLocked.status).toBe(423);

    const failures = await events('USER_LOGIN_FAILED');
    expect(failures.length).toBeGreaterThanOrEqual(5);
    const last = failures[0] as { newValue: { attempts?: number }; metadata: { locked?: boolean } };
    expect(last.metadata?.locked).toBe(true);
    expect(Number(last.newValue?.attempts)).toBeGreaterThanOrEqual(1);
  });

  it('records the sign-out alongside the sessions it revoked', async () => {
    // Release the lockout so this test is about the logout trail, not the lock.
    await prisma.user.update({ where: { id: userId }, data: { lockedUntil: null, failedLoginAttempts: 0 } });
    const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);

    const out = await request(app).post('/api/auth/logout')
      .set({ Authorization: `Bearer ${login.body.data.token}` });
    expect(out.status).toBe(200);

    const rows = await events('USER_LOGOUT');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].resourceId).toBe(userId);
  });
});
