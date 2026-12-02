import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// ─── PARTNER BOOKKEEPING (DB leg for residuals + ISV settlement) ────────────
// The pure arithmetic lives in revenueShare.ts; this module is what the monthly
// job and the partner dashboard share: pulling what the platform actually kept
// (CardCostLine.platformFee, never gross volume) into a merchant-cost row, applying
// env policy, and accruing idempotently without ever re-writing a row finance has
// approved. Prisma and the event bus are stubbed.

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    cardCostLine: { groupBy: vi.fn() },
    order: { groupBy: vi.fn() },
    chargeback: { groupBy: vi.fn() },
    partnerMerchant: { findMany: vi.fn() },
    channelPartner: { findMany: vi.fn() },
    residualAccrual: { findUnique: vi.fn(), upsert: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    isvRevenueEvent: { findMany: vi.fn(), updateMany: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn(async () => {}) }));

import { emitEvent } from '../src/services/eventBus';
import {
  LOCKED_ACCRUAL_STATUSES,
  accrueClosedPeriod,
  closedPeriod,
  merchantCosts,
  periodBounds,
  reviewAgingAccruals,
  sharePolicy,
  toPartnerLike,
} from '../src/services/partnerOps';
import { AGING_DAYS, DEFAULT_CHARGEBACK_FEE, DEFAULT_RESERVE_PERCENT, DORMANT_MONTHS } from '../src/services/revenueShare';

const NOW = new Date('2026-03-13T12:00:00Z');
const ENV_KEYS = ['PARTNER_RESERVE_PERCENT', 'PARTNER_AGING_DAYS', 'PARTNER_DORMANT_MONTHS', 'ISV_SHARE_PERCENT', 'PARTNER_CHARGEBACK_FEE'];
const savedEnv: Record<string, string | undefined> = {};

const isoPartner = (over = {}) => ({ id: 'p1', kind: 'ISO', status: 'ACTIVE', residualBps: 20, revenueSharePercent: 0, organizationId: 'org1', ...over });

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const group of Object.values(prismaMock)) for (const fn of Object.values(group)) (fn as any).mockReset();
  (emitEvent as any).mockReset();
  prismaMock.cardCostLine.groupBy.mockResolvedValue([]);
  prismaMock.order.groupBy.mockResolvedValue([]);
  prismaMock.chargeback.groupBy.mockResolvedValue([]);
  prismaMock.partnerMerchant.findMany.mockResolvedValue([]);
  prismaMock.channelPartner.findMany.mockResolvedValue([]);
  prismaMock.residualAccrual.findUnique.mockResolvedValue(null);
  prismaMock.residualAccrual.upsert.mockResolvedValue({ id: 'acc1' });
  prismaMock.residualAccrual.findMany.mockResolvedValue([]);
  prismaMock.residualAccrual.count.mockResolvedValue(0);
  prismaMock.isvRevenueEvent.findMany.mockResolvedValue([]);
  prismaMock.isvRevenueEvent.updateMany.mockResolvedValue({ count: 0 });
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('sharePolicy', () => {
  it('falls back to the service constants when the environment is silent', () => {
    for (const key of ENV_KEYS) delete process.env[key];
    const p = sharePolicy();
    expect(p).toEqual({ reservePercent: DEFAULT_RESERVE_PERCENT, agingDays: AGING_DAYS, dormantMonths: DORMANT_MONTHS, isvSharePercent: 15, chargebackFee: DEFAULT_CHARGEBACK_FEE });
  });

  it('clamps the reserve and never lets a fee go negative', () => {
    process.env.PARTNER_RESERVE_PERCENT = '80';
    process.env.PARTNER_CHARGEBACK_FEE = '-5';
    const p = sharePolicy();
    expect(p.reservePercent).toBe(50);
    expect(p.chargebackFee).toBe(0);
  });

  it('truncates whole-day / whole-month knobs and ignores an empty value', () => {
    process.env.PARTNER_AGING_DAYS = '10.9';
    process.env.PARTNER_DORMANT_MONTHS = '';
    const p = sharePolicy();
    expect(p.agingDays).toBe(10);
    expect(p.dormantMonths).toBe(DORMANT_MONTHS);
  });
});

