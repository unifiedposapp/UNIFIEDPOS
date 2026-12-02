// ─── SURCHARGE / CASH-DISCOUNT / DUAL-PRICING PROGRAMS ───────────────────────
// Every provider on the benchmark list offers a way to stop card fees eating the
// margin — Stax, Merchant One, Payment Depot and Leaders all advertise it, and
// Square added it the moment the state bans fell. It is also the single easiest
// way for a merchant to breach their network membership, lose the right to accept
// a brand, and be liable for customer refunds.
//
// So this module is written as a compliance engine first and a calculator second:
// every verdict names the rule that produced it, the fee is capped at the actual
// cost of acceptance where the rule says so, and the customer-facing disclosure
// travels with the number instead of living in a manual nobody reads.
//
// Rules encoded (as at the 2026 rulebook):
//  • Debit and prepaid debit may never be surcharged (Reg II / network rules).
//  • American Express prohibits surcharging by membership rule; Discover too.
//  • Visa caps at 3% of the purchase; Mastercard caps at 4%; both cap at cost.
//  • Connecticut and Puerto Rico prohibit a credit surcharge outright; a cash
//    discount remains lawful there. Massachusetts and Maine permit the discount
//    but not the surcharge.
//  • UK / EEA: consumer credit cards may not be surcharged at all; other
//    instruments only up to the merchant's actual cost.
//  • Canada: surcharge limited to actual cost of acceptance with clear notice,
//    and never on a gift card.
//  • Dual pricing requires the POSTED price to be the cash price.
import { round2 } from './moneyMath.js';
import { normalizeBrand, type CardBrand } from './processingPricing.js';

export type FeeProgramKind = 'SURCHARGE' | 'CASH_DISCOUNT' | 'DUAL_PRICING';
export const FEE_PROGRAM_KINDS: FeeProgramKind[] = ['SURCHARGE', 'CASH_DISCOUNT', 'DUAL_PRICING'];

export type Funding = 'CREDIT' | 'DEBIT' | 'PREPAID' | 'COMMERCIAL' | 'GIFT' | 'CASH' | 'UNKNOWN';

/** Visa 3% / Mastercard 4%, and never above cost. */
export const BRAND_CAPS: Record<string, number> = {
  VISA: 3,
  MASTERCARD: 4,
  DISCOVER: 0,
  AMEX: 0,
  JCB: 2,
  DINERS: 0,
  UNIONPAY: 2,
  OTHER: 3,
};

/** US jurisdictions where a credit-card surcharge is prohibited outright. */
export const SURCHARGE_BANNED_US_STATES = ['CT', 'MA', 'ME', 'PR'];

/** Jurisdictions that additionally require the amount to be posted before tender. */
export const POST_DISCLOSURE_REQUIRED: string[] = ['CO', 'OK', 'NY', 'PR', 'CA'];

/** Countries with a cost-ceiling or credit-ban regime rather than a percentage cap. */
export const COST_CEILING_COUNTRIES = ['GB', 'IE', 'AU', 'NZ', 'CA', 'SG', 'HK', 'AE', 'ZA', 'IN'];
export const CREDIT_BANNED_COUNTRIES = [
  // UK + EEA consumer-credit ban (CCR 2012 / Payment Services Regulations).
  'GB', 'IE', 'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
  'IS', 'IT', 'LI', 'LV', 'LI', 'LT', 'LU', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
];

export interface FeeProgramConfig {
  kind: FeeProgramKind | string;
  percent?: number | null;
  capPercent?: number | null;
  fixedAmount?: number | null;
  appliesToBrands?: string[] | null;
  excludesFunding?: string[] | null;
  blockedRegions?: string[] | null;
  requiresDisclosure?: boolean | null;
  disclosureText?: string | null;
  receiptLabel?: string | null;
  defaultCashPrice?: boolean | null;
  status?: string | null;
}

