import { describe, it, expect } from 'vitest';
import {
  CARD_BRANDS,
  PRICING_MODELS,
  RATE_FIELDS,
  ancillaryFees,
  auditRateHistory,
  compareMonthly,
  costBreakdown,
  diffPlans,
  estimateInterchange,
  fixedMonthlyCharges,
  governingPlan,
  isCardPresent,
  normalizeBrand,
  normalizeCardType,
  normalizeEntry,
  planActiveOn,
  planInputFrom,
  planSavings,
  periodKey,
  qualifiedTier,
  rollupStatement,
  tierForVolume,
  type EntryClass,
  type PlanInput,
  type PlanVersionLike,
} from '../src/services/processingPricing';

// ─── Processing pricing + cost transparency (§ payments-operations gap) ─────
// This module is the arithmetic behind "here is exactly what acceptance cost
// you". It feeds the merchant statement, the plan-comparison screen and the
// interchange estimate on a receipt, so a drift here is a drift in a number a
// merchant is billed against. The rates themselves are an indicative model, not
// the network tables — which is why `estimated: true` is pinned below: a caller
// that presents these figures as billed truth is misusing the module.

const plus = (over: Partial<PlanInput> = {}): PlanInput => ({
  model: 'INTERCHANGE_PLUS',
  markupBps: 50,
  perTransaction: 0.1,
  ...over,
});

const charge = (over: Record<string, unknown> = {}) => ({
  amount: 100,
  brand: 'VISA',
  cardType: 'CREDIT',
  entry: 'CHIP',
  ...over,
});

describe('normalisation', () => {
  it('maps the strings a terminal actually sends onto one of eight brands', () => {
    expect(normalizeBrand('Visa Debit')).toBe('VISA');
    expect(normalizeBrand('MC')).toBe('MASTERCARD');
    expect(normalizeBrand('american express')).toBe('AMEX');
    expect(normalizeBrand('Diners Club')).toBe('DINERS');
    expect(normalizeBrand('UnionPay')).toBe('UNIONPAY');
    // An unknown brand must not silently inherit Visa's economics.
    expect(normalizeBrand('Carte Bancaire')).toBe('OTHER');
    expect(normalizeBrand(null)).toBe('OTHER');
    expect(CARD_BRANDS).toContain('UNIONPAY');
  });

  it('defaults an unlabelled card to credit and reads commercial from the aliases', () => {
    expect(normalizeCardType('debit')).toBe('DEBIT');
    expect(normalizeCardType('prepaid')).toBe('PREPAID');
    expect(normalizeCardType('Purchasing')).toBe('COMMERCIAL');
    expect(normalizeCardType('B2B')).toBe('COMMERCIAL');
    expect(normalizeCardType(undefined)).toBe('CREDIT');
  });

  it('classifies entry mode, falling back to e-commerce', () => {
    expect(normalizeEntry('tap_to_pay')).toBe('CONTACTLESS');
    expect(normalizeEntry('inserted')).toBe('CHIP');
    expect(normalizeEntry('magstripe')).toBe('SWIPE');
    expect(normalizeEntry('MOTO')).toBe('MANUAL');
    expect(normalizeEntry('vault_token')).toBe('TOKEN');
    expect(normalizeEntry('')).toBe('ECOMMERCE');
  });

  it('knows which entries happened at the counter', () => {
    const present: EntryClass[] = ['CONTACTLESS', 'CHIP', 'SWIPE'];
    const absent: EntryClass[] = ['MANUAL', 'ECOMMERCE', 'TOKEN'];
    expect(present.every((e) => isCardPresent(e))).toBe(true);
    expect(absent.every((e) => !isCardPresent(e))).toBe(true);
  });
});

