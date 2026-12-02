import { describe, it, expect } from 'vitest';
import {
  DEFAULT_CASHBACK,
  DEFAULT_CHECK_CONFIG,
  PARTIAL_PROGRAMS,
  RESTRICTED_TENDERS,
  decideCheckAcceptance,
  evaluateCashBack,
  itemEligibility,
  splitForProgram,
  tenderCatalogue,
  tenderMessageFor,
  validateSplitTenders,
  type EligibilityInput,
} from '../src/services/tenderRules';

// ─── RESTRICTED & GUARANTEED TENDERS ────────────────────────────────────────
// Benefit cards are the one place where a POS mistake is a federal problem rather
// than a refund: SNAP cannot pay for hot food or non-food (7 CFR 278.2), FSA/HSA
// cannot pay for anything outside 213(d) without substantiation, and SNAP *food*
// benefits can never become cash. The register has to know the split before the
// customer is at the PIN pad, so every verdict here is asserted exactly.

const item = (over: Partial<EligibilityInput> = {}): EligibilityInput => ({ name: 'Whole Milk 1gal', category: 'Dairy', price: 4.5, quantity: 1, ...over });
const money = (value: number) => Math.round(value * 100) / 100;

describe('programme catalogue', () => {
  it('lists every restricted tender once and flags the benefit-only ones', () => {
    expect(RESTRICTED_TENDERS).toHaveLength(13);
    expect(new Set(RESTRICTED_TENDERS).size).toBe(RESTRICTED_TENDERS.length);
    expect(PARTIAL_PROGRAMS).toEqual(['EBT_SNAP', 'WIC', 'FSA', 'HSA', 'MEDICAID']);
  });

  it('describes each tender for the register screens', () => {
    const catalogue = tenderCatalogue();
    expect(catalogue).toHaveLength(RESTRICTED_TENDERS.length);
    expect(catalogue.map((row) => row.kind)).toEqual([...RESTRICTED_TENDERS]);
    expect(catalogue.every((row) => row.label && row.note)).toBe(true);
    // PIN pads: benefit cards and cash back need one, paper items and stored value do not.
    expect(catalogue.filter((row) => row.requiresPinPad).map((row) => row.kind))
      .toEqual(['EBT_SNAP', 'EBT_CASH', 'WIC', 'FSA', 'HSA', 'MEDICAID', 'CASH_BACK']);
    expect(catalogue.find((row) => row.kind === 'EBT_CASH')?.partial).toBe(false);
    expect(catalogue.find((row) => row.kind === 'EBT_SNAP')?.partial).toBe(true);
  });
});

