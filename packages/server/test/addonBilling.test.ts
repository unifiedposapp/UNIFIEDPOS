import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// ─── PAID ADD-ON BILLING & ENTITLEMENT ───────────────────────────────────────
// The entitlement is the single gate: a paid add-on only works while coverage is
// live. These tests pin the pure catalog/decision helpers, the prisma-backed
// transitions (subscribe/cancel/manual/usage) with a stubbed client, and the
// replay-safe platform webhook reconciliation. No real DB, no Stripe network.

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    appEntitlement: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    addonPurchase: { create: vi.fn(), updateMany: vi.fn() },
    appUsageEvent: { upsert: vi.fn(), findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    appUsageInvoice: { create: vi.fn(), update: vi.fn() },
    addonCheckoutSession: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
    appInstallation: { updateMany: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn(async () => {}) }));

import { billingFor, requiresPayment, trialDaysFor } from '../src/data/appCatalog';
import {
  entitlementIsActive,
  assertEntitled,
  activatePaid,
  recordManualPurchase,
  cancelEntitlement,
  recordUsageEvent,
  computeUsageCharge,
  reconcilePlatformStripeEvent,
} from '../src/services/addonBilling';

const future = new Date(Date.now() + 30 * 86_400_000);
const past = new Date(Date.now() - 30 * 86_400_000);

function resetMocks() {
  for (const group of Object.values(prismaMock)) {
    for (const fn of Object.values(group)) (fn as any).mockReset();
  }
}

beforeEach(() => {
  resetMocks();
  delete process.env.STRIPE_SECRET_KEY; // force simulator path
  delete process.env.ADDON_BILLING_ENABLED;
});

afterEach(() => {
  delete process.env.USAGE_SOFT_CAP_ENFORCE;
});

describe('catalog billing helpers (pure)', () => {
  it('resolves an explicit curated descriptor per app', () => {
    expect(billingFor('ACCOUNTING_BRIDGE').mode).toBe('FREE');
    expect(billingFor('ECOMMERCE_SYNC')).toMatchObject({ mode: 'RECURRING', amountMonthly: 29 });
    expect(billingFor('DELIVERY_DISPATCH')).toMatchObject({ mode: 'USAGE' });
    expect(billingFor('DELIVERY_DISPATCH').usage).toMatchObject({ unit: 'dispatch', rate: 0.1, freeAllowance: 100 });
  });

  it('requiresPayment is false for free and unknown, true for recurring/usage', () => {
    expect(requiresPayment('ANALYTICS_LENS')).toBe(false);
    expect(requiresPayment('NOT_A_REAL_APP')).toBe(false);
    expect(requiresPayment('LOYALTY_PLUS')).toBe(true);
    expect(requiresPayment('WHATSAPP_NOTIFIER')).toBe(true);
  });

  it('trialDaysFor reads the descriptor and defaults to 14', () => {
    expect(trialDaysFor('WORKFORCE_SCHED')).toBe(14);
    expect(trialDaysFor('NOT_A_REAL_APP')).toBe(14);
    process.env.ADDON_TRIAL_DAYS = '30';
    expect(trialDaysFor('NOT_A_REAL_APP')).toBe(30);
    delete process.env.ADDON_TRIAL_DAYS;
  });
});

describe('entitlementIsActive (pure)', () => {
  it('is false for nothing and for any terminal state', () => {
    expect(entitlementIsActive(null)).toBe(false);
    expect(entitlementIsActive({ status: 'CANCELLED', trialEnd: future, currentPeriodEnd: future })).toBe(false);
    expect(entitlementIsActive({ status: 'PAST_DUE', trialEnd: future, currentPeriodEnd: future })).toBe(false);
    expect(entitlementIsActive({ status: 'EXPIRED', trialEnd: future, currentPeriodEnd: future })).toBe(false);
  });

  it('ACTIVE honors currentPeriodEnd (open-ended is live)', () => {
    expect(entitlementIsActive({ status: 'ACTIVE', trialEnd: null, currentPeriodEnd: future })).toBe(true);
    expect(entitlementIsActive({ status: 'ACTIVE', trialEnd: null, currentPeriodEnd: past })).toBe(false);
    expect(entitlementIsActive({ status: 'ACTIVE', trialEnd: null, currentPeriodEnd: null })).toBe(true);
  });

  it('TRIALING honors trialEnd', () => {
    expect(entitlementIsActive({ status: 'TRIALING', trialEnd: future, currentPeriodEnd: null })).toBe(true);
    expect(entitlementIsActive({ status: 'TRIALING', trialEnd: past, currentPeriodEnd: null })).toBe(false);
  });
});

