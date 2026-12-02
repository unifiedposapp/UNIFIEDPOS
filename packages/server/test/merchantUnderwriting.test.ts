import { describe, it, expect } from 'vitest';
import {
  APPLICATION_STATUSES,
  MCC_CATALOGUE,
  PROHIBITED_INDUSTRIES,
  RECHECK_MONTHS,
  UBO_OWNERSHIP_THRESHOLD,
  decideApplication,
  detectProhibitedIndustry,
  documentChecklist,
  mccLookup,
  mccTier,
  recheckQueue,
  scoreApplication,
  termsFor,
  underwritingSummary,
  validateBeneficialOwners,
  validateDescriptor,
  type ApplicationInput,
  type OwnerInput,
} from '../src/services/merchantUnderwriting';

// ─── KYB underwriting: CDD, industry gates, scoring, terms ──────────────────
// This is the one subsystem with a regulator behind it: FinCEN CDD decides who has to
// be identified, the network MCC system decides what may be underwritten at all, and
// the tier decides the reserve and monitoring enrolment a merchant lives with. Dates
// are pinned to Friday 13 March 2026.

const NOW = new Date('2026-03-13T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86400000).toISOString();
const msAgo = (days: number) => new Date(NOW.getTime() - days * 86400000);

const owner = (over: Partial<OwnerInput> = {}): OwnerInput => ({
  name: 'Amara Okafor',
  role: 'Managing Member',
  ownershipPercent: 100,
  dob: '1979-04-02',
  country: 'US',
  idType: 'PASSPORT',
  idNumberMasked: '****4821',
  isControlPerson: true,
  verified: true,
  sanctions: 'CLEAR',
  ...over,
});

const baseApp = (over: Partial<ApplicationInput> = {}): ApplicationInput => ({
  legalName: 'Northside Grocery LLC',
  tradingName: 'Northside Market',
  entityType: 'LLC',
  country: 'US',
  taxId: '47-1234567',
  mcc: '5411',
  vertical: 'Retail',
  description: 'Neighbourhood grocery and deli counter',
  estimatedMonthlyVolume: 50000,
  averageTicket: 25,
  ticketMax: 100,
  onlineSharePercent: 0,
  cardNotPresentPercent: 0,
  establishedMonths: 60,
  beneficialOwners: [owner()],
  processingHistory: { months: 36, chargebackRate: 0.2 },
  screening: { source: 'internal-list-check', sanctions: 'CLEAR', asOf: daysAgo(10) },
  docs: ['CERTIFICATE_GOOD_STANDING', 'BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID'],
  ...over,
});

describe('MCC catalogue', () => {
  it('is a usable code list', () => {
    expect(MCC_CATALOGUE.length).toBeGreaterThan(40);
    expect(new Set(MCC_CATALOGUE.map((m) => m.code)).size).toBe(MCC_CATALOGUE.length);
    for (const entry of MCC_CATALOGUE) {
      expect(entry.code).toMatch(/^\d{4}$/);
      expect(['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED']).toContain(entry.tier);
      expect(typeof entry.level2Expected).toBe('boolean');
      expect(entry.name.length).toBeGreaterThan(3);
    }
    // The gate only works if there is something to gate.
    expect(MCC_CATALOGUE.filter((m) => m.tier === 'PROHIBITED').map((m) => m.code)).toEqual(expect.arrayContaining(['6051', '7995', '6538']));
    expect(MCC_CATALOGUE.filter((m) => m.level2Expected).length).toBeGreaterThan(5);
  });

  it('looks codes up tolerantly and prices unknown ones as medium', () => {
    expect(mccLookup(' 5812 ')?.tier).toBe('LOW');
    expect(mccLookup('5411')?.category).toBe('Retail');
    expect(mccLookup(null)).toBeNull();
    expect(mccLookup('9999')).toBeNull();
    expect(mccTier('9999')).toBe('MEDIUM');
    expect(mccTier(undefined)).toBe('MEDIUM');
    expect(mccTier('6051')).toBe('PROHIBITED');
    expect(RECHECK_MONTHS).toEqual({ LOW: 24, MEDIUM: 12, HIGH: 6, PROHIBITED: 0 });
  });
});

describe('prohibited industry scan', () => {
  it('catches each restricted category', () => {
    const cases: [string, string][] = [
      ['Organic CBD and THC oils', 'Cannabis & derivatives'],
      ['Online sports book and lottery', 'Gambling'],
      ['Crypto ATM kiosk network', 'Digital assets'],
      ['Payday advance storefront', 'Short-term credit'],
      ['Firearm accessories retail', 'Weapons'],
      ['Adult novelty shop', 'Adult content'],
      ['Vape and nicotine pouches', 'Tobacco & vaping'],
      ['MLM recruitment events', 'Multi-level marketing'],
      ['Debt relief consulting', 'Debt relief'],
      ['Counterfeit designer goods', 'Illegal goods or services'],
    ];
    for (const [text, label] of cases) {
      expect(detectProhibitedIndustry(text).map((d) => d.label), text).toContain(label);
    }
    expect(PROHIBITED_INDUSTRIES.every((p) => p.why.length > 10)).toBe(true);
  });

  it('matches whole words, not substrings', () => {
    // "Cryptographic" is not a crypto exchange; flagging it would decline a real
    // business on a substring hit.
    expect(detectProhibitedIndustry('Cryptographic research laboratory')).toEqual([]);
    expect(detectProhibitedIndustry('Treatment and rehabilitation services')).toEqual([]);
    expect(detectProhibitedIndustry('')).toEqual([]);
    expect(detectProhibitedIndustry(null)).toEqual([]);
  });
});

describe('beneficial owner validation', () => {
  it('accepts a properly identified control-person UBO', () => {
    const view = validateBeneficialOwners([owner()]);
    expect(view).toMatchObject({ valid: true, identified: 1, ownershipTotal: 100 });
    expect(view.findings).toEqual([]);
    // Two prongs: the 25%+ owner and a control person.
    expect(view.required).toBe(2);
  });

  it('reports no owners as an error', () => {
    const view = validateBeneficialOwners([]);
    expect(view.valid).toBe(false);
    expect(view.findings.map((f) => f.code)).toEqual(['NO_OWNERS']);
    expect(view.findings[0].fix).toContain(`${UBO_OWNERSHIP_THRESHOLD}%`);
    expect(validateBeneficialOwners(null as any).findings[0].code).toBe('NO_OWNERS');
  });

  it('demands the identity document, not just a name', () => {
    const view = validateBeneficialOwners([owner({ idType: null, idNumberMasked: null, name: '  ' })]);
    expect(view.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['NAME_MISSING', 'ID_TYPE_MISSING', 'ID_NUMBER_MISSING']));
    expect(view.valid).toBe(false);
    expect(view.findings.find((f) => f.code === 'NAME_MISSING')?.name).toBe('owner 1');
  });

  it('treats screening and verification gaps as warnings, a hit as an error', () => {
    const unscreened = validateBeneficialOwners([owner({ sanctions: null, dob: null, country: null })]);
    expect(unscreened.valid).toBe(true);
    expect(unscreened.findings.map((f) => f.code)).toEqual(['DOB_MISSING', 'COUNTRY_MISSING', 'NOT_SCREENED']);
    expect(validateBeneficialOwners([owner({ verified: false })]).findings.map((f) => f.code)).toContain('UNVERIFIED');
    expect(validateBeneficialOwners([owner({ pep: true })]).findings.map((f) => f.code)).toContain('PEP_FLAG');
    const hit = validateBeneficialOwners([owner({ sanctions: 'hit' })]);
    expect(hit.valid).toBe(false);
    expect(hit.findings.find((f) => f.code === 'SANCTIONS_HIT')?.severity).toBe('ERROR');
  });

  it('needs a control person even when nobody reaches 25%', () => {
    const split = validateBeneficialOwners([
      owner({ name: 'Ada', ownershipPercent: 20, isControlPerson: false, role: 'Shareholder' }),
      owner({ name: 'Bo', ownershipPercent: 20, isControlPerson: false, role: 'Shareholder' }),
    ]);
    expect(split.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['NO_25PCT_OWNER', 'NO_CONTROL_PERSON']));
    expect(split.findings.find((f) => f.code === 'NO_CONTROL_PERSON')?.severity).toBe('ERROR');
    expect(split.ownershipTotal).toBe(40);
    // A role title is enough to satisfy the control prong.
    expect(validateBeneficialOwners([owner({ ownershipPercent: 10, isControlPerson: false, role: 'Chief Executive Officer' })]).findings.map((f) => f.code))
      .not.toContain('NO_CONTROL_PERSON');
  });

  it('refuses ownership tables that sum past 100%', () => {
    const view = validateBeneficialOwners([
      owner({ name: 'Ada', ownershipPercent: 60 }),
      owner({ name: 'Bo', ownershipPercent: 70, isControlPerson: false, role: 'Manager' }),
    ]);
    expect(view.ownershipTotal).toBe(130);
    expect(view.findings.find((f) => f.code === 'OWNERSHIP_OVER_100')?.severity).toBe('ERROR');
    expect(view.valid).toBe(false);
    expect(view.required).toBe(3);
  });
});

