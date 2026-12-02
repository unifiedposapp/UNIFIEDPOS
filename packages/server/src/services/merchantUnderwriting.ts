// ─── MERCHANT ONBOARDING / KYB UNDERWRITING ─────────────────────────────────
// Chase, Stax, Merchant One, Leaders and Helcim all onboard merchants, and the
// thing they actually sell is the underwriting decision: will an acquirer take
// this business, at what price, with what reserve, and on which monitoring
// program. It is also a legal requirement — the FinCEN Customer Due Diligence
// rule obliges a provider to identify and verify the beneficial owners of every
// legal entity it takes on, and the Visa/Mastercard MCC system decides both the
// interchange band and whether the business is prohibited outright.
//
// Pure module: an application in, a scored decision with reasons out. Screening
// data comes from whatever source the platform is configured with; nothing here
// invents a sanctions result.
import { round2 } from './moneyMath.js';

export type RiskTier = 'LOW' | 'MEDIUM' | 'HIGH' | 'PROHIBITED';
export const RISK_TIERS: RiskTier[] = ['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED'];

export type EntityType = 'SOLE_PROPRIETORSHIP' | 'PARTNERSHIP' | 'LLC' | 'CORPORATION' | 'NGO' | 'GOVERNMENT' | 'TRUST';
export const ENTITY_TYPES: EntityType[] = ['SOLE_PROPRIETORSHIP', 'PARTNERSHIP', 'LLC', 'CORPORATION', 'NGO', 'GOVERNMENT', 'TRUST'];

export type ApplicationStatus = 'DRAFT' | 'SUBMITTED' | 'UNDER_REVIEW' | 'CHANGES_REQUESTED' | 'APPROVED' | 'DECLINED';
export const APPLICATION_STATUSES: ApplicationStatus[] = ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'DECLINED'];

/** FinCEN CDD: any individual owning 25% or more is a beneficial owner. */
export const UBO_OWNERSHIP_THRESHOLD = 25;
/** A control person must be named even when nobody reaches 25%. */
export const UBO_CONTROL_REQUIRED = true;
/** KYB refresh cadence by risk tier, in months. */
export const RECHECK_MONTHS: Record<RiskTier, number> = { LOW: 24, MEDIUM: 12, HIGH: 6, PROHIBITED: 0 };

export interface McsEntry {
  code: string;
  name: string;
  category: string;
  tier: RiskTier;
  /** Whether Level 2/3 data is expected from this industry. */
  level2Expected: boolean;
  notes?: string;
}

/**
 * Working MCC catalogue (ISO 18245 subset) with the risk tier acquirers assign.
 *
 * The tier is not a moral judgement — it is which programmes the industry lands
 * in: Tier 1/2 monitoring, VMSS compliance, or "we will not underwrite this at
 * all". A high tier is submittable; a prohibited one is not.
 */