describe('assertEntitled', () => {
  it('lets a free app through without consulting the DB', async () => {
    const r = await assertEntitled('org1', 'ANALYTICS_LENS');
    expect(r).toMatchObject({ ok: true, status: 'FREE' });
    expect(prismaMock.appEntitlement.findUnique).not.toHaveBeenCalled();
  });

  it('bypasses every check when billing is disabled', async () => {
    process.env.ADDON_BILLING_ENABLED = 'false';
    const r = await assertEntitled('org1', 'LOYALTY_PLUS');
    expect(r).toMatchObject({ ok: true, status: 'BILLING_DISABLED' });
  });

  it('blocks a paid app with no entitlement, and one that has lapsed', async () => {
    prismaMock.appEntitlement.findUnique.mockResolvedValue(null);
    expect(await assertEntitled('org1', 'LOYALTY_PLUS')).toMatchObject({ ok: false, status: 'NONE' });

    prismaMock.appEntitlement.findUnique.mockResolvedValue({ status: 'ACTIVE', currentPeriodEnd: past, trialEnd: null });
    expect(await assertEntitled('org1', 'LOYALTY_PLUS')).toMatchObject({ ok: false, status: 'ACTIVE' });
  });

  it('grants a paid app with live coverage', async () => {
    prismaMock.appEntitlement.findUnique.mockResolvedValue({ status: 'ACTIVE', currentPeriodEnd: future, trialEnd: null });
    expect(await assertEntitled('org1', 'LOYALTY_PLUS')).toMatchObject({ ok: true, status: 'ACTIVE' });
  });
});

describe('paid transitions (prisma-mocked)', () => {
  it('activatePaid writes an entitlement and a simulator-labelled ledger row', async () => {
    prismaMock.appEntitlement.findUnique.mockResolvedValue(null);
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'ent1', currentPeriodEnd: future });
    prismaMock.addonPurchase.create.mockResolvedValue({});
    const ent = await activatePaid('org1', 'LOYALTY_PLUS', { interval: 'MONTH', amount: 19 });
    expect(ent.id).toBe('ent1');
    const upsertArg = prismaMock.appEntitlement.upsert.mock.calls[0][0];
    expect(upsertArg.create).toMatchObject({ status: 'ACTIVE', billingMode: 'RECURRING' });
    expect(prismaMock.addonPurchase.create).toHaveBeenCalled();
    expect(prismaMock.addonPurchase.create.mock.calls[0][0].data).toMatchObject({ kind: 'CHECKOUT', provider: 'simulator', status: 'SIMULATED' });
  });

  it('recordManualPurchase extends coverage and books a MANUAL PAID row', async () => {
    prismaMock.appEntitlement.findUnique.mockResolvedValue(null);
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'ent2', currentPeriodEnd: future });
    prismaMock.addonPurchase.create.mockResolvedValue({});
    await recordManualPurchase('org1', 'LOYALTY_PLUS', { months: 3, amount: 57 });
    expect(prismaMock.addonPurchase.create.mock.calls[0][0].data).toMatchObject({ kind: 'MANUAL', status: 'PAID', provider: 'manual' });
  });

  it('cancel keeps a live RECURRING token but revokes a USAGE install', async () => {
    // RECURRING with future coverage → cancel-at-period-end, install untouched.
    prismaMock.appEntitlement.findUnique.mockResolvedValue({ status: 'ACTIVE', currentPeriodEnd: future });
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'e' });
    await cancelEntitlement('org1', 'LOYALTY_PLUS');
    expect(prismaMock.appEntitlement.upsert.mock.calls[0][0].update).toMatchObject({ cancelAtPeriodEnd: true });
    expect(prismaMock.appInstallation.updateMany).not.toHaveBeenCalled();

    // USAGE → immediate CANCELLED and the installation token is dropped.
    resetMocks();
    prismaMock.appEntitlement.findUnique.mockResolvedValue({ status: 'ACTIVE', currentPeriodEnd: future });
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'e' });
    prismaMock.appInstallation.updateMany.mockResolvedValue({ count: 1 });
    await cancelEntitlement('org1', 'DELIVERY_DISPATCH');
    expect(prismaMock.appInstallation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org1', appCode: 'DELIVERY_DISPATCH' } }),
    );
  });
});

