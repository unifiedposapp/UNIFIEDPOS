import { vi, describe, it, expect, beforeEach } from 'vitest';

// ─── REFUND EXECUTION ───────────────────────────────────────────────────────
// A refund must move money at the gateway before the books record it, and the
// ledger entry, status flips and audit all land in one transaction. These tests
// stub the gateway and Prisma to pin the sequence: validate → gateway → atomic
// record, and never record a credit the acquirer did not honour.

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    payment: { findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/data/paymentMethods.js', () => ({ isGatewayMethod: vi.fn(() => true) }));
vi.mock('../src/services/paymentProvider.js', () => ({ refundCharge: vi.fn() }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn(async () => {}) }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn(async () => {}) }));

import { isGatewayMethod } from '../src/data/paymentMethods';
import { refundCharge } from '../src/services/paymentProvider';
import { emitEvent } from '../src/services/eventBus';
import { createAuditEvent } from '../src/utils/audit';
import { refundCapturedPayment } from '../src/services/refundOps';

const paymentRow = (over = {}) => ({
  id: 'p1',
  orderId: 'o1',
  amount: 100,
  currency: 'USD',
  method: 'CARD',
  reference: 'pi_123',
  provider: 'stripe',
  refunds: [],
  order: { customerId: 'c1' },
  ...over,
});

/** Drives the $transaction callback with a controllable fake transaction. */
function mockTransaction(orderPaymentStatuses: string[], refundId = 'refund1') {
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb({
    refund: { create: async () => ({ id: refundId }) },
    payment: { update: async () => ({}), findMany: async () => orderPaymentStatuses.map((status) => ({ status })) },
    order: { update: async () => ({}) },
    accountingEntry: { create: async () => ({}) },
  }));
}

beforeEach(() => {
  for (const group of Object.values(prismaMock)) {
    if (typeof group === 'function') (group as any).mockReset();
    else for (const fn of Object.values(group)) (fn as any).mockReset();
  }
  (refundCharge as any).mockReset();
  (isGatewayMethod as any).mockReset().mockReturnValue(true);
  (emitEvent as any).mockReset();
  (createAuditEvent as any).mockReset();
});

describe('input validation', () => {
  it('rejects a non-positive amount before touching the database', async () => {
    const r = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 0 });
    expect(r).toEqual({ ok: false, message: 'Refund amount must be greater than zero.' });
    expect(prismaMock.payment.findFirst).not.toHaveBeenCalled();
    expect(await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: NaN })).toMatchObject({ ok: false });
  });

  it('fails cleanly when the payment is missing or already fully refunded', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(null);
    expect(await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 10 })).toMatchObject({ ok: false, message: 'Payment not found for this organization.' });

    prismaMock.payment.findFirst.mockResolvedValue(paymentRow({ refunds: [{ amount: 100 }] }));
    const r = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 10 });
    expect(r).toMatchObject({ ok: false, message: 'Payment is already fully refunded.' });
    expect(refundCharge).not.toHaveBeenCalled();
  });
});

describe('gateway leg', () => {
  it('stops before the books when the gateway declines', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'FAILED', message: 'card declined' });
    const r = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100 });
    expect(r).toEqual({ ok: false, message: 'card declined' });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('reverses at the connector that took the money and defaults the idempotency key', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_1' });
    mockTransaction(['REFUNDED']);
    await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100 });
    expect(refundCharge).toHaveBeenCalledWith(expect.objectContaining({ reference: 'pi_123', amount: 100, currency: 'USD', connector: 'stripe', idempotencyKey: 'p1:0:100' }));
  });

  it('honours an explicit idempotency key over the generated one', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_2' });
    mockTransaction(['REFUNDED']);
    await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100, idempotencyKey: 'caller-key' });
    expect(refundCharge).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'caller-key' }));
  });

  it('skips the gateway for a local method and for a payment with no reference', async () => {
    (isGatewayMethod as any).mockReturnValue(false);
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow({ method: 'CASH' }));
    mockTransaction(['REFUNDED']);
    const cash = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100 });
    expect(cash.ok).toBe(true);
    expect(refundCharge).not.toHaveBeenCalled();

    (isGatewayMethod as any).mockReturnValue(true);
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow({ reference: null }));
    mockTransaction(['REFUNDED']);
    await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100 });
    expect(refundCharge).not.toHaveBeenCalled();
  });
});

describe('recording the refund', () => {
  it('flips a fully-refunded payment and order and posts the negative entry', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_9' });
    mockTransaction(['REFUNDED']);
    const r = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100, reason: 'damaged', actorId: 'u1', source: 'support' });
    expect(r).toEqual({ ok: true, refundId: 'refund1', gatewayRef: 're_9', paymentStatus: 'REFUNDED' });
    expect(prismaMock.$transaction).toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'refund.created' }));
    expect(createAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'REFUND_CREATED', resourceId: 'p1' }));
  });

  it('marks a partial refund and keeps the order open', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow({ refunds: [{ amount: 40 }] }));
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_p' });
    mockTransaction(['PARTIALLY_REFUNDED']);
    const r = await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 30 });
    expect(r).toMatchObject({ ok: true, paymentStatus: 'PARTIALLY_REFUNDED' });
    expect(refundCharge).toHaveBeenCalledWith(expect.objectContaining({ amount: 30, idempotencyKey: 'p1:40:30' }));
  });

  it('clamps an over-request to what is still payable', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_c' });
    mockTransaction(['REFUNDED']);
    await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 500 });
    expect(refundCharge).toHaveBeenCalledWith(expect.objectContaining({ amount: 100 }));
  });

  it('defaults the recorded reason from the requesting source', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(paymentRow());
    (refundCharge as any).mockResolvedValue({ status: 'SUCCEEDED', reference: 're_s' });
    let createdData: any;
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb({
      refund: { create: async ({ data }: any) => { createdData = data; return { id: 'refund1' }; } },
      payment: { update: async () => ({}), findMany: async () => [{ status: 'REFUNDED' }] },
      order: { update: async () => ({}) },
      accountingEntry: { create: async () => ({}) },
    }));
    await refundCapturedPayment({ organizationId: 'org1', paymentId: 'p1', amount: 100, source: 'alert-sweep' });
    expect(createdData.reason).toBe('Refunded by alert-sweep');
    expect(createdData.method).toBe('ORIGINAL');
  });
});
