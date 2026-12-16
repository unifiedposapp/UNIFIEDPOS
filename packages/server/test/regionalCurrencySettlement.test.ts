// Currency is part of a settlement, not decoration. These cover the audit finding
// that a regional charge taken in a foreign currency could still mark an order PAID
// at face value: the request must name the order's currency, a gateway that collects
// otherwise is held for review, and reconciliation only counts same-currency money.
import { createHmac } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import regionalRoutes, { regionalWebhookHandler } from '../src/routes/regionalPayments.js';
import { createRegionalCharge, verifyRegionalTransaction } from '../src/services/regionalGateways.js';

const prisma = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  organization: { findUnique: vi.fn() },
  integrationConnection: { findFirst: vi.fn(), findMany: vi.fn() },
  order: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  payment: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
}));

vi.mock('../src/db/client.js', () => ({ prisma }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn() }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn() }));
// Real gateway metadata + webhook signature checks, stubbed network calls only.
vi.mock('../src/services/regionalGateways.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRegionalCharge: vi.fn(),
  verifyRegionalTransaction: vi.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/regional', regionalRoutes);

const secret = 'regional-currency-fixture';
// chargeSchema validates orderId as a uuid, so the fixture has to be one.
const ORDER = { id: '931e7837-0be5-469f-8ca9-6b87d33df63c', orderNumber: 'INV-1', totalAmount: 100, currency: 'USD' };

function authed() {
  const token = jwt.sign(
    { id: 'staff-user', email: 'cashier@example.test', role: 'CASHIER', organizationId: 'merchant-org', employeeId: 'employee-1' },
    secret, { expiresIn: '5m' }
  );
  return `Bearer ${token}`;
}

function charge(body: Record<string, unknown>) {
  return request(app).post('/api/regional/charge').set('Authorization', authed()).send({ provider: 'paystack', ...body });
}

async function receiveWebhook(event: object) {
  const body = Buffer.from(JSON.stringify(event));
  const req = {
    params: { provider: 'paystack' },
    body,
    headers: { 'x-paystack-signature': createHmac('sha512', 'test-signing-secret').update(body).digest('hex') },
  } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await regionalWebhookHandler(req, res as unknown as Response);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('JWT_SECRET', secret);
  prisma.user.findUnique.mockResolvedValue({ isActive: true, authVersion: 0 });
  prisma.organization.findUnique.mockResolvedValue({ currency: 'NGN' });
  prisma.integrationConnection.findFirst.mockResolvedValue(null);
  prisma.order.findFirst.mockResolvedValue(ORDER);
  prisma.order.findUnique.mockResolvedValue({ ...ORDER, status: 'CONFIRMED', payments: [] });
  prisma.order.update.mockResolvedValue(ORDER);
  prisma.payment.create.mockResolvedValue({ id: 'payment-1', orderId: 'order-1', status: 'COMPLETED', currency: 'USD', amount: 100 });
  prisma.payment.findFirst.mockResolvedValue(null);
  prisma.payment.update.mockResolvedValue({ id: 'payment-1' });
});
afterEach(() => vi.unstubAllEnvs());

describe('order-linked charges stay in the order currency', () => {
  it('refuses a caller-supplied currency that differs from the order', async () => {
    const res = await charge({ orderId: ORDER.id, currency: 'NGN', amount: 100 });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/must use the order currency \(USD\)/);
    expect(createRegionalCharge).not.toHaveBeenCalled();
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it('charges in the order currency when the caller states none', async () => {
    vi.mocked(createRegionalCharge).mockResolvedValue({
      status: 'PENDING', provider: 'paystack', reference: 'psk_1', amount: 100, currency: 'USD', simulated: false,
    });
    expect((await charge({ orderId: ORDER.id })).status).toBe(201);
    expect(createRegionalCharge).toHaveBeenCalledWith('paystack', expect.objectContaining({ amount: 100, currency: 'USD' }), expect.anything());
    expect(prisma.payment.create).toHaveBeenCalledWith({ data: expect.objectContaining({ currency: 'USD', status: 'AUTHORIZED' }) });
  });

  it('holds a payment when the gateway collects in a different currency than the order', async () => {
    vi.mocked(createRegionalCharge).mockResolvedValue({
      status: 'SUCCEEDED', provider: 'paystack', reference: 'psk_2', amount: 100, currency: 'GHS', simulated: false,
    });
    const res = await charge({ orderId: ORDER.id });
    expect(res.status).toBe(201);
    expect(res.body.warning).toMatch(/GHS/);
    expect(prisma.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: 'AUTHORIZED',
        currency: 'GHS',
        metadata: expect.objectContaining({ currencyMismatch: { charged: 'GHS', order: 'USD' } }),
      }),
    });
  });
});