describe('estimateInterchange', () => {
  it('applies the regulated-debit cap instead of the published table', () => {
    const est = estimateInterchange(charge({ cardType: 'DEBIT', regulated: true }) as never);
    expect(est).toEqual({ bps: 21, fixed: 0.05, basis: 'REGULATED_DEBIT_CAPPED' });
    // Same card, unregulated issuer: the interchange is an order of magnitude up.
    expect(estimateInterchange(charge({ cardType: 'DEBIT' }) as never).bps).toBe(190);
  });

  it('prices a small-ticket debit on the compensation programme', () => {
    expect(estimateInterchange(charge({ cardType: 'DEBIT', amount: 3.99 }) as never).basis).toBe('SMALL_TICKET_DEBIT');
    expect(estimateInterchange(charge({ cardType: 'DEBIT', amount: 40 }) as never).basis).not.toBe('SMALL_TICKET_DEBIT');
  });

  it('penalises keyed entry and rewards richer data', () => {
    const chip = estimateInterchange(charge());
    const keyed = estimateInterchange(charge({ entry: 'MANUAL' }) as never);
    const levelThree = estimateInterchange(charge({ level: 3 }) as never);
    expect(keyed.bps - chip.bps).toBe(40);
    expect(chip.bps - levelThree.bps).toBe(30);
  });

  it('ignores entry-mode discounts on Amex but still adds cross-border', () => {
    const amex = estimateInterchange(charge({ brand: 'AMEX', entry: 'MANUAL' }) as never);
    expect(amex.bps).toBe(245);
    const xb = estimateInterchange(charge({ crossBorder: true }) as never);
    expect(xb.bps - chipBps()).toBe(120);
    expect(xb.basis).toContain('_XB');
  });

  it('never returns a negative rate no matter how many discounts stack', () => {
    const est = estimateInterchange(charge({ brand: 'UNIONPAY', entry: 'CHIP', level: 3 }) as never);
    expect(est.bps).toBeGreaterThanOrEqual(0);
  });
});

const chipBps = () => estimateInterchange(charge()).bps;

describe('costBreakdown', () => {
  it('decomposes an interchange-plus charge into the four billed components', () => {
    const view = costBreakdown(plus(), charge() as never);
    expect(view.interchange).toBe(1.76);   // 176 bps of 100.00
    expect(view.scheme).toBe(0.13);        // Visa assessment 13 bps
    expect(view.acquirerFee).toBe(0.05);   // 5 bps acquirer
    expect(view.platformFee).toBeCloseTo(0.6, 10); // 50 bps markup + 10c
    expect(view.totalCost).toBe(2.54);
    expect(view.effectiveBps).toBe(254);
    expect(view.effectiveRatePercent).toBe(2.54);
    expect(view.estimated).toBe(true);
    expect(view.currency).toBe('USD');
  });

  it('keeps the components summing to the total under every pricing model', () => {
    for (const model of PRICING_MODELS) {
      const view = costBreakdown(plus({ model }), charge() as never);
      const parts = view.interchange + view.scheme + view.acquirerFee + view.platformFee;
      // A cent of allocation rounding is tolerated; a drifting total is not.
      expect(Math.abs(parts - view.totalCost) < 0.011, `${model}: ${parts} vs ${view.totalCost}`).toBe(true);
    }
  });

  it('reports a flat rate as an allocation, not as network truth', () => {
    const view = costBreakdown(plus({ model: 'FLAT', flatRatePercent: 2.9, flatPerTransaction: 0.15 }), charge() as never);
    expect(view.totalCost).toBe(3.05);
    expect(view.markupBps).toBe(290);
    // The per-transaction add-on is inside the flat total, never bolted on twice.
    expect(view.platformFee).toBeLessThan(view.totalCost);
  });

  it('buckets a tiered charge and prices the bucket', () => {
    const qualified = costBreakdown(plus({ model: 'TIERED', qualifiedRatePercent: 1.9 }), charge() as never);
    expect(qualified.tierLabel).toBe('QUALIFIED');
    expect(qualified.totalCost).toBeCloseTo(1.9 + 0.1, 2);
    const keyed = costBreakdown(plus({ model: 'TIERED', otherRatePercent: 3.2 }), charge({ entry: 'MANUAL' }) as never);
    expect(keyed.tierLabel).toBe('OTHER');
    expect(keyed.totalCost).toBeCloseTo(3.2 + 0.1, 2);
  });

  it('charges membership at cost plus the acquirer basis points', () => {
    const view = costBreakdown(plus({ model: 'MEMBERSHIP', markupBps: 0, perTransaction: 0.12 }), charge() as never);
    expect(view.acquirerFee).toBe(0.04);
    expect(view.platformFee).toBeCloseTo(0.12, 10);
    expect(view.markupBps).toBe(0);
  });

  it('walks the auto-discount ladder by month-to-date volume', () => {
    const ladder = [
      { upTo: 10_000, markupBps: 60, label: 'starter' },
      { upTo: 50_000, markupBps: 40, label: 'growth' },
      { upTo: null, markupBps: 20, label: 'enterprise' },
    ];
    expect(costBreakdown(plus({ volumeTiers: ladder }), charge({ monthlyVolume: 5_000 }) as never).tierLabel).toBe('starter');
    expect(costBreakdown(plus({ volumeTiers: ladder }), charge({ monthlyVolume: 20_000 }) as never).tierLabel).toBe('growth');
    expect(costBreakdown(plus({ volumeTiers: ladder }), charge({ monthlyVolume: 900_000 }) as never).tierLabel).toBe('enterprise');
  });

  it('prices a zero-amount authorisation without dividing by zero', () => {
    const view = costBreakdown(plus(), charge({ amount: 0 }) as never);
    expect(view.totalCost).toBe(0.1);   // only the per-transaction fee survives
    expect(view.effectiveBps).toBe(0);
    expect(view.effectiveRatePercent).toBe(0);
  });

  it('refuses an unknown model and prices it as interchange-plus instead', () => {
    const stray = costBreakdown(plus({ model: 'FREEMIUM' as never }), charge() as never);
    expect(stray.totalCost).toBe(costBreakdown(plus({ model: 'INTERCHANGE_PLUS' }), charge() as never).totalCost);
  });
});

