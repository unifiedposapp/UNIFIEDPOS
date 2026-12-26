import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { app } from '../src/index';
import { prisma } from '../src/db/client';
import { recordErrorEvent, resetErrorEventThrottle } from '../src/services/errorEvents';

// ─── THE OPERATOR CONSOLE, END TO END (DB-gated) ─────────────────────────────
// platform.integration.test.ts proves the privilege boundary. This proves the
// capability itself: that searching really finds anyone across tenants, that an
// operator can reset a credential without unlocking the account by hand, that a
// refund is recorded against the platform's own money, that a fault names the
// account that hit it, and that no tenant's absence can blank a feed.
//
// Every assertion here is one the audit said the console could not make.
//
// Skipped by default; run against a disposable database with:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... npx vitest run integration

const RUN = process.env.RUN_DB_TESTS === '1';
const suite = RUN ? describe : describe.skip;

const rand = () => crypto.randomBytes(6).toString('hex');
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

suite('platform console capabilities (DB-gated)', () => {
  let superToken: string;
  let superUserId: string;
  let ownerToken: string;
  let orgA: string;
  let orgAName: string;
  let orgB: string;
  let ownerBEmail: string;
  let managerId: string;
  let managerEmail: string;
  // An operator account with no tenant at all - the shape the platform's own credential
  // has, and the reason the audit trail once silently dropped everything it did.
  let rootEmail: string;
  const created = { plans: [] as string[], payments: [] as string[], users: [] as string[], orgs: [] as string[] };

  beforeAll(async () => {
    orgAName = `Aurora Grocers ${rand()}`;
    const a = await request(app).post('/api/auth/register').send({
      name: 'Aurora Owner',
      email: `console-a-${rand()}@platform.test`,
      password: 'Console_A_2026',
      organizationName: orgAName,
      country: 'United States',
      countryCode: 'US',
      currency: 'USD',
    });
    expect(a.status).toBe(201);
    ownerToken = a.body.data.token;
    orgA = a.body.data.organization.id;

    ownerBEmail = `console-b-${rand()}@platform.test`;
    const b = await request(app).post('/api/auth/register').send({
      name: 'Borealis Owner',
      email: ownerBEmail,
      password: 'Console_B_2026',
      organizationName: `Borealis Books ${rand()}`,
      country: 'Canada',
      countryCode: 'CA',
      currency: 'CAD',
    });
    expect(b.status).toBe(201);
    orgB = b.body.data.organization.id;
    created.orgs.push(orgA, orgB);

    // A staff account inside tenant A, to be searched, reset and read about.
    managerEmail = `console-mgr-${rand()}@platform.test`;
    const mgr = await request(app).post('/api/auth/users').set(bearer(ownerToken)).send({
      name: 'Margueritte Manager',
      email: managerEmail,
      password: 'Console_Mgr_2026',
      role: 'MANAGER',
    });
    expect(mgr.status).toBe(201);
    managerId = mgr.body.data.id;

    rootEmail = `console-root-${rand()}@platform.test`;
    const root = await prisma.user.create({
      data: { email: rootEmail, name: 'Console Root', password: await bcrypt.hash('Console_Root_2026', 10), role: 'SUPER_ADMIN', isActive: true },
      select: { id: true },
    });
    superUserId = root.id;
    const login = await request(app).post('/api/auth/login').send({ email: rootEmail, password: 'Console_Root_2026' });
    expect(login.status).toBe(200);
    superToken = login.body.data.token;
  }, 120_000);

  afterAll(async () => {
    try {
      if (created.payments.length) await prisma.platformPayment.deleteMany({ where: { id: { in: created.payments } } }).catch(() => undefined);
      if (created.plans.length) await prisma.platformPlan.deleteMany({ where: { id: { in: created.plans } } }).catch(() => undefined);
      if (superUserId) await prisma.user.delete({ where: { id: superUserId } }).catch(() => undefined);
      // The operator-plane rows carry no tenant, so the per-tenant cleanup below cannot
      // reach them; and they are deleted by subject rather than by organizationId is null
      // because other suites share this database concurrently.
      if (superUserId) {
        await prisma.auditEvent.deleteMany({ where: { resourceId: superUserId } }).catch(() => undefined);
      }
      // Teardown order mirrors the existing platform suite: employees, then users,
      // then the tenants, with FK triggers disabled so a partially-built fixture
      // cannot strand rows for the next run.
      await prisma.$executeRawUnsafe(`SET session_replication_role = 'replica'`).catch(() => undefined);
      for (const id of created.users) await prisma.user.delete({ where: { id } }).catch(() => undefined);
      for (const org of created.orgs) {
        const userIds = (await prisma.user.findMany({ where: { employee: { organizationId: org } }, select: { id: true } })).map((u) => u.id);
        await prisma.auditEvent.deleteMany({ where: { organizationId: org } }).catch(() => undefined);
        await prisma.employee.deleteMany({ where: { organizationId: org } }).catch(() => undefined);
        if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
        await prisma.organization.delete({ where: { id: org } }).catch(() => undefined);
      }
      await prisma.$executeRawUnsafe(`SET session_replication_role = 'origin'`).catch(() => undefined);
      await prisma.platformSetting.delete({ where: { key: 'maintenance' } }).catch(() => undefined);
    } catch (error) {
      console.warn('[platformConsole.integration] teardown skipped:', (error as Error).message);
    }
    await prisma.$disconnect();
  });

  // ── 1. One search box that finds anyone ────────────────────────────────────

  it('finds a user by email fragment across tenants and reports the true total', async () => {
    const res = await request(app).get(`/api/platform/users?q=${encodeURIComponent(managerEmail)}`).set(bearer(superToken));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ email: managerEmail, role: 'MANAGER' });
    expect(res.body.meta).toMatchObject({ total: 1, returned: 1 });
  });

  it('finds users by their own name, case-insensitively', async () => {
    const res = await request(app).get('/api/platform/users?q=margueritte').set(bearer(superToken));
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: { email: string }) => u.email)).toContain(managerEmail);
  });

  it('finds everyone in a tenant when you search the tenant name', async () => {
    const res = await request(app).get(`/api/platform/users?q=${encodeURIComponent(orgAName)}`).set(bearer(superToken));
    expect(res.status).toBe(200);
    const emails = res.body.data.map((u: { email: string }) => u.email);
    expect(emails).toContain(managerEmail);
    // The tenant's other member (its owner) must be there too — this is what
    // "search finds anyone" was scored against: a 500-row fetch could not promise it.
    expect(emails.length).toBeGreaterThanOrEqual(2);
    // And nobody from the other tenant.
    expect(emails.some((e: string) => e.startsWith('console-b-'))).toBe(false);
  });

  it('filters by role and never claims a truncated page is the whole result set', async () => {
    const res = await request(app).get('/api/platform/users?role=MANAGER&limit=1').set(bearer(superToken));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeLessThanOrEqual(1);
    expect(res.body.data.every((u: { role: string }) => u.role === 'MANAGER')).toBe(true);
    expect(typeof res.body.meta.total).toBe('number');
    expect(res.body.meta.returned).toBeLessThanOrEqual(res.body.meta.total);
  });

  it('reports signup date, last sign-in and the derived plan per account', async () => {
    const res = await request(app).get(`/api/platform/users?q=${encodeURIComponent(managerEmail)}`).set(bearer(superToken));
    const row = res.body.data[0];
    expect(new Date(row.createdAt).getTime()).toBeLessThanOrEqual(Date.now());
    // The manager has never signed in yet, which must be visible rather than blank.
    expect(row.lastLoginAt).toBeNull();
    expect(row.lastLoginIp).toBeNull();
    expect(row.organization).toMatchObject({ id: orgA, name: orgAName });
    // The plan is a flat name (or null before a tier is assigned), not a nested record:
    // the console renders it inline next to the account.
    expect(row.organization.plan === null || typeof row.organization.plan === 'string').toBe(true);
  });

  // ── 2. Last-sign-in stamping through the console ──────────────────────────

  it('shows when an account last got in, and from where', async () => {
    const login = await request(app).post('/api/auth/login').send({ email: managerEmail, password: 'Console_Mgr_2026' });
    expect(login.status).toBe(200);

    const res = await request(app).get(`/api/platform/users?q=${encodeURIComponent(managerEmail)}`).set(bearer(superToken));
    const row = res.body.data[0];
    expect(new Date(row.lastLoginAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(typeof row.lastLoginIp).toBe('string');
  });

  // ── 3. Role guards on the destructive switches ────────────────────────────

  it('refuses to deactivate a platform operator account', async () => {
    const res = await request(app).post(`/api/platform/users/${superUserId}/deactivate`).set(bearer(superToken));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ACCOUNT_PROTECTED');
    const stillActive = await prisma.user.findUnique({ where: { id: superUserId }, select: { isActive: true } });
    expect(stillActive?.isActive).toBe(true);
  });

  // ── 4. Operator password reset ────────────────────────────────────────────

  it('refuses to reset the caller\'s own password through this door', async () => {
    const res = await request(app).post(`/api/platform/users/${superUserId}/reset-password`).set(bearer(superToken)).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_RESET_NOT_ALLOWED');
  });

  it('requires an explicit confirmation before resetting another operator', async () => {
    const peerEmail = `console-peer-${rand()}@platform.test`;
    const peer = await prisma.user.create({
      data: { email: peerEmail, name: 'Peer Operator', password: await bcrypt.hash('Console_Peer_2026', 10), role: 'SUPER_ADMIN', isActive: true },
      select: { id: true },
    });
    created.users.push(peer.id);

    const refused = await request(app).post(`/api/platform/users/${peer.id}/reset-password`).set(bearer(superToken)).send({});
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('CONFIRMATION_REQUIRED');

    const allowed = await request(app).post(`/api/platform/users/${peer.id}/reset-password`)
      .set(bearer(superToken)).send({ confirm: peerEmail });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data).toMatchObject({ email: peerEmail, sessionsRevoked: true });
    expect(allowed.body.data.temporaryPassword).toHaveLength(16);
  });

  it('generates a credential that works, retires the old one and revokes live sessions', async () => {
    const loginBefore = await request(app).post('/api/auth/login').send({ email: managerEmail, password: 'Console_Mgr_2026' });
    expect(loginBefore.status).toBe(200);
    const liveToken = loginBefore.body.data.token;
    // Proof the session is real before the reset.
    await request(app).get('/api/products').set(bearer(liveToken)).expect(200);

    const res = await request(app).post(`/api/platform/users/${managerId}/reset-password`).set(bearer(superToken)).send({});
    expect(res.status).toBe(200);
    const temp = res.body.data.temporaryPassword as string;
    expect(temp).toMatch(/[a-z]/);
    expect(temp).toMatch(/[A-Z]/);
    expect(temp).toMatch(/\d/);

    // The old credential is dead and the live session with it.
    await request(app).post('/api/auth/login').send({ email: managerEmail, password: 'Console_Mgr_2026' }).expect(401);
    await request(app).get('/api/products').set(bearer(liveToken)).expect(401);

    const withTemp = await request(app).post('/api/auth/login').send({ email: managerEmail, password: temp });
    expect(withTemp.status).toBe(200);

    // And the console recorded that an operator did it.
    const history = await request(app).get('/api/platform/history?action=USER_PASSWORD_RESET_BY_OPERATOR').set(bearer(superToken));
    expect(history.status).toBe(200);
    expect(history.body.data.some((h: { resourceId: string }) => h.resourceId === managerId)).toBe(true);
  });

  it('clears a lockout and re-enables a disabled account when it resets', async () => {
    await prisma.user.update({
      where: { id: managerId },
      data: { isActive: false, lockedUntil: new Date(Date.now() + 600_000), failedLoginAttempts: 5 },
    });
    const res = await request(app).post(`/api/platform/users/${managerId}/reset-password`).set(bearer(superToken)).send({});
    expect(res.status).toBe(200);
    const after = await prisma.user.findUnique({
      where: { id: managerId },
      select: { isActive: true, lockedUntil: true, failedLoginAttempts: true },
    });
    expect(after).toMatchObject({ isActive: true, lockedUntil: null, failedLoginAttempts: 0 });
  });

  it('rejects an operator-supplied password that breaks the policy', async () => {
    const res = await request(app).post(`/api/platform/users/${managerId}/reset-password`).set(bearer(superToken)).send({ password: 'short' });
    expect(res.status).toBe(400);
  });

  // ── 5. Refunding the platform's own money ─────────────────────────────────

  it('refunds part of a tenant payment, then refuses to over-refund it', async () => {
    const paid = await request(app).post(`/api/platform/organizations/${orgA}/payments`)
      .set(bearer(superToken)).send({ amount: 120, months: 2, method: 'BANK_TRANSFER' });
    expect(paid.status).toBe(201);
    const paymentId = paid.body.data.payment.id;
    created.payments.push(paymentId);

    const noReason = await request(app).post(`/api/platform/payments/${paymentId}/refund`).set(bearer(superToken)).send({});
    expect(noReason.status).toBe(400);

    const half = await request(app).post(`/api/platform/payments/${paymentId}/refund`)
      .set(bearer(superToken)).send({ amount: 20, reason: 'Partial service credit' });
    expect(half.status).toBe(200);
    expect(half.body.data).toMatchObject({ amount: 120, refundedAmount: 20, net: 100, fullyRefunded: false });

    const tooMuch = await request(app).post(`/api/platform/payments/${paymentId}/refund`)
      .set(bearer(superToken)).send({ amount: 500, reason: 'Trying to exceed the payment' });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.code).toBe('REFUND_EXCEEDS_PAYMENT');

    const rest = await request(app).post(`/api/platform/payments/${paymentId}/refund`)
      .set(bearer(superToken)).send({ reason: 'Closed out in full' });
    expect(rest.status).toBe(200);
    expect(rest.body.data).toMatchObject({ refundedAmount: 120, net: 0, fullyRefunded: true });

    const again = await request(app).post(`/api/platform/payments/${paymentId}/refund`)
      .set(bearer(superToken)).send({ reason: 'Double refund attempt' });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('ALREADY_REFUNDED');
  });

  it('does not silently revoke coverage when a fee is refunded', async () => {
    const org = await prisma.organization.findUnique({ where: { id: orgA }, select: { currentPeriodEnd: true, status: true } });
    expect(org?.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
    expect(org?.status).toBe('ACTIVE');
  });

  it('nets refunds out of revenue instead of counting them twice', async () => {
    const revenue = await request(app).get('/api/platform/revenue?months=12').set(bearer(superToken));
    expect(revenue.status).toBe(200);
    const month = revenue.body.data.series.at(-1);
    expect(month.gross).toBeGreaterThanOrEqual(month.total);
    expect(Number((month.gross - month.refunded).toFixed(2))).toBe(month.total);

    const ledger = await request(app).get('/api/platform/payments?status=refunded').set(bearer(superToken));
    expect(ledger.status).toBe(200);
    expect(ledger.body.data.some((p: { net: number }) => p.net === 0)).toBe(true);

    const overview = await request(app).get('/api/platform/overview').set(bearer(superToken));
    expect(overview.body.data.refundedLifetime).toBeGreaterThanOrEqual(120);
  });

  // ── 6. A change feed that cannot be blanked by a missing tenant ───────────

  it('still serves the history feed when an audit row points at a purged tenant', async () => {
    // This is the exact shape of the production failure: an orphaned required
    // relation made Prisma throw and the whole feed answered 500.
    //
    // Faking one needs the foreign key out of the way, and databases disagree about how
    // that is allowed. session_replication_role is superuser-only and applies per
    // connection, so a pooled client can hand the next query a different session and
    // enforce it anyway - which is why it is tried second. Disabling this one FK trigger
    // needs only table ownership, which is what the tenant-purge scripts have always had.
    const ghost = `ghost-org-${rand()}`;
    const row = () => ({
      organizationId: ghost,
      action: 'ACCOUNT_SUSPENDED',
      resourceType: 'ORGANIZATION',
      resourceId: ghost,
      metadata: { by: 'ghost@platform.test' },
    });
    let orphan: { id: string } | null = null;
    for (const attempt of [
      async () => {
        await prisma.$executeRawUnsafe(`ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_organizationId_fkey"`);
        try {
          return await prisma.auditEvent.create({ data: row(), select: { id: true } });
        } finally {
          await prisma.$executeRawUnsafe(`ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_organizationId_fkey"`).catch(() => undefined);
        }
      },
      async () => prisma.$transaction(async (tx) => {
        // Inside one transaction, so SET LOCAL and the insert share a session.
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        return tx.auditEvent.create({ data: row(), select: { id: true } });
      }),
    ]) {
      try {
        orphan = await attempt();
        break;
      } catch { /* this database will not let us fake a vanished tenant this way */ }
    }
    if (!orphan) {
      // Loud rather than silent: the assertions below are real wherever the schema lets
      // an orphan exist, and a run that could not create one has to say so instead of
      // looking like it proved the fix.
      console.warn('[platformConsole.integration] orphan-row case NOT exercised: this database refuses both foreign-key bypass mechanisms');
      return;
    }

    try {
      const res = await request(app).get('/api/platform/history?limit=200').set(bearer(superToken));
      expect(res.status).toBe(200);
      const row = res.body.data.find((h: { id: string }) => h.id === orphan!.id);
      expect(row, 'the orphaned row should be readable, not fatal').toBeTruthy();
      expect(row.organizationName).toBeNull();
    } finally {
      await prisma.auditEvent.delete({ where: { id: orphan!.id } }).catch(() => undefined);
    }
  });

  it('audits what the operator plane does, and shows it only to the platform', async () => {
    // An account that can stop the whole platform used to leave no trace: an audit row
    // required a tenant, and an operator belongs to none, so the write was skipped. This
    // is the log of everything changed being true for the plane with the most power.
    const login = await request(app).post('/api/auth/login').send({ email: rootEmail, password: 'Console_Root_2026' });
    expect(login.status).toBe(200);

    const [row] = await prisma.auditEvent.findMany({
      where: { action: 'USER_LOGIN', resourceId: superUserId },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    expect(row, 'the sign-in must be recorded').toBeTruthy();
    expect(row.organizationId).toBeNull();
    expect((row.metadata as { by?: string; ip?: string }).by).toBe(rootEmail);

    // It reaches the console feed, which is the only place it can be read, and reads as
    // a platform action rather than a tenant with a missing name.
    const feed = await request(app).get('/api/platform/history?scope=all&limit=300').set(bearer(superToken));
    expect(feed.status).toBe(200);
    const hit = feed.body.data.find((h: { id: string }) => h.id === row.id);
    expect(hit, 'the operator sign-in must appear in the change feed').toBeTruthy();
    expect(hit.organization).toBeNull();
    expect(hit.organizationName).toBeNull();

    // No tenant may see it, through either tenant-facing door.
    const asOwner = await request(app).get('/api/audit?action=USER_LOGIN').set(bearer(ownerToken));
    expect(asOwner.status).toBe(200);
    expect(asOwner.body.data.items.some((i: { id: string }) => i.id === row.id)).toBe(false);
    const scoped = await request(app).get(`/api/platform/history?scope=all&organizationId=${orgA}&limit=300`).set(bearer(superToken));
    expect(scoped.body.data.some((h: { id: string }) => h.id === row.id)).toBe(false);
  });

  it('shows lifecycle actions by default and everything when asked', async () => {
    const lifecycle = await request(app).get('/api/platform/history?limit=200').set(bearer(superToken));
    expect(lifecycle.status).toBe(200);
    const actions: string[] = lifecycle.body.data.map((h: { action: string }) => h.action);
    expect(actions).toContain('USER_PASSWORD_RESET_BY_OPERATOR');
    expect(actions).not.toContain('USER_LOGIN');

    const everything = await request(app).get('/api/platform/history?scope=all&limit=200').set(bearer(superToken));
    expect(everything.status).toBe(200);
    const all: string[] = everything.body.data.map((h: { action: string }) => h.action);
    expect(all).toContain('USER_LOGIN');
    expect(everything.body.meta.scope).toBe('all');
  });

  it('narrows the feed to one tenant', async () => {
    // Produce a tenant-B event first, so "only B's rows" is asserted against real data
    // rather than vacuously over an empty array.
    const login = await request(app).post('/api/auth/login').send({ email: ownerBEmail, password: 'Console_B_2026' });
    expect(login.status).toBe(200);

    const res = await request(app).get(`/api/platform/history?scope=all&organizationId=${orgB}&limit=50`).set(bearer(superToken));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data.every((h: { organizationId: string }) => h.organizationId === orgB)).toBe(true);
  });

  // ── 7. Every error, and who hit it ────────────────────────────────────────

  it('stores a fault with the account that triggered it and exposes it to the console', async () => {
    resetErrorEventThrottle();
    const marker = `/api/orders/boom-${rand()}`;
    const user = await prisma.user.findUnique({
      where: { id: managerId },
      select: { id: true, email: true, role: true, employee: { select: { organizationId: true } } },
    });
    recordErrorEvent({
      method: 'POST',
      path: marker,
      statusCode: 500,
      message: 'inventory row exploded',
      stack: 'Error: inventory row exploded\n    at inventory.ts:42',
      requestId: `req-${rand()}`,
      ip: '203.0.113.77',
      userAgent: 'vitest-fault-probe',
      actor: { id: user!.id, email: user!.email, role: user!.role, organizationId: user!.employee?.organizationId ?? null },
    });
    // Fire-and-forget by design; give the write a tick to land before reading it back.
    await new Promise((resolve) => setTimeout(resolve, 250));

    const list = await request(app).get(`/api/platform/errors?path=${encodeURIComponent(marker)}`).set(bearer(superToken));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    const row = list.body.data[0];
    expect(row).toMatchObject({ method: 'POST', path: marker, statusCode: 500, userEmail: user!.email, userRole: 'MANAGER' });
    expect(row.organizationName).toBe(orgAName);
    expect(row.stack).toBeUndefined();

    const detail = await request(app).get(`/api/platform/errors/${row.id}`).set(bearer(superToken));
    expect(detail.status).toBe(200);
    expect(detail.body.data.stack).toContain('at inventory.ts:42');
    expect(detail.body.data.userAgent).toBe('vitest-fault-probe');

    const unacked = await request(app).get(`/api/platform/errors?unacked=1&path=${encodeURIComponent(marker)}`).set(bearer(superToken));
    expect(unacked.body.data).toHaveLength(1);
    expect(unacked.body.meta.droppedWrites).toBeGreaterThanOrEqual(0);

    const acked = await request(app).post(`/api/platform/errors/${row.id}/ack`).set(bearer(superToken));
    expect(acked.status).toBe(200);
    expect(acked.body.data.ackedAt).toBeTruthy();
    await request(app).get(`/api/platform/errors?unacked=1&path=${encodeURIComponent(marker)}`).set(bearer(superToken))
      .then((r) => expect(r.body.data).toHaveLength(0));

    // An unknown id must be a clean 404, not a fault in its own feed.
    const missing = await request(app).get('/api/platform/errors/does-not-exist').set(bearer(superToken));
    expect(missing.status).toBe(404);

    await prisma.errorEvent.delete({ where: { id: row.id } }).catch(() => undefined);
  });

  it('prunes stored faults to a retention window', async () => {
    const old = await prisma.errorEvent.create({
      data: {
        method: 'GET', path: `/api/old-${rand()}`, statusCode: 503, message: 'ancient fault',
        createdAt: new Date(Date.now() - 40 * 86_400_000),
      },
      select: { id: true },
    });
    const res = await request(app).post('/api/platform/errors/prune').set(bearer(superToken)).send({ days: 14 });
    expect(res.status).toBe(200);
    expect(res.body.data.removed).toBeGreaterThanOrEqual(1);
    expect(await prisma.errorEvent.findUnique({ where: { id: old.id } })).toBeNull();
  });

  // ── 8. The global off switch ──────────────────────────────────────────────

  it('refuses to stop tenant traffic without a confirmation and a message', async () => {
    const noConfirm = await request(app).post('/api/platform/maintenance').set(bearer(superToken)).send({ enabled: true, message: 'x' });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.body.code).toBe('CONFIRMATION_REQUIRED');

    const noMessage = await request(app).post('/api/platform/maintenance')
      .set(bearer(superToken)).send({ enabled: true, confirm: 'MAINTENANCE' });
    expect(noMessage.status).toBe(400);
    expect(noMessage.body.code).toBe('MESSAGE_REQUIRED');
  });

  it('records the flip with its author and caps a runaway window at 72 hours', async () => {
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const res = await request(app).post('/api/platform/maintenance')
      .set(bearer(superToken)).send({ enabled: false, confirm: 'MAINTENANCE', until, message: 'Window closed' });
    expect(res.status).toBe(200);
    // Disabling normalises the state without ever blocking traffic, which keeps this
    // suite from taking down the other suites that share the database.
    expect(res.body.data.enabled).toBe(false);
    expect(new Date(res.body.data.until).getTime()).toBeLessThanOrEqual(Date.now() + 73 * 3_600_000);

    const state = await request(app).get('/api/platform/maintenance').set(bearer(superToken));
    expect(state.status).toBe(200);
    expect(state.body.data.enabled).toBe(false);
    expect(state.body.data.log[0]).toMatchObject({ by: expect.any(String), enabled: false });
  });

  it('lists the off-switch flips in every view of the feed, including everything', async () => {
    // The switch is the most consequential action on the platform, so hiding it from the
    // widest view - which is what asking for everything means - was backwards.
    const all = await request(app).get('/api/platform/history?scope=all&limit=300').set(bearer(superToken));
    expect(all.status).toBe(200);
    const flips = all.body.data.filter((h: { action: string }) => h.action === 'PLATFORM_MAINTENANCE_UPDATED');
    expect(flips.length).toBeGreaterThanOrEqual(1);
    expect(flips[0]).toMatchObject({ resourceType: 'PLATFORM', organizationId: null, organizationName: null });
    expect(flips[0].metadata.by).toBeTruthy();

    const byAction = await request(app).get('/api/platform/history?action=PLATFORM_MAINTENANCE_UPDATED').set(bearer(superToken));
    expect(byAction.status).toBe(200);
    expect(byAction.body.data.length).toBeGreaterThanOrEqual(1);
    expect(byAction.body.data.every((h: { resourceType: string }) => h.resourceType === 'PLATFORM')).toBe(true);

    // A view narrowed to one tenant stays tenant-only: platform rows belong to no one.
    const scoped = await request(app).get(`/api/platform/history?scope=all&organizationId=${orgA}&limit=50`).set(bearer(superToken));
    expect(scoped.body.data.some((h: { action: string }) => h.action === 'PLATFORM_MAINTENANCE_UPDATED')).toBe(false);
  });

  it('publishes the switch state to anyone, without a token, on an endpoint the gate never blocks', async () => {
    // This is the reply a locked-out browser reads on the sign-in page, so it has to
    // answer without a session (a merchant mid-outage often cannot sign in at all) and
    // carry the shape packages/web/src/services/maintenanceNotice.ts parses.
    const res = await request(app).get('/api/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: expect.stringMatching(/^(ok|maintenance)$/),
      timestamp: expect.any(String),
      maintenance: { active: expect.any(Boolean) },
    });
    // Nothing is running, so the switch must read as off; if a suite left it on, this
    // is the test that says so before the watchdog starts restarting a live server.
    expect(res.body.maintenance.active).toBe(false);
    expect(res.body.maintenance.message).toBeNull();

    const versioned = await request(app).get('/api/v1/status');
    expect(versioned.status).toBe(200);
    expect(versioned.body.status).toBe(res.body.status);
  });

  // ── 9. Seeing what a tenant sees ──────────────────────────────────────────

  it('returns a read-only drill-down of one tenant, and records the inspection', async () => {
    const res = await request(app).get(`/api/platform/organizations/${orgA}/insight`).set(bearer(superToken));
    expect(res.status).toBe(200);
    const body = res.body.data;
    expect(body.readOnly).toBe(true);
    expect(body.organization).toMatchObject({ id: orgA, name: orgAName });
    expect(body.counts.users).toBeGreaterThanOrEqual(2);
    expect(body.revenue).toMatchObject({ gross: expect.any(Number), net: expect.any(Number) });
    expect(body.recentUsers.map((u: { email: string }) => u.email)).toContain(managerEmail);
    // No credential material may cross the boundary, even though the operator can see
    // everything else about the account.
    expect(JSON.stringify(body.recentUsers)).not.toContain('password');
    expect(body.recentChanges.length).toBeGreaterThanOrEqual(0);

    const inspected = await prisma.auditEvent.findFirst({
      where: { organizationId: orgA, action: 'PLATFORM_TENANT_INSPECTED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(inspected).toBeTruthy();
  });

  it('answers 404 for a tenant that is not there', async () => {
    const res = await request(app).get('/api/platform/organizations/nope-not-real/insight').set(bearer(superToken));
    expect(res.status).toBe(404);
  });

  it('keeps the new surfaces shut to a store owner', async () => {
    for (const path of ['/api/platform/errors', '/api/platform/maintenance']) {
      const denied = await request(app).get(path).set(bearer(ownerToken));
      expect(denied.status, path).toBe(403);
    }
    const deniedInsight = await request(app).get(`/api/platform/organizations/${orgA}/insight`).set(bearer(ownerToken));
    expect(deniedInsight.status).toBe(403);
    const deniedSwitch = await request(app).post('/api/platform/maintenance').set(bearer(ownerToken)).send({ enabled: true });
    expect(deniedSwitch.status).toBe(403);
  });
});