describe('verification credits only what the provider says settled', () => {
  it('does not complete a payment the provider settled in a foreign currency', async () => {
    vi.mocked(verifyRegionalTransaction).mockResolvedValue({
      provider: 'paystack', reference: 'psk_3', paid: true, amount: 100, currency: 'NGN', simulated: false,
    });
    prisma.payment.findFirst.mockResolvedValue({
      id: 'payment-1', orderId: 'order-1', status: 'AUTHORIZED', amount: 100, currency: 'USD', reference: 'psk_3', metadata: {},
      order: { id: 'order-1', currency: 'USD', totalAmount: 100, status: 'CONFIRMED' },
    });

    const res = await request(app).get('/api/regional/verify/paystack/psk_3').set('Authorization', authed());

    expect(res.body.success).toBe(true);
    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment-1' },
      data: expect.objectContaining({ currency: 'NGN', metadata: expect.objectContaining({ currencyMismatch: { settled: 'NGN', order: 'USD' } }) }),
    });
    expect(prisma.payment.update.mock.calls[0][0].data.status).toBeUndefined();
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('settles for the amount the provider reports when it is lower', async () => {
    vi.mocked(verifyRegionalTransaction).mockResolvedValue({
      provider: 'paystack', reference: 'psk_4', paid: true, amount: 40, currency: 'USD', simulated: false,
    });
    prisma.payment.findFirst.mockResolvedValue({
      id: 'payment-1', orderId: 'order-1', status: 'AUTHORIZED', amount: 100, currency: 'USD', reference: 'psk_4', metadata: {},
      order: { id: 'order-1', currency: 'USD', totalAmount: 30, status: 'CONFIRMED' },
    });
    prisma.order.findUnique.mockResolvedValue({ ...ORDER, totalAmount: 30, status: 'CONFIRMED', payments: [{ status: 'COMPLETED', amount: 40, currency: 'USD' }] });

    await request(app).get('/api/regional/verify/paystack/psk_4').set('Authorization', authed());

    expect(prisma.payment.update).toHaveBeenCalledWith({
      where: { id: 'payment-1' },
      data: expect.objectContaining({ status: 'COMPLETED', amount: 40, currency: 'USD' }),
    });
    // 40 of a 30 total, both in USD: the order really is covered.
    expect(prisma.order.update).toHaveBeenCalledWith({ where: { id: 'order-1' }, data: { status: 'PAID' } });
  });
});

describe('reconciliation ignores foreign-currency money', () => {
  beforeEach(() => {
    prisma.integrationConnection.findMany.mockResolvedValue([
      { organizationId: 'merchant-org', credentials: JSON.stringify({ secretKey: 'test-signing-secret' }) },
    ]);
    prisma.payment.findFirst.mockResolvedValue({ id: 'payment-1', orderId: 'order-1', status: 'AUTHORIZED', reference: 'checkout-1' });
  });

  it('leaves the order unpaid when the settled payment is not in its currency', async () => {
    prisma.order.findUnique.mockResolvedValue({
      ...ORDER, status: 'CONFIRMED', payments: [{ status: 'COMPLETED', amount: 100, currency: 'NGN' }],
    });

    const res = await receiveWebhook({ data: { reference: 'checkout-1', status: 'success', paid: true } });

    expect(res.json).toHaveBeenCalledWith({ received: true });
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('marks the order paid when same-currency payments cover the total', async () => {
    prisma.order.findUnique.mockResolvedValue({
      ...ORDER, status: 'CONFIRMED', payments: [
        { status: 'COMPLETED', amount: 60, currency: 'USD' },
        { status: 'COMPLETED', amount: 40, currency: 'usd' },
        { status: 'COMPLETED', amount: 500, currency: 'NGN' },
      ],
    });

    await receiveWebhook({ data: { reference: 'checkout-1', status: 'success', paid: true } });

    expect(prisma.order.update).toHaveBeenCalledWith({ where: { id: 'order-1' }, data: { status: 'PAID' } });
  });
});