describe('qualifiedTier', () => {
  it('sorts a card-present consumer credit as qualified', () => {
    expect(qualifiedTier({ brand: 'VISA', cardType: 'CREDIT', entry: 'CHIP', level: 1 })).toBe('QUALIFIED');
  });

  it('demotes what the network will not qualify', () => {
    expect(qualifiedTier({ brand: 'VISA', cardType: 'CREDIT', entry: 'ECOMMERCE', level: 1 })).toBe('OTHER');
    expect(qualifiedTier({ brand: 'AMEX', cardType: 'CREDIT', entry: 'CHIP', level: 1 })).toBe('MID');
    expect(qualifiedTier({ brand: 'VISA', cardType: 'PREPAID', entry: 'CHIP', level: 1 })).toBe('MID');
    expect(qualifiedTier({ brand: 'VISA', cardType: 'COMMERCIAL', entry: 'CHIP', level: 2 })).toBe('MID');
    expect(qualifiedTier({ brand: 'VISA', cardType: 'COMMERCIAL', entry: 'CHIP', level: 3 })).toBe('QUALIFIED');
  });
});

describe('volume tiers', () => {
  it('picks the first ceiling the volume fits under', () => {
    const tiers = [{ upTo: 100, markupBps: 10 }, { upTo: 50, markupBps: 20 }];
    expect(tierForVolume(tiers, 60)?.markupBps).toBe(10);
    expect(tierForVolume(tiers, 40)?.markupBps).toBe(20);
  });

  it('returns null rather than a fabricated discount', () => {
    expect(tierForVolume(null, 1000)).toBeNull();
    expect(tierForVolume([], 1000)).toBeNull();
    expect(tierForVolume([{ markupBps: NaN }], 1000)).toBeNull();
  });

  it('treats an absent ceiling as unbounded', () => {
    expect(tierForVolume([{ upTo: 10, markupBps: 40 }, { markupBps: 20 }], 500)?.markupBps).toBe(20);
  });
});

describe('monthly comparison', () => {
  const month = { volume: 10_000, transactions: 100, batches: 30, cardPresentShare: 100 };

  it('uses the same per-charge arithmetic a real transaction gets', () => {
    const plan = plus({ model: 'FLAT', flatRatePercent: 2.9, flatPerTransaction: 0.1, batchFee: 0.05 });
    const view = compareMonthly(plan, month);
    expect(view.averageTicket).toBe(100);
    expect(view.processingCost).toBe(300);
    expect(view.fixedCost).toBe(1.5);
    expect(view.totalCost).toBe(301.5);
    expect(view.effectiveRatePercent).toBe(3.02);
  });

  it('splits the traffic between counter and keyed entry', () => {
    // No explicit flat per-transaction figure: the model prices a counter dip and
    // a keyed entry differently, which is what this split has to reveal.
    const plan = plus({ model: 'FLAT', flatRatePercent: 2.9 });
    const all = compareMonthly(plan, { ...month, cardPresentShare: 100 });
    const none = compareMonthly(plan, { ...month, cardPresentShare: 50 });
    expect(all.totalCost).toBe(300);
    expect(none.totalCost).toBeGreaterThan(all.totalCost);
  });

  it('sums recurring charges separately from processing', () => {
    expect(fixedMonthlyCharges({ model: 'FLAT', monthlyFee: 20, pciFee: 1, statementFee: 0.25 })).toBe(21.25);
  });

  it('states the saving as a signed figure, not a marketing claim', () => {
    const savings = planSavings(
      plus({ model: 'FLAT', flatRatePercent: 2.9, flatPerTransaction: 0.1 }),
      plus({ model: 'INTERCHANGE_PLUS', markupBps: 50, perTransaction: 0.1 }),
      month,
    );
    expect(savings.savings).toBeGreaterThan(0);
    expect(savings.savings).toBeCloseTo(savings.current.totalCost - savings.candidate.totalCost, 2);
    expect(savings.savingsPercent).toBeGreaterThan(0);
  });

  it('reports zero percent when the current plan costs nothing to compare against', () => {
    const savings = planSavings(plus(), plus(), { volume: 0, transactions: 0 });
    expect(savings.current.totalCost).toBe(0);
    expect(savings.savingsPercent).toBe(0);
  });
});