describe('statement descriptor', () => {
  it('accepts network-safe characters and truncates at 22', () => {
    const ok = validateDescriptor('northside mkt & deli', { tradingName: 'Northside Market', city: 'Brooklyn NY' });
    expect(ok.valid).toBe(true);
    expect(ok.value).toBe('NORTHSIDE MKT & DELI');
    expect(ok.warnings).toEqual([]);
    const long = validateDescriptor('NORTHSIDE GROCERY MARKET OF BROOKLYN', { city: 'BROOKLYN NY' });
    expect(long.errors[0]).toContain('truncate at 22');
    expect(long.value).toHaveLength(22);
  });

  it('rejects unusable descriptors outright', () => {
    expect(validateDescriptor('').errors).toContain('A statement descriptor is required.');
    expect(validateDescriptor('1234').errors).toContain('Descriptor must contain at least one letter.');
    expect(validateDescriptor('CAFÉ ESPRESSO BAR').errors[0]).toContain('may only use letters');
  });

  it('warns about the things that cause disputes rather than refusing them', () => {
    const noCity = validateDescriptor('NORTHSIDE MARKET');
    expect(noCity.valid).toBe(true);
    expect(noCity.warnings[0]).toContain('city/phone suffix');
    expect(validateDescriptor('NORTHSIDE MARKET 718-555-0100').warnings).toEqual([]);
    expect(validateDescriptor('QUICK CO', { tradingName: 'Northside Market' }).warnings).toContain(
      'Descriptor does not contain the trading or legal name; cardholders dispute unrecognisable lines at a much higher rate.',
    );
    expect(validateDescriptor('FAST TEST CO', { city: 'X' }).warnings).toContain('Some acquirers reject placeholder or conversational descriptor text.');
  });
});

