import { describe, it, expect } from 'vitest';
import {
  ACCRUAL_STATUSES,
  AGING_DAYS,
  DEFAULT_CHARGEBACK_FEE,
  DEFAULT_RESERVE_PERCENT,
  DORMANT_MONTHS,
  PARTNER_KINDS,
  accrueResidual,
  aging,
  isvShare,
  normalizeTierTable,
  partnerPortfolio,
  payoutEligibility,
  referralCommission,
  residualStatement,
  settleIsvRows,
  splitResidual,
  tierBpsFor,
  validatePartner,
  type IsvEventInput,
  type MerchantCostInput,
  type PartnerLike,
  type ResidualRow,
} from '../src/services/revenueShare';

// ─── RESIDUALS & REVENUE SHARE: accrual arithmetic a partner can be shown ────
// An ISO's residual is a share of what the platform kept, not of what the merchant
// rang up, and the number is only defensible if the clawback, the reserve and the
// payout gate are the same maths the job used. Dates are pinned to Friday 13 March
// 2026, accruing the closed period 2026-02.

const NOW = new Date('2026-03-13T12:00:00Z');
const PERIOD = '2026-02';
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86400000).toISOString();

const partner = (over: Partial<PartnerLike> = {}): PartnerLike => ({
  id: 'p1',
  kind: 'ISO',
  residualBps: 500,
  paymentTerms: 'MONTHLY',
  status: 'ACTIVE',
  ...over,
});

const merchant = (over: Partial<MerchantCostInput> = {}): MerchantCostInput => ({
  organizationId: 'org1',
  grossVolume: 10000,
  platformFee: 400,
  ...over,
});

describe('tier table', () => {
  it('normalises the shapes an ISO contract actually arrives in', () => {
    expect(normalizeTierTable('[{"from":1000,"markup":30},{"minVolume":0,"bps":20}]')).toEqual([
      { minVolume: 0, bps: 20 },
      { minVolume: 1000, bps: 30 },
    ]);
    expect(normalizeTierTable([{ floor: 5000, rate: 45 }, { volume: 500, rateBps: 60 }])).toEqual([
      { minVolume: 500, bps: 60 },
      { minVolume: 5000, bps: 45 },
    ]);
    expect(normalizeTierTable([{ minVolume: 1000.126, bps: 12.341 }])).toEqual([{ minVolume: 1000.13, bps: 12.34 }]);
  });

  it('drops unusable rows instead of inventing rates', () => {
    expect(normalizeTierTable([null, 'x', 7, { minVolume: 5 }, { bps: 3 }, { minVolume: 'a', bps: 1 }, {}])).toEqual([]);
    expect(normalizeTierTable(undefined)).toEqual([]);
    expect(normalizeTierTable({ minVolume: 0, bps: 10 })).toEqual([]);
    expect(normalizeTierTable('not json')).toEqual([]);
  });

  it('applies the highest rung the volume reaches, else the flat rate', () => {
    const tiered = partner({ residualBps: 300, tierTable: [{ minVolume: 0, bps: 250 }, { minVolume: 25000, bps: 400 }] });
    expect(tierBpsFor(tiered, 40000)).toEqual({ bps: 400, tier: { minVolume: 25000, bps: 400 }, flatBps: 300 });
    expect(tierBpsFor(tiered, 4000).bps).toBe(250);
    expect(tierBpsFor(partner({ tierTable: [{ minVolume: 5000, bps: 250 }] }), 100)).toMatchObject({ bps: 500, tier: null });
    // Volume cannot go negative; a zero-volume month still lands on the 0 rung.
    expect(tierBpsFor(tiered, -500).bps).toBe(250);
    expect(tierBpsFor(partner({ residualBps: null }), 0)).toEqual({ bps: 0, tier: null, flatBps: 0 });
  });
});