describe('rate-history integrity', () => {
  const version = (over: Partial<PlanVersionLike> = {}): PlanVersionLike => ({
    version: 1,
    model: 'INTERCHANGE_PLUS',
    markupBps: 50,
    perTransaction: 0.1,
    effectiveFrom: '2026-01-01',
    ...over,
  });

  it('diffs only the fields that moved, in the direction they moved', () => {
    const changes = diffPlans(version({ markupBps: 50, pciFee: 1 }), version({ markupBps: 70, pciFee: 0 }));
    expect(changes.map((c) => c.field).sort()).toEqual(['markupBps', 'pciFee']);
    expect(changes.find((c) => c.field === 'markupBps')?.direction).toBe('INCREASE');
    expect(changes.find((c) => c.field === 'pciFee')?.direction).toBe('DECREASE');
    expect(diffPlans(version(), version())).toEqual([]);
  });

  it('covers every paid term the plan can carry', () => {
    const fields = ['markupBps', 'perTransaction', 'monthlyFee', 'pciFee', 'statementFee', 'batchFee', 'chargebackFee'];
    expect([...RATE_FIELDS].sort()).toEqual(fields.sort());
  });

  it('treats a model change that lowered the markup as a decrease, not a breach', () => {
    const changes = diffPlans(version({ model: 'INTERCHANGE_PLUS', markupBps: 80 }), version({ model: 'FLAT', markupBps: 40 }));
    expect(changes).toHaveLength(1);
    expect(changes[0].direction).toBe('DECREASE');
  });

  it('flags an unacknowledged increase and lets a decrease through', () => {
    const history = [
      version({ version: 1, effectiveFrom: '2026-01-01' }),
      version({ version: 2, effectiveFrom: '2026-03-01', markupBps: 90 }),
    ];
    const audit = auditRateHistory(history);
    expect(audit.clean).toBe(false);
    expect(audit.findings[0].reason).toBe('NOT_ACKNOWLEDGED');
    expect(audit.increases).toBe(1);

    const lowered = [history[0], version({ version: 2, effectiveFrom: '2026-03-01', markupBps: 30 })];
    expect(auditRateHistory(lowered).clean).toBe(true);
    expect(auditRateHistory(lowered).decreases).toBe(1);
  });

  it('accepts an acknowledgement given after the change took effect', () => {
    const history = [
      version({ version: 1, effectiveFrom: '2026-01-01' }),
      version({ version: 2, effectiveFrom: '2026-03-01', markupBps: 90, acknowledgedAt: '2026-03-15' }),
    ];
    expect(auditRateHistory(history).clean).toBe(true);
  });

  it('names an early signature for what it is: acknowledged before effective', () => {
    const history = [
      version({ version: 1, effectiveFrom: '2026-01-01' }),
      version({ version: 2, effectiveFrom: '2026-03-01', markupBps: 90, acknowledgedAt: '2026-02-01' }),
    ];
    expect(auditRateHistory(history).findings[0].reason).toBe('ACKNOWLEDGED_BEFORE_EFFECTIVE');
  });
});