describe('document checklist', () => {
  it('starts from the three universal items', () => {
    expect(documentChecklist({ establishedMonths: 24 })).toEqual(['BANK_LETTER_OR_VOIDED_CHEQUE', 'CERTIFICATE_GOOD_STANDING', 'OWNER_ID']);
    // A business with no recorded age is treated as new, so it owes statements.
    expect(documentChecklist({})).toContain('BUSINESS_BANK_STATEMENTS_3M');
  });

  it('grows with what the application says', () => {
    const docs = documentChecklist(baseApp({ docs: [] }));
    expect(docs).toEqual(['BANK_LETTER_OR_VOIDED_CHEQUE', 'CERTIFICATE_GOOD_STANDING', 'OWNER_ID']);
    const young = documentChecklist(baseApp({ establishedMonths: 4 }));
    expect(young).toContain('BUSINESS_BANK_STATEMENTS_3M');
    expect(documentChecklist(baseApp({ entityType: 'CORPORATION' }))).toEqual(expect.arrayContaining(['ARTICLES_INCORPORATION', 'BOARD_RESOLUTION']));
    expect(documentChecklist(baseApp({ entityType: 'PARTNERSHIP' }))).toContain('PARTNERSHIP_AGREEMENT');
    expect(documentChecklist(baseApp({ entityType: 'NGO' }))).toEqual(expect.arrayContaining(['CHARITY_REGISTRATION', 'IRS_501C3_LETTER']));
    expect(documentChecklist(baseApp({ onlineSharePercent: 40 }))).toEqual(expect.arrayContaining(['WEBSITE_TERMS_PRIVACY_REFUND', 'SITE_SCREENSHOTS']));
    expect(documentChecklist(baseApp({ estimatedMonthlyVolume: 250000 }))).toContain('FINANCIAL_STATEMENTS_YEARED');
    expect(documentChecklist(baseApp({ mcc: '5921' }))).toEqual(expect.arrayContaining(['ENHANCED_DUE_DILIGENCE', 'PROCESSING_HISTORY_LETTER']));
  });

  it('asks for a legal opinion whenever the industry scan trips', () => {
    expect(documentChecklist(baseApp({ tradingName: 'Crypto Kiosks USA' }))).toContain('LEGAL_OPINION');
    expect(documentChecklist(baseApp({ description: 'Sports book licensing advice' }))).toContain('LEGAL_OPINION');
  });
});