export const MCC_CATALOGUE: McsEntry[] = [
  { code: '5411', name: 'Grocery Stores, Supermarkets', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5541', name: 'Service Stations (with or without ancillary services)', category: 'Fuel', tier: 'MEDIUM', level2Expected: false, notes: 'Fuel is a VMSS-compliance category; higher skimming loss rates.' },
  { code: '5542', name: 'Automated Fuel Dispensers', category: 'Fuel', tier: 'HIGH', level2Expected: false, notes: 'Unattended card readers require EMV attestation.' },
  { code: '5651', name: 'Family Clothing Stores', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5691', name: 'Men & Women Clothing Accessories', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5732', name: 'Electronics Stores', category: 'Retail', tier: 'MEDIUM', level2Expected: true },
  { code: '5734', name: 'Computer Software Stores', category: 'Retail', tier: 'MEDIUM', level2Expected: true },
  { code: '5735', name: 'Record Shops', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5812', name: 'Restaurants, Eating Places', category: 'Food & Beverage', tier: 'LOW', level2Expected: false },
  { code: '5813', name: 'Drinking Places — Alcohol, Bars, Taverns', category: 'Food & Beverage', tier: 'MEDIUM', level2Expected: false, notes: 'Age-restricted sale; ID-verification evidence may be requested.' },
  { code: '5814', name: 'Fast Food Restaurants', category: 'Food & Beverage', tier: 'LOW', level2Expected: false },
  { code: '5815', name: 'Digital Goods — Media / Books / Movies', category: 'Digital', tier: 'MEDIUM', level2Expected: false, notes: 'Instant-delivery category: cardholder "not received" claims are common.' },
  { code: '5816', name: 'Digital Goods — Games (except apps)', category: 'Digital', tier: 'MEDIUM', level2Expected: false },
  { code: '5817', name: 'Software Applications (business/development)', category: 'Digital', tier: 'MEDIUM', level2Expected: true },
  { code: '5818', name: 'Developers/Playstations', category: 'Digital', tier: 'MEDIUM', level2Expected: false },
  { code: '5912', name: 'Offices & Dispensing Pharmacies', category: 'Healthcare', tier: 'LOW', level2Expected: false, notes: 'FSA/HSA acceptance needs IIAS/SIGIS certification.' },
  { code: '5921', name: 'Package Stores — Beer, Wine & Liquor', category: 'Retail', tier: 'HIGH', level2Expected: false, notes: 'Alcohol retail requires state licensing evidence.' },
  { code: '5922', name: 'Whisky Stores, Wine & Spirits Bottlers', category: 'Retail', tier: 'HIGH', level2Expected: false },
  { code: '5941', name: 'Sporting Goods Stores', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5944', name: 'Jewelry Stores, Watches', category: 'Retail', tier: 'MEDIUM', level2Expected: false, notes: 'High-ticket items attract friendly-fraud claims.' },
  { code: '5945', name: 'Hobby, Toy & Game Stores', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5946', name: 'Photographic Stores', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5970', name: 'Gift, Novelty & Souvenir Shops', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5983', name: 'Fuel — Oil, Diesel, Propane', category: 'Utilities', tier: 'MEDIUM', level2Expected: true },
  { code: '5992', name: 'Florists', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5993', name: 'Cigar Stores & Stands', category: 'Retail', tier: 'HIGH', level2Expected: false },
  { code: '5994', name: 'News Dealers & Newsstands', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5995', name: 'Pet Shops, Pet Food & Supplies', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '5996', name: 'Parking Lots, Garages', category: 'Services', tier: 'MEDIUM', level2Expected: false, notes: 'Delayed/minibill charges need MIT-capable vaulting.' },
  { code: '5997', name: 'Electric Vehicle Charging', category: 'Services', tier: 'MEDIUM', level2Expected: false, notes: 'Unattended terminal + delayed capture: same exposure as fuel.' },
  { code: '5998', name: 'Counseling Services', category: 'Services', tier: 'MEDIUM', level2Expected: false },
  { code: '6012', name: 'Financial Institutions — Merchandise & Services', category: 'Financial', tier: 'PROHIBITED', level2Expected: false, notes: 'Acquirer-only category; a merchant cannot hold this MCC.' },
  { code: '6051', name: 'Non-Financial Institutions — FX, Crypto, Money Orders', category: 'Financial', tier: 'PROHIBITED', level2Expected: false, notes: 'MSB/crypto: requires a licence and a specialist acquirer.' },
  { code: '6211', name: 'Securities & Brokerage', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '6513', name: 'Real Estate Agents & Managers', category: 'Property', tier: 'MEDIUM', level2Expected: true },
  { code: '6532', name: 'Payment Transaction — Foreign Mail Order', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '6533', name: 'Payment Transaction — Foreign Money Order', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '6536', name: 'Money Transmitting — Intra Country', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '6537', name: 'Money Transmitting — Intrastate', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '6538', name: 'Money Transmitting — International', category: 'Financial', tier: 'PROHIBITED', level2Expected: false },
  { code: '7011', name: 'Lodging — Hotels, Motels, Resorts', category: 'Hospitality', tier: 'MEDIUM', level2Expected: true, notes: 'Incidental/deferred authorisations require MIT mandates and clear descriptors.' },
  { code: '7012', name: 'Vacation Rentals', category: 'Hospitality', tier: 'HIGH', level2Expected: false },
  { code: '7013', name: 'Master Land Community Publishers', category: 'Media', tier: 'LOW', level2Expected: false },
  { code: '7251', name: 'Barber & Beauty Shops', category: 'Personal Services', tier: 'LOW', level2Expected: false },
  { code: '7261', name: 'Funeral Services & Crematoria', category: 'Personal Services', tier: 'MEDIUM', level2Expected: false },
  { code: '7273', name: 'Dating Services', category: 'Entertainment', tier: 'HIGH', level2Expected: false, notes: 'Recurring billing plus emotional chargebacks: a monitoring category.' },
  { code: '7297', name: 'Massage Parlours', category: 'Personal Services', tier: 'HIGH', level2Expected: false },
  { code: '7298', name: 'Health & Beauty Spas', category: 'Personal Services', tier: 'MEDIUM', level2Expected: false },
  { code: '7311', name: 'Advertising Services', category: 'Business Services', tier: 'MEDIUM', level2Expected: true },
  { code: '7339', name: 'Secretarial / Support Services', category: 'Business Services', tier: 'LOW', level2Expected: true },
  { code: '7361', name: 'Employment Agencies & Staffing', category: 'Business Services', tier: 'MEDIUM', level2Expected: true },
  { code: '7399', name: 'Business Services — Not Elsewhere Classified', category: 'Business Services', tier: 'MEDIUM', level2Expected: true },
  { code: '7512', name: 'Automotive Rental & Leasing', category: 'Automotive', tier: 'MEDIUM', level2Expected: false, notes: 'Cardholder-name matching and incidental mandates apply.' },
  { code: '7513', name: 'Truck & Trailer Rental/Leasing — No Driver', category: 'Automotive', tier: 'MEDIUM', level2Expected: false },
  { code: '7538', name: 'Automotive Service Shops, Maintenance', category: 'Automotive', tier: 'LOW', level2Expected: true },
  { code: '7641', name: 'Antique Reproduction & Restoration', category: 'Retail', tier: 'LOW', level2Expected: false },
  { code: '7922', name: 'Theatrical Ticket Agents', category: 'Entertainment', tier: 'MEDIUM', level2Expected: false },
  { code: '7995', name: 'Betting, Wagering, Lottery & Casino Chips', category: 'Entertainment', tier: 'PROHIBITED', level2Expected: false, notes: 'Gambling requires a licensed-category acquirer and per-country approvals.' },
  { code: '8011', name: 'Doctors & Physicians', category: 'Healthcare', tier: 'LOW', level2Expected: true },
  { code: '8021', name: 'Dentists & Orthodontists', category: 'Healthcare', tier: 'LOW', level2Expected: true },
  { code: '8099', name: 'Medical & Health Services — Not Elsewhere Classified', category: 'Healthcare', tier: 'MEDIUM', level2Expected: true },
  { code: '8211', name: 'Elementary & Secondary Schools', category: 'Education', tier: 'LOW', level2Expected: true },
  { code: '8220', name: 'Colleges & Universities', category: 'Education', tier: 'LOW', level2Expected: true },
  { code: '8299', name: 'Schools & Educational Services — NEC', category: 'Education', tier: 'MEDIUM', level2Expected: false, notes: 'High-ticket course packages: refund-policy documentation is required.' },
  { code: '8398', name: 'Charitable & Social Service Organisations', category: 'Nonprofit', tier: 'MEDIUM', level2Expected: false },
  { code: '8641', name: 'Civic & Social Organisations', category: 'Nonprofit', tier: 'LOW', level2Expected: false },
  { code: '8999', name: 'Professional Services (NEC)', category: 'Business Services', tier: 'LOW', level2Expected: true },
  { code: '9399', name: 'Government Services — NEC', category: 'Government', tier: 'LOW', level2Expected: false },
  { code: '4121', name: 'Taxicabs & Limousines', category: 'Transport', tier: 'MEDIUM', level2Expected: false, notes: 'Delayed tip adjust must be a compliant MIT.' },
  { code: '4784', name: 'Bridge & Highway Fees, Tolls', category: 'Transport', tier: 'MEDIUM', level2Expected: false },
  { code: '4814', name: 'Telecom Equipment & Phone Cards', category: 'Utilities', tier: 'HIGH', level2Expected: false },
  { code: '4816', name: 'Computer Network / Internet Services — ISP', category: 'Digital', tier: 'MEDIUM', level2Expected: true },
  { code: '5045', name: 'Computers & Computer Peripheral Equipment', category: 'Wholesale', tier: 'MEDIUM', level2Expected: true },
  { code: '5122', name: 'Drugs, Drug Proprietors & Druggists Sundries', category: 'Wholesale', tier: 'MEDIUM', level2Expected: true },
  { code: '5999', name: 'Miscellaneous & Specialty Retail Stores', category: 'Retail', tier: 'MEDIUM', level2Expected: false },
];

/** Industry text that makes an application non-underwritable regardless of MCC. */
export const PROHIBITED_INDUSTRIES: { match: RegExp; label: string; why: string }[] = [
  { match: /(?:^|\W)(cbd|thc|cannabis|marijuana|dispensary)(?:\W|$)/i, label: 'Cannabis & derivatives', why: 'Federally prohibited in the US; networks decline knowingly.' },
  { match: /(?:^|\W)(gambl|casino|sports ?book|lottery|poker|racebook)(?:\W|$)/i, label: 'Gambling', why: 'Requires a licensed gambling acquirer and per-country approvals.' },
  { match: /(?:^|\W)(crypto|bitcoin|mining rig|token sale|ico)(?:\W|$)/i, label: 'Digital assets', why: 'MSB/VASP licensing plus chargeback exposure.' },
  { match: /(?:^|\W)(payday|cash advance|check cashing|title loan)(?:\W|$)/i, label: 'Short-term credit', why: 'Tier 1 monitoring and state lending licences.' },
  { match: /(?:^|\W)(arms|ammunition|firearm|weapon)(?:\W|$)/i, label: 'Weapons', why: 'Network-restricted merchandise.' },
  { match: /(?:^|\W)(adult|porn|erotic|cam model|onlyfans)(?:\W|$)/i, label: 'Adult content', why: 'Visa 615.6 controlled-merchandise rules; most acquirers decline.' },
  { match: /(?:^|\W)(tabacco|tobacco|vape|e-?cigarette|nicotine)(?:\W|$)/i, label: 'Tobacco & vaping', why: 'PACT Act registration and state licensing.' },
  { match: /(?:^|\W)(mlm|multi.?level|pyramid|lead generation)(?:\W|$)/i, label: 'Multi-level marketing', why: 'High consumer-complaint rates.' },
  { match: /(?:^|\W)(debt (?:relief|settlement)|credit repair)(?:\W|$)/i, label: 'Debt relief', why: 'Prohibited or restricted in many jurisdictions.' },
  { match: /(?:^|\W)(fraud|stolen|counterfeit|hack|crack)(?:\W|$)/i, label: 'Illegal goods or services', why: 'Cannot be underwritten at all.' },
];

export function mccLookup(code: unknown): McsEntry | null {
  const raw = String(code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) return null;
  return MCC_CATALOGUE.find((entry) => entry.code.toUpperCase() === raw) || null;
}

export function mccTier(code: unknown): RiskTier {
  return mccLookup(code)?.tier || 'MEDIUM';
}

/** Free-text industry scan; returns every category the business trips. */
export function detectProhibitedIndustry(text: unknown): { label: string; why: string }[] {
  const hay = String(text || '');
  return PROHIBITED_INDUSTRIES.filter((entry) => entry.match.test(hay)).map(({ label, why }) => ({ label, why }));
}

export interface OwnerInput {
  name?: string | null;
  role?: string | null;
  ownershipPercent?: number | string | null;
  dob?: string | Date | null;
  country?: string | null;
  idType?: string | null;
  idNumberMasked?: string | null;
  isControlPerson?: boolean | null;
  verified?: boolean | null;
  sanctions?: string | null;
  pep?: boolean | null;
}

export interface OwnerFinding {
  index: number;
  name: string;
  severity: 'ERROR' | 'WARN';
  code: string;
  message: string;
  fix: string;
}

/**
 * FinCEN CDD applied to the declared owners.
 *
 * The rule is two-prong: everyone holding 25% or more, plus exactly one person
 * with significant control. Missing either is a filing failure, so both are
 * errors — and the identity document is an error too, because an unverified name
 * is not "know your customer", it is "trust your merchant".
 */
export function validateBeneficialOwners(owners: OwnerInput[]): { valid: boolean; required: number; identified: number; findings: OwnerFinding[]; ownershipTotal: number } {
  const findings: OwnerFinding[] = [];
  const list = Array.isArray(owners) ? owners : [];
  const ownershipTotal = round2(list.reduce((sum, owner) => sum + Math.max(0, Number(owner.ownershipPercent) || 0), 0));
  const qualifying = list.filter((owner) => (Number(owner.ownershipPercent) || 0) >= UBO_OWNERSHIP_THRESHOLD);
  // Titles are spelled out as often as they are abbreviated, and a filing rejected for
  // "no control person" when the form already says "Chief Executive Officer" wastes a
  // week. Shareholders and staff are deliberately not in this list.
  const CONTROL_TITLE = /control|chief|ceo|cfo|coo|president|managing|partner|director|founder|proprietor|\bowner\b|signatory|officer/i;
  const control = list.filter((owner) => owner.isControlPerson || CONTROL_TITLE.test(String(owner.role || '')));

  list.forEach((owner, index) => {
    const name = String(owner.name || '').trim();
    const push = (severity: OwnerFinding['severity'], code: string, message: string, fix: string) => findings.push({ index, name: name || `owner ${index + 1}`, severity, code, message, fix });
    if (!name) push('ERROR', 'NAME_MISSING', 'Owner has no legal name.', 'Capture the full name as it appears on the ID.');
    if (!owner.idType) push('ERROR', 'ID_TYPE_MISSING', 'No identity document type recorded.', 'Record passport, national ID or driving licence.');
    if (!owner.idNumberMasked) push('ERROR', 'ID_NUMBER_MISSING', 'No identity document reference recorded.', 'Store the masked document reference; never the full number.');
    if (!owner.dob) push('WARN', 'DOB_MISSING', 'Date of birth not captured.', 'Needed for sanctions/PEP matching precision.');
    if (!owner.country) push('WARN', 'COUNTRY_MISSING', 'Nationality/residence not captured.', 'Required for PEP determination.');
    if (String(owner.sanctions || '').toUpperCase() === 'HIT') push('ERROR', 'SANCTIONS_HIT', 'Sanctions screening returned a match.', 'Do not onboard; escalate to compliance with the match detail.');
    else if (!owner.sanctions) push('WARN', 'NOT_SCREENED', 'Owner has not been screened.', 'Run sanctions and PEP screening before approval.');
    if (owner.pep) push('WARN', 'PEP_FLAG', 'Owner is a politically exposed person.', 'Senior-management sign-off and enhanced due diligence required.');
    if (owner.verified === false) push('WARN', 'UNVERIFIED', 'Identity not verified against a document.', 'Verify the ID image or use a KYV vendor result.');
  });

  if (!list.length) findings.push({ index: -1, name: 'owners', severity: 'ERROR', code: 'NO_OWNERS', message: 'No beneficial owners declared.', fix: `List every individual holding ${UBO_OWNERSHIP_THRESHOLD}% or more, plus one control person.` });
  else {
    if (!qualifying.length && ownershipTotal < 100) findings.push({ index: -1, name: 'owners', severity: 'WARN', code: 'NO_25PCT_OWNER', message: `Nobody reaches the ${UBO_OWNERSHIP_THRESHOLD}% threshold and ownership sums to ${ownershipTotal}%.`, fix: 'Confirm the ownership table or record the control person explicitly.' });
    if (!control.length) findings.push({ index: -1, name: 'owners', severity: 'ERROR', code: 'NO_CONTROL_PERSON', message: 'No control person identified.', fix: 'Name one individual with significant responsibility to control the entity.' });
    if (ownershipTotal > 100.01) findings.push({ index: -1, name: 'owners', severity: 'ERROR', code: 'OWNERSHIP_OVER_100', message: `Declared ownership sums to ${ownershipTotal}%.`, fix: 'Correct the percentages so they total 100% or less.' });
  }

  const errors = findings.filter((f) => f.severity === 'ERROR');
  return { valid: errors.length === 0, required: Math.max(qualifying.length, 1) + (control.length ? 1 : 0), identified: list.length, findings, ownershipTotal };
}

export interface ApplicationInput {
  legalName?: string | null;
  tradingName?: string | null;
  entityType?: string | null;
  country?: string | null;
  taxId?: string | null;
  registrationNumber?: string | null;
  mcc?: string | null;
  vertical?: string | null;
  description?: string | null;
  estimatedMonthlyVolume?: number | string | null;
  averageTicket?: number | string | null;
  ticketMax?: number | string | null;
  onlineSharePercent?: number | string | null;
  cardNotPresentPercent?: number | string | null;
  establishedMonths?: number | string | null;
  beneficialOwners?: OwnerInput[] | null;
  principals?: { name?: string; title?: string; ssnLast4?: string; homeCountry?: string }[] | null;
  bankAccount?: string | null;
  websiteUrl?: string | null;
  processingHistory?: { months?: number; chargebackRate?: number; volume?: number; priorDecline?: boolean } | null;
  screening?: { sanctions?: string | null; pep?: boolean | null; adverseMedia?: string | null; source?: string | null; asOf?: string | null } | null;
  docs?: string[] | null;
}

export interface ScoredApplication {
  score: number;
  riskTier: RiskTier;
  drivers: { code: string; label: string; weight: number; detail: string }[];
  blockers: string[];
  findings: { field: string; severity: 'ERROR' | 'WARN'; code: string; message: string; fix: string }[];
  requiredDocuments: string[];
  missingDocuments: string[];
  complete: boolean;
}

function n(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Statement descriptor: 22 chars, no ambiguity, and recognisable on a bank line. */
export function validateDescriptor(descriptor: unknown, opts: { legalName?: string | null; tradingName?: string | null; city?: string | null } = {}): { valid: boolean; value: string; warnings: string[]; errors: string[] } {
  const raw = String(descriptor ?? '').trim().toUpperCase();
  const warnings: string[] = [];
  const errors: string[] = [];
  if (!raw) errors.push('A statement descriptor is required.');
  if (raw.length > 22) errors.push(`Descriptor is ${raw.length} characters; acquirers truncate at 22.`);
  if (raw && !/^[A-Z0-9 */&.'#-]+$/.test(raw)) errors.push('Descriptor may only use letters, digits, spaces and / * & . \' # -');
  if (raw && !/[A-Z]/.test(raw)) errors.push('Descriptor must contain at least one letter.');
  if (raw && !/\d/.test(raw) && !opts.city) warnings.push('Adding a city/phone suffix reduces "I don\'t recognise this" chargebacks.');
  if (raw && opts.tradingName && !sharesToken(raw, opts.tradingName) && !sharesToken(raw, opts.legalName)) {
    warnings.push('Descriptor does not contain the trading or legal name; cardholders dispute unrecognisable lines at a much higher rate.');
  }
  if (/\bTEST\b|\bFAQ\b|\bCALL ME\b/.test(raw)) warnings.push('Some acquirers reject placeholder or conversational descriptor text.');
  return { valid: errors.length === 0, value: raw.slice(0, 22), warnings, errors };
}

function sharesToken(a: string, b?: string | null): boolean {
  const tokensB = String(b || '').toUpperCase().split(/[^A-Z0-9]+/).filter((t) => t.length >= 4);
  return tokensB.some((token) => a.includes(token));
}

/** Documents an acquirer will ask for, driven by what the application says. */
export function documentChecklist(app: ApplicationInput): string[] {
  const docs = new Set<string>(['CERTIFICATE_GOOD_STANDING', 'BANK_LETTER_OR_VOIDED_CHEQUE', 'OWNER_ID']);
  if (n(app.establishedMonths) < 12) docs.add('BUSINESS_BANK_STATEMENTS_3M');
  if (app.entityType === 'CORPORATION') { docs.add('ARTICLES_INCORPORATION'); docs.add('BOARD_RESOLUTION'); }
  if (app.entityType === 'PARTNERSHIP') docs.add('PARTNERSHIP_AGREEMENT');
  if (app.entityType === 'NGO') { docs.add('CHARITY_REGISTRATION'); docs.add('IRS_501C3_LETTER'); }
  if (n(app.onlineSharePercent) > 0 || app.websiteUrl) { docs.add('WEBSITE_TERMS_PRIVACY_REFUND'); docs.add('SITE_SCREENSHOTS'); }
  if (n(app.estimatedMonthlyVolume) >= 100000) docs.add('FINANCIAL_STATEMENTS_YEARED');
  if (mccTier(app.mcc) === 'HIGH') { docs.add('ENHANCED_DUE_DILIGENCE'); docs.add('PROCESSING_HISTORY_LETTER'); }
  // Scan the same fields scoreApplication scans: a trading name like "Crypto Kiosks"
  // has to produce the legal opinion as well as the blocker.
  if (detectProhibitedIndustry(`${app.vertical || ''} ${app.description || ''} ${app.tradingName || ''} ${app.legalName || ''}`).length) docs.add('LEGAL_OPINION');
  return [...docs].sort();
}

/**
 * Score the application 0-100 and land on a risk tier.
 *
 * The weights are the ones an underwriter's committee actually argues about:
 * card-not-present share and delivery latency drive chargebacks, business age and
 * prior processing history drive confidence, and an unverifiable owner set is not
 * a score — it is a blocker. Prohibited industry or a sanctions hit short-circuits
 * to PROHIBITED so nobody "adjusts" their way past it.
 */
export function scoreApplication(app: ApplicationInput): ScoredApplication {
  const drivers: ScoredApplication['drivers'] = [];
  const blockers: string[] = [];
  const findings: ScoredApplication['findings'] = [];
  const push = (code: string, label: string, weight: number, detail: string) => drivers.push({ code, label, weight, detail });

  const volume = n(app.estimatedMonthlyVolume);
  const cnp = Math.max(n(app.cardNotPresentPercent), n(app.onlineSharePercent));
  const avgTicket = n(app.averageTicket);
  const maxTicket = n(app.ticketMax, avgTicket);
  const age = n(app.establishedMonths);
  const tierFromMcc = mccTier(app.mcc);

  // ── completeness ─────────────────────────────────────────────────────────
  const required: [keyof ApplicationInput, string, string][] = [
    ['legalName', 'LEGAL_NAME', 'Legal business name is required.'],
    ['country', 'COUNTRY', 'Incorporation country is required.'],
    ['taxId', 'TAX_ID', 'Tax identifier (EIN/VAT/RC) is required.'],
    ['mcc', 'MCC', 'A merchant category code must be assigned.'],
    ['entityType', 'ENTITY_TYPE', 'Business entity type is required.'],
  ];
  for (const [field, code, message] of required) {
    if (!String((app as any)[field] ?? '').trim()) findings.push({ field: String(field), severity: 'ERROR', code, message, fix: `Complete ${String(field)} before submission.` });
  }
  if (app.mcc && !mccLookup(app.mcc)) findings.push({ field: 'mcc', severity: 'WARN', code: 'MCC_UNKNOWN', message: `MCC ${app.mcc} is not in the catalogue.`, fix: 'Confirm the code with the acquirer; an unlisted code delays underwriting.' });
  if (app.taxId && !/^[A-Z0-9-]{6,20}$/.test(String(app.taxId).toUpperCase().trim())) findings.push({ field: 'taxId', severity: 'WARN', code: 'TAXID_SHAPE', message: 'Tax identifier does not match a familiar format.', fix: 'Re-key the EIN/VAT exactly as registered.' });
  if (avgTicket > 0 && maxTicket > 0 && maxTicket < avgTicket) findings.push({ field: 'ticketMax', severity: 'ERROR', code: 'TICKET_INCONSISTENT', message: 'Maximum ticket is below the average ticket.', fix: 'Correct the figures — an acquirer will read this as an inaccurate application.' });

  const owners = validateBeneficialOwners(app.beneficialOwners || []);
  for (const ownerFinding of owners.findings) {
    findings.push({ field: `beneficialOwners[${ownerFinding.index}]`, severity: ownerFinding.severity, code: ownerFinding.code, message: `${ownerFinding.name}: ${ownerFinding.message}`, fix: ownerFinding.fix });
  }
  if (owners.findings.some((f) => f.code === 'SANCTIONS_HIT')) blockers.push('A beneficial owner matched a sanctions list.');

  // ── industry ─────────────────────────────────────────────────────────────
  const prohibited = detectProhibitedIndustry(`${app.vertical || ''} ${app.description || ''} ${app.tradingName || ''} ${app.legalName || ''}`);
  for (const entry of prohibited) blockers.push(`${entry.label}: ${entry.why}`);
  if (tierFromMcc === 'PROHIBITED') blockers.push(`MCC ${app.mcc} is an acquirer-only or network-restricted category.`);
  if (blockers.length) return { score: 0, riskTier: 'PROHIBITED', drivers, blockers, findings, requiredDocuments: documentChecklist(app), missingDocuments: [], complete: false };

  let score = 72;
  push('BASELINE', 'Baseline application', 72, 'A structurally complete, non-restricted business.');

  if (age >= 36) { score += 10; push('SEASONED', 'Business age', 10, `${age} months trading.`); }
  else if (age >= 12) { score += 4; push('AGE_OK', 'Business age', 4, `${age} months trading.`); }
  else { score -= 14; push('NEW_BUSINESS', 'Business age', -14, `${age || 0} months trading — start-up risk.`); }

  if (cnp >= 80) { score -= 20; push('CNP_HEAVY', 'Card-not-present share', -20, `${cnp}% CNP: no terminal, no chip, higher fraud.`); }
  else if (cnp >= 40) { score -= 9; push('CNP_MIX', 'Card-not-present share', -9, `${cnp}% CNP.`); }
  else { score += 5; push('CARD_PRESENT', 'Predominantly card-present', 5, `${cnp}% CNP.`); }

  if (avgTicket > 500) { score -= 10; push('LARGE_TICKET', 'Average ticket', -10, `${avgTicket.toFixed(2)} average — fewer, bigger disputes.`); }
  else if (avgTicket > 0 && avgTicket <= 75) { score += 4; push('SMALL_TICKET', 'Average ticket', 4, `${avgTicket.toFixed(2)} average.`); }

  if (volume >= 250000) { score += 6; push('VOLUME_SCALE', 'Declared volume', 6, `${volume.toFixed(0)} / month supports negotiated pricing.`); }
  else if (volume > 0 && volume < 2000) { score -= 6; push('VOLUME_THIN', 'Declared volume', -6, `${volume.toFixed(0)} / month is below most acquirers\' economics.`); }

  if (maxTicket >= 2500) { score -= 6; push('BIG_MAX_TICKET', 'Maximum ticket', -6, `${maxTicket.toFixed(2)} single-ticket exposure.`); }

  const history = app.processingHistory || {};
  const cbRate = n(history.chargebackRate);
  if (cbRate > 1) { score -= 25; push('CB_HIGH', 'Prior chargeback rate', -25, `${cbRate}% exceeds the 1% monitoring threshold.`); }
  else if (cbRate > 0.5) { score -= 10; push('CB_ELEVATED', 'Prior chargeback rate', -10, `${cbRate}% — inside limits, watched.`); }
  else if (n(history.months) >= 6) { score += 8; push('HISTORY_CLEAN', 'Prior processing history', 8, `${history.months} months at ${cbRate || 0}% chargebacks.`); }
  if (history.priorDecline) { score -= 12; push('PRIOR_DECLINE', 'Previously declined', -12, 'A prior decline elsewhere must be explained in the narrative.'); }

  const screening = app.screening || {};
  if (String(screening.sanctions || '').toUpperCase() === 'HIT') blockers.push('Entity matched a sanctions list.');
  if (screening.pep) { score -= 8; push('PEP', 'PEP connection', -8, 'Politically exposed person involved: enhanced due diligence.'); }
  if (String(screening.adverseMedia || '').toUpperCase() === 'HIT') { score -= 15; push('ADVERSE_MEDIA', 'Adverse media', -15, 'Negative news requires a written explanation.'); }
  if (!screening.source) findings.push({ field: 'screening', severity: 'WARN', code: 'SCREENING_MISSING', message: 'No screening source recorded.', fix: 'Run sanctions/PEP/adverse-media screening and store the verdict with an as-of date.' });

  if (tierFromMcc === 'HIGH') { score -= 14; push('MCC_HIGH', 'High-risk category', -14, `MCC ${app.mcc} is a monitored category.`); }
  else if (tierFromMcc === 'MEDIUM') { score -= 5; push('MCC_MEDIUM', 'Medium-risk category', -5, `${app.mcc ? `MCC ${app.mcc}` : 'No MCC assigned'}${app.mcc && !mccLookup(app.mcc) ? ' (not in catalogue, priced as medium)' : ''}.`); }
  else { score += 4; push('MCC_LOW', 'Low-risk category', 4, `MCC ${app.mcc}.`); }

  const requiredDocuments = documentChecklist(app);
  const provided = new Set((app.docs || []).map((d) => String(d).toUpperCase()));
  const missingDocuments = requiredDocuments.filter((doc) => !provided.has(doc));
  if (missingDocuments.length) {
    score -= Math.min(15, missingDocuments.length * 3);
    push('DOCS_MISSING', 'Outstanding documents', -Math.min(15, missingDocuments.length * 3), `${missingDocuments.length} of ${requiredDocuments.length} required documents not attached.`);
    for (const doc of missingDocuments) findings.push({ field: 'docs', severity: 'WARN', code: 'DOC_MISSING', message: `${doc} not attached.`, fix: 'Upload the document or record why it is unavailable.' });
  }

  if (!owners.valid) score -= 12;
  // An entity-level sanctions hit found later than the industry gate still means no
  // score applies — reporting "67 / PROHIBITED" invites someone to argue the number.
  score = blockers.length ? 0 : Math.max(0, Math.min(100, round2(score)));

  // A monitored industry cannot be scored its way out of its programme: a package
  // store or a dating service that looks clean on the numbers still lands on the
  // tier its acquirer places it in, because that tier is what decides the reserve,
  // the monitoring enrolment and the settlement days.
  const TIER_RANK: Record<RiskTier, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, PROHIBITED: 3 };
  const tierFromScore: RiskTier = score >= 78 ? 'LOW' : score >= 58 ? 'MEDIUM' : 'HIGH';
  const floor = mccLookup(app.mcc);
  const floored = floor && TIER_RANK[floor.tier] > TIER_RANK[tierFromScore] ? (floor.tier === 'PROHIBITED' ? 'HIGH' : floor.tier) : tierFromScore;
  const riskTier: RiskTier = blockers.length ? 'PROHIBITED' : floored;
  if (floor && floored !== tierFromScore) push('MCC_TIER_FLOOR', 'Category tier floor', 0, `MCC ${app.mcc} is underwritten as ${floored} regardless of the ${tierFromScore} score.`);

  return { score, riskTier, drivers, blockers, findings, requiredDocuments, missingDocuments, complete: missingDocuments.length === 0 && owners.valid && !findings.some((f) => f.severity === 'ERROR') };
}

export interface UnderwritingTerms {
  reservePercent: number;
  reserveDays: number;
  monthlyVolumeCap: number | null;
  chargebackMonitor: 'NONE' | 'MATCH_LIST' | 'VML' | 'CE3';
  reviewCadenceMonths: number;
  requireLevel2: boolean;
  allowDelayedCapture: boolean;
  settlementDays: number;
  conditions: string[];
}

/** The terms a tier buys — and the conditions attached to them. */
export function termsFor(input: { riskTier: RiskTier; score?: number | null; volume?: number | null; cnpPercent?: number | null; establishedMonths?: number | null }): UnderwritingTerms {
  const tier = input.riskTier;
  const cnp = n(input.cnpPercent);
  const terms: UnderwritingTerms = {
    reservePercent: 0,
    reserveDays: 0,
    monthlyVolumeCap: null,
    chargebackMonitor: 'NONE',
    reviewCadenceMonths: RECHECK_MONTHS[tier] ?? 12,
    requireLevel2: false,
    allowDelayedCapture: true,
    settlementDays: 2,
    conditions: [],
  };
  if (tier === 'LOW') {
    terms.settlementDays = 1;
    terms.conditions.push('Standard terms. No reserve.');
  } else if (tier === 'MEDIUM') {
    terms.reservePercent = cnp >= 50 ? 5 : 0;
    terms.reserveDays = terms.reservePercent ? 90 : 0;
    terms.chargebackMonitor = 'MATCH_LIST';
    terms.requireLevel2 = true;
    terms.conditions.push('Level 2 data required on B2B tickets to keep the qualified rate.');
    if (terms.reservePercent) terms.conditions.push(`${terms.reservePercent}% rolling reserve for ${terms.reserveDays} days while volume proves out.`);
  } else if (tier === 'HIGH') {
    terms.reservePercent = 10;
    terms.reserveDays = 180;
    terms.chargebackMonitor = 'VML';
    terms.monthlyVolumeCap = Math.round(Math.max(20000, n(input.volume) * 0.6));
    terms.allowDelayedCapture = false;
    terms.settlementDays = 3;
    terms.requireLevel2 = true;
    terms.conditions.push('Monthly volume cap and no delayed capture until 6 clean months of history.');
    if (n(input.establishedMonths) < 12) terms.conditions.push('New business: enhanced due diligence documented at 90 days.');
  } else {
    terms.conditions.push('Not underwritable on this programme.');
  }
  return terms;
}

export interface UnderwritingDecision {
  status: 'APPROVED' | 'DECLINED' | 'CHANGES_REQUESTED';
  riskTier: RiskTier;
  score: number;
  reasons: string[];
  terms: UnderwritingTerms;
  recheckDueAt: Date | null;
  reviewerNote: string;
}

/**
 * Turn a score into a decision.
 *
 * `CHANGES_REQUESTED` is the answer most of the time and the one platforms leave
 * out: the application is underwritable but incomplete, so the merchant is told
 * precisely what to fix instead of receiving a form letter.
 */
export function decideApplication(app: ApplicationInput, opts: { now?: Date; autoApproveAbove?: number; reviewBand?: [number, number]; requireOwnerVerification?: boolean } = {}): UnderwritingDecision {
  const now = opts.now || new Date();
  const scored = scoreApplication(app);
  const auto = n(opts.autoApproveAbove, 80);
  const reasons = [
    ...scored.blockers,
    ...scored.drivers.map((d) => `${d.label}: ${d.detail}`),
  ];
  const unverified = (app.beneficialOwners || []).filter((owner) => owner.verified === false).length;

  if (scored.riskTier === 'PROHIBITED') {
    return { status: 'DECLINED', riskTier: 'PROHIBITED', score: 0, reasons: scored.blockers.length ? scored.blockers : ['Industry cannot be underwritten.'], terms: termsFor({ riskTier: 'PROHIBITED' }), recheckDueAt: null, reviewerNote: 'Declined at the prohibited-industry gate; no score was applied.' };
  }
  if (!scored.complete) {
    return {
      status: 'CHANGES_REQUESTED', riskTier: scored.riskTier, score: scored.score,
      reasons: [...scored.findings.filter((f) => f.severity === 'ERROR').map((f) => f.message), ...scored.missingDocuments.map((doc) => `${doc} outstanding`)],
      terms: termsFor({ riskTier: scored.riskTier, volume: n(app.estimatedMonthlyVolume), cnpPercent: n(app.cardNotPresentPercent), establishedMonths: n(app.establishedMonths) }),
      recheckDueAt: null,
      reviewerNote: 'Application is underwritable but incomplete; return to the merchant with this list.',
    };
  }
  if (opts.requireOwnerVerification && unverified > 0) {
    return { status: 'CHANGES_REQUESTED', riskTier: scored.riskTier, score: scored.score, reasons: [`${unverified} beneficial owner(s) are not identity-verified.`], terms: termsFor({ riskTier: scored.riskTier }), recheckDueAt: null, reviewerNote: 'CDD identity verification outstanding.' };
  }
  if (scored.score >= auto && scored.riskTier !== 'HIGH') {
    const cadence = RECHECK_MONTHS[scored.riskTier] ?? 12;
    return {
      status: 'APPROVED', riskTier: scored.riskTier, score: scored.score, reasons,
      terms: termsFor({ riskTier: scored.riskTier, volume: n(app.estimatedMonthlyVolume), cnpPercent: n(app.cardNotPresentPercent), establishedMonths: n(app.establishedMonths) }),
      recheckDueAt: new Date(now.getTime() + cadence * 30.44 * 86400000),
      reviewerNote: `Auto-approved on a ${scored.score} score at ${scored.riskTier} tier.`,
    };
  }
  return {
    status: 'CHANGES_REQUESTED',
    riskTier: scored.riskTier,
    score: scored.score,
    reasons: [...reasons, `Score ${scored.score} is below the ${auto} auto-approve line — committee sign-off required.`],
    terms: termsFor({ riskTier: scored.riskTier, volume: n(app.estimatedMonthlyVolume), cnpPercent: n(app.cardNotPresentPercent), establishedMonths: n(app.establishedMonths) }),
    recheckDueAt: null,
    reviewerNote: scored.riskTier === 'HIGH' ? 'High-risk tier: manual underwriting with reserve and volume cap.' : 'Held for manual review.',
  };
}

/** Applications whose periodic KYB refresh is due (or overdue). */
export function recheckQueue(applications: { id: string; status?: string | null; riskTier?: string | null; decidedAt?: Date | string | null; recheckDueAt?: Date | string | null; screening?: { asOf?: string | null } | null }[], now: Date = new Date()) {
  const due: { id: string; tier: RiskTier; due: Date; overdueDays: number }[] = [];
  for (const app of applications || []) {
    if (String(app.status || '').toUpperCase() !== 'APPROVED') continue;
    const tier = (String(app.riskTier || 'LOW').toUpperCase() as RiskTier) || 'LOW';
    const cadence = RECHECK_MONTHS[tier] ?? 12;
    if (!cadence) continue;
    // `recheckDueAt` is authoritative; otherwise the cadence runs from the decision, and
    // failing that from the last screening date so a row with no recorded decision date
    // does not disappear from the refresh queue forever.
    const asOf = app.screening?.asOf ? new Date(app.screening.asOf) : null;
    const base = app.recheckDueAt
      ? new Date(app.recheckDueAt as any)
      : app.decidedAt
        ? new Date(new Date(app.decidedAt as any).getTime() + cadence * 30.44 * 86400000)
        : asOf && Number.isFinite(asOf.getTime())
          ? new Date(asOf.getTime() + cadence * 30.44 * 86400000)
          : null;
    if (!base || !Number.isFinite(base.getTime())) continue;
    if (base.getTime() <= now.getTime()) due.push({ id: app.id, tier, due: base, overdueDays: Math.round((now.getTime() - base.getTime()) / 86400000) });
  }
  return due.sort((a, b) => b.overdueDays - a.overdueDays);
}

/** Pipeline stats for the onboarding screen. */
export function underwritingSummary(applications: { status?: string | null; riskTier?: string | null; score?: number | null; submittedAt?: Date | string | null; decidedAt?: Date | string | null }[], now: Date = new Date()) {
  const byStatus: Record<string, number> = {};
  const byTier: Record<string, number> = {};
  let decidedCount = 0;
  let decisionHours = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  for (const app of applications || []) {
    const status = String(app.status || 'DRAFT').toUpperCase();
    byStatus[status] = (byStatus[status] || 0) + 1;
    const tier = String(app.riskTier || 'UNKNOWN').toUpperCase();
    byTier[tier] = (byTier[tier] || 0) + 1;
    if (app.score != null && Number.isFinite(Number(app.score))) {
      scoreSum += Number(app.score);
      scoreCount += 1;
    }
    if (app.submittedAt && app.decidedAt) {
      const hours = (new Date(app.decidedAt as any).getTime() - new Date(app.submittedAt as any).getTime()) / 3600000;
      if (Number.isFinite(hours) && hours >= 0) {
        decidedCount += 1;
        decisionHours += hours;
      }
    }
  }
  const open = (byStatus.SUBMITTED || 0) + (byStatus.UNDER_REVIEW || 0) + (byStatus.CHANGES_REQUESTED || 0);
  const approved = byStatus.APPROVED || 0;
  const declined = byStatus.DECLINED || 0;
  return {
    total: (applications || []).length,
    byStatus,
    byTier,
    open,
    approved,
    declined,
    approvalRate: approved + declined ? round2((approved / (approved + declined)) * 100) : 0,
    averageScore: scoreCount ? round2(scoreSum / scoreCount) : 0,
    averageDecisionHours: decidedCount ? round2(decisionHours / decidedCount) : 0,
    stale: (applications || []).filter((app) => app.submittedAt && now.getTime() - new Date(app.submittedAt as any).getTime() > 7 * 86400000 && !app.decidedAt).length,
  };
}