describe('residual accrual', () => {
  it('pays bps on what the platform earned, then holds the reserve', () => {
    const row = accrueResidual({
      partner: partner(),
      merchants: [merchant(), merchant({ organizationId: 'org2', grossVolume: 5000, platformFee: 200 })],
      period: PERIOD,
      now: NOW,
    });
    expect(row).toMatchObject({
      partnerId: 'p1',
      period: PERIOD,
      volume: 15000,
      qualifiedVolume: 15000,
      bps: 500,
      gross: 30,
      chargebacks: 0,
      chargebackDeductions: 0,
      reserveHeld: 3,
      reservePercent: DEFAULT_RESERVE_PERCENT,
      net: 27,
      currency: 'USD',
      status: 'CALCULATED',
    });
    expect(row.organizationIds).toEqual(['org1', 'org2']);
    expect(row.notes).toEqual([]);
    expect(row.merchants[0]).toEqual({ organizationId: 'org1', volume: 10000, qualified: true, platformFee: 400, note: 'Qualifying volume.' });
  });

  it('falls back to the current month and the partner id', () => {
    const row = accrueResidual({ partner: partner(), merchants: [], now: NOW });
    expect(row.period).toBe('2026-03');
    expect(row.partnerId).toBe('p1');
    expect(row.net).toBe(0);
    expect(row.notes).toContain('No qualified volume: nothing accrued.');
    expect(accrueResidual({ partner: {}, merchants: [merchant()], period: '2026-02-15' }).period).toBe('2026-02');
  });

  it('applies a tier and says so on the row', () => {
    const row = accrueResidual({
      partner: partner({ tierTable: [{ minVolume: 5000, bps: 400 }, { minVolume: 20000, bps: 600 }] }),
      merchants: [merchant(), merchant({ organizationId: 'org2', grossVolume: 5000, platformFee: 200 })],
      period: PERIOD,
      now: NOW,
    });
    expect(row.bps).toBe(400);
    expect(row.gross).toBe(24);
    expect(row.notes[0]).toBe('Tier 5000.00 applied at 400 bps.');
  });

  it('claws back the fee and the residual on chargebacked volume', () => {
    const row = accrueResidual({
      partner: partner(),
      merchants: [merchant({ chargebacks: 2, chargebackAmount: 150 })],
      period: PERIOD,
      now: NOW,
    });
    // 2 cases at the default $15 fee, plus the 500 bps earned on $150 that came back.
    expect(row).toMatchObject({ gross: 20, chargebacks: 2, chargebackFees: 30, chargebackDeductions: 37.5 });
    expect(row.net).toBe(0);
    expect(row.reserveHeld).toBe(0);
    expect(row.notes[0]).toContain('2 chargeback(s) clawed back 37.50 (30.00 in fees, 7.50 of residual');
    expect(row.notes).toContain('Clawback exceeded the residual: the shortfall carries into the next period.');
    // The month was wiped out by clawback, not by the reserve: no "fully reserved" note.
    expect(row.notes).not.toContain('Fully reserved pending the chargeback window.');
  });

  it('uses an explicit fee bill and a negotiated per-case fee', () => {
    const billed = accrueResidual({ partner: partner(), merchants: [merchant({ chargebacks: 2, chargebackFees: 5 })], period: PERIOD, now: NOW });
    expect(billed.chargebackFees).toBe(5);
    expect(billed).toMatchObject({ chargebackDeductions: 5, reserveHeld: 1.5, net: 13.5 });
    const negotiated = accrueResidual({
      partner: partner(),
      merchants: [merchant({ chargebacks: 3 })],
      period: PERIOD,
      chargebackFee: 25,
      now: NOW,
    });
    expect(negotiated.chargebackFees).toBe(75);
    expect(DEFAULT_CHARGEBACK_FEE).toBe(15);
  });

  it('stops paying a merchant who left before the period', () => {
    const row = accrueResidual({
      partner: partner(),
      merchants: [merchant({ terminatedAt: '2026-01-15' }), merchant({ organizationId: 'org2', terminatedAt: '2026-02-20' })],
      period: PERIOD,
      now: NOW,
    });
    expect(row.volume).toBe(20000);
    expect(row.qualifiedVolume).toBe(10000);
    expect(row.organizationIds).toEqual(['org2']);
    expect(row.merchants[0].note).toBe('Merchant terminated before the period: no residual.');
    // Mid-period departures still settle the month they earned.
    expect(row.merchants[1].note).toBe('Qualifying volume.');
  });

  it('respects the exclusion flags without losing the volume', () => {
    const row = accrueResidual({
      partner: partner(),
      merchants: [
        merchant({ volumeBasis: false }),
        merchant({ organizationId: 'org2', qualified: false }),
        merchant({ organizationId: 'org3', grossVolume: 0, platformFee: 0 }),
        {} as MerchantCostInput,
      ],
      period: PERIOD,
      now: NOW,
    });
    expect(row.organizationIds).toEqual([]);
    expect(row.volume).toBe(20000);
    expect(row.gross).toBe(0);
    expect(row.merchants.map((m) => m.note)).toEqual([
      'Merchant flagged non-volume-basis (transferred account).',
      'Excluded by merchant flag.',
      'No volume in period.',
    ]);
    expect(accrueResidual({ partner: partner(), merchants: [merchant({ volumeBasis: false })], period: PERIOD, ignoreVolumeBasisFlag: true, now: NOW }).net).toBe(18);
  });

  it('clamps the reserve and flags mixed currencies', () => {
    const full = accrueResidual({ partner: partner(), merchants: [merchant()], period: PERIOD, reservePercent: 150, now: NOW });
    expect(full).toMatchObject({ reservePercent: 100, reserveHeld: 20, net: 0 });
    expect(full.notes).toContain('Fully reserved pending the chargeback window.');
    expect(accrueResidual({ partner: partner(), merchants: [merchant()], period: PERIOD, reservePercent: 0, now: NOW })).toMatchObject({ reserveHeld: 0, net: 20 });
    const mixed = accrueResidual({
      partner: partner(),
      merchants: [merchant({ currency: 'usd' }), merchant({ organizationId: 'org2', currency: 'EUR' })],
      period: PERIOD,
      now: NOW,
    });
    expect(mixed.currency).toBe('USD');
    expect(mixed.notes[0]).toContain('Mixed currencies in one accrual (USD, EUR)');
  });
});