describe('scoreApplication', () => {
  it('adds up a clean card-present grocery to a LOW tier', () => {
    const scored = scoreApplication(baseApp());
    // 72 + 10 seasoned + 5 card-present + 4 small ticket + 8 clean history + 4 low MCC,
    // with no volume or ticket-cap adjustment, clamped at 100.
    expect(scored.score).toBe(100);
    expect(scored.riskTier).toBe('LOW');
    expect(scored.complete).toBe(true);
    expect(scored.blockers).toEqual([]);
    expect(scored.missingDocuments).toEqual([]);
    expect(scored.drivers.map((d) => d.code)).toEqual(['BASELINE', 'SEASONED', 'CARD_PRESENT', 'SMALL_TICKET', 'HISTORY_CLEAN', 'MCC_LOW']);
    expect(scored.drivers.reduce((sum, d) => sum + d.weight, 0)).toBeGreaterThanOrEqual(72);
  });

  it('scores a mixed online merchant into the MEDIUM band', () => {
    const scored = scoreApplication(baseApp({
      mcc: '5999',
      establishedMonths: 24,
      cardNotPresentPercent: 50,
      onlineSharePercent: 50,
      averageTicket: 100,
      estimatedMonthlyVolume: 300000,
      processingHistory: { months: 24, chargebackRate: 0.6 },
      docs: [
        'CERTIFICATE_GOOD_STANDING', 'BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID',
        'WEBSITE_TERMS_PRIVACY_REFUND', 'SITE_SCREENSHOTS', 'FINANCIAL_STATEMENTS_YEARED',
      ],
    }));
    // 72 + 4 acceptable age − 9 CNP mix + 6 volume scale − 10 elevated chargebacks − 5 medium MCC.
    expect(scored.score).toBe(58);
    expect(scored.riskTier).toBe('MEDIUM');
    expect(scored.complete).toBe(true);
    expect(scored.drivers.map((d) => d.code)).toEqual(['BASELINE', 'AGE_OK', 'CNP_MIX', 'VOLUME_SCALE', 'CB_ELEVATED', 'MCC_MEDIUM']);
  });

  it('drives a monitored category down to a zero score without calling it prohibited', () => {
    const scored = scoreApplication(baseApp({
      legalName: 'Sunset Dating Club Inc',
      entityType: 'CORPORATION',
      mcc: '7273',
      description: 'Membership introductions and events',
      establishedMonths: 6,
      onlineSharePercent: 90,
      averageTicket: 700,
      ticketMax: 3000,
      estimatedMonthlyVolume: 1500,
      processingHistory: { months: 4, chargebackRate: 1.8 },
      screening: { source: 'internal-list-check', pep: true, adverseMedia: 'HIT' },
      beneficialOwners: [],
      docs: [],
    }));
    expect(scored.score).toBe(0);
    expect(scored.riskTier).toBe('HIGH');
    expect(scored.blockers).toEqual([]);
    expect(scored.complete).toBe(false);
    const codes = scored.drivers.map((d) => d.code);
    expect(codes).toEqual(expect.arrayContaining(['NEW_BUSINESS', 'CNP_HEAVY', 'LARGE_TICKET', 'VOLUME_THIN', 'BIG_MAX_TICKET', 'CB_HIGH', 'PEP', 'ADVERSE_MEDIA', 'MCC_HIGH', 'DOCS_MISSING']));
    expect(codes).not.toContain('HISTORY_CLEAN');
    expect(scored.findings.map((f) => f.code)).toContain('NO_OWNERS');
  });

  it('short-circuits a prohibited MCC before any scoring', () => {
    const scored = scoreApplication(baseApp({ mcc: '6051', description: 'Foreign exchange and crypto desk' }));
    expect(scored).toMatchObject({ score: 0, riskTier: 'PROHIBITED', complete: false, drivers: [], missingDocuments: [] });
    expect(scored.blockers.some((b) => b.includes('MCC 6051'))).toBe(true);
    expect(scored.blockers.some((b) => b.startsWith('Digital assets:'))).toBe(true);
    expect(scored.requiredDocuments).toContain('LEGAL_OPINION');
  });

  it('blocks on a legal-name industry hit as well as a description hit', () => {
    expect(scoreApplication(baseApp({ legalName: 'Metro Cannabis Dispensary LLC', tradingName: '', description: '' })).blockers[0]).toContain('Cannabis');
    expect(scoreApplication(baseApp({ tradingName: 'Lucky Racebook' })).blockers[0]).toContain('Gambling');
  });

  it('gives an entity sanctions hit no score at all', () => {
    const scored = scoreApplication(baseApp({ screening: { source: 'worldscope', sanctions: 'HIT', asOf: daysAgo(3) } }));
    expect(scored.riskTier).toBe('PROHIBITED');
    expect(scored.score).toBe(0);
    expect(scored.blockers).toContain('Entity matched a sanctions list.');
  });

  it('blocks when an owner is a sanctions match', () => {
    const scored = scoreApplication(baseApp({ beneficialOwners: [owner({ sanctions: 'HIT', name: 'Ivan Petrov' })] }));
    expect(scored.blockers).toContain('A beneficial owner matched a sanctions list.');
    expect(scored.riskTier).toBe('PROHIBITED');
    expect(scored.findings.map((f) => f.code)).toContain('SANCTIONS_HIT');
  });

  it('lists every missing core field as an error', () => {
    const scored = scoreApplication({});
    expect(scored.findings.filter((f) => f.severity === 'ERROR').map((f) => f.code))
      .toEqual(expect.arrayContaining(['LEGAL_NAME', 'COUNTRY', 'TAX_ID', 'MCC', 'ENTITY_TYPE', 'NO_OWNERS']));
    expect(scored.complete).toBe(false);
  });

  it('warns about an unlisted MCC and a tax id that is too short', () => {
    const scored = scoreApplication(baseApp({ mcc: '9999', taxId: '123' }));
    expect(scored.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['MCC_UNKNOWN', 'TAXID_SHAPE']));
    expect(scored.drivers.find((d) => d.code === 'MCC_MEDIUM')?.detail).toContain('not in catalogue');
    expect(scoreApplication(baseApp({ taxId: '12-3456789' })).findings.map((f) => f.code)).not.toContain('TAXID_SHAPE');
  });

  it('catches a maximum ticket below the average', () => {
    const scored = scoreApplication(baseApp({ averageTicket: 500, ticketMax: 200 }));
    expect(scored.findings.find((f) => f.code === 'TICKET_INCONSISTENT')?.severity).toBe('ERROR');
  });

  it('caps the missing-document penalty at fifteen points', () => {
    const many = scoreApplication(baseApp({ entityType: 'CORPORATION', onlineSharePercent: 100, establishedMonths: 1, docs: [] }));
    const weight = many.drivers.find((d) => d.code === 'DOCS_MISSING')!.weight;
    expect(weight).toBe(-15);
    expect(many.missingDocuments.length).toBeGreaterThan(5);
    const one = scoreApplication(baseApp({ docs: ['BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID'] }));
    expect(one.drivers.find((d) => d.code === 'DOCS_MISSING')?.weight).toBe(-3);
    expect(one.missingDocuments).toEqual(['CERTIFICATE_GOOD_STANDING']);
  });

  it('warns when nobody has run screening', () => {
    expect(scoreApplication(baseApp({ screening: null })).findings.map((f) => f.code)).toContain('SCREENING_MISSING');
  });
});