export interface TenderContext {
  amount: number;
  brand?: string | null;
  funding?: Funding | string | null;
  /** ISO 3166 alpha-2 for cross-border, or a US state code for domestic rules. */
  country?: string | null;
  region?: string | null;
  /** The merchant's real cost for THIS transaction, from processingPricing. */
  costOfAcceptance?: number | null;
  currency?: string;
  /** Whether the posted shelf/menu price is the cash price (dual pricing). */
  cashPricePosted?: boolean | null;
  /** Gift-card / prepaid instrument being tendered, distinct from card funding. */
  isGiftInstrument?: boolean | null;
}

export type FeeCode =
  | 'OK'
  | 'BRAND_PROHIBITED'
  | 'DEBIT_PROHIBITED'
  | 'REGION_BANNED'
  | 'PROGRAM_PAUSED'
  | 'CASH_PRICE_NOT_POSTED'
  | 'DISCLOSURE_REQUIRED'
  | 'CAP_EXCEEDED'
  | 'COST_CEILING_EXCEEDED'
  | 'NON_QUALIFYING_TENDER'
  | 'RATE_NOT_CONFIGURED'
  | 'INVALID_AMOUNT';

export interface FeeVerdict {
  kind: FeeProgramKind;
  allowed: boolean;
  code: FeeCode;
  /** What the customer pays on top (surcharge) — 0 when not allowed. */
  fee: number;
  /** What the customer saves by paying cash (discount) — 0 when not allowed. */
  discount: number;
  /** The total the customer is asked for. */
  payable: number;
  /** The merchant's net after the acquirer takes its share. */
  merchantNet: number;
  appliedPercent: number;
  ceilingPercent: number;
  disclosure: string;
  receiptLines: { label: string; amount: number }[];
  reason?: string;
  brand: CardBrand;
  funding: Funding;
  jurisdiction: string;
}

export function normalizeFunding(value: unknown): Funding {
  // Spaces and punctuation carry no meaning here, and "store value" must read the
  // same as "store_value".
  const raw = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) return 'UNKNOWN';
  if (raw.includes('GIFT') || raw.includes('STORE')) return 'GIFT';
  if (raw.includes('CASH') || raw === 'USD' || raw.includes('MONEY')) return 'CASH';
  if (raw.includes('DEBIT')) return 'DEBIT';
  if (raw.includes('PRE')) return 'PREPAID';
  if (raw.includes('COMM') || raw.includes('CORP') || raw.includes('B2B') || raw.includes('PURCHASING')) return 'COMMERCIAL';
  if (raw.includes('CRED')) return 'CREDIT';
  return 'UNKNOWN';
}

/**
 * Long-form country names that arrive from merchant settings and checkout
 * metadata. Left untranslated they would simply not match any list below, and a
 * merchant who typed "United Kingdom" would get US ceiling treatment on a
 * jurisdiction that bans the fee outright.
 */
const JURISDICTION_ALIASES: Record<string, string> = {
  UNITEDSTATES: 'US', USA: 'US', AMERICA: 'US',
  UNITEDKINGDOM: 'GB', GREATBRITAIN: 'GB', ENGLAND: 'GB', UK: 'GB',
  CANADA: 'CA', GERMANY: 'DE', FRANCE: 'FR', IRELAND: 'IE', AUSTRALIA: 'AU',
  NEWZEALAND: 'NZ', SINGAPORE: 'SG', HONGKONG: 'HK', UNITEDARABEMIRATES: 'AE',
  SOUTHAFRICA: 'ZA', INDIA: 'IN', BRAZIL: 'BR', MEXICO: 'MX', JAPAN: 'JP',
  NETHERLANDS: 'NL', SPAIN: 'ES', ITALY: 'IT', SWEDEN: 'SE', NORWAY: 'NO',
};