describe('payout eligibility', () => {
  const approved = (over: Record<string, any> = {}) => ({ net: 120, gross: 133.33, status: 'APPROVED', period: PERIOD, reserveHeld: 13.33, ...over });

  it('pays an approved accrual from a closed period', () => {
    const view = payoutEligibility({ accrual: approved(), partner: partner(), now: NOW });
    expect(view).toEqual({ payable: true, amount: 120, reasons: [], blockedBy: null, nextReview: 'Next month close.' });
    expect(payoutEligibility({ accrual: approved(), partner: partner(), carriedBalance: 30.5, now: NOW }).amount).toBe(150.5);
  });

  it('blocks on approval state before anything else', () => {
    expect(payoutEligibility({ accrual: approved({ status: 'CALCULATED' }), partner: partner(), now: NOW })).toMatchObject({
      payable: false,
      blockedBy: 'NOT_APPROVED',
      reasons: ['Accrual has not been approved by finance yet.'],
    });
    expect(payoutEligibility({ accrual: approved({ status: 'DISPUTED' }), partner: partner(), now: NOW }).blockedBy).toBe('STATUS');
    expect(payoutEligibility({ accrual: approved({ status: 'DISPUTED' }), partner: partner(), now: NOW }).reasons[0]).toContain('disputed');
    expect(payoutEligibility({ accrual: approved({ status: 'PAID' }), partner: partner(), now: NOW }).reasons[0]).toBe('Accrual already paid.');
    expect(payoutEligibility({ accrual: approved(), partner: partner({ status: 'SUSPENDED' }), now: NOW })).toMatchObject({
      blockedBy: 'PARTNER_INACTIVE',
      reasons: ['Partner is SUSPENDED; payouts are suspended.'],
    });
    expect(ACCRUAL_STATUSES).toEqual(['CALCULATED', 'APPROVED', 'PAID', 'DISPUTED']);
  });

  it('holds a threshold partner until the balance crosses', () => {
    const terms = partner({ paymentTerms: 'ON_THRESHOLD', payoutThreshold: 500 });
    const held = payoutEligibility({ accrual: approved(), partner: terms, now: NOW });
    expect(held).toMatchObject({ payable: false, amount: 0, blockedBy: 'THRESHOLD' });
    expect(held.reasons[0]).toBe('Balance 120.00 is below the 500.00 payout threshold; it carries forward.');
    expect(held.nextReview).toBe('Pays when the balance reaches 500.00.');
    expect(payoutEligibility({ accrual: approved(), partner: terms, carriedBalance: 400, now: NOW })).toMatchObject({ payable: true, amount: 520 });
    // The threshold belongs to ON_THRESHOLD terms; a monthly partner is paid monthly.
    expect(payoutEligibility({ accrual: approved(), partner: partner({ payoutThreshold: 500 }), now: NOW }).payable).toBe(true);
  });

  it('refuses to pay out of a period that has not closed', () => {
    const view = payoutEligibility({ accrual: approved({ period: '2026-03' }), partner: partner(), now: NOW });
    expect(view).toMatchObject({ payable: false, blockedBy: 'PERIOD_NOT_CLOSED', reasons: ['The accrual period has not closed yet.'] });
    expect(payoutEligibility({ accrual: approved({ period: '2026-02' }), partner: partner(), now: new Date('2026-02-28T23:59:58Z') }).blockedBy).toBe('PERIOD_NOT_CLOSED');
    expect(payoutEligibility({ accrual: approved({ net: 0 }), partner: partner(), now: NOW })).toMatchObject({ payable: false, blockedBy: null, amount: 0 });
    expect(payoutEligibility({ accrual: approved(), partner: partner({ paymentTerms: 'QUARTERLY' }), now: NOW }).nextReview).toBe('Next quarter close.');
  });
});