describe('termsFor', () => {
  it('gives a LOW merchant the good terms', () => {
    const terms = termsFor({ riskTier: 'LOW' });
    expect(terms).toMatchObject({ reservePercent: 0, reserveDays: 0, monthlyVolumeCap: null, chargebackMonitor: 'NONE', reviewCadenceMonths: 24, settlementDays: 1, allowDelayedCapture: true, requireLevel2: false });
    expect(terms.conditions).toEqual(['Standard terms. No reserve.']);
  });

  it('reserves a MEDIUM merchant only when card-not-present is heavy', () => {
    const risky = termsFor({ riskTier: 'MEDIUM', cnpPercent: 60 });
    expect(risky).toMatchObject({ reservePercent: 5, reserveDays: 90, chargebackMonitor: 'MATCH_LIST', requireLevel2: true, reviewCadenceMonths: 12 });
    expect(risky.conditions).toHaveLength(2);
    expect(risky.conditions[1]).toContain('5% rolling reserve for 90 days');
    expect(termsFor({ riskTier: 'MEDIUM', cnpPercent: 20 })).toMatchObject({ reservePercent: 0, reserveDays: 0 });
  });

  it('caps and monitors a HIGH merchant', () => {
    const high = termsFor({ riskTier: 'HIGH', volume: 100000, establishedMonths: 3 });
    expect(high).toMatchObject({ reservePercent: 10, reserveDays: 180, chargebackMonitor: 'VML', monthlyVolumeCap: 60000, allowDelayedCapture: false, settlementDays: 3, reviewCadenceMonths: 6 });
    expect(high.conditions).toHaveLength(2);
    expect(high.conditions[1]).toContain('enhanced due diligence documented at 90 days');
    expect(termsFor({ riskTier: 'HIGH', volume: 10000, establishedMonths: 40 }).monthlyVolumeCap).toBe(20000);
    expect(termsFor({ riskTier: 'HIGH', volume: 900000, establishedMonths: 40 }).monthlyVolumeCap).toBe(540000);
  });

  it('declines a PROHIBITED tier with no cadence', () => {
    expect(termsFor({ riskTier: 'PROHIBITED' })).toMatchObject({ reviewCadenceMonths: 0, reservePercent: 0, chargebackMonitor: 'NONE' });
    expect(termsFor({ riskTier: 'PROHIBITED' as any }).conditions[0]).toContain('Not underwritable');
  });
});

