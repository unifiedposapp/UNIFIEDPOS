import { describe, it, expect } from 'vitest';
import {
  ACTION_LABELS,
  ALERT_PROVIDERS,
  ALERT_TYPE_LABELS,
  ALERT_TYPES,
  DEFAULT_ALERT_POLICY,
  alertDeadline,
  alertEffectiveness,
  autoRefundDecision,
  dedupeAlerts,
  matchPayment,
  normalizeAlert,
  sweepExpired,
  type AlertPaymentLike,
  type NormalizedAlert,
} from '../src/services/preDispute';

// ─── PRE-DISPUTE ALERTS ─────────────────────────────────────────────────────
// An alert arrives before the chargeback and is far cheaper to close: a refunded
// alert does not count toward VAMP/ECM, but a wrong auto-refund (matched to the
// same card twice, or scaled from minor units) is its own dispute. Everything here
// is pinned to Friday 13 March 2026 so the response-window maths is exact.

const NOW = new Date('2026-03-13T12:00:00Z');
const RECEIVED = new Date('2026-03-13T12:00:00Z');

const alert = (over: Partial<NormalizedAlert> = {}): NormalizedAlert => ({
  provider: 'ETHOCA',
  network: 'MASTERCARD',
  networkRef: 'E-1',
  providerRef: null,
  alertType: 'ALERT_FRAUD',
  amount: 120,
  currency: 'USD',
  arn: null,
  last4: '4242',
  cardToken: null,
  bin: null,
  merchantId: null,
  reasonCode: null,
  receivedAt: RECEIVED,
  respondBy: new Date('2026-03-14T12:00:00Z'),
  raw: {},
  ...over,
});
const payment = (over: Partial<AlertPaymentLike> = {}): AlertPaymentLike => ({
  id: 'pay-1',
  amount: 120,
  currency: 'USD',
  cardLast4: '4242',
  status: 'CAPTURED',
  capturedAt: '2026-03-01T00:00:00Z',
  ...over,
});

describe('provider + type normalisation', () => {
  it('keeps the full provider/type vocabulary the labels cover', () => {
    expect(ALERT_PROVIDERS).toHaveLength(6);
    expect(ALERT_TYPES).toHaveLength(8);
    expect(ALERT_TYPES.every((t) => ALERT_TYPE_LABELS[t])).toBe(true);
    expect(Object.keys(ACTION_LABELS).sort()).toEqual([...['ACCEPT', 'CANCEL_SUBSCRIPTION', 'NONE', 'NO_ACTION', 'REFUND', 'REPRESENT', 'SEND_EVIDENCE']].sort());
    expect(DEFAULT_ALERT_POLICY.autoRefundThreshold).toBeLessThan(DEFAULT_ALERT_POLICY.hardCap);
  });

  it('reads a nested Ethoca payload into one canonical shape', () => {
    const body = { data: { attributes: { transactionAmount: '89.50', acquirerReferenceNumber: '7499123456789012', cardLast4: '1234564242', notificationDate: '2026-03-13T12:00:00Z', currencyCode: 'USD', bin: '411111222' } } };
    const a = normalizeAlert({ provider: 'ethoca', body, receivedAt: NOW });
    expect(a).toMatchObject({
      provider: 'ETHOCA',
      network: 'MASTERCARD',
      alertType: 'ALERT_FRAUD',
      amount: 89.5,
      currency: 'USD',
      arn: '7499123456789012',
      last4: '4242',
      bin: '41111122',
    });
    expect(a.respondBy).toEqual(new Date('2026-03-14T12:00:00Z'));
    expect(a.raw).toBe(body);
  });

  it('maps a Verifi RDR feed to its resolved type and network', () => {
    const a = normalizeAlert({ provider: 'verifi-rdr', body: { amount: 40, reason: '10.4 fraud', notificationDate: '2026-03-13T12:00:00Z' }, receivedAt: NOW });
    expect(a.provider).toBe('VERIFI_RDR');
    expect(a.alertType).toBe('RDR_FRAUD');
    expect(a.network).toBe('MASTERCARD');
  });

  it('classifies a Visa VROL compliance item and defaults its network', () => {
    const a = normalizeAlert({ provider: 'visa-vrol', body: { amount: 220, respondBy: '2026-03-16T12:00:00Z' }, receivedAt: NOW });
    expect(a.provider).toBe('VROL');
    expect(a.network).toBe('VISA');
    expect(a.alertType).toBe('COMPLIANCE_REQUEST');
    expect(a.respondBy).toEqual(new Date('2026-03-16T12:00:00Z'));
  });

  it('scales a minor-only amount back to dollars, not the raw cents', () => {
    expect(normalizeAlert({ provider: 'unknown', body: { amountMinor: 1299 }, receivedAt: NOW }).amount).toBe(12.99);
    expect(normalizeAlert({ provider: 'unknown', body: { amount: 1299, amountInMinorUnits: true }, receivedAt: NOW }).amount).toBe(12.99);
    expect(normalizeAlert({ provider: 'unknown', body: { amount: 1299 }, receivedAt: NOW }).amount).toBe(1299);
  });

  it('falls back to USD and nulls malformed identifiers', () => {
    const a = normalizeAlert({ provider: 'ethoca', body: { amount: 10, currency: 'DOLLARS', acquirerReferenceNumber: '12345678901', cardLast4: '12' }, receivedAt: NOW });
    expect(a.currency).toBe('USD');
    expect(a.arn).toBeNull();
    expect(a.last4).toBeNull();
  });
});