describe('ISV marketplace share', () => {
  const events = (): IsvEventInput[] => [
    { appCode: 'APP_A', organizationId: 'o1', grossAmount: 100 },
    { appCode: 'APP_A', organizationId: 'o2', grossAmount: 60, sharePercent: 10 },
    { appCode: 'APP_B', organizationId: 'o3', grossAmount: 200, refunded: true },
    { appCode: '', organizationId: 'o4', grossAmount: 100 },
    { appCode: 'APP_C', organizationId: 'o5', grossAmount: 0 },
  ];

  it('shares at the partner rate with event and default overrides', () => {
    const shared = isvShare({ partner: partner({ kind: 'ISV', revenueSharePercent: 20, id: 'isv1' }), events: events(), period: PERIOD, now: NOW });
    expect(shared.rows).toHaveLength(3);
    expect(shared.rows[0]).toEqual({
      partnerId: 'isv1',
      appCode: 'APP_A',
      period: PERIOD,
      grossAmount: 100,
      sharePercent: 20,
      netAmount: 20,
      kind: 'SUBSCRIPTION',
      currency: 'USD',
      refunds: 0,
    });
    expect(shared.rows[1]).toMatchObject({ sharePercent: 10, netAmount: 6 });
    expect(shared.rows[2]).toMatchObject({ grossAmount: -200, netAmount: -40, refunds: 200 });
    expect(shared).toMatchObject({ totalGross: -40, totalNet: -14, refundsNet: 40 });
  });

  it('defaults to 15% and honours an explicit zero share', () => {
    expect(isvShare({ partner: partner(), events: events(), period: PERIOD, now: NOW }).rows[0].sharePercent).toBe(15);
    expect(isvShare({ partner: partner(), events: events(), defaultSharePercent: 25, period: PERIOD, now: NOW }).rows[0].sharePercent).toBe(25);
    // A negotiated free listing must not be read as "unset, so use the default".
    const free = isvShare({ partner: partner({ revenueSharePercent: 0 }), events: events(), period: PERIOD, now: NOW });
    expect(free.rows[0].sharePercent).toBe(0);
    // An event-level rate still applies: the partner default of 0 is a default, not a veto.
    expect(free.rows[1].sharePercent).toBe(10);
    expect(free.totalNet).toBe(6);
    expect(isvShare({ partner: partner({ revenueSharePercent: 0 }), events: [events()[0]], period: PERIOD, now: NOW }).totalNet).toBe(0);
    expect(isvShare({ partner: partner({ revenueSharePercent: '-5' }), events: events(), period: PERIOD, now: NOW }).rows[0].sharePercent).toBe(0);
    expect(isvShare({ partner: partner(), events: [], now: NOW })).toEqual({ rows: [], totalGross: 0, totalNet: 0, refundsNet: 0 });
  });

  it('prefers the event period, then the batch, then the event date', () => {
    const shared = isvShare({
      partner: partner(),
      events: [
        { appCode: 'APP_A', organizationId: 'o1', grossAmount: 100, period: '2026-01' },
        { appCode: 'APP_A', organizationId: 'o2', grossAmount: 100, occurredAt: '2026-01-31T23:00:00Z' },
        { appCode: 'APP_A', organizationId: 'o3', grossAmount: 100 },
      ],
      period: PERIOD,
      now: NOW,
    });
    expect(shared.rows.map((r) => r.period)).toEqual(['2026-01', PERIOD, PERIOD]);
  });

  it('settles into one statement line per app and period', () => {
    const shared = isvShare({ partner: partner({ id: 'isv1', revenueSharePercent: 20 }), events: events(), period: PERIOD, now: NOW });
    expect(settleIsvRows(shared.rows)).toEqual([
      { partnerId: 'isv1', period: PERIOD, appCode: 'APP_A', gross: 160, net: 26, events: 2 },
      { partnerId: 'isv1', period: PERIOD, appCode: 'APP_B', gross: -200, net: -40, events: 1 },
    ]);
    expect(settleIsvRows([])).toEqual([]);
    expect(settleIsvRows(null as any)).toEqual([]);
  });
});