describe('decideApplication', () => {
  it('approves a complete clean application and sets the KYB refresh date', () => {
    const decision = decideApplication(baseApp(), { now: NOW });
    expect(decision.status).toBe('APPROVED');
    expect(decision.riskTier).toBe('LOW');
    expect(decision.score).toBe(100);
    expect(decision.recheckDueAt?.toISOString()).toBe(new Date(NOW.getTime() + RECHECK_MONTHS.LOW * 30.44 * 86400000).toISOString());
    expect(decision.terms.reviewCadenceMonths).toBe(24);
    expect(decision.reviewerNote).toContain('Auto-approved on a 100 score');
    expect(decision.reasons.join(' ')).toContain('Baseline application');
  });

  it('declines at the prohibited gate without applying a score', () => {
    const decision = decideApplication(baseApp({ mcc: '7995' }), { now: NOW });
    expect(decision).toMatchObject({ status: 'DECLINED', riskTier: 'PROHIBITED', score: 0, recheckDueAt: null });
    expect(decision.reasons[0]).toContain('MCC 7995');
    expect(decision.reviewerNote).toContain('no score was applied');
  });

  it('keeps a monitored category out of auto-approval even on a perfect score', () => {
    // The tier floor is what stops a package store with spotless numbers from getting
    // LOW-tier terms: the industry, not the arithmetic, decides the programme.
    const decision = decideApplication(baseApp({
      legalName: 'Corner Package Store LLC',
      tradingName: 'Corner Package',
      mcc: '5921',
      docs: [
        'CERTIFICATE_GOOD_STANDING', 'BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID',
        'ENHANCED_DUE_DILIGENCE', 'PROCESSING_HISTORY_LETTER',
      ],
    }), { now: NOW });
    expect(decision.riskTier).toBe('HIGH');
    expect(decision.status).toBe('CHANGES_REQUESTED');
    expect(decision.score).toBe(85);
    expect(decision.reviewerNote).toContain('High-risk tier: manual underwriting');
    expect(decision.reasons.join(' ')).toContain('underwritten as HIGH regardless of the LOW score');
    expect(decision.terms).toMatchObject({ reservePercent: 10, chargebackMonitor: 'VML', monthlyVolumeCap: 30000 });
  });

  it('returns an incomplete application with an actionable list', () => {
    const decision = decideApplication(baseApp({ taxId: null, docs: [], establishedMonths: 6 }), { now: NOW });
    expect(decision.status).toBe('CHANGES_REQUESTED');
    expect(decision.recheckDueAt).toBeNull();
    expect(decision.reasons).toContain('Tax identifier (EIN/VAT/RC) is required.');
    expect(decision.reasons.join(' ')).toContain('outstanding');
    expect(decision.reviewerNote).toContain('underwritable but incomplete');
  });

  it('holds a low-scoring application for the committee', () => {
    const decision = decideApplication(baseApp({
      mcc: '5999',
      establishedMonths: 24,
      onlineSharePercent: 50,
      cardNotPresentPercent: 50,
      averageTicket: 100,
      ticketMax: 100,
      estimatedMonthlyVolume: 1000,
      processingHistory: { months: 24, chargebackRate: 0.6 },
      docs: [
        'CERTIFICATE_GOOD_STANDING', 'BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID',
        'WEBSITE_TERMS_PRIVACY_REFUND', 'SITE_SCREENSHOTS',
      ],
    }), { now: NOW });
    // Complete and underwritable, but 46 points is a committee decision, not a form letter.
    expect(decision.status).toBe('CHANGES_REQUESTED');
    expect(decision.score).toBe(46);
    expect(decision.riskTier).toBe('HIGH');
    expect(decision.reasons.at(-1)).toContain('below the 80 auto-approve line');
    expect(decision.reviewerNote).toContain('High-risk tier: manual underwriting');
    expect(decision.terms.monthlyVolumeCap).toBe(20000);
  });

  it('honours a configured auto-approve line and the verification gate', () => {
    const lenient = decideApplication(baseApp({ estimatedMonthlyVolume: 1500 }), { now: NOW, autoApproveAbove: 60 });
    expect(lenient.status).toBe(lenient.score >= 60 ? 'APPROVED' : 'CHANGES_REQUESTED');
    expect(lenient.reviewerNote).toContain(lenient.status === 'APPROVED' ? 'Auto-approved on a' : 'manual');
    const unverified = decideApplication(baseApp({ beneficialOwners: [owner({ verified: false })] }), { now: NOW, requireOwnerVerification: true });
    expect(unverified.status).toBe('CHANGES_REQUESTED');
    expect(unverified.reasons).toEqual(['1 beneficial owner(s) are not identity-verified.']);
    expect(unverified.reviewerNote).toContain('CDD identity verification outstanding');
    // Without the gate, an unverified owner is only a warning.
    expect(decideApplication(baseApp({ beneficialOwners: [owner({ verified: false })] }), { now: NOW }).status).toBe('APPROVED');
  });
});

