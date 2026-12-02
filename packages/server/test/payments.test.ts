import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  createCharge,
  refundCharge,
  verifyStripeWebhook,
  isStripeConfigured,
  activeProvider,
} from '../src/services/paymentProvider';
import { getMetricsSnapshot } from '../src/services/observability';

describe('payment provider — simulator (no STRIPE_SECRET_KEY)', () => {
  beforeAll(() => {
    delete process.env.STRIPE_SECRET_KEY;
  });

  it('reports the simulator as the active provider', () => {
    expect(isStripeConfigured()).toBe(false);
    expect(activeProvider()).toBe('simulator');
  });

  it('approves a normal charge and normalises the currency', async () => {
    const r = await createCharge({ amount: 10, currency: 'usd' });
    expect(r.status).toBe('SUCCEEDED');
    expect(r.currency).toBe('USD');
    expect(r.reference).toMatch(/^sim_pi_/);
  });

  it('declines a charge flagged for decline', async () => {
    const r = await createCharge({ amount: 10, currency: 'USD', paymentMethodId: 'pm_decline' });
    expect(r.status).toBe('FAILED');
    expect(r.declineCode).toBe('card_declined');
  });

  it('refunds via the simulator', async () => {
    const r = await refundCharge({ reference: 'sim_pi_abc', amount: 5, currency: 'USD' });
    expect(r.status).toBe('SIMULATED');
    expect(r.provider).toBe('simulator');
  });
});

// ─── Decline versus failure (SLA §1) ──────────────────────────────────────
// The Service Level Agreement promises that payment requests reach "a terminal,
// non-infrastructural state (approved, declined, or cleanly failed over) rather
// than being lost", and that sentence decides how every gateway outcome is filed
// for the payment SLI. Counting the two alike would not merely be untidy: it
// would charge the customer's own bank against our service level, spending error
// budget and firing paging alerts for transactions the platform carried
// correctly. These tests go through the real classifier, from a real charge.

describe('decline versus failure classification', () => {
  afterEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
    vi.unstubAllGlobals();
  });

  it('files a refusal carrying a decline code as answered, not failed', async () => {
    const before = getMetricsSnapshot().payments;
    const r = await createCharge({ amount: 10, currency: 'USD', paymentMethodId: 'pm_decline' });
    expect(r.status).toBe('FAILED');
    expect(r.declineCode).toBe('card_declined');
    const after = getMetricsSnapshot().payments;
    expect(after.total).toBe(before.total + 1);
    expect(after.failures).toBe(before.failures);
    expect(after.declines).toBe(before.declines + 1);
  });

  it('counts a gateway that never answered as a failure of ours', async () => {
    // An HTTP-level rejection with no decline_code: the request never reached a
    // decision-maker, so there is no answer to file and the attempt is ours.
    process.env.STRIPE_SECRET_KEY = 'sk_test_pinned_for_mock';
    vi.stubGlobal(
      'fetch',
      async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Invalid API Key provided' } }) } as any),
    );
    const before = getMetricsSnapshot().payments;
    const r = await createCharge({ amount: 5, currency: 'USD' });
    expect(r.status).toBe('FAILED');
    expect(r.declineCode).toBeUndefined();
    const after = getMetricsSnapshot().payments;
    expect(after.failures).toBe(before.failures + 1);
    expect(after.declines).toBe(before.declines);
  });

  it('reads a decline code returned as an API error as the answer it is', async () => {
    // Stripe answers a refused card at the HTTP layer with a decline_code, which
    // is the only signal separating "the bank said no" from "the call failed".
    process.env.STRIPE_SECRET_KEY = 'sk_test_pinned_for_mock';
    vi.stubGlobal(
      'fetch',
      async () => ({
        ok: false,
        status: 402,
        json: async () => ({ error: { message: 'Your card was declined.', decline_code: 'insufficient_funds' } }),
      } as any),
    );
    const before = getMetricsSnapshot().payments;
    const r = await createCharge({ amount: 5, currency: 'USD' });
    expect(r.declineCode).toBe('insufficient_funds');
    const after = getMetricsSnapshot().payments;
    expect(after.failures).toBe(before.failures);
    expect(after.declines).toBe(before.declines + 1);
  });
});

describe('Stripe webhook signature verification', () => {
  const secret = 'whsec_test_secret';

  beforeAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = secret;
  });
  afterAll(() => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
  });

  function sign(body: string, t = Math.floor(Date.now() / 1000), key = secret): string {
    const v1 = crypto.createHmac('sha256', key).update(`${t}.${body}`).digest('hex');
    return `t=${t},v1=${v1}`;
  }

  it('accepts a correctly signed payload', () => {
    const body = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } });
    const event = verifyStripeWebhook(body, sign(body));
    expect(event).toBeTruthy();
    expect(event.type).toBe('payment_intent.succeeded');
  });

  it('rejects a tampered body', () => {
    const body = JSON.stringify({ type: 'payment_intent.succeeded' });
    expect(verifyStripeWebhook(`${body}x`, sign(body))).toBeNull();
  });

  it('rejects a signature made with the wrong secret', () => {
    const body = JSON.stringify({ type: 'charge.dispute.created' });
    expect(verifyStripeWebhook(body, sign(body, undefined, 'whsec_wrong'))).toBeNull();
  });

  it('rejects a stale timestamp (replay protection)', () => {
    const body = JSON.stringify({ type: 'payment_intent.succeeded' });
    const stale = Math.floor(Date.now() / 1000) - 10_000; // beyond the 300s tolerance
    expect(verifyStripeWebhook(body, sign(body, stale))).toBeNull();
  });

  it('rejects a missing signature header', () => {
    expect(verifyStripeWebhook('{}', undefined)).toBeNull();
  });
});