describe('partner arithmetic helpers', () => {
  it('splits a residual with a sub-agent', () => {
    expect(splitResidual({ gross: 200, parentId: 'parent', childId: 'child', childSharePercent: 30 })).toEqual([
      { partnerId: 'parent', amount: 140 },
      { partnerId: 'child', amount: 60 },
    ]);
    expect(splitResidual({ gross: 200, parentId: 'parent', childSharePercent: 30 })).toEqual([{ partnerId: 'parent', amount: 200 }]);
    expect(splitResidual({ gross: 200, parentId: 'parent', childId: 'child' })).toEqual([{ partnerId: 'parent', amount: 200 }]);
    expect(splitResidual({ gross: 200, parentId: 'parent', childId: 'child', childSharePercent: 150 })).toEqual([{ partnerId: 'child', amount: 200 }]);
    expect(splitResidual({ gross: -50, parentId: 'parent', childId: 'child', childSharePercent: 50 })).toEqual([
      { partnerId: 'parent', amount: 25 },
      { partnerId: 'child', amount: 25 },
    ]);
    expect(splitResidual({ gross: 0, parentId: 'parent', childId: 'child', childSharePercent: 50 })).toEqual([]);
  });

  it('prices a one-time referral', () => {
    expect(referralCommission({ platformFee: 400, bps: 200 })).toEqual({ perPeriod: 8, months: 1, total: 8, basis: '200 bps of platform fee' });
    expect(referralCommission({ platformFee: 400, flat: 50, months: 3 })).toEqual({ perPeriod: 50, months: 3, total: 150, basis: 'flat commission' });
    expect(referralCommission({ platformFee: 400, bps: 200, months: 0 })).toMatchObject({ months: 1 });
    expect(referralCommission({ platformFee: 400 })).toMatchObject({ total: 0, basis: 'no commission terms on the partner record' });
  });

  it('renders a statement that quotes the reserve it actually used', () => {
    const row = accrueResidual({ partner: partner(), merchants: [merchant()], period: PERIOD, reservePercent: 20, now: NOW });
    expect(residualStatement(row, partner()).lines).toEqual([
      'Period 2026-02',
      'Merchants producing residuals: 1',
      'Qualified volume: 10000.00 USD',
      'Residual rate: 500 bps',
      'Gross residual: 20.00',
      'Reserve held (20%): -4.00',
      'Payable: 16.00 USD',
    ]);
    const clawed = accrueResidual({ partner: partner(), merchants: [merchant({ chargebacks: 2, chargebackAmount: 150 })], period: PERIOD, now: NOW });
    const lines = residualStatement(clawed, partner()).lines;
    expect(lines).toContain('Chargeback clawback: -37.50 (2 cases)');
    expect(lines[lines.length - 1]).toBe('Payable: 0.00 USD');
    expect(residualStatement({ ...row, merchants: [] } as ResidualRow, partner({ tierTable: '[{"minVolume":0,"bps":10}]' })).lines).toContain('Residual rate: 500 bps (tiered)');
  });
});