describe('alertDeadline', () => {
  it('applies the per-provider SLA window', () => {
    expect(alertDeadline('ETHOCA', RECEIVED)).toEqual(new Date('2026-03-14T12:00:00Z'));
    expect(alertDeadline('VROL', RECEIVED)).toEqual(new Date('2026-03-16T12:00:00Z'));
    expect(alertDeadline('UNKNOWN', RECEIVED)).toEqual(new Date('2026-03-15T12:00:00Z'));
  });

  it('has no deadline without a received time', () => {
    expect(alertDeadline('ETHOCA', null)).toBeNull();
  });

  it('honours an override and falls back for an unmapped provider', () => {
    expect(alertDeadline('ETHOCA', RECEIVED, { ETHOCA: 12 })).toEqual(new Date('2026-03-14T00:00:00Z'));
    expect(alertDeadline('ACQUIRER_RDR', RECEIVED, { ETHOCA: 12 })).toEqual(new Date('2026-03-15T12:00:00Z'));
  });
});

describe('matchPayment', () => {
  it('treats an ARN as definitive and refuses to let a heuristic outrank it', () => {
    const a = alert({ arn: '7499123456789012', providerRef: 'TX999' });
    const result = matchPayment(a, [
      payment({ id: 'p-arn', acquirerRef: '7499123456789012', providerRef: null, capturedAt: null, cardLast4: null, amount: null }),
      payment({ id: 'p-strong', providerRef: 'TX999', amount: 120, capturedAt: '2026-03-01T00:00:00Z' }),
    ]);
    expect(result).toMatchObject({ paymentId: 'p-arn', confidence: 'EXACT', score: 100 });
  });

  it('scores a reference+last4+amount+window cluster as HIGH without an ARN', () => {
    const a = alert({ arn: null, providerRef: 'TX1' });
    const result = matchPayment(a, [payment({ id: 'a', providerRef: 'TX1' })]);
    expect(result).toMatchObject({ paymentId: 'a', confidence: 'HIGH', score: 155 });
  });

  it('calls a partial signal cluster MEDIUM', () => {
    const a = alert({ arn: null, providerRef: null });
    const result = matchPayment(a, [payment({ id: 'b', providerRef: null, capturedAt: null })]);
    expect(result).toMatchObject({ confidence: 'MEDIUM', score: 55 });
  });

  it('refuses to guess between two alike candidates', () => {
    const a = alert({ arn: null, providerRef: null });
    const result = matchPayment(a, [payment({ id: 'c', providerRef: null, capturedAt: null }), payment({ id: 'd', providerRef: null, cardLast4: '4242', amount: 120, capturedAt: null })]);
    expect(result).toMatchObject({ paymentId: null, confidence: 'LOW' });
    expect(result.reason).toContain('refusing to guess');
  });

  it('reports NONE when nothing carries a usable signal', () => {
    const a = alert({ arn: null, providerRef: null, last4: null, amount: 0 });
    expect(matchPayment(a, [payment({ id: 'e', providerRef: null, cardLast4: null, amount: 999, capturedAt: null })]).confidence).toBe('NONE');
    expect(matchPayment(a, []).confidence).toBe('NONE');
  });

  it('penalises a currency mismatch and an out-of-window payment', () => {
    const a = alert({ arn: null, providerRef: null });
    expect(matchPayment(a, [payment({ providerRef: null, currency: 'EUR' })]).score).toBe(60);
    expect(matchPayment(a, [payment({ providerRef: null, capturedAt: '2020-01-01T00:00:00Z' })]).score).toBe(30);
  });

  it('respects a wider amount tolerance when asked', () => {
    const a = alert({ arn: null, providerRef: null, last4: null, amount: 120 });
    const tight = matchPayment(a, [payment({ providerRef: null, cardLast4: null, amount: 125, capturedAt: null })]);
    expect(tight.score).toBe(12);
    const loose = matchPayment(a, [payment({ providerRef: null, cardLast4: null, amount: 125, capturedAt: null })], { amountTolerancePercent: 5 });
    expect(loose.score).toBe(30);
  });
});

