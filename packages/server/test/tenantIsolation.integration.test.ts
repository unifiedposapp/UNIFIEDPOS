import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { totpCode } from '../src/services/crypto';
import { app } from '../src/index';
import { prisma } from '../src/db/client';
import { emitEvent } from '../src/services/eventBus';
import { reconcileOrgAvailability } from '../src/services/inventoryAvailability';

// ─── Tenant-isolation HTTP integration suite (DB-gated) ─────────────────────
// The multi-tenant promise: two businesses on the same deployment must never
// see each other's rows — not through list endpoints, and (the classic hole)
// not through a by-id route that forgets to scope the lookup. This suite drives
// the REAL express app over HTTP (supertest, no network listener) with tokens
// from real /auth/register calls, then proves organization A cannot read every
// category of organization B's data.
//
// Skipped by default; run against a disposable database with:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... npx vitest run tenantIsolation

const RUN = process.env.RUN_DB_TESTS === '1';
const suite = RUN ? describe : describe.skip;

const rand = () => crypto.randomBytes(6).toString('hex');

suite('tenant isolation over HTTP (DB-gated integration)', () => {
  let tokenA: string;
  let tokenB: string;
  let orgA: string;
  let orgB: string;
  let locationB: string;

  // Organization B's resources, seeded directly; A must never see any of them.
  const secret: Record<string, string> = {};

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    // Two self-registered tenants (real auth path, real JWTs).
    const register = async (label: string) =>
      request(app)
        .post('/api/auth/register')
        .send({
          name: `Iso ${label}`,
          email: `iso-${label}-${rand()}@isolation.test`,
          password: 'Iso_Test_2026',
          organizationName: `Iso Corp ${label} ${rand()}`,
          country: 'United States',
          countryCode: 'US',
          currency: 'USD',
        });

    const resA = await register('A');
    const resB = await register('B');
    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    tokenA = resA.body.data.token;
    tokenB = resB.body.data.token;
    orgA = resA.body.data.organization.id;
    orgB = resB.body.data.organization.id;
    locationB = (await prisma.location.findFirst({ where: { organizationId: orgB } }))!.id;

    // Seed one resource of every category under test into B, straight through
    // Prisma — the routes under test must not be the thing that leaks them.
    const orderB = await prisma.order.create({
      data: { orderNumber: `ISO-B-${rand()}`, organizationId: orgB, locationId: locationB, status: 'COMPLETED', totalAmount: 42.42 },
    });
    secret.order = orderB.id;

    const paymentB = await prisma.payment.create({
      data: { orderId: orderB.id, method: 'CASH', amount: 42.42 },
    });
    secret.payment = paymentB.id;

    const customerB = await prisma.customer.create({
      data: { organizationId: orgB, name: 'B Secret Customer', email: `b-${rand()}@isolation.test` },
    });
    secret.customer = customerB.id;

    const fiscalB = await prisma.fiscalDocument.create({
      data: { organizationId: orgB, profileCode: 'US-DEFAULT', receiptNumber: `ISO-B-${rand()}`, total: 42.42, payloadHash: rand() },
    });
    secret.fiscal = fiscalB.id;

    const agreementB = await prisma.franchiseAgreement.create({
      data: { organizationId: orgB, entityCode: `B-ENT-${rand()}`, franchiseeName: 'B Franchisee', startDate: new Date() },
    });
    secret.franchise = agreementB.id;

    const fenceB = await prisma.meshFence.create({
      data: { organizationId: orgB, locationId: locationB, leaderDeviceId: 'iso-b-device' },
    });
    secret.fence = fenceB.id;
    secret.locationB = locationB;

    const installB = await prisma.appInstallation.create({
      data: { organizationId: orgB, appCode: 'iso-app', appName: 'Isolation App', scopes: [] },
    });
    secret.install = installB.id;

    const fieldB = await prisma.customFieldDefinition.create({
      data: { organizationId: orgB, entity: 'ORDER', fieldKey: `iso_${rand()}`, label: 'B Custom Field' },
    });
    secret.field = fieldB.id;

    const mandateB = await prisma.agentMandate.create({
      data: {
        organizationId: orgB,
        agentId: `iso-agent-${rand()}`,
        nonce: rand(),
        items: [],
        ceilingAmount: 100,
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
        signature: rand(),
      },
    });
    secret.mandate = mandateB.id;

    const batchB = await prisma.settlementBatch.create({
      data: { organizationId: orgB, railCode: 'ACH', batchDate: new Date(), grossAmount: 100 },
    });
    secret.settlement = batchB.id;

    const snapshotB = await prisma.benchmarkSnapshot.create({
      data: { organizationId: orgB, metricKey: 'avg_basket', periodStart: new Date('2026-09-01'), periodEnd: new Date('2026-09-21'), cohortSize: 9 },
    });
    secret.benchmark = snapshotB.id;
  }, 60_000);

  afterAll(async () => {
    // Tear the two tenants down the same way the operator cleanup script does:
    // discover every table keyed by organizationId/userId and clear our rows.
    try {
      const ids = [orgA, orgB].filter(Boolean);
      const userIds = (await prisma.user.findMany({ where: { email: { endsWith: '@isolation.test' } }, select: { id: true } })).map((u) => u.id);
      if (ids.length || userIds.length) {
        await prisma.$executeRawUnsafe(`SET session_replication_role = 'replica'`);
        const cols = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
          `SELECT table_name, column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name IN ('organizationId','userId')`,
        );
        for (const { table_name, column_name } of cols) {
          const idsFor = column_name === 'organizationId' ? ids : userIds;
          if (!idsFor.length) continue;
          await prisma.$executeRawUnsafe(`DELETE FROM "${table_name}" WHERE "${column_name}" IN ('${idsFor.join("','")}')`).catch(() => undefined);
        }
        if (userIds.length) await prisma.$executeRawUnsafe(`DELETE FROM users WHERE id IN ('${userIds.join("','")}')`).catch(() => undefined);
        if (ids.length) await prisma.$executeRawUnsafe(`DELETE FROM organizations WHERE id IN ('${ids.join("','")}')`).catch(() => undefined);
        await prisma.$executeRawUnsafe(`SET session_replication_role = 'origin'`).catch(() => undefined);
      }
    } catch (error) {
      console.warn('[tenantIsolation] teardown skipped:', (error as Error).message);
    }
    await prisma.$disconnect();
  });

  /** A list endpoint must answer 200 for A and never contain B's row id. */
  const listHides = async (path: string, secretId: string, label: string) => {
    const res = await request(app).get(path).set(bearer(tokenA));
    expect(res.status, label).toBe(200);
    expect(JSON.stringify(res.body), `${label}: A must not see B's row`).not.toContain(secretId);
  };

  /** A by-id route must refuse B's row to A outright (404, not a bare 200). */
  const byIdRefuses = async (path: string, label: string) => {
    const res = await request(app).get(path).set(bearer(tokenA));
    expect([404, 403], `${label}: A got ${res.status} for B's row`).toContain(res.status);
  };

  it('runs subscription billing only for the authenticated tenant and on server time', async () => {
    const day = 86_400_000;
    const now = Date.now();
    const past = new Date(now - day);
    const future = new Date(now + day);
    const seedBilling = async (organizationId: string) => {
      const plan = await prisma.subscriptionPlan.create({
        data: { organizationId, name: 'Isolation billing', amount: 10 },
      });
      const customer = await prisma.customer.create({ data: { organizationId, name: 'Billing customer' } });
      const common = { organizationId, planId: plan.id, customerId: customer.id, currentPeriodStart: past };
      const trial = await prisma.subscription.create({
        data: { ...common, status: 'TRIALING', trialEnd: past, currentPeriodEnd: future },
      });
      const renewal = await prisma.subscription.create({
        data: { ...common, currentPeriodStart: new Date(now - 2 * day), currentPeriodEnd: past },
      });
      const retries = await prisma.subscription.create({
        data: { ...common, status: 'PAST_DUE', currentPeriodEnd: future },
      });
      const makeRetry = (nextRetryAt: Date) => prisma.subscriptionInvoice.create({
        data: {
          organizationId, subscriptionId: retries.id, amount: 10,
          periodStart: past, periodEnd: future, dueDate: past,
          status: 'DUNNING', attemptCount: 1, nextRetryAt,
        },
      });
      return { trial, renewal, dueRetry: await makeRetry(past), futureRetry: await makeRetry(future) };
    };
    const a = await seedBilling(orgA);
    const b = await seedBilling(orgB);

    const res = await request(app)
      .post('/api/v1/subscriptions/generate-invoices')
      .set(bearer(tokenA))
      .send({ now: '1970-01-01T00:00:00.000Z' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ trialsActivated: 1, periodsAdvanced: 1, needsConsent: 3 });
    expect(await prisma.subscriptionInvoice.count({
      where: { organizationId: orgA, subscriptionId: { in: [a.trial.id, a.renewal.id] } },
    })).toBe(2);
    expect(await prisma.subscriptionInvoice.findUnique({ where: { id: a.dueRetry.id } }))
      .toMatchObject({ attemptCount: 2 });
    expect(await prisma.subscriptionInvoice.findUnique({ where: { id: a.futureRetry.id } }))
      .toMatchObject({ attemptCount: 1, nextRetryAt: future });

    expect(await prisma.subscription.findUnique({ where: { id: b.trial.id } })).toEqual(b.trial);
    expect(await prisma.subscription.findUnique({ where: { id: b.renewal.id } })).toEqual(b.renewal);
    expect(await prisma.subscriptionInvoice.count({ where: { organizationId: orgB } })).toBe(2);
    expect(await prisma.subscriptionInvoice.findUnique({ where: { id: b.dueRetry.id } })).toEqual(b.dueRetry);
  });

  it('keeps enabled MFA private and requires the current factor before reenrollment', async () => {
    const auth = bearer(tokenA);
    const setup = await request(app).post('/api/auth/mfa/setup').set(auth).expect(200);
    const code = () => totpCode(setup.body.data.secret);
    await request(app).post('/api/auth/mfa/enable').set(auth).send({ code: code() }).expect(200);
    await request(app).post('/api/auth/mfa/setup').set(auth).expect(409);

    const { body: { data: profile } } = await request(app).get('/api/auth/me').set(auth).expect(200);
    expect(profile.mfaEnabled).toBe(true);
    expect(profile.organization.id).toBe(orgA);
    for (const field of ['password', 'mfaSecret', 'resetToken', 'employee.registerPin']) {
      expect(profile).not.toHaveProperty(field);
    }
    await request(app).post('/api/auth/mfa/disable').set(auth).send({ code: code() }).expect(200);
  });

  it('orders: A cannot list or fetch B order', async () => {
    await listHides('/api/orders?limit=100', secret.order, 'orders list');
    await byIdRefuses(`/api/orders/${secret.order}`, 'orders by id');
  });

  it('manual adjustments only change balances and sellability within the caller’s tenant', async () => {
    const locationA = (await prisma.location.findFirstOrThrow({ where: { organizationId: orgA } })).id;
    const productA = await prisma.product.create({
      data: { organizationId: orgA, name: 'A stock', sku: rand(), price: 10, costPrice: 5, availableForSale: false },
    });
    const productB = await prisma.product.create({
      data: { organizationId: orgB, name: 'B stock', sku: rand(), price: 10, costPrice: 5, availableForSale: false },
    });
    const productIds = [productA.id, productB.id];
    const adjust = (productId: string, locationId: string, quantity = 5) =>
      request(app).post('/api/inventory-ops/adjust').set(bearer(tokenA))
        .send({ productId, locationId, quantity, type: 'ADJUSTMENT' });
    const sellable = async (productId: string) =>
      (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).availableForSale;

    try {
      const foreignBalance = await prisma.inventoryBalance.create({
        data: { productId: productB.id, locationId: locationB, quantity: 10 },
      });
      expect((await adjust(productB.id, locationB)).status).toBe(404);
      expect((await adjust(productB.id, locationA)).status).toBe(404);
      expect((await adjust(productA.id, locationB)).status).toBe(404);
      expect((await adjust(productA.id, crypto.randomUUID())).status).toBe(404);
      expect(await prisma.inventoryBalance.findMany({ where: { productId: { in: productIds } } }))
        .toEqual([foreignBalance]);
      expect(await prisma.inventoryMovement.count({ where: { balanceId: foreignBalance.id } })).toBe(0);

      await emitEvent({ organizationId: orgA, event: 'inventory.changed', data: { productId: productB.id } });
      expect(await sellable(productB.id)).toBe(false);

      // A legacy mixed-tenant balance must not keep A's product on sale.
      await prisma.inventoryBalance.create({
        data: { productId: productA.id, locationId: locationB, quantity: 20 },
      });
      expect((await adjust(productA.id, locationA)).status).toBe(200);
      expect(await sellable(productA.id)).toBe(true);
      expect((await adjust(productA.id, locationA, -5)).status).toBe(200);
      expect(await sellable(productA.id)).toBe(false);
      await reconcileOrgAvailability(orgA);
      expect(await sellable(productA.id)).toBe(false);
    } finally {
      await prisma.inventoryMovement.deleteMany({ where: { balance: { productId: { in: productIds } } } });
      await prisma.inventoryBalance.deleteMany({ where: { productId: { in: productIds } } });
      await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    }
  });

  it('payments: A cannot fetch B payment by id', async () => {
    await byIdRefuses(`/api/payments/${secret.payment}`, 'payments by id');
  });

  it('customers: A cannot list or fetch B customer', async () => {
    await listHides('/api/customers?limit=100', secret.customer, 'customers list');
    await byIdRefuses(`/api/customers/${secret.customer}`, 'customers by id');
  });

  it('fiscal documents: A cannot list or fetch B receipt', async () => {
    await listHides('/api/fiscal/documents', secret.fiscal, 'fiscal list');
    await byIdRefuses(`/api/fiscal/documents/${secret.fiscal}`, 'fiscal by id');
  });

  it('franchise: A cannot see B agreement', async () => {
    await listHides('/api/franchise/agreements', secret.franchise, 'franchise agreements');
  });

  it('mesh: A cannot read B location fence', async () => {
    await byIdRefuses(`/api/mesh/locations/${secret.locationB}`, 'mesh location');
  });

  it('sync: inventory adjustments require both targets to belong to the caller', async () => {
    const locationA = await prisma.location.findFirstOrThrow({ where: { organizationId: orgA } });
    const [productA, productB] = await prisma.$transaction([orgA, orgB].map((organizationId) =>
      prisma.product.create({
        data: { organizationId, name: 'Sync test product', sku: rand(), price: 2, costPrice: 1 },
      }),
    ));
    const balances = { productId: { in: [productA.id, productB.id] } };

    try {
      const foreignBalance = await prisma.inventoryBalance.create({
        data: { productId: productB.id, locationId: locationB, quantity: 20 },
      });
      const transactions = [
        [productB.id, locationB],
        [productA.id, locationB],
        [productB.id, locationA.id],
        [`missing-${rand()}`, locationA.id],
        [productA.id, locationA.id],
      ].map(([productId, locationId], sequenceNo) => ({
        transactionId: rand(), deviceId: 'isolation-sync', sequenceNo,
        type: 'INVENTORY_ADJUSTMENT', deviceTimestamp: new Date().toISOString(),
        payload: { productId, locationId, quantity: 2.5 },
      }));

      const sync = (batch: typeof transactions) =>
        request(app).post('/api/sync/transactions').set(bearer(tokenA)).send({ transactions: batch });
      const response = await sync(transactions);
      expect(response.status).toBe(200);
      expect(response.body.data).toEqual({
        accepted: 1, duplicates: 0, failed: 4,
        results: transactions.map(({ transactionId }, index) => index < 4
          ? { transactionId, status: 'CONFLICT', error: 'Inventory adjustment target is invalid or unavailable' }
          : { transactionId, status: 'SYNCED', result: { applied: true, newQuantity: 2.5 } }),
      });

      const retry = await sync(transactions.slice(-1));
      expect(retry.body.data).toMatchObject({ accepted: 0, duplicates: 1, failed: 0 });

      const rows = await prisma.inventoryBalance.findMany({ where: balances, include: { movements: true } });
      expect(rows).toHaveLength(2);
      expect(rows.find(({ id }) => id === foreignBalance.id)).toMatchObject({ quantity: 20, movements: [] });
      const owned = rows.find(({ productId, locationId }) => productId === productA.id && locationId === locationA.id);
      expect(owned?.quantity).toBe(2.5);
      expect(owned?.movements).toHaveLength(1);
      expect(owned?.movements[0]).toMatchObject({ quantity: 2.5, reference: transactions[4].transactionId });
    } finally {
      await prisma.inventoryMovement.deleteMany({ where: { balance: balances } });
      await prisma.inventoryBalance.deleteMany({ where: balances });
    }
  });

  it('apps: A cannot see B installation or custom field', async () => {
    await listHides('/api/apps/installs', secret.install, 'app installs');
    await listHides('/api/apps/fields', secret.field, 'custom fields');
  });

  it('agents: A cannot see B mandate', async () => {
    await listHides('/api/agents/mandates', secret.mandate, 'agent mandates');
  });

  it('rails: A cannot list or fetch B settlement batch', async () => {
    await listHides('/api/rails/settlements', secret.settlement, 'settlements list');
    await byIdRefuses(`/api/rails/settlements/${secret.settlement}`, 'settlement by id');
  });

  it('benchmark: A cannot see B snapshot', async () => {
    await listHides('/api/benchmark/snapshots', secret.benchmark, 'benchmark snapshots');
  });

  it('stock counts require ownership of the location and every product before writing', async () => {
    const locationA = await prisma.location.findFirstOrThrow({ where: { organizationId: orgA } });
    const createProduct = (organizationId: string) => prisma.product.create({
      data: { organizationId, name: 'Count fixture', sku: rand(), price: 1, costPrice: 0 },
    });
    const productA = await createProduct(orgA);
    const productB = await createProduct(orgB);
    const balance = await prisma.inventoryBalance.create({
      data: { productId: productA.id, locationId: locationA.id, quantity: 3 },
    });
    const notes = `Stock count isolation ${rand()}`;
    const ownedItem = { productId: productA.id, expected: 3, counted: 0 };
    const submit = (locationId: string, items: Array<typeof ownedItem>) =>
      request(app).post('/api/inventory-ops/counts').set(bearer(tokenA)).send({ locationId, items, notes });

    try {
      const foreignLocation = await submit(locationB, [ownedItem]);
      expect(foreignLocation.status).toBe(404);

      // A zero variance still needs authorization: it can trigger availability reconciliation.
      const mixedProducts = await submit(locationA.id, [
        ownedItem,
        { productId: productB.id, expected: 0, counted: 0 },
      ]);
      expect(mixedProducts.status).toBe(404);

      expect(await prisma.stockCount.count({ where: { organizationId: orgA, notes } })).toBe(0);
      expect(await prisma.inventoryMovement.count({ where: { balanceId: balance.id } })).toBe(0);
      expect((await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: balance.id } })).quantity).toBe(3);
      expect((await prisma.product.findUniqueOrThrow({ where: { id: productB.id } })).availableForSale)
        .toBe(productB.availableForSale);

      const ownCount = await submit(locationA.id, [ownedItem, { ...ownedItem, expected: 0 }]);
      expect(ownCount.status).toBe(201);
      expect(ownCount.body.data).toMatchObject({ organizationId: orgA, status: 'COMPLETED' });
      expect(ownCount.body.data.items).toHaveLength(2);
      expect(await prisma.inventoryMovement.findMany({ where: { balanceId: balance.id } })).toMatchObject([
        { type: 'COUNT', quantity: -3, reference: ownCount.body.data.id },
      ]);
      expect((await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: balance.id } })).quantity).toBe(0);
      expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).availableForSale).toBe(false);
    } finally {
      await prisma.stockCount.deleteMany({ where: { organizationId: orgA, notes } });
      await prisma.inventoryMovement.deleteMany({ where: { balanceId: balance.id } });
      await prisma.inventoryBalance.delete({ where: { id: balance.id } });
    }
  });

  it('positive control: B still sees its own rows with its own token', async () => {
    // Isolation must not be over-blocking: the owner reads everything fine.
    const order = await request(app).get(`/api/orders/${secret.order}`).set(bearer(tokenB));
    expect(order.status).toBe(200);
    const fiscal = await request(app).get('/api/fiscal/documents').set(bearer(tokenB));
    expect(JSON.stringify(fiscal.body)).toContain(secret.fiscal);
  });
});
