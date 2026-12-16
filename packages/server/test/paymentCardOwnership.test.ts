import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import paymentRoutes from '../src/routes/payments.js';
import { createCharge } from '../src/services/paymentProvider.js';

const prisma = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  registerSession: { findFirst: vi.fn() },
  order: { findFirst: vi.fn() },
  cardMethod: { findFirst: vi.fn(), findMany: vi.fn() },
  paymentMandate: { findFirst: vi.fn() },
  payment: { create: vi.fn(), findMany: vi.fn() },
}));

vi.mock('../src/db/client.js', () => ({ prisma }));
vi.mock('../src/services/paymentProvider.js', () => ({
  createCharge: vi.fn(),
  resolveConnector: () => 'stripe',
}));
vi.mock('../src/services/cardLedger.js', () => ({ recordCardCharge: vi.fn(async () => ({ gaps: [] })) }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn() }));
vi.mock('../src/services/fraud.js', () => ({ evaluateFraud: vi.fn(async () => ({ action: 'ALLOW' })) }));
vi.mock('../src/services/ipTelemetry.js', () => ({
  clientIp: vi.fn(),
  recordPaymentAttempt: vi.fn(),
  fraudVelocitySignals: vi.fn(async () => ({ distinctAccounts: 0, payments: 0 })),
}));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn() }));

const app = express();
app.use(express.json());
app.use('/api/payments', paymentRoutes);

const secret = 'payment-test-fixture';
const order = { customerId: 'customer-1', payments: [], totalAmount: 20, currency: 'USD' };
const card = {
  id: 'stored-card', customerId: 'customer-1', provider: 'stripe',
  providerToken: 'pm_fixture', providerCustomerId: 'cus_fixture', status: 'ACTIVE',
};

function processPayment(body: Record<string, unknown> = {}) {
  const token = jwt.sign(
    { id: 'employee-user', email: 'cashier@example.test', organizationId: 'org-1', employeeId: 'employee-1', role: 'CASHIER' },
    secret, { expiresIn: '5m' }
  );
  return request(app).post('/api/payments/process').set('Authorization', `Bearer ${token}`).send({
    orderId: '931e7837-0be5-469f-8ca9-6b87d33df63c', method: 'CARD', amount: 10,
    storedMethodId: card.id, ...body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('JWT_SECRET', secret);
  prisma.user.findUnique.mockResolvedValue({ isActive: true, authVersion: 0 });
  prisma.registerSession.findFirst.mockResolvedValue(null);
  prisma.order.findFirst.mockResolvedValue(order);
  prisma.cardMethod.findFirst.mockResolvedValue(card);
  prisma.cardMethod.findMany.mockResolvedValue([]);
  prisma.paymentMandate.findFirst.mockResolvedValue(null);
  prisma.payment.create.mockResolvedValue({ id: 'payment-1', amount: 10 });
  prisma.payment.findMany.mockResolvedValue([{ amount: 10 }]);
  vi.mocked(createCharge).mockResolvedValue({
    status: 'SUCCEEDED', provider: 'stripe', reference: 'pi_fixture', amount: 10, currency: 'USD', message: 'Approved',
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('saved card ownership at the payment boundary', () => {
  it.each(['CIT', 'MOTO', 'MIT', undefined])('rejects a different customer with initiation %s', async (initiation) => {
    prisma.cardMethod.findFirst.mockResolvedValue({ ...card, customerId: 'customer-2' });
    const res = await processPayment({ initiation });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CUSTOMER_MISMATCH');
    expect(createCharge).not.toHaveBeenCalled();
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it.each([['customer-1', null], [null, 'customer-1'], [null, null]])('rejects when ownership cannot be established (%s, %s)', async (orderCustomer, cardCustomer) => {
    prisma.order.findFirst.mockResolvedValue({ ...order, customerId: orderCustomer });
    prisma.cardMethod.findFirst.mockResolvedValue({ ...card, customerId: cardCustomer });
    const res = await processPayment();
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CUSTOMER_MISMATCH');
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('uses the vault token for the order customer', async () => {
    expect((await processPayment({ initiation: 'MOTO' })).status).toBe(201);
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethodId: card.providerToken, customerId: card.providerCustomerId, offSession: 'on_premise',
    }));
  });

  it('accepts a freshly collected card for a walk-in order', async () => {
    prisma.order.findFirst.mockResolvedValue({ ...order, customerId: null });
    expect((await processPayment({ storedMethodId: undefined, paymentMethodId: 'pm_fresh' })).status).toBe(201);
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'pm_fresh' }));
  });

  it('rejects a payment token that differs from the selected saved card', async () => {
    expect((await processPayment({ paymentMethodId: 'pm_other' })).status).toBe(422);
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('still requires a mandate for an MIT using the order customer’s card', async () => {
    const res = await processPayment({ initiation: 'MIT' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('NO_MANDATE');
    expect(createCharge).not.toHaveBeenCalled();
  });
});