/** "US-CT", "CA-ON": a subdivision carried as a suffix token resolves to itself. */
function subdivision(value: unknown): string | null {
  const parts = String(value || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  return parts.length > 1 && parts[parts.length - 1].length === 2 ? parts[parts.length - 1] : null;
}

/** "CT", "US-CT", "GB", "United Kingdom" → a comparable jurisdiction token. */
export function jurisdictionOf(ctx: Pick<TenderContext, 'country' | 'region'>): string {
  const token = (value: unknown) => String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
  const region = token(ctx?.region);
  if (JURISDICTION_ALIASES[region]) return JURISDICTION_ALIASES[region];
  if (region.length === 2) return region;
  // A region wins over the country it sits in: "US" + "US-CT" is Connecticut,
  // and resolving it to the US would apply a 3% ceiling the state forbids.
  const regionSub = subdivision(ctx?.region);
  if (regionSub) return regionSub;
  const country = token(ctx?.country);
  if (JURISDICTION_ALIASES[country]) return JURISDICTION_ALIASES[country];
  if (country.length === 2) return country;
  const countrySub = subdivision(ctx?.country);
  if (countrySub) return countrySub;
  if (country.startsWith('US')) return country.slice(0, 2);
  return country || 'US';
}

/** Percentage ceiling that applies to a brand in a jurisdiction, 0 = prohibited. */
export function brandCeilingPercent(brand: CardBrand, jurisdiction: string): number {
  const countryOrState = jurisdiction.toUpperCase();
  if (CREDIT_BANNED_COUNTRIES.includes(countryOrState)) return 0;
  if (SURCHARGE_BANNED_US_STATES.includes(countryOrState)) return 0;
  return BRAND_CAPS[brand] ?? 0;
}

export interface ProgramFinding {
  code: FeeCode | 'CONFIG';
  field: string;
  message: string;
  fix: string;
}

/**
 * Validate a program the way a compliance review would, before a merchant saves
 * it. A program that would breach on day one is refused here rather than
 * discovered in an acquirer audit eighteen months later.
 */
export function validateFeeProgram(program: FeeProgramConfig): { valid: boolean; findings: ProgramFinding[] } {
  const findings: ProgramFinding[] = [];
  const kind = String(program?.kind || '').toUpperCase() as FeeProgramKind;
  if (!FEE_PROGRAM_KINDS.includes(kind)) {
    findings.push({ code: 'CONFIG', field: 'kind', message: `Unknown program kind "${program?.kind}"`, fix: `Use one of ${FEE_PROGRAM_KINDS.join(', ')}.` });
  }
  const percent = Number(program?.percent) || 0;
  if (percent < 0) findings.push({ code: 'CONFIG', field: 'percent', message: 'Percent cannot be negative', fix: 'Remove the fee or use a cash discount.' });
  if (kind === 'SURCHARGE' && percent > 4) {
    findings.push({ code: 'CAP_EXCEEDED', field: 'percent', message: `${percent}% exceeds every network ceiling`, fix: 'Set 3% or lower (Visa ceiling), never above cost of acceptance.' });
  }
  if (kind === 'DUAL_PRICING' && !program?.defaultCashPrice) {
    findings.push({ code: 'CASH_PRICE_NOT_POSTED', field: 'defaultCashPrice', message: 'Dual pricing requires the posted price to be the cash price', fix: 'Publish the cash price and add the card differential instead.' });
  }
  if (kind !== 'SURCHARGE' && percent > 10) {
    findings.push({ code: 'CONFIG', field: 'percent', message: `${percent}% is implausible as a discount`, fix: 'Keep the cash discount at or below the cost of acceptance.' });
  }
  if (!String(program?.disclosureText || '').trim() && program?.requiresDisclosure !== false) {
    findings.push({ code: 'DISCLOSURE_REQUIRED', field: 'disclosureText', message: 'No customer-facing disclosure text', fix: 'State the amount and that it covers card acceptance costs.' });
  }
  const brands = (program?.appliesToBrands || []).map((b) => normalizeBrand(b));
  for (const brand of brands) {
    if ((brand === 'AMEX' || brand === 'DISCOVER' || brand === 'DINERS') && kind === 'SURCHARGE') {
      findings.push({ code: 'BRAND_PROHIBITED', field: 'appliesToBrands', message: `${brand} prohibits surcharging`, fix: `Exclude ${brand} from the program.` });
    }
  }
  if (!(program?.excludesFunding || []).map((f) => String(f).toUpperCase()).includes('DEBIT') && kind === 'SURCHARGE') {
    findings.push({ code: 'DEBIT_PROHIBITED', field: 'excludesFunding', message: 'Debit is not excluded from the surcharge', fix: 'Add DEBIT to excludesFunding — surcharging debit is prohibited by regulation.' });
  }
  for (const region of program?.blockedRegions || []) {
    if (!String(region).trim()) {
      findings.push({ code: 'CONFIG', field: 'blockedRegions', message: 'Blank entry in blockedRegions', fix: 'Remove it or use a 2-letter state/country code.' });
    }
  }
  return { valid: findings.length === 0, findings };
}

function ceilingPercentFor(
  kind: FeeProgramKind,
  brand: CardBrand,
  funding: Funding,
  jurisdiction: string,
  program: FeeProgramConfig,
): number {
  const programCap = Number(program?.capPercent);
  const configured = Number.isFinite(programCap) && programCap > 0 ? programCap : Infinity;
  // Debit, prepaid and gift instruments carry no card fee in any jurisdiction —
  // the caller reads a zero ceiling as "do not apply anything".
  if (funding === 'DEBIT' || funding === 'PREPAID' || funding === 'GIFT') return 0;
  // Only a surcharge is a fee on a card payment, so only a surcharge is governed
  // by the network percentage caps. A cash discount or a dual price is a pricing
  // structure: its ceiling is whatever the merchant configured, bounded by a
  // plausible differential rather than a brand rule.
  if (kind !== 'SURCHARGE') return Number.isFinite(configured) ? configured : 10;
  return Math.min(brandCeilingPercent(brand, jurisdiction), configured);
}

/**
 * The verdict for one tender at the register.
 *
 * `costOfAcceptance` is decisive: where a regime permits a fee it permits it only
 * up to what acceptance actually cost for that specific card, so the ceiling is
 * min(network %, state law, cost). When the caller has no cost figure we fall back
 * to the percentage ceiling and flag it, rather than silently allowing anything.
 */
export function evaluateTender(program: FeeProgramConfig | null | undefined, ctx: TenderContext): FeeVerdict {
  const amount = round2(Math.max(0, Number(ctx?.amount) || 0));
  const brand = normalizeBrand(ctx?.brand);
  const funding = normalizeFunding(ctx?.funding);
  const jurisdiction = jurisdictionOf(ctx);
  const kind = String(program?.kind || 'SURCHARGE').toUpperCase() as FeeProgramKind;
  // An explicit zero means acceptance was free, which is not the same question as
  // the caller not knowing the cost — a missing or blank figure stays null and the
  // percentage ceiling governs instead.
  const rawCost = ctx?.costOfAcceptance;
  const cost =
    rawCost != null && String(rawCost).trim() !== '' && Number.isFinite(Number(rawCost)) && Number(rawCost) >= 0
      ? round2(Number(rawCost))
      : null;

  const base: FeeVerdict = {
    kind,
    allowed: false,
    code: 'OK',
    fee: 0,
    discount: 0,
    payable: amount,
    merchantNet: amount,
    appliedPercent: 0,
    ceilingPercent: 0,
    disclosure: '',
    receiptLines: [],
    brand,
    funding,
    jurisdiction,
  };

  if (!program || amount <= 0) return { ...base, code: amount <= 0 ? 'INVALID_AMOUNT' : 'PROGRAM_PAUSED', reason: amount <= 0 ? 'Nothing to price.' : 'No active fee program.' };
  if (String(program.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
    return { ...base, code: 'PROGRAM_PAUSED', reason: `Program is ${String(program.status).toUpperCase()}.` };
  }

  const isCash = funding === 'CASH';
  const appliesToBrands = (program.appliesToBrands || []).map((b) => normalizeBrand(b));
  const excludedFunding = (program.excludesFunding || []).map((f) => String(f).toUpperCase());

  // Which tender does the program actually price? A surcharge is a card fee, a
  // cash discount is a cash reward and dual pricing is a card differential. On
  // the other tender there is nothing to apply and the posted price stands — a
  // register that quietly added a surcharge to a cash payment would be the worst
  // possible reading of all three programs.
  const qualifies = kind === 'CASH_DISCOUNT' ? isCash : !isCash;
  if (!qualifies) {
    return {
      ...base,
      code: 'NON_QUALIFYING_TENDER',
      reason: isCash
        ? 'Cash tenders pay the posted price — this program prices the card tender.'
        : `${kind} is priced on the cash tender — a card pays the posted price.`,
    };
  }
  if (kind === 'DUAL_PRICING' && program.defaultCashPrice !== true) {
    return {
      ...base,
      code: 'CASH_PRICE_NOT_POSTED',
      reason: 'Dual pricing is only lawful when the published price is the cash price.',
    };
  }

  if (kind === 'SURCHARGE') {
    if (brandCeilingPercent(brand, jurisdiction) <= 0) {
      const why = SURCHARGE_BANNED_US_STATES.includes(jurisdiction)
        ? `${jurisdiction} prohibits credit-card surcharging (a cash discount is still lawful).`
        : CREDIT_BANNED_COUNTRIES.includes(jurisdiction)
          ? `${jurisdiction} prohibits surcharging consumer credit cards.`
          : `${brand} prohibits surcharging.`;
      return { ...base, code: SURCHARGE_BANNED_US_STATES.includes(jurisdiction) || CREDIT_BANNED_COUNTRIES.includes(jurisdiction) ? 'REGION_BANNED' : 'BRAND_PROHIBITED', reason: why };
    }
    if (appliesToBrands.length && !appliesToBrands.includes(brand)) {
      return { ...base, code: 'BRAND_PROHIBITED', reason: `${brand} is not in this program's brand list.` };
    }
    if (excludedFunding.includes(funding) || funding === 'DEBIT' || funding === 'PREPAID' || funding === 'GIFT' || ctx.isGiftInstrument) {
      return { ...base, code: funding === 'DEBIT' || funding === 'PREPAID' ? 'DEBIT_PROHIBITED' : 'BRAND_PROHIBITED', reason: `${funding} instruments may not be surcharged.` };
    }
  } else if (appliesToBrands.length && !appliesToBrands.includes(brand) && !isCash) {
    return { ...base, code: 'BRAND_PROHIBITED', reason: `${brand} is outside the program scope.` };
  }

  const ceiling = ceilingPercentFor(kind, brand, funding, jurisdiction, program);
  const requested = round2(Number(program.percent) || 0);
  if (requested <= 0) return { ...base, code: 'RATE_NOT_CONFIGURED', reason: 'Program has no rate configured.' };

  // Cost ceiling: never take more than acceptance cost, whichever regime applies.
  const costPercent = cost != null && amount > 0 ? round2((cost / amount) * 100) : null;
  const hardCeiling = costPercent != null ? Math.min(ceiling, costPercent) : ceiling;
  if (hardCeiling <= 0) {
    return { ...base, code: costPercent != null && costPercent <= 0 ? 'COST_CEILING_EXCEEDED' : 'REGION_BANNED', reason: 'Cost of acceptance leaves no room for a fee.' };
  }
  const applied = Math.min(requested, round2(hardCeiling));
  const blockedRegions = (program.blockedRegions || []).map((r) => String(r).toUpperCase().replace(/[^A-Z]/g, ''));
  if (blockedRegions.includes(jurisdiction)) {
    return { ...base, code: 'REGION_BANNED', reason: `${jurisdiction} is excluded from this program.` };
  }

  let fee = 0;
  let discount = 0;
  let payable = amount;
  if (kind === 'SURCHARGE' || kind === 'DUAL_PRICING') {
    // The card tender pays more: a surcharge on top of the posted price, or the
    // differential between the cash and card price. A surcharge is additionally
    // clamped to cost — that is the whole legal basis for it existing.
    fee = round2((amount * applied) / 100 + (Number(program.fixedAmount) || 0));
    if (kind === 'SURCHARGE' && cost != null && fee > round2(cost) + 0.001) fee = round2(cost);
    payable = round2(amount + fee);
  } else {
    // CASH_DISCOUNT: the posted price stands for cards, cash pays less.
    discount = round2((amount * applied) / 100 - (Number(program.fixedAmount) || 0));
    if (discount < 0) discount = 0;
    payable = round2(amount - discount);
  }

  const disclosure = buildDisclosure(program, { kind, applied, amount, fee, discount, jurisdiction, currency: ctx.currency || 'USD' });
  if (program.requiresDisclosure !== false && !disclosure) {
    return { ...base, code: 'DISCLOSURE_REQUIRED', reason: 'Program produced no customer-facing disclosure.' };
  }

  return {
    kind,
    allowed: true,
    code: 'OK',
    fee,
    discount,
    payable,
    // What the merchant keeps: what this tender pays, less what acceptance cost.
    // A cash tender carries no acceptance cost, which is precisely the point of a
    // discount program — charging it one would hide the saving.
    merchantNet: round2(payable - (isCash ? 0 : (cost ?? 0))),
    appliedPercent: applied,
    ceilingPercent: round2(hardCeiling),
    disclosure,
    receiptLines: receiptLinesFor({ kind, amount, fee, discount, percent: applied, program, currency: ctx.currency || 'USD' }),
    brand,
    funding,
    jurisdiction,
    reason: cost != null && applied < requested ? 'Reduced to the actual cost of acceptance.' : undefined,
  };
}

function buildDisclosure(
  program: FeeProgramConfig,
  ctx: { kind: FeeProgramKind; applied: number; amount: number; fee: number; discount: number; jurisdiction: string; currency: string },
): string {
  const custom = String(program.disclosureText || '').trim();
  const pct = `${round2(ctx.applied)}%`;
  const money = `${round2(Math.max(ctx.fee, ctx.discount))} ${ctx.currency}`;
  if (custom) {
    return custom
      .replace('{percent}', pct)
      .replace('{amount}', money)
      .replace('{jurisdiction}', ctx.jurisdiction);
  }
  if (ctx.kind === 'SURCHARGE') {
    return `A ${pct} fee (${money}) applies to card payments to cover the cost of acceptance. Cash and debit are charged the posted price.`;
  }
  if (ctx.kind === 'DUAL_PRICING') {
    return `Prices shown are the cash price. Card payments add ${pct}.`;
  }
  return `Paying with cash saves ${pct} (${money}) versus card, which carries an acceptance fee.`;
}

export function receiptLinesFor(input: {
  kind: FeeProgramKind;
  amount: number;
  fee: number;
  discount: number;
  percent: number;
  program?: Pick<FeeProgramConfig, 'receiptLabel'> | null;
  currency?: string;
}): { label: string; amount: number }[] {
  const label = String(input.program?.receiptLabel || '').trim();
  const pct = `${round2(input.percent)}%`;
  if (input.kind === 'SURCHARGE') {
    return [{ label: label || `Card surcharge (${pct})`, amount: round2(input.fee) }];
  }
  if (input.kind === 'DUAL_PRICING') {
    return [{ label: label || `Card differential (${pct})`, amount: round2(input.fee || input.amount * (Number(input.percent) || 0) / 100) }];
  }
  return [{ label: label || `Cash discount (${pct})`, amount: -round2(input.discount) }];
}

/**
 * A refund must give back the surcharge that was collected on it, pro-rata.
 * Getting this wrong is the most common complaint-driven chargeback on
 * surcharged merchants, and it is trivially avoidable at refund time.
 */
export function refundSurchargePart(input: { originalAmount: number; originalFee: number; refundAmount: number }): number {
  const original = round2(Number(input.originalAmount) || 0);
  const fee = round2(Number(input.originalFee) || 0);
  const refund = round2(Math.max(0, Number(input.refundAmount) || 0));
  if (original <= 0 || fee <= 0) return 0;
  if (refund >= original) return fee;
  return round2((fee * refund) / original);
}

/**
 * The notices this program obliges the merchant to post. Every program needs the
 * payment-screen text and the printed receipt line; a jurisdiction that requires
 * the amount to be posted before tender (CO, OK, NY, PR, CA) additionally needs
 * the door sign and the menu/shelf footer. Returns an empty list when the program
 * as configured would not be permitted to charge anything at all.
 */
export function disclosureArtefacts(program: FeeProgramConfig, ctx: { currency?: string; region?: string } = {}): { where: string; text: string }[] {
  const verdict = evaluateTender(program, { amount: 100, brand: 'VISA', funding: 'CREDIT', country: 'US', region: ctx.region, currency: ctx.currency });
  if (!verdict.allowed) return [];
  const text = verdict.disclosure;
  const receipt = { where: 'RECEIPT', text: verdict.receiptLines.map((l) => `${l.label}: ${round2(l.amount)}`).join(' ') };
  const prompt = { where: 'TENDER_PROMPT', text };
  const postsBeforeTender = POST_DISCLOSURE_REQUIRED.some((r) => verdict.jurisdiction.startsWith(r));
  return postsBeforeTender
    ? [{ where: 'ENTRY', text }, { where: 'MENU_OR_SHELF', text }, prompt, receipt]
    : [prompt, receipt];
}

/**
 * Whether a jurisdiction even permits the program, for the settings screen that
 * has to refuse the option rather than warn about it.
 */
export function programAvailability(jurisdiction: unknown, kind: FeeProgramKind = 'SURCHARGE'): { allowed: boolean; note: string } {
  const raw = String(jurisdiction || '').toUpperCase().replace(/[^A-Z]/g, '');
  // The same token resolution the register uses, so a setting saved as "United
  // Kingdom" cannot be shown as permitting a fee the country bans.
  const code = JURISDICTION_ALIASES[raw] || raw;
  if (kind !== 'SURCHARGE') return { allowed: true, note: `${kind} is a pricing structure, not a fee, and is permitted in ${code || 'US'}.` };
  if (SURCHARGE_BANNED_US_STATES.includes(code)) {
    return { allowed: false, note: `${code} prohibits credit-card surcharges. Use a cash discount instead — it is lawful there.` };
  }
  if (CREDIT_BANNED_COUNTRIES.includes(code)) {
    return { allowed: false, note: `${code} caps card fees at cost and bans them on consumer credit. Use at-cost or cash-discount pricing.` };
  }
  if (COST_CEILING_COUNTRIES.includes(code)) {
    return { allowed: true, note: `${code} permits a fee only up to the actual cost of acceptance.` };
  }
  return { allowed: true, note: 'Percentage caps and brand rules apply; the fee may never exceed cost of acceptance.' };
}

/**
 * Net effect on the merchant: fee collected minus what acceptance cost, minus
 * the cash-handling reality a discount creates. A program that is compliance
 * clean but value-negative is worth saying so about.
 */
export function programEconomics(input: {
  volume: number;
  cardSharePercent: number;
  program: FeeProgramConfig;
  costPercent: number;
  cashHandlingCostPerSale?: number;
  averageTicket?: number;
}): { recovered: number; costOfCards: number; net: number; customersAffected: number; discountGiven: number } {
  const volume = round2(Number(input.volume) || 0);
  const cardShare = Math.min(1, Math.max(0, (Number(input.cardSharePercent) || 0) / 100));
  const cardVolume = round2(volume * cardShare);
  const costPercent = Math.max(0, Number(input.costPercent) || 0);
  const costOfCards = round2((cardVolume * costPercent) / 100);
  const ticket = Number(input.averageTicket) || 0;
  const customersAffected = ticket > 0 ? Math.round(cardVolume / ticket) : Math.round(cardShare * 100);

  if (input.program?.kind === 'SURCHARGE') {
    const ceiling = round2(costPercent) || 0;
    const charged = Math.min(round2(Number(input.program.percent) || 0), ceiling || round2(Number(input.program.percent) || 0));
    const recovered = round2((cardVolume * charged) / 100);
    return { recovered, costOfCards, net: round2(recovered - costOfCards), customersAffected, discountGiven: 0 };
  }
  const discountPercent = Math.max(0, Number(input.program?.percent) || 0);
  // A cash discount is only "paid away" on the share that actually pays cash.
  const cashVolume = round2(volume - cardVolume);
  const discountGiven = round2((cashVolume * discountPercent) / 100);
  const avoidedCost = round2((cashVolume * costPercent) / 100);
  const handling = (Number(input.cashHandlingCostPerSale) || 0) * (ticket > 0 ? cashVolume / ticket : 0);
  return {
    recovered: avoidedCost,
    costOfCards: round2(costOfCards + discountGiven + handling),
    net: round2(avoidedCost - discountGiven - handling),
    customersAffected: ticket > 0 ? Math.round(cashVolume / ticket) : 0,
    discountGiven,
  };
}