describe('partner validation', () => {
  it('accepts a coherent set of terms', () => {
    expect(validatePartner(partner())).toEqual({ valid: true, errors: [], warnings: [] });
    expect(PARTNER_KINDS).toEqual(['ISO', 'REFERRAL', 'RESELLER', 'ISV']);
  });

  it('refuses terms that cannot be honoured', () => {
    expect(validatePartner(partner({ kind: 'VARIOUS' })).errors[0]).toContain('Unknown partner kind "VARIOUS"');
    expect(validatePartner(partner({ residualBps: -1 })).errors).toContain('residualBps cannot be negative.');
    expect(validatePartner(partner({ residualBps: 3001 })).errors[0]).toContain('not a credible residual');
    expect(validatePartner(partner({ revenueSharePercent: 120 })).errors).toContain('revenueSharePercent must be between 0 and 100.');
    expect(validatePartner(partner({ payoutThreshold: -5 })).errors).toContain('payoutThreshold cannot be negative.');
    expect(validatePartner(partner({ tierTable: '[]' })).errors[0]).toContain('no usable { minVolume, bps } rows');
    expect(validatePartner(partner({ paymentTerms: 'WEEKLY' })).errors[0]).toContain('paymentTerms must be MONTHLY');
  });

  it('flags economics that will surprise someone later', () => {
    expect(validatePartner(partner({ tierTable: [{ minVolume: 0, bps: 400 }, { minVolume: 10000, bps: 300 }] })).warnings).toContain(
      'Tier 2 pays fewer bps than tier 1; escalating ladders normally increase.',
    );
    expect(validatePartner(partner({ tierTable: [{ minVolume: 5000, bps: 400 }] })).warnings).toContain(
      'First tier starts above zero; volume below it falls back to the flat residualBps.',
    );
    expect(validatePartner({ ...partner({ residualBps: null }), kind: 'ISV' } as PartnerLike).warnings).toContain('An ISV with no revenueSharePercent will accrue nothing.');
    expect(validatePartner(partner({ residualBps: 0 })).warnings).toContain('An ISO with no residual rate has no economics; confirm this is intentional.');
  });

  it('refuses a typo instead of reading it as zero', () => {
    const typo = validatePartner(partner({ residualBps: 'four hundred', payoutThreshold: 'soon' }));
    expect(typo.valid).toBe(false);
    expect(typo.errors).toContain('residualBps is not a number ("four hundred").');
    expect(typo.errors).toContain('payoutThreshold is not a number ("soon").');
    expect(validatePartner(partner({ residualBps: '', revenueSharePercent: null })).valid).toBe(true);
  });
});

