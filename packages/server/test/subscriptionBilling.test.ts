import { beforeEach, describe, it, expect, vi } from 'vitest';
import { createCharge } from '../src/services/paymentProvider.js';
import {
  attemptCollection,
  intervalEnd,
  monthsPerInterval,
  nextRetryAt,
  prorate,
  DUNNING_LADDER_DAYS,
} from '../src/services/subscriptionBilling';
import { prisma } from '../src/db/client';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    subscriptionInvoice: { findFirst: vi.fn(), update: vi.fn() },
    subscription: { findUnique: vi.fn(), update: vi.fn() },
    subscriptionPlan: { findUnique: vi.fn() },
    cardMethod: { findMany: vi.fn(), update: vi.fn() },
    paymentMandate: { findMany: vi.fn() },
  },
}));
vi.mock('../src/services/paymentProvider.js', () => ({ createCharge: vi.fn() }));

describe('subscription collection ownership', () => {
  const method = {
    id: 'card', organizationId: 'org', customerId: 'customer', status: 'ACTIVE',
    provider: 'stripe', providerCustomerId: 'cus_test', providerToken: 'pm_test',
  };
  const validMandate = {
    id: 'valid', organizationId: 'org', customerId: 'customer', cardMethodId: 'card',
    status: 'ACTIVE', type: 'RECURRING', interval: 'MONTH', mandateReference: 'mandate_test',
  };

  function setMandates(...rows: (typeof validMandate | (Omit<typeof validMandate, 'customerId'> & { customerId: null }))[]) {
    vi.mocked(prisma.paymentMandate.findMany).mockImplementation(async ({ where } = {}) =>
      rows.filter((row) => Object.entries(where ?? {}).every(([key, value]) =>
        row[key as keyof typeof validMandate] === value,
      )) as never);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    const periodStart = new Date();
    vi.mocked(prisma.subscriptionInvoice.findFirst).mockResolvedValue({
      id: 'invoice', organizationId: 'org', subscriptionId: 'sub', amount: 10,
      currency: 'USD', periodStart, periodEnd: intervalEnd(periodStart, 'MONTH'), attemptCount: 0,
    } as never);
    vi.mocked(prisma.subscription.findUnique).mockResolvedValue({
      id: 'sub', organizationId: 'org', customerId: 'customer', planId: 'plan',
    } as never);
    vi.mocked(prisma.subscriptionPlan.findUnique).mockResolvedValue({ interval: 'MONTH' } as never);
    vi.mocked(prisma.cardMethod.findMany).mockResolvedValue([method] as never);
  });

  it.each([
    { customerId: 'previous-customer', organizationId: 'org' },
    { customerId: 'customer', organizationId: 'other-org' },
    { customerId: null, organizationId: 'org' },
  ])('waits for matching consent when the only mandate has ownership %o', async (ownership) => {
    setMandates({ ...validMandate, ...ownership });

    expect(await attemptCollection('invoice')).toMatchObject({ paid: false, status: 'NEEDS_CONSENT', code: 'NO_MANDATE' });
    expect(createCharge).not.toHaveBeenCalled();
  });

  it('still collects with matching consent when another mandate is newer', async () => {
    setMandates({ ...validMandate, id: 'old-owner', customerId: 'previous-customer', mandateReference: 'unrelated' }, validMandate);
    vi.mocked(createCharge).mockResolvedValue({ status: 'SUCCEEDED', provider: 'stripe' } as never);
    vi.mocked(prisma.cardMethod.update).mockResolvedValue(method as never);

    expect(await attemptCollection('invoice')).toMatchObject({ paid: true, status: 'PAID' });
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cus_test', paymentMethodId: 'pm_test', mandateReference: 'mandate_test', offSession: true,
    }));
  });
});

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    subscriptionInvoice: { findFirst: vi.fn(), update: vi.fn() },
    subscription: { findUnique: vi.fn(), update: vi.fn() },
    subscriptionPlan: { findUnique: vi.fn() },
    cardMethod: { findMany: vi.fn(), update: vi.fn() },
    paymentMandate: { findMany: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/paymentProvider.js', () => ({ createCharge: vi.fn() }));

// ─── Subscription billing pure functions (no DB) ────────────────────────────
// Everything that decides *when* a customer is charged and *how much* is pure
// and pinned here; the Prisma side of the engine only orchestrates around it.

describe('intervalEnd', () => {
  it('advances calendar months with month-end clamping', () => {
    expect(intervalEnd(new Date('2026-01-31T00:00:00Z'), 'MONTH').toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(intervalEnd(new Date('2026-03-15T00:00:00Z'), 'MONTH', 3).toISOString()).toBe('2026-06-15T00:00:00.000Z');
  });

  it('handles weeks, quarters and years', () => {
    expect(intervalEnd(new Date('2026-09-21T00:00:00Z'), 'WEEK').toISOString()).toBe('2026-09-28T00:00:00.000Z');
    expect(intervalEnd(new Date('2026-01-31T00:00:00Z'), 'QUARTER').toISOString()).toBe('2026-04-30T00:00:00.000Z');
    expect(intervalEnd(new Date('2024-02-29T00:00:00Z'), 'YEAR').toISOString()).toBe('2025-02-28T00:00:00.000Z');
  });

  it('rejects unknown intervals instead of silently billing nothing', () => {
    expect(() => intervalEnd(new Date(), 'MILLENNIUM' as never)).toThrow(/unknown billing interval/);
  });
});

describe('monthsPerInterval', () => {
  it('normalizes each cadence to a monthly figure', () => {
    expect(monthsPerInterval('MONTH')).toBe(1);
    expect(monthsPerInterval('YEAR')).toBeCloseTo(1 / 12, 6);
    expect(monthsPerInterval('QUARTER')).toBeCloseTo(1 / 3, 6);
    expect(monthsPerInterval('WEEK')).toBeGreaterThan(4);
    expect(monthsPerInterval('DAY')).toBeGreaterThan(30);
  });
});

describe('dunning ladder', () => {
  it('paces retries 1d → 3d → 7d → 14d, then exhausts', () => {
    const t0 = new Date('2026-09-21T12:00:00Z');
    DUNNING_LADDER_DAYS.forEach((days, i) => {
      const { retryAt, exhausted } = nextRetryAt(t0, i + 1);
      expect(exhausted).toBe(false);
      expect(retryAt.getTime() - t0.getTime()).toBe(days * 86_400_000);
    });
    const final = nextRetryAt(t0, DUNNING_LADDER_DAYS.length + 1);
    expect(final.exhausted).toBe(true);
    expect(final.retryAt.getTime() - t0.getTime()).toBe(21 * 86_400_000);
  });
});

describe('prorate', () => {
  it('charges the plan delta for the time remaining in the period', () => {
    // Half a period left on a $10 → $20 upgrade: (20-10) × 0.5 = $5.
    expect(prorate(20, 10, 500, 1000)).toBe(5);
    // Whole period remaining: the full delta.
    expect(prorate(20, 10, 1000, 1000)).toBe(10);
  });

  it('never refunds cash or exceeds the new amount', () => {
    expect(prorate(10, 100, 900, 1000)).toBe(0); // downgrade floors at 0
    expect(prorate(10, 1, 5000, 1000)).toBe(9); // fraction caps at 1 → delta 9
    expect(prorate(10, 5, 0, 0)).toBe(10); // degenerate period → full charge
  });
});

describe('attemptCollection cadence consent', () => {
  const periodStart = new Date('2026-01-31T00:00:00Z');
  const invoice = {
    id: 'invoice', subscriptionId: 'sub', amount: 10, currency: 'USD', attemptCount: 0,
    periodStart, periodEnd: intervalEnd(periodStart, 'MONTH'),
  };
  const monthlyMandate = {
    id: 'monthly', cardMethodId: 'card', status: 'ACTIVE', type: 'RECURRING',
    interval: 'MONTH', mandateReference: 'monthly-reference', amountCap: 20,
  };
  const annualMandate = { ...monthlyMandate, id: 'annual', interval: 'YEAR', mandateReference: 'annual-reference' };

  beforeEach(() => {
    vi.resetAllMocks();
    prismaMock.subscriptionInvoice.findFirst.mockResolvedValue(invoice);
    prismaMock.subscription.findUnique.mockResolvedValue({ id: 'sub', customerId: 'customer', organizationId: 'org', planId: 'plan' });
    prismaMock.subscriptionPlan.findUnique.mockResolvedValue({ interval: 'MONTH', intervalCount: 1 });
    prismaMock.cardMethod.findMany.mockResolvedValue([
      { id: 'card', customerId: 'customer', status: 'ACTIVE', providerToken: 'token', providerCustomerId: 'provider-customer' },
    ]);
    prismaMock.cardMethod.update.mockResolvedValue({});
    vi.mocked(createCharge).mockResolvedValue({ status: 'SUCCEEDED', provider: 'simulator', reference: 'payment' });
  });

  it.each([
    { label: 'a different interval', interval: 'MONTH', mandate: annualMandate },
    { label: 'no explicit interval', interval: 'MONTH', mandate: { ...monthlyMandate, interval: null } },
    { label: 'a non-recurring mandate', interval: 'MONTH', mandate: { ...monthlyMandate, type: 'UNACCOUNTPROMISSORY' } },
    { label: 'a missing plan', interval: null, mandate: monthlyMandate },
    { label: 'an invoice for a shorter period than the current plan', interval: 'YEAR', mandate: annualMandate },
  ])('parks the invoice before contacting the provider with $label', async ({ interval, mandate }) => {
    prismaMock.subscriptionPlan.findUnique.mockResolvedValue(interval ? { interval, intervalCount: 1 } : null);
    prismaMock.paymentMandate.findMany.mockResolvedValue([mandate]);

    expect(await attemptCollection(invoice.id)).toMatchObject({ paid: false, status: 'NEEDS_CONSENT', code: 'NO_MANDATE' });
    expect(createCharge).not.toHaveBeenCalled();
    expect(prismaMock.subscriptionInvoice.update).toHaveBeenCalledWith({
      where: { id: invoice.id },
      data: expect.objectContaining({ status: 'DUNNING', nextRetryAt: null, failureCode: 'NO_MANDATE' }),
    });
  });

  it('collects with the matching mandate even when a different interval is listed first', async () => {
    prismaMock.paymentMandate.findMany.mockResolvedValue([annualMandate, monthlyMandate]);

    expect(await attemptCollection(invoice.id)).toMatchObject({ paid: true, status: 'PAID' });
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({
      offSession: true, mandateReference: monthlyMandate.mandateReference,
    }));
  });
});
