import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// ─── PRE-DISPUTE ORCHESTRATION (DB + scheduler leg) ─────────────────────────
// The pure matcher lives in preDispute.ts; this module is where policy is read from
// the environment, payments are fetched, and a scheduled tick decides to move money.
// Auto-refunding runs with nobody looking, so the tests pin the two safety rails:
// it is opt-in via env, and it only ever fires on an EXACT/HIGH match the policy
// clears. The database, event bus, audit trail and refund executor are stubbed.

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    preDisputeAlert: { findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    payment: { findMany: vi.fn() },
    cardChargeDetail: { findMany: vi.fn() },
    subscription: { findFirst: vi.fn(), update: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn(async () => {}) }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn(async () => {}) }));
vi.mock('../src/services/refundOps.js', () => ({ refundCapturedPayment: vi.fn() }));

import { emitEvent } from '../src/services/eventBus';
import { refundCapturedPayment } from '../src/services/refundOps';
import {
  alertFromRow,
  alertPolicy,
  autoRefundEnabled,
  candidatePayments,
  linkAlert,
  runAlertSweep,
  subscriptionForPayment,
} from '../src/services/preDisputeOps';

const NOW = new Date('2026-03-13T12:00:00Z');
const ENV_KEYS = [
  'PREDISPUTE_AUTO_REFUND_THRESHOLD',
  'PREDISPUTE_HARD_CAP',
  'PREDISPUTE_REFUND_ON_RDR',
  'PREDISPUTE_CANCEL_ON_SUBSCRIPTION',
  'PREDISPUTE_CHARGEBACK_FEE',
  'PREDISPUTE_ALERT_FEE',
  'PREDISPUTE_AUTO_REFUND_ENABLED',
  'PREDISPUTE_RESPOND_HOURS_ETHOCA',
  'PREDISPUTE_RESPOND_HOURS_VROL',
];
const savedEnv: Record<string, string | undefined> = {};

const candidate = (over = {}) => ({
  id: 'pay1',
  amount: 120,
  currency: 'USD',
  reference: 'REF1',
  orderId: 'o1',
  status: 'CAPTURED',
  createdAt: NOW,
  order: { customerId: null, orderNumber: 'O1' },
  refunds: [],
  ...over,
});

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const group of Object.values(prismaMock)) for (const fn of Object.values(group)) (fn as any).mockReset();
  (emitEvent as any).mockReset();
  (refundCapturedPayment as any).mockReset();
  prismaMock.payment.findMany.mockResolvedValue([]);
  prismaMock.cardChargeDetail.findMany.mockResolvedValue([]);
  prismaMock.subscription.findFirst.mockResolvedValue(null);
  prismaMock.subscription.update.mockResolvedValue({});
  prismaMock.preDisputeAlert.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.preDisputeAlert.update.mockResolvedValue({});
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('alertPolicy', () => {
  it('returns the safe defaults when the environment is silent', () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const policy = alertPolicy();
    expect(policy.autoRefundThreshold).toBe(500);
    expect(policy.hardCap).toBe(5000);
    expect(policy.refundOnRdr).toBe(false);
    expect(policy.cancelOnSubscription).toBe(true);
    expect(policy.chargebackFee).toBe(15);
    expect(policy.respondHours).toBeUndefined();
  });

  it('reads the money knobs from env and ignores a negative', () => {
    process.env.PREDISPUTE_AUTO_REFUND_THRESHOLD = '250';
    process.env.PREDISPUTE_HARD_CAP = '-5';
    process.env.PREDISPUTE_CHARGEBACK_FEE = '20';
    process.env.PREDISPUTE_ALERT_FEE = '2';
    const policy = alertPolicy();
    expect(policy.autoRefundThreshold).toBe(250);
    expect(policy.hardCap).toBe(5000);
    expect(policy.chargebackFee).toBe(20);
    expect(policy.alertFee).toBe(2);
  });

  it('merges per-provider response-hour overrides onto the defaults', () => {
    process.env.PREDISPUTE_RESPOND_HOURS_ETHOCA = '12';
    process.env.PREDISPUTE_RESPOND_HOURS_VROL = 'bogus';
    const policy = alertPolicy();
    expect(policy.respondHours).toMatchObject({ ETHOCA: 12, VROL: 72 });
  });

  it('toggles RDR refunds and subscription cancellation by string', () => {
    process.env.PREDISPUTE_REFUND_ON_RDR = 'TRUE';
    process.env.PREDISPUTE_CANCEL_ON_SUBSCRIPTION = 'false';
    const policy = alertPolicy();
    expect(policy.refundOnRdr).toBe(true);
    expect(policy.cancelOnSubscription).toBe(false);
  });
});