describe('ageing', () => {
  const accruals = [
    { partnerId: 'p1', period: '2026-02', net: 100, status: 'APPROVED', approvedAt: daysAgo(10) },
    { partnerId: 'p2', period: '2026-01', net: 200, status: 'APPROVED', approvedAt: daysAgo(60) },
    { partnerId: 'p3', period: '2026-01', net: 300, status: 'APPROVED', approvedAt: daysAgo(100) },
    { partnerId: 'p4', period: '2025-12', net: 400, status: 'APPROVED', approvedAt: daysAgo(200) },
    { partnerId: 'p5', period: '2026-02', net: 999, status: 'PAID', approvedAt: daysAgo(20) },
    { partnerId: 'p6', period: '2026-02', net: 0, status: 'APPROVED', approvedAt: daysAgo(200) },
  ];

  it('buckets approved-but-unpaid balances by band', () => {
    const view = aging(accruals, { now: NOW });
    expect(view).toMatchObject({ current: 100, over30: 200, over60: 300, over90: 400, total: 1000, bandDays: AGING_DAYS });
    expect(view.items).toEqual([
      { partnerId: 'p2', period: '2026-01', amount: 200, days: 60 },
      { partnerId: 'p3', period: '2026-01', amount: 300, days: 100 },
      { partnerId: 'p4', period: '2025-12', amount: 400, days: 200 },
    ]);
  });

  it('follows the tenant band and ignores what is not owed', () => {
    expect(aging(accruals, { now: NOW, days: 20 })).toMatchObject({ current: 100, over30: 0, over60: 200, over90: 700, bandDays: 20 });
    expect(aging([{ partnerId: 'p7', net: 50, status: 'approved' }], { now: NOW })).toMatchObject({ current: 50, total: 50, items: [] });
    expect(aging([], { now: NOW })).toMatchObject({ current: 0, total: 0, items: [] });
    expect(aging(null as any, { now: NOW }).total).toBe(0);
  });
});

describe('portfolio', () => {
  const partners = [partner({ id: 'p1' }), partner({ id: 'p2', kind: 'REFERRAL' }), partner({ id: 'p3', kind: 'ISV' })];
  const accruals = [
    { partnerId: 'p1', period: '2026-01', net: 100, qualifiedVolume: 5000, organizationIds: ['a', 'b'] },
    { partnerId: 'p1', period: '2026-02', net: 200, qualifiedVolume: 10000, organizationIds: ['b', 'c'] },
    { partnerId: 'p2', period: '2026-02', net: 50, qualifiedVolume: 0, organizationIds: [] },
    { partnerId: 'p3', period: '2025-11', net: 80, qualifiedVolume: 2000, organizationIds: ['z'] },
  ];

  it('summarises the book over a window and ranks by earnings', () => {
    const view = partnerPortfolio(partners, accruals, { now: NOW });
    expect(view.window).toEqual(['2026-03', '2026-02', '2026-01']);
    expect(view.partners).toBe(3);
    expect(view.totalNet).toBe(350);
    expect(view.concentration).toBe(85.71);
    expect(view.totalMerchants).toBe(3);
    expect(view.rows.map((r) => [r.partnerId, r.net, r.volume, r.bps, r.merchants])).toEqual([
      ['p1', 300, 15000, 200, 3],
      ['p2', 50, 0, 0, 0],
      ['p3', 0, 0, 0, 0],
    ]);
    expect(view.rows.map((r) => r.kind)).toEqual(['ISO', 'REFERRAL', 'ISV']);
  });

  it('calls dormancy on its own horizon, not the report window', () => {
    const view = partnerPortfolio(partners, accruals, { now: NOW });
    expect(view.dormantAfterMonths).toBe(DORMANT_MONTHS);
    // p2 earned nothing in the window; p3 is outside the window but inside six months.
    expect(view.rows.find((r) => r.partnerId === 'p2')?.dormant).toBe(true);
    expect(view.rows.find((r) => r.partnerId === 'p3')?.dormant).toBe(false);
    expect(view.dormant).toBe(1);
    // Shrink the horizon and everyone who missed this month looks dormant.
    expect(partnerPortfolio(partners, accruals, { now: NOW, dormantMonths: 1 }).dormant).toBe(3);
  });

  it('survives an empty console', () => {
    expect(partnerPortfolio([], [], { now: NOW })).toMatchObject({ partners: 0, totalNet: 0, concentration: 0, dormant: 0, rows: [] });
    expect(partnerPortfolio(null as any, null as any, { now: NOW }).window).toHaveLength(3);
    // A zero-month window is nonsense; the current month always counts.
    expect(partnerPortfolio(partners, accruals, { now: NOW, months: 0 }).window).toHaveLength(1);
  });
});