describe('autoRefundDecision', () => {
  it('will not refund blind when the alert is unmatched', () => {
    const v = autoRefundDecision({ alert: alert(), match: { confidence: 'NONE' } as never });
    expect(v).toMatchObject({ action: 'NONE', refund: false, requiresReview: true, savings: 0 });
  });

  it('acknowledges an already-refunded sale instead of paying twice', () => {
    const v = autoRefundDecision({ alert: alert(), payment: payment({ refundedAmount: 120 }) });
    expect(v).toMatchObject({ action: 'ACCEPT', refund: false, savings: DEFAULT_ALERT_POLICY.chargebackFee });
    expect(autoRefundDecision({ alert: alert(), payment: payment({ status: 'REFUNDED' }) }).action).toBe('ACCEPT');
  });

  it('accepts an RDR notification the network already resolved', () => {
    const v = autoRefundDecision({ alert: alert({ alertType: 'RDR_FRAUD' }), payment: payment() });
    expect(v).toMatchObject({ action: 'ACCEPT', refund: false });
    expect(autoRefundDecision({ alert: alert({ alertType: 'RDR_NON_FRAUD' }), payment: payment(), policy: { refundOnRdr: true } }).refund).toBe(true);
  });

  it('sends evidence for a retrieval rather than conceding money', () => {
    expect(autoRefundDecision({ alert: alert({ alertType: 'RETRIEVAL' }), payment: payment() })).toMatchObject({ action: 'SEND_EVIDENCE', requiresReview: true, refund: false });
  });

  it('represents above the hard cap and queues review between threshold and cap', () => {
    expect(autoRefundDecision({ alert: alert({ amount: 6000 }), payment: payment({ amount: 6000 }) })).toMatchObject({ action: 'REPRESENT', refund: false, requiresReview: true });
    const mid = autoRefundDecision({ alert: alert({ amount: 600 }), payment: payment({ amount: 600 }) });
    expect(mid).toMatchObject({ action: 'REFUND', refund: true, requiresReview: true, amount: 600 });
  });

  it('auto-refunds below the threshold and counts the avoided fee', () => {
    const v = autoRefundDecision({ alert: alert({ amount: 120 }), payment: payment({ amount: 120 }) });
    expect(v).toMatchObject({ action: 'REFUND', refund: true, amount: 120, requiresReview: false, savings: 15 });
    expect(v.rationale).toContain('cheaper than a chargeback');
    expect(autoRefundDecision({ alert: alert({ amount: 120 }), payment: payment({ amount: 120 }), policy: { alertFee: 2 } }).savings).toBe(17);
  });

  it('caps the refund at what is still payable', () => {
    const v = autoRefundDecision({ alert: alert({ amount: 120 }), payment: payment({ amount: 120, refundedAmount: 90 }) });
    expect(v.amount).toBe(30);
  });

  it('cancels the active subscription alongside the refund', () => {
    const v = autoRefundDecision({ alert: alert({ amount: 120 }), payment: payment({ subscriptionId: 'sub-1' }), subscription: { id: 'sub-1', status: 'ACTIVE' } });
    expect(v).toMatchObject({ action: 'CANCEL_SUBSCRIPTION', cancelSubscription: true });
    expect(autoRefundDecision({ alert: alert({ amount: 120 }), payment: payment(), subscription: { id: 'sub-1', status: 'CANCELLED' } }).cancelSubscription).toBe(false);
  });
});

describe('queue hygiene', () => {
  it('expires only unanswered, past-due open alerts', () => {
    const sweep = sweepExpired([
      { id: 'x', status: 'OPEN', action: 'NONE', respondBy: '2026-03-01T00:00:00Z' },
      { id: 'y', status: 'OPEN', action: 'REFUND', respondBy: '2026-03-01T00:00:00Z' },
      { id: 'z', status: 'CLOSED', action: 'NONE', respondBy: '2026-03-01T00:00:00Z' },
      { id: 'w', status: 'OPEN', action: 'NONE', respondBy: '2026-03-20T00:00:00Z' },
    ], NOW);
    expect(sweep).toEqual({ expired: ['x'], openCount: 2 });
  });

  it('deduplicates a retry burst on the same network reference', () => {
    const { unique, duplicates } = dedupeAlerts([
      { id: '1', provider: 'ETHOCA', networkRef: 'A' },
      { id: '2', provider: 'ETHOCA', networkRef: 'A' },
      { id: '3', provider: 'VROL', networkRef: 'A' },
    ]);
    expect(unique.map((a) => a.id)).toEqual(['1', '3']);
    expect(duplicates).toEqual([{ id: '2', of: '1' }]);
  });

  it('measures interception without letting ACCEPT or NONE count as handled', () => {
    const eff = alertEffectiveness({
      alerts: [
        { status: 'ACTIONED', action: 'REFUND', refundedPaymentId: 'p1', amount: 120 },
        { status: 'CLOSED', action: 'ACCEPT' },
        { status: 'OPEN', action: 'NONE' },
        { status: 'EXPIRED', action: 'NONE' },
      ],
      chargebacks: [{ amount: 100 }, { amount: 50 }],
    });
    expect(eff).toMatchObject({ alerts: 4, actioned: 1, refunded: 1, resolvedWithoutRefund: 0, expired: 1, interceptionRate: 25, refundRate: 100, feesAvoided: 15, chargebacksAfterAlerts: 2, chargebackValue: 150, feesPaid: 30, ratioImpactAvoided: 1 });
  });
});
