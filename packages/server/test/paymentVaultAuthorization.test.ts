import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import payments from '../src/routes/payments.js';
import { prisma } from '../src/db/client.js';
import { createCharge, resolveConnector } from '../src/services/paymentProvider.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    order: { findFirst: vi.fn() },
    cardMethod: { findFirst: vi.fn(), findMany: vi.fn() },
    paymentMandate: { findFirst: vi.fn() },
    payment: { create: vi.fn(), findMany: vi.fn() },
  },
}));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => {
    req.user = { organizationId: 'org', employeeId: 'staff' };
    next();
  },
}));
vi.mock('../src/middleware/registerAccess.js', () => ({
  requireUnlockedRegister: (_req: any, _res: any, next: () => void) => next(),
}));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn() }));
vi.mock('../src/services/fraud.js', () => ({ evaluateFraud: async () => ({ action: 'ALLOW' }) }));
vi.mock('../src/services/ipTelemetry.js', () => ({
  recordPaymentAttempt: vi.fn(),
  clientIp: vi.fn(),
  fraudVelocitySignals: async () => ({ distinctAccounts: 0, payments: 0 }),
}));
vi.mock('../src/services/cardLedger.js', () => ({ recordCardCharge: async () => ({ gaps: [] }) }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn() }));
vi.mock('../src/services/paymentProvider.js', () => ({
  createCharge: vi.fn(),
  resolveConnector: vi.fn(),
}));

const app = express().use(express.json(), payments);
const sendPayment = (data: Record<string, unknown>) => request(app).post('/process').send({
  orderId: '474dd761-f3d7-4b46-9af2-43572b2e7572',
  method: 'CARD', amount: 20, ...data,
});
const card = {
  id: 'stored', organizationId: 'org', status: 'ACTIVE', customerId: 'customer',
  provider: 'stripe', providerToken: 'pm_stored', providerCustomerId: 'cus_stored',
};
const mandate = {
  id: 'mandate', cardMethodId: card.id, status: 'ACTIVE', type: 'UNSPECIFIED',
  amountCap: 25, mandateReference: 'md_stored',
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(prisma.order.findFirst).mockResolvedValue({
    totalAmount: 100, payments: [], currency: 'USD', customerId: 'customer',
  } as any);
  vi.mocked(prisma.cardMethod.findFirst).mockResolvedValue(card as any);
  vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([]);
  vi.mocked(prisma.paymentMandate.findFirst).mockResolvedValue(mandate as any);
  vi.mocked(prisma.payment.create).mockResolvedValue({ id: 'payment' } as any);
  vi.mocked(prisma.payment.findMany).mockResolvedValue([]);
  vi.mocked(resolveConnector).mockReturnValue('stripe');
  vi.mocked(createCharge).mockResolvedValue({ status: 'SUCCEEDED', provider: 'stripe', amount: 20, currency: 'USD' });
});

describe('payment vault authorization', () => {
  it('rejects a conflicting token before contacting the processor', async () => {
    await sendPayment({ initiation: 'MIT', storedMethodId: card.id, paymentMethodId: 'pm_other' }).expect(422);
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('sends the authorized card, customer, connector and mandate together', async () => {
    await sendPayment({ initiation: 'MIT', storedMethodId: card.id, paymentMethodId: card.providerToken, provider: 'adyen' }).expect(201);
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethodId: 'pm_stored', customerId: 'cus_stored', connector: 'stripe',
      mandateReference: 'md_stored', offSession: true,
    }));
  });

  it.each([
    [{ amountCap: 10 }, 'CAP_EXCEEDED'],
    [{ revokedAt: new Date(1000) }, 'MANDATE_REVOKED'],
    [null, 'NO_MANDATE'],
  ])('denies MIT when the selected mandate cannot authorize it (%j)', async (changes, code) => {
    vi.mocked(prisma.paymentMandate.findFirst).mockResolvedValue(changes ? { ...mandate, ...changes } as any : null);
    const result = await sendPayment({ initiation: 'MIT', storedMethodId: card.id }).expect(422);
    expect(result.body.code).toBe(code);
    expect(createCharge).not.toHaveBeenCalled();
  });

  it.each([{ status: 'DETACHED' }, { organizationId: 'other-org' }])(
    'does not treat an unavailable vault token as fresh (%j)', async (changes) => {
      vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([{ ...card, ...changes }] as any);
      await sendPayment({ paymentMethodId: card.providerToken }).expect(404);
      expect(createCharge).not.toHaveBeenCalled();
    },
  );

  it('applies customer checks to a known raw token', async () => {
    vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([{ ...card, customerId: 'different' }] as any);
    const result = await sendPayment({ paymentMethodId: card.providerToken }).expect(422);
    expect(result.body.code).toBe('CUSTOMER_MISMATCH');
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('uses the vault customer for a known raw token in customer-present checkout', async () => {
    vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([card] as any);
    await sendPayment({ paymentMethodId: card.providerToken }).expect(201);
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({
      paymentMethodId: card.providerToken, customerId: card.providerCustomerId, offSession: undefined,
    }));
  });

  it('keeps the explicit stored card requirement for MIT', async () => {
    vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([card] as any);
    await sendPayment({ initiation: 'MIT', paymentMethodId: card.providerToken }).expect(422);
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('checks bare and prefixed Adyen references against the same vault records', async () => {
    vi.mocked(resolveConnector).mockReturnValue('adyen');
    vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([
      { ...card, provider: 'adyen', providerToken: 'stored-ref', status: 'DETACHED' },
    ] as any);
    await sendPayment({ paymentMethodId: 'recurring:stored-ref' }).expect(404);
    expect(prisma.cardMethod.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { provider: 'adyen', providerToken: { in: ['stored-ref', 'recurring:stored-ref'] } },
    }));
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('requires an explicit vault record for an Adyen stored reference inside JSON', async () => {
    vi.mocked(resolveConnector).mockReturnValue('adyen');
    await sendPayment({ paymentMethodId: JSON.stringify({ storedPaymentMethodId: 'stored-ref' }) }).expect(422);
    expect(createCharge).not.toHaveBeenCalled();
  });

  it.each(['pm_fresh', undefined])('preserves fresh checkout (%s)', async (paymentMethodId) => {
    await sendPayment({ paymentMethodId }).expect(201);
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId, offSession: undefined }));
  });
});