describe('usage metering', () => {
  it('refuses non-USAGE apps and lapsed entitlements', async () => {
    expect(await recordUsageEvent('org1', 'LOYALTY_PLUS', { quantity: 1 })).toMatchObject({ recorded: false, reason: 'app is not metered' });

    prismaMock.appEntitlement.findUnique.mockResolvedValue(null);
    expect(await recordUsageEvent('org1', 'DELIVERY_DISPATCH', { quantity: 1 })).toMatchObject({ recorded: false });
  });

  it('records a metered event while entitled', async () => {
    prismaMock.appEntitlement.findUnique.mockResolvedValue({ status: 'ACTIVE', currentPeriodEnd: future });
    prismaMock.appUsageEvent.upsert.mockResolvedValue({ id: 'u1' });
    const r = await recordUsageEvent('org1', 'DELIVERY_DISPATCH', { quantity: 3, dedupKey: 'k1' });
    expect(r).toMatchObject({ recorded: true, id: 'u1' });
  });

  it('applies the free allowance and rounds the charge', async () => {
    prismaMock.appUsageEvent.findMany.mockResolvedValue([{ quantity: 250 }]);
    const c = await computeUsageCharge('org1', 'DELIVERY_DISPATCH', past, new Date());
    expect(c.quantity).toBe(250);
    expect(c.billable).toBe(150); // 250 - 100 free
    expect(c.amount).toBe(15); // 150 * $0.10
  });

  it('bills nothing while inside the free allowance', async () => {
    prismaMock.appUsageEvent.findMany.mockResolvedValue([{ quantity: 40 }]);
    const c = await computeUsageCharge('org1', 'DELIVERY_DISPATCH', past, new Date());
    expect(c.billable).toBe(0);
    expect(c.amount).toBe(0);
  });
});

describe('reconcilePlatformStripeEvent (replay-safe)', () => {
  it('ignores a checkout session it never issued', async () => {
    prismaMock.addonCheckoutSession.findFirst.mockResolvedValue(null);
    const r = await reconcilePlatformStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_missing' } } });
    expect(r.handled).toBe('checkout.session.completed:unknown');
    expect(prismaMock.addonCheckoutSession.update).not.toHaveBeenCalled();
  });

  it('is idempotent — a replayed completion changes nothing', async () => {
    prismaMock.addonCheckoutSession.findFirst.mockResolvedValue({ id: 'rec1', status: 'COMPLETED', organizationId: 'org1', appCode: 'LOYALTY_PLUS' });
    const r = await reconcilePlatformStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', client_reference_id: 'org1:LOYALTY_PLUS' } } });
    expect(r.handled).toBe('checkout.session.completed:replay');
    expect(prismaMock.addonCheckoutSession.update).not.toHaveBeenCalled();
  });

  it('activates an entitlement exactly once on completion', async () => {
    prismaMock.addonCheckoutSession.findFirst.mockResolvedValue({ id: 'rec1', status: 'OPEN', organizationId: 'org1', appCode: 'LOYALTY_PLUS' });
    prismaMock.addonCheckoutSession.update.mockResolvedValue({});
    prismaMock.addonPurchase.updateMany.mockResolvedValue({});
    prismaMock.appEntitlement.findUnique.mockResolvedValue(null);
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'ent3', currentPeriodEnd: future });
    prismaMock.addonPurchase.create.mockResolvedValue({});
    const r = await reconcilePlatformStripeEvent({
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_2', client_reference_id: 'org1:LOYALTY_PLUS', amount_total: 1900, customer: 'cus_1' } },
    });
    expect(r.handled).toBe('checkout.session.completed');
    expect(prismaMock.addonCheckoutSession.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'COMPLETED' } }));
    expect(prismaMock.appEntitlement.upsert).toHaveBeenCalled();
  });

  it('drops a subscription to PAST_DUE on invoice.payment_failed', async () => {
    prismaMock.appEntitlement.findFirst.mockResolvedValue({ id: 'ent4', organizationId: 'org1', appCode: 'LOYALTY_PLUS' });
    prismaMock.appEntitlement.upsert.mockResolvedValue({ id: 'ent4' });
    prismaMock.addonPurchase.create.mockResolvedValue({});
    const r = await reconcilePlatformStripeEvent({ type: 'invoice.payment_failed', data: { object: { id: 'in_1', subscription: 'sub_1', currency: 'usd' } } });
    expect(r.handled).toBe('invoice.payment_failed');
    expect(prismaMock.appEntitlement.upsert.mock.calls[0][0].update).toMatchObject({ status: 'PAST_DUE' });
  });

  it('leaves unrelated event types untouched', async () => {
    const r = await reconcilePlatformStripeEvent({ type: 'customer.created', data: { object: {} } });
    expect(r.handled).toBe('customer.created:ignored');
  });
});
