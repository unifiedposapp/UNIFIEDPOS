import { describe, it, expect } from 'vitest';
import {
  BRAND_CAPS,
  CREDIT_BANNED_COUNTRIES,
  POST_DISCLOSURE_REQUIRED,
  SURCHARGE_BANNED_US_STATES,
  brandCeilingPercent,
  disclosureArtefacts,
  evaluateTender,
  jurisdictionOf,
  normalizeFunding,
  programAvailability,
  programEconomics,
  receiptLinesFor,
  refundSurchargePart,
  validateFeeProgram,
  type FeeProgramConfig,
  type TenderContext,
} from '../src/services/cardFees';

// ─── Surcharge / cash-discount / dual-pricing compliance engine ─────────────
// A fee program is the one feature in this catalog that can cost a merchant their
// right to accept a brand, so `evaluateTender` is written as a rule engine first
// and a calculator second. Every assertion below is a rule from the 2026 rulebook
// quoted in the module header — if one of these starts failing, the register is
// charging something a network would claw back.

const program = (over: Partial<FeeProgramConfig> = {}): FeeProgramConfig => ({
  kind: 'SURCHARGE',
  percent: 3,
  excludesFunding: ['DEBIT'],
  disclosureText: 'A {percent} fee ({amount}) covers our card acceptance costs.',
  requiresDisclosure: true,
  status: 'ACTIVE',
  ...over,
});

const at = (over: Partial<TenderContext> = {}): TenderContext => ({
  amount: 100,
  brand: 'VISA',
  funding: 'CREDIT',
  country: 'US',
  ...over,
});

describe('funding normalisation', () => {
  it('separates the instruments the rules treat differently', () => {
    expect(normalizeFunding('credit')).toBe('CREDIT');
    expect(normalizeFunding('Debit Card')).toBe('DEBIT');
    expect(normalizeFunding('PREPAID')).toBe('PREPAID');
    expect(normalizeFunding('gift card')).toBe('GIFT');
    expect(normalizeFunding('store value')).toBe('GIFT');
    expect(normalizeFunding('cash')).toBe('CASH');
    expect(normalizeFunding('Purchasing')).toBe('COMMERCIAL');
    expect(normalizeFunding('')).toBe('UNKNOWN');
    // A card that cannot be classified is never surcharged by default, so UNKNOWN
    // has to stay distinguishable from CREDIT.
    expect(normalizeFunding('some token')).toBe('UNKNOWN');
  });
});

describe('jurisdiction resolution', () => {
  it('accepts a bare state, a prefixed state and a long country name', () => {
    expect(jurisdictionOf({ region: 'ct', country: null })).toBe('CT');
    expect(jurisdictionOf({ region: 'US-CT', country: 'US' })).toBe('CT');
    expect(jurisdictionOf({ region: null, country: 'United Kingdom' })).toBe('GB');
    expect(jurisdictionOf({ region: null, country: 'USA' })).toBe('US');
    expect(jurisdictionOf({ region: null, country: null })).toBe('US');
  });

  it('prefers the region over the country it sits inside', () => {
    // "US" + "US-MA" is Massachusetts, which bans the surcharge outright.
    expect(jurisdictionOf({ region: 'US-MA', country: 'US' })).toBe('MA');
  });
});

describe('brand ceilings', () => {
  it('applies the published percentage caps', () => {
    expect(BRAND_CAPS.VISA).toBe(3);
    expect(BRAND_CAPS.MASTERCARD).toBe(4);
    expect(brandCeilingPercent('VISA', 'US')).toBe(3);
    expect(brandCeilingPercent('MASTERCARD', 'US')).toBe(4);
  });

  it('returns zero for the brands that prohibit surcharging entirely', () => {
    for (const brand of ['AMEX', 'DISCOVER', 'DINERS'] as const) {
      expect(brandCeilingPercent(brand, 'US')).toBe(0);
    }
  });

  it('returns zero in every banned jurisdiction, whatever the brand', () => {
    for (const state of SURCHARGE_BANNED_US_STATES) expect(brandCeilingPercent('VISA', state)).toBe(0);
    for (const country of ['GB', 'DE', 'FR', 'NL'] as const) {
      expect(CREDIT_BANNED_COUNTRIES).toContain(country);
      expect(brandCeilingPercent('VISA', country)).toBe(0);
    }
  });
});

