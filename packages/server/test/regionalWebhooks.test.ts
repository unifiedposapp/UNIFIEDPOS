import { createHmac } from 'node:crypto';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { regionalWebhookHandler } from '../src/routes/regionalPayments.js';

const { prisma, emitEvent, createAuditEvent } = vi.hoisted(() => ({
  prisma: {
    integrationConnection: { findMany: vi.fn() },
    payment: { findFirst: vi.fn(), update: vi.fn() },
    order: { findUnique: vi.fn(), update: vi.fn() },
  },
  emitEvent: vi.fn(),
  createAuditEvent: vi.fn(),
}));
vi.mock('../src/db/client.js', () => ({ prisma }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent }));

function connection(organizationId: string, testSecret: string) {
  return { organizationId, credentials: JSON.stringify({ secretKey: testSecret, webhookSecret: testSecret }) };
}

async function receive(provider: string, event: object) {
  const body = Buffer.from(JSON.stringify(event));
  const req = {
    params: { provider },
    body,
    headers: {
      'x-paystack-signature': createHmac('sha512', 'test-signing-secret').update(body).digest('hex'),
      'verif-hash': 'test-signing-secret',
    },
  } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await regionalWebhookHandler(req, res as unknown as Response);
  return res;
}

describe('regional webhook authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.integrationConnection.findMany.mockResolvedValue([
      connection('unverified-org', 'different-test-secret'),
      connection('merchant-org', 'test-signing-secret'),
    ]);
  });

  it.each([
    { provider: 'paystack', data: { reference: 'checkout-1', status: 'success', paid: true } },
    { provider: 'flutterwave', data: { tx_ref: 'checkout-1', status: 'successful' } },
  ])('scopes $provider reconciliation and its side effects to the verified connection', async ({ provider, data }) => {
    prisma.payment.findFirst.mockResolvedValue({ id: 'payment-1', orderId: 'order-1', status: 'AUTHORIZED' });
    prisma.order.findUnique.mockResolvedValue({ status: 'CONFIRMED', totalAmount: 10, payments: [{ status: 'COMPLETED', amount: 10 }] });

    const res = await receive(provider, { data });

    expect(res.json).toHaveBeenCalledWith({ received: true });
    expect(prisma.integrationConnection.findMany).toHaveBeenCalledWith({ where: { provider, type: 'PAYMENT' } });
    expect(prisma.payment.findFirst).toHaveBeenCalledWith({
      where: { reference: 'checkout-1', provider, order: { organizationId: 'merchant-org' } },
    });
    expect(prisma.payment.update).toHaveBeenCalledWith({ where: { id: 'payment-1' }, data: { status: 'COMPLETED' } });
    expect(prisma.order.update).toHaveBeenCalledWith({ where: { id: 'order-1' }, data: { status: 'PAID' } });
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'merchant-org', event: 'payment.completed' }));
    expect(createAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'merchant-org', resourceId: 'payment-1' }));
  });

  it.each([{ value: {} }, { value: 123 }, { value: '' }, { value: '   ' }, { value: 'x'.repeat(121) }])(
    'acknowledges invalid references without looking up a payment ($value)',
    async ({ value }) => {
      const res = await receive('flutterwave', { data: { tx_ref: value, status: 'successful' } });
      expect(res.json).toHaveBeenCalledWith({ received: true, acknowledged: true, requiresVerification: false });
      expect(prisma.payment.findFirst).not.toHaveBeenCalled();
    },
  );

  it('keeps unsigned M-Pesa callbacks advisory', async () => {
    const res = await receive('mpesa', { Body: { stkCallback: { CheckoutRequestID: 'checkout-1', ResultCode: 0 } } });

    expect(res.json).toHaveBeenCalledWith({ received: true, acknowledged: true, requiresVerification: true });
    expect(prisma.payment.findFirst).not.toHaveBeenCalled();
  });
});