describe('recheckQueue', () => {
  const rows = [
    { id: 'a', status: 'APPROVED', riskTier: 'MEDIUM', recheckDueAt: daysAgo(40) },
    { id: 'b', status: 'APPROVED', riskTier: 'HIGH', decidedAt: daysAgo(210) },
    { id: 'c', status: 'APPROVED', riskTier: 'LOW', decidedAt: daysAgo(100) },
    { id: 'd', status: 'DECLINED', riskTier: 'HIGH', recheckDueAt: daysAgo(900) },
    { id: 'e', status: 'APPROVED', riskTier: 'PROHIBITED', recheckDueAt: daysAgo(900) },
    { id: 'f', status: 'APPROVED', riskTier: 'MEDIUM', recheckDueAt: 'not a date' },
    { id: 'g', status: 'APPROVED', riskTier: 'MEDIUM', screening: { asOf: daysAgo(400) } },
  ];

  it('surfaces only approved rows whose refresh has arrived', () => {
    const due = recheckQueue(rows as any, NOW);
    expect(due.map((d) => d.id)).toEqual(['a', 'g', 'b']);
    expect(due[0]).toMatchObject({ id: 'a', tier: 'MEDIUM', overdueDays: 40 });
    // Highest overdue first, so the stalest file is at the top of the desk.
    expect(due[1].overdueDays).toBeGreaterThan(due[2].overdueDays);
    // g has no decision date: the screening date is the only clock it has.
    expect(due[1]).toMatchObject({ id: 'g', overdueDays: 35 });
    expect(due[2]).toMatchObject({ id: 'b', tier: 'HIGH', overdueDays: 27 });
    expect(due[2].due.toISOString()).toBe(msAgo(210 - RECHECK_MONTHS.HIGH * 30.44).toISOString());
    expect(due.every((d) => d.due.getTime() <= NOW.getTime())).toBe(true);
  });

  it('falls back to a twelve-month cadence for an unrecognised tier', () => {
    const due = recheckQueue([{ id: 'i', status: 'APPROVED', riskTier: 'BOGUS', decidedAt: daysAgo(400) } as any], NOW);
    expect(due).toHaveLength(1);
    expect(due[0].overdueDays).toBe(35);
  });

  it('ignores rows with nothing to age', () => {
    expect(recheckQueue([], NOW)).toEqual([]);
    expect(recheckQueue([{ id: 'x', status: 'approved' } as any], NOW)).toEqual([]);
    expect(recheckQueue([{ id: 'x', status: 'APPROVED', riskTier: 'LOW' } as any], NOW)).toEqual([]);
  });
});