describe('itemEligibility: SNAP', () => {
  it('takes the merchant override as the authority and says it is not inferred', () => {
    const yes = itemEligibility(item({ name: 'Bleach', snapEligible: true }), 'EBT_SNAP');
    expect(yes).toMatchObject({ eligible: true, inferred: false, rule: 'merchant override', amount: 4.5 });
    const no = itemEligibility(item({ name: 'Cheddar 8oz', snapEligible: false }), 'EBT_SNAP');
    expect(no).toMatchObject({ eligible: false, inferred: false, reason: 'Marked ineligible by the merchant.' });
  });

  it('refuses alcohol, tobacco, tips and delivery before anything else', () => {
    for (const over of [
      { name: 'Cabernet 750ml', alcohol: false, category: 'Wine' },
      { name: 'Cigarettes', tobacco: false, category: 'Tobacco' },
    ]) {
      expect(itemEligibility(item(over), 'EBT_SNAP').eligible).toBe(false);
    }
    expect(itemEligibility(item({ snapEligible: true, alcohol: true }), 'EBT_SNAP'))
      .toMatchObject({ eligible: false, reason: 'Alcohol is ineligible.' });
    expect(itemEligibility(item({ snapEligible: true, isTip: true }), 'EBT_SNAP').reason).toBe('Tips are not a benefit-eligible purchase.');
    expect(itemEligibility(item({ snapEligible: true, isDelivery: true }), 'EBT_SNAP').reason).toBe('Delivery fees are excluded from benefit programs.');
  });

  it('blocks hot prepared food but offers the fix', () => {
    const verdict = itemEligibility(item({ name: 'Fried Chicken', category: 'Hot Foods', preparationState: 'HOT' }), 'EBT_SNAP');
    expect(verdict).toMatchObject({ eligible: false, reason: 'Hot food at point of sale is not SNAP-eligible.' });
    expect(verdict.fix).toContain('cold');
  });

  it('infers eligibility from the catalogue words and admits it', () => {
    const bread = itemEligibility(item({ name: 'Sourdough Bread', category: 'Bakery' }), 'EBT_SNAP');
    expect(bread).toMatchObject({ eligible: true, inferred: true });
    expect(bread.fix).toContain('catalogue');
    const soap = itemEligibility(item({ name: 'Bar Soap', category: 'Household' }), 'EBT_SNAP');
    expect(soap).toMatchObject({ eligible: false, inferred: true, reason: 'Non-food or ineligible item.' });
  });

  it('will not let an unclassified line ride on a benefit card', () => {
    const verdict = itemEligibility(item({ name: 'Widget 3000', category: 'Misc' }), 'EBT_SNAP');
    expect(verdict).toMatchObject({ eligible: false, inferred: true, reason: 'Item is unclassified; SNAP cannot pay for it.' });
    expect(verdict.fix).toContain('Tag the item');
  });

  it('prices the verdict by price x quantity', () => {
    expect(itemEligibility(item({ price: 4.5, quantity: 3 }), 'EBT_SNAP').amount).toBe(13.5);
    expect(itemEligibility(item({ price: 4.5, quantity: 0 }), 'EBT_SNAP').amount).toBe(4.5);
    expect(itemEligibility(item({ price: null }), 'EBT_SNAP').amount).toBe(0);
  });
});

describe('itemEligibility: WIC', () => {
  it('only guesses inside the common approved-food families', () => {
    const formula = itemEligibility(item({ name: 'Infant Formula 12oz' }), 'WIC');
    expect(formula).toMatchObject({ eligible: true, inferred: true });
    expect(formula.reason).toContain('state AFL');
    const soda = itemEligibility(item({ name: 'Cola 2L' }), 'WIC');
    expect(soda).toMatchObject({ eligible: false, fix: 'Add the WIC flag to the item.' });
  });

  it('honours the state approved-food list flag over inference', () => {
    expect(itemEligibility(item({ name: 'Cereal', wicEligible: false }), 'WIC'))
      .toMatchObject({ eligible: false, inferred: false, reason: 'Not on the state WIC approved list.' });
  });
});

describe('itemEligibility: FSA / HSA', () => {
  it('reads SIGIS before guessing from the product name', () => {
    expect(itemEligibility(item({ name: 'Sunscreen SPF 50', sigisCode: 'SUBSTANTIATION REQUIRED' }), 'FSA'))
      .toMatchObject({ eligible: false, rule: 'SIGIS IIAS', fix: 'Attach an LMN or take another tender then submit for reimbursement.' });
    expect(itemEligibility(item({ name: 'Massager', sigisCode: 'INELIGIBLE' }), 'FSA').reason).toBe('Listed ineligible in SIGIS.');
    expect(itemEligibility(item({ name: 'Glucose Meter', sigisCode: 'MEDICAL SUPPLY' }), 'HSA'))
      .toMatchObject({ eligible: true, inferred: false, rule: 'SIGIS IIAS' });
  });

  it('treats a prescription as qualified without any classification work', () => {
    expect(itemEligibility(item({ name: 'Amoxicillin', rxNumber: 'RX-4471' }), 'FSA'))
      .toMatchObject({ eligible: true, inferred: false, rule: 'IRS 213(b) / SIGIS' });
    expect(itemEligibility(item({ name: 'Consultation', serviceType: 'DRUG' }), 'HSA'))
      .toMatchObject({ eligible: true, reason: 'Medical drug category.' });
  });

  it('guesses medical from the name but demands substantiation', () => {
    const verdict = itemEligibility(item({ name: 'Contact Lens Solution' }), 'FSA');
    expect(verdict).toMatchObject({ eligible: true, inferred: true });
    expect(verdict.fix).toContain('SIGIS');
  });

  it('refuses OTC without a prescription and says why', () => {
    expect(itemEligibility(item({ name: 'Ibuprofen', otcWithoutRx: true }), 'FSA'))
      .toMatchObject({ eligible: false, rule: 'IRS 213(b)(3)' });
  });

  it('shares one merchant classification between FSA and HSA', () => {
    for (const program of ['FSA', 'HSA'] as const) {
      expect(itemEligibility(item({ name: 'Ibuprofen', fsaEligible: true }), program)).toMatchObject({ eligible: true, inferred: false });
      expect(itemEligibility(item({ name: 'Charged Cursor', fsaEligible: false }), program)).toMatchObject({ eligible: false, inferred: false });
    }
  });

  it('declines an ordinary grocery line as not a medical expense', () => {
    expect(itemEligibility(item({ name: 'Milk' }), 'FSA'))
      .toMatchObject({ eligible: false, reason: 'Item is not a qualified medical expense.' });
  });
});