describe('evaluateTender: a lawful US surcharge', () => {
  it('charges the percentage when acceptance cost is unknown', () => {
    const verdict = evaluateTender(program(), at());
    expect(verdict).toMatchObject({ allowed: true, code: 'OK', fee: 3, payable: 103, appliedPercent: 3, ceilingPercent: 3 });
    expect(verdict.disclosure).toContain('3%');
    expect(verdict.disclosure).toContain('3 USD');
    expect(verdict.receiptLines).toEqual([{ label: 'Card surcharge (3%)', amount: 3 }]);
  });

  it('clamps the fee to the actual cost of acceptance and says so', () => {
    const verdict = evaluateTender(program(), at({ costOfAcceptance: 2 }));
    expect(verdict.allowed).toBe(true);
    expect(verdict.appliedPercent).toBe(2);
    expect(verdict.fee).toBe(2);
    expect(verdict.payable).toBe(102);
    // The merchant is out of pocket by nothing: 102 collected, 2 paid away.
    expect(verdict.merchantNet).toBe(100);
    expect(verdict.reason).toBe('Reduced to the actual cost of acceptance.');
  });

  it('honours a program cap tighter than the network ceiling', () => {
    const verdict = evaluateTender(program({ capPercent: 1.5 }), at());
    expect(verdict.ceilingPercent).toBe(1.5);
    expect(verdict.fee).toBe(1.5);
  });

  it('adds a fixed component on top of the percentage', () => {
    expect(evaluateTender(program({ percent: 2, fixedAmount: 0.1 }), at({ costOfAcceptance: null })).fee).toBe(2.1);
  });

  it('leaves the posted price standing for a cash tender', () => {
    const verdict = evaluateTender(program(), at({ funding: 'CASH' }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe('NON_QUALIFYING_TENDER');
    expect(verdict.fee).toBe(0);
    expect(verdict.payable).toBe(100);
  });
});

describe('evaluateTender: the refusals', () => {
  it('never surcharges debit, prepaid or gift instruments', () => {
    for (const funding of ['DEBIT', 'PREPAID']) {
      const verdict = evaluateTender(program(), at({ funding }));
      expect(verdict.allowed, funding).toBe(false);
      expect(verdict.code, funding).toBe('DEBIT_PROHIBITED');
      expect(verdict.fee, funding).toBe(0);
    }
    const gift = evaluateTender(program(), at({ isGiftInstrument: true }));
    expect(gift.allowed).toBe(false);
    expect(gift.fee).toBe(0);
  });

  it('names the state ban rather than a brand rule when the state forbids it', () => {
    const verdict = evaluateTender(program(), at({ region: 'CT' }));
    expect(verdict.code).toBe('REGION_BANNED');
    expect(verdict.reason).toContain('cash discount is still lawful');
  });

  it('refuses a UK consumer-credit surcharge on the credit ban', () => {
    const verdict = evaluateTender(program(), at({ country: 'GB' }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.code).toBe('REGION_BANNED');
    expect(verdict.reason).toContain('GB');
  });

  it('refuses Amex on the brand rule', () => {
    const verdict = evaluateTender(program(), at({ brand: 'AMEX' }));
    expect(verdict.code).toBe('BRAND_PROHIBITED');
  });

  it('respects an explicit brand scope', () => {
    const verdict = evaluateTender(program({ appliesToBrands: ['MASTERCARD'] }), at({ brand: 'VISA' }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain('not in this program');
  });

  it('respects a merchant-blocked region', () => {
    const verdict = evaluateTender(program({ blockedRegions: ['NY'] }), at({ region: 'NY' }));
    expect(verdict.code).toBe('REGION_BANNED');
  });

  it('does not price a paused program, an empty rate or a zero amount', () => {
    expect(evaluateTender(program({ status: 'PAUSED' }), at()).code).toBe('PROGRAM_PAUSED');
    expect(evaluateTender(program({ percent: 0 }), at()).code).toBe('RATE_NOT_CONFIGURED');
    expect(evaluateTender(program(), at({ amount: 0 })).code).toBe('INVALID_AMOUNT');
    expect(evaluateTender(null, at()).code).toBe('PROGRAM_PAUSED');
    for (const missing of [evaluateTender(program(), at({ amount: 0 })), evaluateTender(null, at())]) {
      expect(missing.allowed).toBe(false);
      expect(missing.fee).toBe(0);
    }
  });

  it('reports a zero ceiling when cost leaves no room for a fee', () => {
    const verdict = evaluateTender(program(), at({ costOfAcceptance: 0 }));
    expect(verdict.allowed).toBe(false);
  });
});

describe('evaluateTender: cash discount and dual pricing', () => {
  const discount = program({ kind: 'CASH_DISCOUNT', percent: 5 });

  it('rewards the cash tender and only the cash tender', () => {
    const cash = evaluateTender(discount, at({ funding: 'CASH' }));
    expect(cash).toMatchObject({ allowed: true, discount: 5, fee: 0, payable: 95, merchantNet: 95 });
    expect(cash.receiptLines[0].label).toContain('Cash discount');
    // The discount is a negative line on the receipt, not a fee.
    expect(cash.receiptLines[0].amount).toBe(-5);

    const card = evaluateTender(discount, at({ funding: 'CREDIT' }));
    expect(card.allowed).toBe(false);
    expect(card.code).toBe('NON_QUALIFYING_TENDER');
    expect(card.payable).toBe(100);
  });

  it('is not capped by the network percentage ceiling', () => {
    // A 5% cash discount is a pricing structure, not a fee on a card.
    expect(evaluateTender(discount, at({ funding: 'CASH' })).appliedPercent).toBe(5);
  });

  it('requires dual pricing to post the cash price', () => {
    const unposted = evaluateTender(program({ kind: 'DUAL_PRICING', percent: 4 }), at());
    expect(unposted.code).toBe('CASH_PRICE_NOT_POSTED');
    expect(unposted.allowed).toBe(false);

    const posted = evaluateTender(program({ kind: 'DUAL_PRICING', percent: 4, defaultCashPrice: true }), at());
    expect(posted.allowed).toBe(true);
    expect(posted.fee).toBe(4);
    expect(posted.payable).toBe(104);
    expect(posted.receiptLines[0].label).toContain('Card differential');
    expect(evaluateTender(program({ kind: 'DUAL_PRICING', percent: 4, defaultCashPrice: true }), at({ funding: 'CASH' })).payable).toBe(100);
  });

  it('floors a discount that a fixed component would push negative', () => {
    const verdict = evaluateTender(program({ kind: 'CASH_DISCOUNT', percent: 1, fixedAmount: 5 }), at({ funding: 'CASH' }));
    expect(verdict.discount).toBe(0);
    expect(verdict.payable).toBe(100);
  });
});

describe('validateFeeProgram', () => {
  it('accepts a compliant surcharge', () => {
    expect(validateFeeProgram(program()).valid).toBe(true);
  });

  it('catches every way a surcharge program is commonly mis-configured', () => {
    const findings = validateFeeProgram(program({ percent: 6, disclosureText: '  ', appliesToBrands: ['AMEX'], excludesFunding: [] })).findings;
    const fields = findings.map((f) => f.field);
    expect(fields).toContain('percent');       // above every network ceiling
    expect(fields).toContain('disclosureText');
    expect(fields).toContain('appliesToBrands');
    expect(fields).toContain('excludesFunding'); // debit must be carved out
    expect(findings.every((f) => f.fix.length > 0)).toBe(true);
  });

  it('refuses dual pricing that does not post the cash price', () => {
    const check = validateFeeProgram(program({ kind: 'DUAL_PRICING', percent: 4, defaultCashPrice: false }));
    expect(check.valid).toBe(false);
    expect(check.findings.map((f) => f.code)).toContain('CASH_PRICE_NOT_POSTED');
  });

  it('rejects an unknown kind and an implausible discount', () => {
    expect(validateFeeProgram(program({ kind: 'LOYALTY' as never })).findings.map((f) => f.field)).toContain('kind');
    expect(validateFeeProgram(program({ kind: 'CASH_DISCOUNT', percent: 40 })).findings.map((f) => f.code)).toContain('CONFIG');
    expect(validateFeeProgram(program({ blockedRegions: ['  '] })).findings.map((f) => f.field)).toContain('blockedRegions');
  });
});

describe('refund of a surcharged tender', () => {
  it('gives the surcharge back pro-rata', () => {
    expect(refundSurchargePart({ originalAmount: 100, originalFee: 3, refundAmount: 50 })).toBe(1.5);
    expect(refundSurchargePart({ originalAmount: 100, originalFee: 3, refundAmount: 100 })).toBe(3);
    expect(refundSurchargePart({ originalAmount: 100, originalFee: 3, refundAmount: 120 })).toBe(3);
  });

  it('returns nothing when there was no fee to give back', () => {
    expect(refundSurchargePart({ originalAmount: 0, originalFee: 3, refundAmount: 10 })).toBe(0);
    expect(refundSurchargePart({ originalAmount: 100, originalFee: 0, refundAmount: 10 })).toBe(0);
    expect(refundSurchargePart({ originalAmount: 100, originalFee: 3, refundAmount: -5 })).toBe(0);
  });
});

describe('disclosure artefacts', () => {
  it('asks for the payment screen and the receipt everywhere', () => {
    const places = disclosureArtefacts(program(), { region: 'US' }).map((a) => a.where);
    expect(places).toEqual(['TENDER_PROMPT', 'RECEIPT']);
    expect(disclosureArtefacts(program(), { region: 'US' })[1].text).toContain('Card surcharge');
  });

  it('adds the door sign and shelf footer where the amount must be posted first', () => {
    expect(POST_DISCLOSURE_REQUIRED).toContain('NY');
    const places = disclosureArtefacts(program(), { region: 'NY' }).map((a) => a.where);
    expect(places).toEqual(['ENTRY', 'MENU_OR_SHELF', 'TENDER_PROMPT', 'RECEIPT']);
  });

  it('produces nothing for a program that could not charge anything', () => {
    expect(disclosureArtefacts(program({ appliesToBrands: ['AMEX'] }), { region: 'US' })).toEqual([]);
  });
});

describe('programAvailability', () => {
  it('refuses the option outright in a banning jurisdiction', () => {
    for (const state of ['CT', 'MA', 'ME', 'PR']) {
      const availability = programAvailability(state);
      expect(availability.allowed, state).toBe(false);
      expect(availability.note, state).toContain('cash discount');
    }
  });

  it('permits the alternatives it recommends', () => {
    expect(programAvailability('CT', 'CASH_DISCOUNT').allowed).toBe(true);
    expect(programAvailability('united kingdom').allowed).toBe(false);
  });

  it('warns about cost-ceiling countries without refusing them', () => {
    const ca = programAvailability('CA');
    expect(ca.allowed).toBe(true);
    expect(ca.note).toContain('cost of acceptance');
  });

  it('says nothing stronger than the rules for a plain US state', () => {
    expect(programAvailability('TX').allowed).toBe(true);
    expect(programAvailability('TX').note).toContain('cost of acceptance');
  });
});

describe('program economics', () => {
  const base = { volume: 100_000, cardSharePercent: 80, costPercent: 2.5, averageTicket: 50 };

  it('recovers at most what acceptance costs under a surcharge', () => {
    const econ = programEconomics({ ...base, program: program({ percent: 3 }) });
    expect(econ.recovered).toBe(2000);
    expect(econ.costOfCards).toBe(2000);
    expect(econ.net).toBe(0);
    expect(econ.customersAffected).toBe(1600);
  });

  it('shows the discount programme paying for itself in avoided fees', () => {
    const econ = programEconomics({
      ...base,
      program: program({ kind: 'CASH_DISCOUNT', percent: 5 }),
      cashHandlingCostPerSale: 0.1,
    });
    // 20k of the book is cash: 1,000 given away, 500 of fees avoided, 40 handled.
    expect(econ.discountGiven).toBe(1000);
    expect(econ.recovered).toBe(500);
    expect(econ.net).toBe(-540);
    expect(econ.customersAffected).toBe(400);
  });
});

describe('receiptLinesFor', () => {
  it('uses the merchant label when there is one', () => {
    expect(receiptLinesFor({ kind: 'SURCHARGE', amount: 100, fee: 3, discount: 0, percent: 3, program: { receiptLabel: 'Card fee' } }))
      .toEqual([{ label: 'Card fee', amount: 3 }]);
  });

  it('derives the dual-pricing differential from the rate when no fee was passed', () => {
    expect(receiptLinesFor({ kind: 'DUAL_PRICING', amount: 200, fee: 0, discount: 0, percent: 5 })).toEqual([
      { label: 'Card differential (5%)', amount: 10 },
    ]);
  });
});