describe('plan currency in time', () => {
  const v1 = { version: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-06-30' };
  const v2 = { version: 2, effectiveFrom: '2026-07-01' };

  it('honours both endpoints of an effective window', () => {
    expect(planActiveOn(v1, new Date('2026-01-01'))).toBe(true);
    expect(planActiveOn(v1, new Date('2026-06-30'))).toBe(true);
    expect(planActiveOn(v1, new Date('2026-07-01'))).toBe(false);
    expect(planActiveOn({ effectiveFrom: '2026-01-01' }, new Date('2025-12-31'))).toBe(false);
  });

  it('breaks an overlap on the higher version', () => {
    const overlapping = [{ version: 3, effectiveFrom: '2026-07-01' }, v2];
    expect(governingPlan(overlapping, new Date('2026-08-01'))?.version).toBe(3);
  });

  it('returns null when no agreement was in force', () => {
    expect(governingPlan([v1], new Date('2027-01-01'))).toBeNull();
    expect(governingPlan([], new Date())).toBeNull();
  });
});

describe('statement rollup', () => {
  const lines = [
    { amount: 100, interchange: 1.76, scheme: 0.13, acquirerFee: 0.05, platformFee: 0.6, totalCost: 2.54, cardBrand: 'visa', level: 1, entry: 'CHIP' },
    { amount: 50, interchange: 0.5, scheme: 0.06, acquirerFee: 0.03, platformFee: 0.3, totalCost: 0.89, cardBrand: 'AMEX', level: 2, entry: 'MANUAL' },
  ];

  it('adds the components up and ranks the brands by volume', () => {
    const roll = rollupStatement(lines, { period: '2026-05' });
    expect(roll.period).toBe('2026-05');
    expect(roll.transactions).toBe(2);
    expect(roll.gross).toBe(150);
    expect(roll.interchange).toBe(2.26);
    expect(roll.totalCost).toBe(3.43);
    expect(roll.effectiveRatePercent).toBe(2.29);
    expect(roll.byBrand.map((b) => b.brand)).toEqual(['VISA', 'AMEX']);
    expect(roll.byLevel[2].transactions).toBe(1);
  });

  it('quantifies the avoidable cost of thin data and keyed entry', () => {
    const roll = rollupStatement(lines);
    // 100 at the 20bps L2 uplift, plus 50 at the 30bps card-not-present uplift.
    expect(roll.downgradeCost).toBe(0.35);
  });

  it('derives a line total from its parts when none was stored', () => {
    const roll = rollupStatement([{ amount: 10, interchange: 0.1, scheme: 0.02, acquirerFee: 0.01, platformFee: 0.2 }]);
    expect(roll.totalCost).toBeCloseTo(0.33, 10);
  });

  it('returns an empty but well-formed rollup for a month with nothing in it', () => {
    const roll = rollupStatement([]);
    expect(roll.transactions).toBe(0);
    expect(roll.gross).toBe(0);
    expect(roll.effectiveRatePercent).toBe(0);
    expect(roll.byBrand).toEqual([]);
    expect(roll.period).toMatch(/^\d{4}-\d{2}$/);
  });
});

describe('period keys and ancillary fees', () => {
  it('keys a period by UTC year-month', () => {
    expect(periodKey(new Date(Date.UTC(2026, 4, 17)))).toBe('2026-05');
    expect(periodKey(new Date('nonsense'))).toBe('UNKNOWN');
  });

  it('prices the fee events that surprise merchants most', () => {
    const plan = plus({ chargebackFee: 15, batchFee: 0.05, statementFee: 0.25, pciFee: 1 });
    expect(ancillaryFees(plan, { chargebacks: 2, batches: 30, statements: 2, pciMonths: 12 })).toBe(44);
    expect(ancillaryFees(plan, { chargebacks: -5 })).toBe(0);
    expect(ancillaryFees(plan, {})).toBe(0);
  });
});

describe('planInputFrom', () => {
  it('coerces stored decimals and strings into arithmetic-safe numbers', () => {
    const plan = planInputFrom({ model: 'flat', markupBps: '50', perTransaction: null, monthlyFee: 10 });
    expect(plan.model).toBe('FLAT');
    expect(plan.markupBps).toBe(50);
    expect(plan.perTransaction).toBe(0);
    expect(plan.monthlyFee).toBe(10);
  });

  it('reads a NaN rate as zero rather than letting it poison a comparison', () => {
    expect(planInputFrom({ markupBps: 'not-a-number' }).markupBps).toBe(0);
    expect(costBreakdown(planInputFrom({ markupBps: 'oops' }), charge() as never).totalCost).toBeGreaterThan(0);
  });

  it('leaves an unconfigured optional rate absent', () => {
    const plan = planInputFrom({ model: 'FLAT' });
    expect('flatRatePercent' in plan).toBe(false);
    expect(planInputFrom({ flatRatePercent: 2.5 }).flatRatePercent).toBe(2.5);
  });

  it('falls back to the caller defaults when the row is empty', () => {
    expect(planInputFrom(null, { model: 'MEMBERSHIP', markupBps: 0 }).model).toBe('MEMBERSHIP');
    expect(planInputFrom(undefined).model).toBe('INTERCHANGE_PLUS');
  });
});