describe('splitForProgram', () => {
  const basket = [
    item({ name: 'Bread', price: 3 }),
    item({ name: 'Beer', price: 9, snapEligible: false }),
    item({ name: 'Cereal', price: 4 }),
  ];

  it('keeps the eligible subtotal away from the ineligible remainder', () => {
    const split = splitForProgram({ program: 'EBT_SNAP', items: basket });
    expect(split).toMatchObject({ eligibleTotal: 7, ineligibleTotal: 9, total: 16, declineAll: false });
    expect(split.eligibleLines.map((l) => l.name)).toEqual(['Bread', 'Cereal']);
    expect(split.ineligibleLines.map((l) => l.index)).toEqual([1]);
    expect(split.ineligibleLines[0].fix).toBeUndefined();
    expect(split.appliedFromBenefit).toBe(7);
    expect(split.residualDue).toBe(9);
  });

  it('warns when an eligible line was only inferred', () => {
    const split = splitForProgram({ program: 'EBT_SNAP', items: [item({ name: 'Frozen Dinners', snapEligible: null })] });
    expect(split.warnings.some((w) => w.includes('inferred, not merchant-classified'))).toBe(true);
    expect(splitForProgram({ program: 'EBT_SNAP', items: [item({ name: 'Frozen Dinners', snapEligible: true })] }).warnings).toHaveLength(0);
  });

  it('caps the tender at a queried balance and tells the cashier', () => {
    const low = splitForProgram({ program: 'EBT_SNAP', items: basket, benefitAvailable: 5 });
    expect(low).toMatchObject({ appliedFromBenefit: 5, residualDue: 11, declineAll: false });
    expect(low.warnings.some((w) => w.includes('partial tender required'))).toBe(true);
  });

  it('treats an explicit zero balance as exhausted, not as unknown', () => {
    const zero = splitForProgram({ program: 'EBT_SNAP', items: basket, benefitAvailable: 0 });
    expect(zero).toMatchObject({ appliedFromBenefit: 0, residualDue: 16, declineAll: true, benefitAvailable: 0 });
    expect(zero.warnings.some((w) => w.includes('balance is exhausted'))).toBe(true);
    expect(splitForProgram({ program: 'EBT_SNAP', items: basket, benefitAvailable: null }).declineAll).toBe(false);
  });

  it('declines the whole tender when nothing in the basket qualifies', () => {
    const none = splitForProgram({ program: 'EBT_SNAP', items: [item({ name: 'Beer', price: 9, snapEligible: false })] });
    expect(none).toMatchObject({ eligibleTotal: 0, appliedFromBenefit: 0, declineAll: true });
    expect(tenderMessageFor(none)).toContain('None of the items');
  });

  it('names the leftover in words the cashier can read', () => {
    expect(tenderMessageFor(splitForProgram({ program: 'EBT_SNAP', items: basket })))
      .toBe('EBT SNAP covers 7.00; 9.00 remains due on another tender.');
    const paid = splitForProgram({ program: 'EBT_SNAP', items: [item({ name: 'Bread', price: 3 })] });
    expect(tenderMessageFor(paid)).toBe('EBT SNAP covers the full 3.00.');
  });

  it('flags tax inclusion only when the merchant said tax is payable', () => {
    expect(splitForProgram({ program: 'EBT_SNAP', items: basket, taxAmount: 1.2 }).warnings.some((w) => w.includes('Sales tax'))).toBe(true);
    expect(splitForProgram({ program: 'EBT_SNAP', items: basket, taxAmount: 1.2, taxTreatment: 'EXCLUDE_TAX' }).warnings.some((w) => w.includes('Sales tax'))).toBe(false);
    expect(splitForProgram({ program: 'EBT_SNAP', items: basket, taxAmount: 0 }).warnings.some((w) => w.includes('Sales tax'))).toBe(false);
  });

  it('survives an empty or malformed basket', () => {
    expect(splitForProgram({ program: 'WIC', items: [] })).toMatchObject({ total: 0, declineAll: true });
    expect(splitForProgram({ program: 'WIC', items: undefined as unknown as EligibilityInput[] }).total).toBe(0);
    expect(splitForProgram({ program: 'FSA', items: [{}] }).ineligibleLines[0].name).toBe('line 1');
  });
});