describe('gates and re-derivation', () => {
  it('only enables scheduled auto-refunds on an explicit true', () => {
    for (const key of ENV_KEYS) delete process.env[key];
    expect(autoRefundEnabled()).toBe(false);
    process.env.PREDISPUTE_AUTO_REFUND_ENABLED = 'true';
    expect(autoRefundEnabled()).toBe(true);
    process.env.PREDISPUTE_AUTO_REFUND_ENABLED = 'yes';
    expect(autoRefundEnabled()).toBe(false);
  });

  it('rebuilds the canonical alert from the stored raw payload', () => {
    const a = alertFromRow({ provider: 'ethoca', receivedAt: NOW, rawPayload: { amount: 88, alertType: 'retrieval' } });
    expect(a).toMatchObject({ provider: 'ETHOCA', alertType: 'RETRIEVAL', amount: 88 });
  });

  it('tolerates a row stored with no payload', () => {
    const a = alertFromRow({ provider: 'unknown', receivedAt: NOW });
    expect(a.amount).toBe(0);
    expect(a.respondBy).toBeInstanceOf(Date);
  });
});

describe('candidatePayments', () => {
  it('returns nothing when no payment is in range', async () => {
    prismaMock.payment.findMany.mockResolvedValue([]);
    expect(await candidatePayments('org1', { amount: 120, receivedAt: NOW })).toEqual([]);
    expect(prismaMock.cardChargeDetail.findMany).not.toHaveBeenCalled();
  });

  it('joins the ARN from the detail row and sums prior refunds', async () => {
    prismaMock.payment.findMany.mockResolvedValue([candidate({ refunds: [{ amount: '20' }, { amount: 5 }] })]);
    prismaMock.cardChargeDetail.findMany.mockResolvedValue([{ paymentId: 'pay1', acquirerRef: '7499123456789012', cardLast4: '4242', cardBrand: 'VISA' }]);
    const [row] = await candidatePayments('org1', { amount: 120, receivedAt: NOW });
    expect(row).toMatchObject({ id: 'pay1', amount: 120, providerRef: 'REF1', acquirerRef: '7499123456789012', cardLast4: '4242', refundedAmount: 25, customerId: null });
  });
});

describe('subscriptionForPayment', () => {
  it('needs a customer before it looks', async () => {
    expect(await subscriptionForPayment(null)).toBeNull();
    expect(await subscriptionForPayment({ id: 'p', customerId: null } as never)).toBeNull();
    expect(prismaMock.subscription.findFirst).not.toHaveBeenCalled();
  });

  it('returns only the id and status of the live subscription', async () => {
    prismaMock.subscription.findFirst.mockResolvedValue({ id: 'sub1', status: 'ACTIVE', secret: 'x' });
    const sub = await subscriptionForPayment({ id: 'p', customerId: 'c1' } as never);
    expect(sub).toEqual({ id: 'sub1', status: 'ACTIVE' });
    expect(prismaMock.subscription.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: 'c1' }) }));
  });
});

describe('linkAlert', () => {
  const normalized = () => alertFromRow({ provider: 'ethoca', receivedAt: NOW, rawPayload: { amount: 120, transactionId: 'REF1' } });

  it('lets an operator link outrank the scorer', async () => {
    prismaMock.payment.findMany.mockResolvedValue([candidate()]);
    const { match, payment } = await linkAlert({ organizationId: 'org1', paymentId: 'pay1' }, normalized());
    expect(match).toMatchObject({ paymentId: 'pay1', confidence: 'HIGH', reason: 'operator link' });
    expect(payment?.id).toBe('pay1');
  });

  it('falls back to the scorer and reports its confidence', async () => {
    prismaMock.payment.findMany.mockResolvedValue([candidate()]);
    const { match, payment } = await linkAlert({ organizationId: 'org1', paymentId: null }, normalized());
    expect(match.confidence).toBe('HIGH');
    expect(payment?.id).toBe('pay1');
  });

  it('returns no payment when nothing matched', async () => {
    prismaMock.payment.findMany.mockResolvedValue([]);
    const { match, payment } = await linkAlert({ organizationId: 'org1', paymentId: null }, normalized());
    expect(match.confidence).toBe('NONE');
    expect(payment).toBeNull();
  });
});