describe('period helpers', () => {
  it('only accrues the month that has genuinely closed', () => {
    expect(closedPeriod(NOW)).toBe('2026-02');
    expect(closedPeriod(new Date('2026-01-20T12:00:00Z'))).toBe('2025-12');
  });

  it('bounds a period to the calendar month inclusive', () => {
    const { from, to } = periodBounds('2026-02');
    expect(from).toEqual(new Date(Date.UTC(2026, 1, 1)));
    expect(to.getUTCFullYear()).toBe(2026);
    expect(to.getUTCMonth()).toBe(1);
    expect(to.getUTCDate()).toBe(28);
    expect(periodBounds('2024-02').to.getUTCDate()).toBe(29);
  });

  it('normalises the payout threshold and leaves a null one null', () => {
    expect(toPartnerLike({ id: 'p', payoutThreshold: '250.555' }).payoutThreshold).toBe(250.56);
    expect(toPartnerLike({ id: 'p', payoutThreshold: null }).payoutThreshold).toBeNull();
    expect(LOCKED_ACCRUAL_STATUSES).toEqual(['APPROVED', 'PAID', 'DISPUTED']);
  });
});

describe('merchantCosts', () => {
  it('returns nothing for an empty book', async () => {
    expect(await merchantCosts([], new Date(), new Date())).toEqual([]);
    expect(prismaMock.cardCostLine.groupBy).not.toHaveBeenCalled();
  });

  it('reports the platform keep, not gross volume, and counts chargebacks separately', async () => {
    prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 1234.5 }, _count: { _all: 80 } }]);
    prismaMock.order.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { totalAmount: 50000 } }]);
    prismaMock.chargeback.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { amount: 300 }, _count: { _all: 3 } }]);
    prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: true }]);
    const [row] = await merchantCosts(['o1'], new Date('2026-02-01'), new Date('2026-02-28'));
    expect(row).toMatchObject({ organizationId: 'o1', platformFee: 1234.5, grossVolume: 50000, transactions: 80, chargebacks: 3, chargebackAmount: 300, volumeBasis: true });
  });

  it('withholds volume basis when a co-linked merchant is flagged to another partner', async () => {
    prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 100 }, _count: { _all: 5 } }]);
    prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: false }]);
    const [row] = await merchantCosts(['o1'], new Date(), new Date());
    expect(row.volumeBasis).toBe(false);
    expect(row.chargebacks).toBe(0);
  });
});