describe('evaluateCashBack', () => {
  it('defaults to a debit-only, capped privilege', () => {
    expect(DEFAULT_CASHBACK.allowedTenders).toEqual(['DEBIT', 'EBT_CASH']);
    const ok = evaluateCashBack({ tender: 'DEBIT', purchase: 25, requested: 20 });
    expect(ok).toMatchObject({ allowed: true, amount: 20, fee: 0, charged: 45, max: 40 });
    expect(ok.options).toEqual([5, 10, 20, 40]);
  });

  it('never lets SNAP food benefits become cash, even if misconfigured', () => {
    const snap = evaluateCashBack({ config: { allowedTenders: ['DEBIT', 'EBT_SNAP'] }, tender: 'EBT_SNAP', purchase: 25, requested: 20 });
    expect(snap).toMatchObject({ allowed: false, amount: 0, charged: 25 });
    expect(snap.reason).toBe('SNAP food benefits cannot be converted to cash.');
    // EBT cash assistance (TANF) is the one benefit that may.
    expect(evaluateCashBack({ tender: 'EBT_CASH', purchase: 25, requested: 20 }).allowed).toBe(true);
  });

  it('calls a credit card request a cash advance', () => {
    expect(evaluateCashBack({ tender: 'CREDIT', purchase: 25, requested: 20 }).reason).toContain('cash advance');
    expect(evaluateCashBack({ tender: 'CARD', purchase: 25, requested: 20 }).reason).toContain('cash advance');
    expect(evaluateCashBack({ tender: '', purchase: 25, requested: 20 }).reason).toBe('Cash back is not offered on this tender.');
  });

  it('respects the tighter of the two transaction caps', () => {
    const verdict = evaluateCashBack({ config: { limit: 100, perTransactionLimit: 40 }, tender: 'DEBIT', purchase: 60, requested: 60 });
    expect(verdict.allowed).toBe(false);
    expect(verdict.max).toBe(40);
    expect(verdict.reason).toContain('exceeds the 40.00 available');
  });

  it('counts down the daily register cap', () => {
    expect(evaluateCashBack({ tender: 'DEBIT', purchase: 25, requested: 20, dailyAlreadyGiven: 100 }).allowed).toBe(true);
    const spent = evaluateCashBack({ tender: 'DEBIT', purchase: 25, requested: 20, dailyAlreadyGiven: 110 });
    expect(spent).toMatchObject({ allowed: false, max: 10 });
    expect(evaluateCashBack({ tender: 'DEBIT', purchase: 25, requested: 20, dailyAlreadyGiven: 999 }).max).toBe(0);
  });

  it('offers only denominations the drawer can dispense within the cap', () => {
    const small = evaluateCashBack({ config: { dailyLimit: 12 }, tender: 'DEBIT', purchase: 30, requested: 0 });
    expect(small).toMatchObject({ allowed: true, amount: 0, max: 12 });
    expect(small.options).toEqual([5, 10]);
    expect(evaluateCashBack({ config: { denominations: [0, -5, 20, 10] }, tender: 'DEBIT', purchase: 30, requested: 0 }).options).toEqual([10, 20]);
  });

  it('rejects a disabled programme, a missing minimum purchase and a bad request', () => {
    expect(evaluateCashBack({ config: { enabled: false }, tender: 'DEBIT', purchase: 25, requested: 20 }).reason).toContain('disabled');
    const min = evaluateCashBack({ config: { minPurchase: 5 }, tender: 'DEBIT', purchase: 2, requested: 1 });
    expect(min.reason).toBe('Cash back needs a minimum purchase of 5.00.');
    expect(evaluateCashBack({ config: { fee: 0.75 }, tender: 'DEBIT', purchase: 25, requested: 20 })).toMatchObject({ allowed: true, fee: 0.75, charged: 45.75 });
    expect(evaluateCashBack({ tender: 'DEBIT', purchase: 25, requested: -10 })).toMatchObject({ allowed: true, amount: 0 });
  });
});