describe('runAlertSweep', () => {
  it('expires unanswered alerts and never refunds while the gate is off', async () => {
    delete process.env.PREDISPUTE_AUTO_REFUND_ENABLED;
    prismaMock.preDisputeAlert.findMany.mockResolvedValueOnce([
      { id: 'a1', organizationId: 'org1', status: 'OPEN', action: 'NONE', respondBy: '2026-03-01T00:00:00Z' },
      { id: 'a2', organizationId: 'org1', status: 'OPEN', action: 'REFUND', respondBy: '2026-03-01T00:00:00Z' },
    ]);
    const out = await runAlertSweep({ now: NOW });
    expect(out).toMatchObject({ orgs: 1, expired: 1, refunded: 0, recordsProcessed: 1 });
    expect(out.message).toContain('auto-refund disabled');
    expect(prismaMock.preDisputeAlert.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['a1'] } }, data: { status: 'EXPIRED' } }));
    expect(refundCapturedPayment).not.toHaveBeenCalled();
  });

  it('refunds an eligible HIGH match, marks it ACTIONED and books the saving', async () => {
    prismaMock.preDisputeAlert.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'al1', organizationId: 'org1', status: 'OPEN', paymentId: 'pay1', provider: 'ethoca', alertType: 'ALERT_FRAUD', amount: 120, rawPayload: { amount: 120, transactionId: 'REF1' }, receivedAt: NOW, respondBy: '2026-03-14T00:00:00Z' }]);
    prismaMock.payment.findMany.mockResolvedValue([candidate()]);
    (refundCapturedPayment as any).mockResolvedValue({ ok: true, refundId: 'r1', gatewayRef: 'g1' });
    const out = await runAlertSweep({ now: NOW, autoRefund: true });
    expect(out).toMatchObject({ refunded: 1, saved: 15, recordsProcessed: 1 });
    expect(refundCapturedPayment).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'pay1', amount: 120, idempotencyKey: 'predispute:al1' }));
    expect(prismaMock.preDisputeAlert.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'al1' }, data: expect.objectContaining({ action: 'REFUND', status: 'ACTIONED', refundedPaymentId: 'r1', autoRefundEligible: false }) }));
  });

  it('cancels the active subscription alongside the refund', async () => {
    prismaMock.preDisputeAlert.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'al2', organizationId: 'org1', status: 'OPEN', paymentId: 'pay1', provider: 'ethoca', alertType: 'ALERT_FRAUD', rawPayload: { amount: 120, transactionId: 'REF1' }, receivedAt: NOW, respondBy: '2026-03-14T00:00:00Z' }]);
    prismaMock.payment.findMany.mockResolvedValue([candidate({ order: { customerId: 'c1' } })]);
    prismaMock.subscription.findFirst.mockResolvedValue({ id: 'sub1', status: 'ACTIVE' });
    (refundCapturedPayment as any).mockResolvedValue({ ok: true, refundId: 'r2' });
    await runAlertSweep({ now: NOW, autoRefund: true });
    expect(prismaMock.subscription.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sub1' }, data: expect.objectContaining({ status: 'CANCELLED' }) }));
    expect(prismaMock.preDisputeAlert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'CANCEL_SUBSCRIPTION' }) }));
  });

  it('routes a low-confidence match and a failed refund to review, not a refund', async () => {
    prismaMock.preDisputeAlert.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'al3', organizationId: 'org1', status: 'OPEN', paymentId: null, provider: 'ethoca', alertType: 'ALERT_FRAUD', rawPayload: { amount: 120 }, receivedAt: NOW, respondBy: '2026-03-14T00:00:00Z' }]);
    prismaMock.payment.findMany.mockResolvedValue([]);
    const low = await runAlertSweep({ now: NOW, autoRefund: true });
    expect(low).toMatchObject({ review: 1, refunded: 0 });
    expect(refundCapturedPayment).not.toHaveBeenCalled();

    (refundCapturedPayment as any).mockReset();
    prismaMock.preDisputeAlert.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'al4', organizationId: 'org1', status: 'OPEN', paymentId: 'pay1', provider: 'ethoca', alertType: 'ALERT_FRAUD', rawPayload: { amount: 120, transactionId: 'REF1' }, receivedAt: NOW, respondBy: '2026-03-14T00:00:00Z' }]);
    prismaMock.payment.findMany.mockResolvedValue([candidate()]);
    (refundCapturedPayment as any).mockResolvedValue({ ok: false, message: 'Gateway declined' });
    const failed = await runAlertSweep({ now: NOW, autoRefund: true });
    expect(failed).toMatchObject({ review: 1, refunded: 0 });
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'predispute.needs_review' }));
  });

  it('leaves a retrieval request for the operator instead of refunding', async () => {
    prismaMock.preDisputeAlert.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'al5', organizationId: 'org1', status: 'OPEN', paymentId: 'pay1', provider: 'ethoca', alertType: 'RETRIEVAL', rawPayload: { amount: 120, transactionId: 'REF1', alertType: 'retrieval' }, receivedAt: NOW, respondBy: '2026-03-14T00:00:00Z' }]);
    prismaMock.payment.findMany.mockResolvedValue([candidate()]);
    const out = await runAlertSweep({ now: NOW, autoRefund: true });
    expect(out).toMatchObject({ review: 1, refunded: 0 });
    expect(refundCapturedPayment).not.toHaveBeenCalled();
  });
});