describe('underwritingSummary', () => {
  const rows = [
    { id: '1', status: 'APPROVED', riskTier: 'LOW', score: 90, submittedAt: daysAgo(10), decidedAt: daysAgo(8) },
    { id: '2', status: 'DECLINED', riskTier: 'HIGH', score: 20, submittedAt: daysAgo(5), decidedAt: daysAgo(4) },
    { id: '3', status: 'SUBMITTED', riskTier: 'MEDIUM', score: 60, submittedAt: daysAgo(10) },
    { id: '4', status: 'UNDER_REVIEW', riskTier: 'MEDIUM', submittedAt: daysAgo(2) },
    { id: '5', status: 'CHANGES_REQUESTED', score: 40, submittedAt: daysAgo(9) },
    { id: '6', status: 'DRAFT' },
  ];

  it('summarises the pipeline for the onboarding screen', () => {
    const view = underwritingSummary(rows as any, NOW);
    expect(view).toMatchObject({ total: 6, open: 3, approved: 1, declined: 1, approvalRate: 50, averageScore: 52.5, averageDecisionHours: 36, stale: 2 });
    expect(view.byStatus).toEqual({ APPROVED: 1, DECLINED: 1, SUBMITTED: 1, UNDER_REVIEW: 1, CHANGES_REQUESTED: 1, DRAFT: 1 });
    expect(view.byTier).toMatchObject({ LOW: 1, HIGH: 1, MEDIUM: 2, UNKNOWN: 2 });
    expect(APPLICATION_STATUSES).toHaveLength(6);
  });

  it('does not divide by zero on an empty pipeline', () => {
    expect(underwritingSummary([], NOW)).toMatchObject({ total: 0, open: 0, approvalRate: 0, averageScore: 0, averageDecisionHours: 0, stale: 0, byStatus: {}, byTier: {} });
  });

  it('drops a negative decision duration', () => {
    const view = underwritingSummary([{ id: 'z', status: 'APPROVED', submittedAt: daysAgo(1), decidedAt: daysAgo(6) }] as any, NOW);
    expect(view.averageDecisionHours).toBe(0);
    expect(view.stale).toBe(0);
  });
});