describe('decideCheckAcceptance', () => {
  const check = (over = {}) => ({ amount: 200, hasId: true, micrValid: true, fieldsComplete: true, ...over });

  it('refuses on the hard rules before any risk maths', () => {
    expect(decideCheckAcceptance(check({ micrValid: false }))).toMatchObject({ accepted: false, mode: 'REFUSE' });
    expect(decideCheckAcceptance(check({ micrValid: false })).reasons[0]).toContain('MICR');
    expect(decideCheckAcceptance(check({ fieldsComplete: false })).accepted).toBe(false);
    expect(decideCheckAcceptance(check({ amount: 0 })).accepted).toBe(false);
    expect(decideCheckAcceptance(check(), { enabled: false }).reasons[0]).toContain('disabled');
    expect(decideCheckAcceptance(check(), { mode: 'REFUSE' })).toMatchObject({ accepted: false, mode: 'REFUSE' });
    expect(decideCheckAcceptance(check({ amount: -50 })).accepted).toBe(false);
  });

  it('requires identification when the location says so', () => {
    expect(decideCheckAcceptance(check({ hasId: false }))).toMatchObject({ accepted: false });
    const relaxed = decideCheckAcceptance(check({ hasId: false }), { requireId: false });
    expect(relaxed).toMatchObject({ accepted: true, mode: 'CONVERSION', fee: 0, requiresSignature: true });
  });

  it('converts a small item with the risk left with the merchant', () => {
    const verdict = decideCheckAcceptance(check());
    expect(verdict.mode).toBe('CONVERSION');
    expect(verdict.net).toBe(200);
    expect(verdict.advice).toContain('signature');
    expect(DEFAULT_CHECK_CONFIG.mode).toBe('CONVERSION');
  });

  it('guarantees when the amount, the verdict or a young account asks for it', () => {
    const big = decideCheckAcceptance(check({ amount: 900 }));
    expect(big).toMatchObject({ accepted: true, mode: 'GUARANTEED', requiresId: true });
    expect(big.fee).toBe(money(900 * 0.01 + 0.5));
    expect(big.net).toBe(money(900 - big.fee));
    expect(decideCheckAcceptance(check({ verdict: 'REVIEW' })).mode).toBe('GUARANTEED');
    expect(decideCheckAcceptance(check({ accountAgeMonths: 3 })).mode).toBe('GUARANTEED');
    expect(decideCheckAcceptance(check({ amount: 900 }), { mode: 'GUARANTEED' }).fee).toBeGreaterThan(0);
  });

  it('drops to collection beyond the guarantee band instead of refusing the sale', () => {
    const huge = decideCheckAcceptance(check({ amount: 5000 }));
    expect(huge).toMatchObject({ accepted: true, mode: 'COLLECTION', fee: 0, holdDays: 7 });
    expect(huge.reasons.some((r) => r.includes('exceeds what this account will guarantee'))).toBe(true);
  });

  it('blocks a refused risk verdict or a repeat-returner', () => {
    expect(decideCheckAcceptance(check({ verdict: 'NSF_MULTIPLE' })).reasons[0]).toContain('block list');
    expect(decideCheckAcceptance(check({ priorReturns: 3 })).accepted).toBe(false);
    expect(decideCheckAcceptance(check({ priorReturns: 3 }), { maxPriorReturns: 5 }).accepted).toBe(true);
    expect(decideCheckAcceptance(check({ priorReturns: 5 }), { maxPriorReturns: 5 }).accepted).toBe(true);
    expect(decideCheckAcceptance(check({ verdict: 'PASS' })).accepted).toBe(true);
  });

  it('will not convert a post-dated item, and will not collect an unguaranteeable one', () => {
    const soon = decideCheckAcceptance(check({ isPostdated: true, postdateDays: 10 }));
    expect(soon).toMatchObject({ accepted: true, mode: 'COLLECTION', holdDays: 10 });
    expect(decideCheckAcceptance(check({ isPostdated: true, postdateDays: 45 })).accepted).toBe(false);
    expect(decideCheckAcceptance(check({ isPostdated: true })).reasons.some((r) => r.includes('Post-dated by 0'))).toBe(true);
    const huge = decideCheckAcceptance(check({ isPostdated: true, postdateDays: 5, amount: 9000 }));
    expect(huge).toMatchObject({ accepted: false, mode: 'REFUSE' });
    expect(huge.reasons[0]).toContain('beyond the guarantee band');
  });

  it('keeps the guarantee fee out of the net when the item is merely converted', () => {
    const converted = decideCheckAcceptance(check({ amount: 120 }), { mode: 'CONVERSION', feePercent: 5, feeFixed: 2 });
    expect(converted).toMatchObject({ mode: 'CONVERSION', fee: 0, net: 120 });
  });
});