describe('accrueClosedPeriod', () => {
  it('accrues a residual and stamps it CALCULATED', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([isoPartner()]);
    prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: true }]);
    prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 5000 }, _count: { _all: 120 } }]);
    prismaMock.order.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { totalAmount: 200000 } }]);
    const out = await accrueClosedPeriod('2026-02', { now: NOW });
    expect(out.accrued).toBe(1);
    expect(prismaMock.residualAccrual.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ partnerId: 'p1', period: '2026-02', status: 'CALCULATED' }) }));
  });

  it('leaves a locked accrual alone and counts it as skipped', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([isoPartner()]);
    prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: true }]);
    prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 5000 }, _count: { _all: 120 } }]);
    prismaMock.residualAccrual.findUnique.mockResolvedValue({ id: 'x', status: 'PAID' });
    const out = await accrueClosedPeriod('2026-02', { now: NOW });
    expect(out).toMatchObject({ skippedLocked: 1, accrued: 0 });
    expect(prismaMock.residualAccrual.upsert).not.toHaveBeenCalled();
  });

  it('writes no $0 row for a partner who referred a dormant merchant', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([isoPartner()]);
    prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: true }]);
    prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 0 }, _count: { _all: 0 } }]);
    const out = await accrueClosedPeriod('2026-02', { now: NOW });
    expect(out).toMatchObject({ zero: 1, accrued: 0 });
    expect(prismaMock.residualAccrual.upsert).not.toHaveBeenCalled();
  });

  it('settles open ISV events and stamps them so they cannot pay twice', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([isoPartner({ kind: 'ISV', revenueSharePercent: 20 })]);
    prismaMock.isvRevenueEvent.findMany.mockResolvedValue([{ id: 'e1', appCode: 'APP', organizationId: 'o1', period: '2026-02', grossAmount: 500, sharePercent: null, kind: 'SALE', currency: 'USD', occurredAt: NOW }]);
    const out = await accrueClosedPeriod('2026-02', { now: NOW });
    expect(out.isvSettled).toBeGreaterThanOrEqual(1);
    expect(prismaMock.residualAccrual.upsert).toHaveBeenCalled();
    expect(prismaMock.isvRevenueEvent.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { settledAccrualId: 'acc1' } }));
  });

  it('honours a per-partner chargeback fee / reserve override over the env policy', async () => {
    // Same processing and the same three chargebacks; only the partner's stored
    // deal terms differ. A bespoke deal must move the clawback and the holdback
    // without the operator having to touch PARTNER_* env for a single ISO.
    const base = isoPartner();
    const bespoke = isoPartner({ chargebackFee: 150, reservePercent: 50 });
    const run = async (partner: Record<string, any>) => {
      prismaMock.residualAccrual.upsert.mockClear();
      prismaMock.channelPartner.findMany.mockResolvedValue([partner]);
      prismaMock.partnerMerchant.findMany.mockResolvedValue([{ organizationId: 'o1', volumeBasis: true }]);
      prismaMock.cardCostLine.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { platformFee: 500000 }, _count: { _all: 120 } }]);
      prismaMock.order.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { totalAmount: 200000 } }]);
      prismaMock.chargeback.groupBy.mockResolvedValue([{ organizationId: 'o1', _sum: { amount: 300 }, _count: { _all: 3 } }]);
      const out = await accrueClosedPeriod('2026-02', { now: NOW });
      expect(out.accrued).toBe(1);
      return prismaMock.residualAccrual.upsert.mock.calls[0][0].create;
    };
    for (const key of ENV_KEYS) delete process.env[key];
    const plain = await run(base);
    const custom = await run(bespoke);
    expect(custom.chargebackDeductions).toBeGreaterThan(plain.chargebackDeductions);
    expect(custom.reserveHeld).toBeGreaterThan(plain.reserveHeld);
    expect(custom.net).toBeLessThan(plain.net);
  });
});

describe('reviewAgingAccruals', () => {
  it('alerts an overdue approved residual to its tenant', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([{ id: 'p1', organizationId: 'org1', name: 'Acme ISO' }]);
    prismaMock.residualAccrual.findMany
      .mockResolvedValueOnce([{ id: 'a1', partnerId: 'p1', period: '2026-01', net: 100, currency: 'USD', approvedAt: new Date(NOW.getTime() - 90 * 86400000), paidAt: null }])
      .mockResolvedValueOnce([]);
    prismaMock.residualAccrual.count.mockResolvedValue(5);
    const out = await reviewAgingAccruals({ now: NOW });
    expect(out).toMatchObject({ overdue: 1, amount: 100, dormant: 1, partners: 1 });
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'partner.residual_overdue' }));
    expect(emitEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'partner.dormant' }));
  });

  it('skips a freshly-approved accrual and a never-booked partner', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([{ id: 'p1', organizationId: 'org1', name: 'Acme' }]);
    prismaMock.residualAccrual.findMany
      .mockResolvedValueOnce([{ id: 'a1', partnerId: 'p1', net: 50, approvedAt: new Date(NOW.getTime() - 1 * 86400000), paidAt: null }])
      .mockResolvedValueOnce([{ partnerId: 'p1' }]);
    const out = await reviewAgingAccruals({ now: NOW });
    expect(out).toMatchObject({ overdue: 0, dormant: 0 });
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it('does not alert a platform-level partner with no tenant inbox', async () => {
    prismaMock.channelPartner.findMany.mockResolvedValue([{ id: 'p1', organizationId: null, name: 'Platform' }]);
    prismaMock.residualAccrual.findMany
      .mockResolvedValueOnce([{ id: 'a1', partnerId: 'p1', net: 100, approvedAt: new Date(NOW.getTime() - 90 * 86400000), paidAt: null }])
      .mockResolvedValueOnce([]);
    const out = await reviewAgingAccruals({ now: NOW });
    expect(out).toMatchObject({ overdue: 0, dormant: 0 });
    expect(emitEvent).not.toHaveBeenCalled();
  });
});