describe('validateSplitTenders', () => {
  it('accepts a basket that adds up', () => {
    expect(validateSplitTenders([{ kind: 'CARD', amount: 30 }, { kind: 'CASH', amount: 10 }], 40))
      .toMatchObject({ ok: true, applied: 40, overpay: 0, remaining: 0, errors: [] });
  });

  it('reports the shortfall without failing, but fails an overpay', () => {
    // A remaining balance is legitimate mid-sale (customer pays the rest); only an
    // overpay past tolerance is a commit-time error.
    expect(validateSplitTenders([{ kind: 'CARD', amount: 30 }], 40)).toMatchObject({ ok: true, remaining: 10, overpay: 0 });
    const over = validateSplitTenders([{ kind: 'CASH', amount: 45 }], 40);
    expect(over).toMatchObject({ ok: false, overpay: 5 });
    expect(over.errors[0]).toContain('overpay by 5.00');
    expect(validateSplitTenders([{ kind: 'CASH', amount: 40.005 }], 40).ok).toBe(true);
    expect(validateSplitTenders([{ kind: 'CASH', amount: 40.1 }], 40, { allowOverpayTolerance: 0.2 }).ok).toBe(true);
  });

  it('warns rather than errors when a benefit card is used as a tender line', () => {
    const verdict = validateSplitTenders([{ kind: 'EBT_SNAP', amount: 20 }, { kind: 'CASH', amount: 20 }], 40);
    expect(verdict.ok).toBe(true);
    expect(verdict.warnings).toEqual(['EBT_SNAP may only be applied to eligible items.']);
  });

  it('rejects blank kinds, zero tenders and an empty basket with a total', () => {
    expect(validateSplitTenders([{ kind: ' ', amount: 40 }], 40).errors).toContain('A tender line has no payment kind.');
    expect(validateSplitTenders([{ kind: 'CASH', amount: 0 }], 40).errors).toContain('CASH must be greater than zero.');
    expect(validateSplitTenders([], 40).errors).toContain('No tenders supplied for a non-zero total.');
    expect(validateSplitTenders([], 0).ok).toBe(true);
  });
});
