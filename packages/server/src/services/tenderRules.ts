// ─── RESTRICTED & GUARANTEED TENDER RULES ───────────────────────────────────
// Clover, Square and Chase all let a register take more than "card or cash":
// EBT/SNAP in grocery and convenience, FSA/HSA in pharmacy (Clover's Pre-Tax
// Payment, Chase's Inventory Advantage), cash back on a debit sale, and check
// conversion / guaranteed ACH at the counter. Each of those is a rules engine, not
// a payment method row: eligibility is per line item, the benefit can only pay for
// what qualifies, and the wrong split is a federal compliance problem (USDA for
// SNAP, IRS/CMS for FSA/HSA) rather than a refund.
//
// Pure module: a cart and a tender in, an allowed/declined split out.
import { round2 } from './moneyMath.js';

export type RestrictedTender =
  | 'EBT_SNAP'
  | 'EBT_CASH'
  | 'WIC'
  | 'FSA'
  | 'HSA'
  | 'MEDICAID'
  | 'CASH_BACK'
  | 'CHECK_CONVERSION'
  | 'GUARANTEED_ACH'
  | 'GIFT_CARD'
  | 'STORE_CREDIT'
  | 'CASH'
  | 'CARD';

export const RESTRICTED_TENDERS: RestrictedTender[] = [
  'EBT_SNAP', 'EBT_CASH', 'WIC', 'FSA', 'HSA', 'MEDICAID', 'CASH_BACK', 'CHECK_CONVERSION', 'GUARANTEED_ACH', 'GIFT_CARD', 'STORE_CREDIT', 'CASH', 'CARD',
];

/** Programs that can only ever pay for eligible items (never a whole basket). */
export const PARTIAL_PROGRAMS: RestrictedTender[] = ['EBT_SNAP', 'WIC', 'FSA', 'HSA', 'MEDICAID'];

export interface EligibilityInput {
  name?: string | null;
  sku?: string | null;
  barcode?: string | null;
  category?: string | null;
  subcategory?: string | null;
  department?: string | null;
  price?: number | null;
  quantity?: number | null;
  /** Merchant-set override, wins over inference. */
  snapEligible?: boolean | null;
  fsaEligible?: boolean | null;
  wicEligible?: boolean | null;
  /** Pharmacy/medical flags used by FSA/HSA adjudication. */
  rxNumber?: string | null;
  isPrescription?: boolean | null;
  otcWithoutRx?: boolean | null;
  sigisCode?: string | null; // Non-medical / Substantiation / Ineligible
  serviceType?: string | null; // MEAL | NUTRITIONAL | DRUG | DEVICE | SUPPLEMENT
  preparationState?: string | null; // HOT | COLD | AMBIENT
  alcohol?: boolean | null;
  tobacco?: boolean | null;
  ageRestricted?: boolean | null;
  isDelivery?: boolean | null;
  isTip?: boolean | null;
}

export type Program = 'EBT_SNAP' | 'WIC' | 'FSA' | 'HSA';

export interface EligibilityVerdict {
  program: Program;
  eligible: boolean;
  /** INELIGIBLE items must be paid by another tender, never by the benefit. */
  reason: string;
  rule: string;
  amount: number;
  inferred: boolean;
  /** Merchant action that would make the item payable. */
  fix?: string;
}

const INELIGIBLE_SNAP = /(^|\s|\/)(beer|wine|liquor|vodka|whiskey|whisky|rum|gin|tequila|alcohol|cigarette|cigar|tobacco|vape|e-?cig|lottery|casino|pet food|dog food|cat food|hot food|prepared hot|to-go hot|soap|detergent|paper towel|toilet paper|shampoo|vitamin|supplement|medicine|drug|cosmetic|makeup|cleaning|bleach|lighter|money order|fee)(\s|\/|$)/i;
const ELIGIBLE_SNAP = /(^|\s|\/)(bread|cereal|chicken|beef|pork|fish|seafood|fruit|vegetable|produce|dairy|milk|cheese|yogurt|egg|snack|soda|juice|water|coffee|tea|rice|pasta|noodle|frozen|canned|beans|nuts|baby formula|baby food|meal kit|spice|oil|flour|sugar|salt)(\s|\/|$)/i;
const WIC_FOOD = /(^|\s|\/)(infant formula|baby cereal|wipe|wfh|eggs?|milk|cheese|yogurt|cereal|juice|fruit|vegetable|beans?|peanut butter|tofu|fish|chicken|bread|tortilla|oatmeal|breast pump|baby food)(\s|\/|$)/i;
const FSA_MEDICAL = /(^|\s|\/)(prescription|rx|insulin|glucose meter|test strip|nebulizer|crutch|wheelchair|bandage|thermometer|blood pressure|contact lens|solution|glasses|eyeglass|sunscreen|spf|insect repellent|first aid|mobility|hearing aid|mileage|clinic|copay|doctor|dentist|orthodont|physical therapy|massage|acupuncture|chiropract|mental health|therapy|skincancer|diaper cream)(\s|\/|$)/i;
const ALWAYS_INELIGIBLE = /(^|\s|\/)(alcohol|liquor|wine|beer|cigarette|tobacco|vape|lottery|gift card|money order|service charge|delivery fee|tip|gratuity|membership|activation fee)(\s|\/|$)/i;

function haystack(item: EligibilityInput): string {
  return `${item.name || ''} ${item.category || ''} ${item.subcategory || ''} ${item.department || ''} ${item.sku || ''}`;
}

function amount(item: EligibilityInput): number {
  const price = round2(Number(item.price) || 0);
  const qty = Number(item.quantity);
  return round2(price * (Number.isFinite(qty) && qty > 0 ? qty : 1));
}

/**
 * Per-item eligibility for one benefit program.
 *
 * Merchant overrides (`snapEligible` etc.) always win — the store is the authority
 * on its own plan. Inference is a fallback for merchants who have not classified
 * their catalogue, and every inferred verdict says so, because a benefit card
 * declined at the door is worse for the customer than a warning at the shelf.
 */
export function itemEligibility(item: EligibilityInput, program: Program): EligibilityVerdict {
  const value = amount(item);
  const text = haystack(item);
  const fail = (reason: string, rule: string, fix?: string, eligible = false): EligibilityVerdict => ({ program, eligible, reason, rule, amount: value, inferred: true, fix });

  // Universal exclusions first: no program pays for these.
  if (item.isTip || item.isDelivery) return fail(item.isTip ? 'Tips are not a benefit-eligible purchase.' : 'Delivery fees are excluded from benefit programs.', item.isTip ? 'IRS Pub 502 / USDA 7 CFR 278.2' : 'USDA 7 CFR 278.2');
  if (item.alcohol) return fail('Alcohol is ineligible.', 'USDA 7 CFR 278.2 / IRS 213(d)');
  if (item.tobacco) return fail('Tobacco is ineligible.', 'USDA 7 CFR 278.2 / IRS 213(d)');

  if (program === 'EBT_SNAP') {
    if (item.snapEligible === true) return { program, eligible: true, reason: 'Marked SNAP-eligible by the merchant.', rule: 'merchant override', amount: value, inferred: false };
    if (item.snapEligible === false) return { program, eligible: false, reason: 'Marked ineligible by the merchant.', rule: 'merchant override', amount: value, inferred: false };
    if (ALWAYS_INELIGIBLE.test(text)) return fail('Not a food item for home preparation.', 'USDA 7 CFR 278.2');
    if (item.preparationState === 'HOT') return fail('Hot food at point of sale is not SNAP-eligible.', 'USDA 7 CFR 278.2', 'Sell it cold/unprepared, or take another tender.');
    if (INELIGIBLE_SNAP.test(text)) return fail('Non-food or ineligible item.', 'USDA 7 CFR 278.2');
    if (ELIGIBLE_SNAP.test(text)) return fail('Appears to be food for home preparation.', 'USDA 7 CFR 278.2', 'Confirm the department mapping in the catalogue.', true);
    return { program, eligible: false, reason: 'Item is unclassified; SNAP cannot pay for it.', rule: 'USDA 7 CFR 278.2', amount: value, inferred: true, fix: 'Tag the item as SNAP-eligible in the catalogue.' };
  }

  if (program === 'WIC') {
    if (item.wicEligible === true) return { program, eligible: true, reason: 'On the state WIC approved-food list.', rule: 'merchant override', amount: value, inferred: false };
    if (item.wicEligible === false) return { program, eligible: false, reason: 'Not on the state WIC approved list.', rule: 'merchant override', amount: value, inferred: false };
    if (WIC_FOOD.test(text)) return fail('Matches a common WIC food category — confirm against the state AFL.', 'state WIC approved-food list', 'Verify the exact brand/size is on your state list.', true);
    return { program, eligible: false, reason: 'Item is not on the state WIC approved-food list.', rule: 'state WIC AFL', amount: value, inferred: true, fix: 'Add the WIC flag to the item.' };
  }

  // FSA / HSA share 213(d) and the merchant classifies a product once, so a single
  // flag drives both; the nullish guard keeps an explicit `false` from vanishing.
  const override = item.fsaEligible ?? undefined;
  if (override === true) return { program, eligible: true, reason: 'Marked qualified medical expense by the merchant.', rule: 'merchant override', amount: value, inferred: false };
  if (override === false) return { program, eligible: false, reason: 'Marked non-qualified by the merchant.', rule: 'merchant override', amount: value, inferred: false };
  if (item.sigisCode) {
    const sigis = String(item.sigisCode).toUpperCase();
    if (sigis.startsWith('SUBSTANTIATION')) return fail('Substantiation required — the ETM needs a receipt or Letter of Medical Necessity.', 'SIGIS IIAS', 'Attach an LMN or take another tender then submit for reimbursement.');
    if (sigis.startsWith('INELIGIBLE')) return fail('Listed ineligible in SIGIS.', 'SIGIS IIAS');
    if (sigis.startsWith('MEDICAL') || sigis.startsWith('NON-MEDICAL:ELIGIBLE')) return { program, eligible: true, reason: 'SIGIS-listed eligible product.', rule: 'SIGIS IIAS', amount: value, inferred: false };
  }
  if (item.isPrescription || item.rxNumber) return { program, eligible: true, reason: 'Prescription drug is a qualified medical expense.', rule: 'IRS 213(b) / SIGIS', amount: value, inferred: false };
  if (item.serviceType === 'DRUG' || item.serviceType === 'DEVICE' || item.serviceType === 'MEDICAL') return { program, eligible: true, reason: `Medical ${String(item.serviceType).toLowerCase()} category.`, rule: 'IRS 213(d)', amount: value, inferred: false };
  if (FSA_MEDICAL.test(text)) return fail('Appears to be a medical expense; OTC items need a prescription or a SIGIS listing.', 'IRS 213(d) / CARES Act OTC', 'Confirm SIGIS listing or Rx.', true);
  if (item.otcWithoutRx) return fail('OTC medicine without a prescription is not FSA/HSA eligible (except during the SIGIS-listed OTC window).', 'IRS 213(b)(3)', 'Take another tender, or capture an Rx.');
  return { program, eligible: false, reason: 'Item is not a qualified medical expense.', rule: 'IRS 213(d)', amount: value, inferred: true, fix: 'Classify the item in the FSA/HSA catalogue if it should qualify.' };
}

export interface BasketSplit {
  program: Program;
  eligibleLines: { index: number; name: string; amount: number; reason: string }[];
  ineligibleLines: { index: number; name: string; amount: number; reason: string; fix?: string }[];
  eligibleTotal: number;
  ineligibleTotal: number;
  total: number;
  /** Benefit balance available, if the caller passed one. */
  benefitAvailable: number;
  appliedFromBenefit: number;
  residualDue: number;
  warnings: string[];
  declineAll: boolean;
}

/**
 * Split a basket so a benefit card pays only what it may pay for.
 *
 * A POS that runs the whole total through an EBT terminal gets a partial
 * approval and no way to reconcile it; the register should know before the
 * customer is at the PIN pad. `declineAll` is set when the benefit could pay for
 * literally nothing, which the cashier should be told in words.
 */
export function splitForProgram(input: {
  program: Program;
  items: EligibilityInput[];
  benefitAvailable?: number | null;
  taxTreatment?: 'INCLUDE_TAX' | 'EXCLUDE_TAX' | null;
  taxAmount?: number | null;
}): BasketSplit {
  const items = Array.isArray(input.items) ? input.items : [];
  const eligibleLines: BasketSplit['eligibleLines'] = [];
  const ineligibleLines: BasketSplit['ineligibleLines'] = [];
  const warnings: string[] = [];
  let eligibleTotal = 0;
  let ineligibleTotal = 0;

  items.forEach((item, index) => {
    const verdict = itemEligibility(item, input.program);
    const line = { index, name: String(item?.name || item?.sku || `line ${index + 1}`), amount: verdict.amount };
    if (verdict.eligible) {
      eligibleLines.push({ ...line, reason: verdict.reason });
      eligibleTotal = round2(eligibleTotal + verdict.amount);
    } else {
      ineligibleLines.push({ ...line, reason: verdict.reason, fix: verdict.fix });
      ineligibleTotal = round2(ineligibleTotal + verdict.amount);
    }
    if (verdict.inferred && verdict.eligible) warnings.push(`${line.name}: eligibility inferred, not merchant-classified.`);
  });

  const total = round2(eligibleTotal + ineligibleTotal);
  const availableGiven = input.benefitAvailable != null && Number.isFinite(Number(input.benefitAvailable));
  const available = round2(availableGiven ? Math.max(0, Number(input.benefitAvailable)) : 0);
  let applied = eligibleTotal;
  // An explicitly queried balance of zero must cap the tender to zero; only "balance
  // unknown" (null/undefined) lets the whole eligible subtotal through.
  if (availableGiven && applied > available) {
    applied = available;
    warnings.push(available > 0
      ? `Benefit balance ${available.toFixed(2)} is lower than eligible subtotal ${eligibleTotal.toFixed(2)}; partial tender required.`
      : `Benefit balance is exhausted: nothing can be applied, ${total.toFixed(2)} is due on another tender.`);
  }
  const residualDue = round2(total - applied);
  if ((input.taxTreatment || 'INCLUDE_TAX') === 'INCLUDE_TAX' && Number(input.taxAmount) > 0) {
    // Benefit programs pay sales tax on eligible goods in most states; where the
    // item is exempt the merchant sees no change. Flagged, not silently added.
    warnings.push('Sales tax is included in the benefit amount; verify your state treats the eligible items as taxed.');
  }
  return {
    program: input.program,
    eligibleLines,
    ineligibleLines,
    eligibleTotal,
    ineligibleTotal,
    total,
    benefitAvailable: available,
    appliedFromBenefit: round2(applied),
    residualDue,
    warnings,
    declineAll: applied <= 0,
  };
}

// ── cash back at the register ───────────────────────────────────────────────

export interface CashBackConfig {
  enabled?: boolean | null;
  limit?: number | null;
  /** Tender types that may carry cash back — debit and EBT cash benefits only. */
  allowedTenders?: string[] | null;
  /** Denominations the drawer can actually dispense. */
  denominations?: number[] | null;
  /** Fixed fee some acquirers charge per cash-back transaction. */
  fee?: number | null;
  /** Per-transaction cap independent of the amount available on the card. */
  perTransactionLimit?: number | null;
  /** Daily cap across the register. */
  dailyLimit?: number | null;
  minPurchase?: number | null;
}

/** Every knob with a usable value — `Required<T>` alone would keep the `| null`. */
export type CashBackResolved = {
  enabled: boolean;
  limit: number;
  allowedTenders: string[];
  denominations: number[];
  fee: number;
  perTransactionLimit: number;
  dailyLimit: number;
  minPurchase: number;
};

export const DEFAULT_CASHBACK: CashBackResolved = {
  enabled: true,
  limit: 40,
  denominations: [5, 10, 20, 40],
  fee: 0,
  perTransactionLimit: 40,
  dailyLimit: 120,
  minPurchase: 0,
  allowedTenders: ['DEBIT', 'EBT_CASH'],
};

export interface CashBackVerdict {
  allowed: boolean;
  amount: number;
  fee: number;
  charged: number;
  reason: string;
  options: number[];
  /** Largest amount the drawer rules permit for this sale. */
  max: number;
}

/**
 * Cash back is a debit-only privilege: a credit card cannot dispense currency
 * (that is a cash advance with different pricing and disclosure), and SNAP
 * benefits never become cash — only the EBT *cash* benefit (TANF) can.
 */
export function evaluateCashBack(input: { config?: CashBackConfig | null; tender?: string | null; purchase?: number | null; requested?: number | null; dailyAlreadyGiven?: number | null; at?: Date }): CashBackVerdict {
  const overrides = input.config || {};
  // Resolve every knob against the default here, so the decision below reads one
  // non-null value per rule instead of re-guarding each access.
  const cfg = {
    enabled: overrides.enabled ?? DEFAULT_CASHBACK.enabled,
    limit: num(overrides.limit, DEFAULT_CASHBACK.limit),
    allowedTenders: (overrides.allowedTenders?.length ? overrides.allowedTenders : DEFAULT_CASHBACK.allowedTenders).map((t) => String(t).toUpperCase()),
    denominations: (overrides.denominations?.length ? overrides.denominations : DEFAULT_CASHBACK.denominations).map((d) => round2(Number(d) || 0)).filter((d) => d > 0).sort((a, b) => a - b),
    fee: num(overrides.fee, DEFAULT_CASHBACK.fee),
    perTransactionLimit: num(overrides.perTransactionLimit, DEFAULT_CASHBACK.perTransactionLimit),
    dailyLimit: num(overrides.dailyLimit, DEFAULT_CASHBACK.dailyLimit),
    minPurchase: num(overrides.minPurchase, DEFAULT_CASHBACK.minPurchase),
  };
  const requested = round2(Math.max(0, Number(input.requested) || 0));
  const purchase = round2(Math.max(0, Number(input.purchase) || 0));
  const tender = String(input.tender || '').toUpperCase();
  const limit = round2(Math.min(cfg.limit, cfg.perTransactionLimit));
  const denominations = cfg.denominations;
  const dailyRemaining = round2(Math.max(0, num(cfg.dailyLimit) - num(input.dailyAlreadyGiven)));
  const max = round2(Math.max(0, Math.min(limit, dailyRemaining)));

  const reject = (reason: string, allowed = false): CashBackVerdict => ({ allowed, amount: 0, fee: 0, charged: purchase, reason, options: [], max });
  if (!cfg.enabled) return reject('Cash back is disabled for this location.');
  if (!requested) return { allowed: true, amount: 0, fee: 0, charged: purchase, reason: 'No cash back requested.', options: denominations.filter((d) => d <= max), max };
  if (tender === 'EBT_SNAP' || tender === 'SNAP') return reject('SNAP food benefits cannot be converted to cash.');
  if (!cfg.allowedTenders.includes(tender)) return reject(tender.includes('CREDIT') || tender === 'CARD' ? 'Cash back is not permitted on a credit card; it would be a cash advance.' : `Cash back is not offered on ${tender || 'this tender'}.`);
  if (purchase < num(cfg.minPurchase)) return reject(`Cash back needs a minimum purchase of ${num(cfg.minPurchase).toFixed(2)}.`);
  if (requested > max) return reject(`Requested ${requested.toFixed(2)} exceeds the ${max.toFixed(2)} available (per-transaction ${limit.toFixed(2)}, daily remaining ${dailyRemaining.toFixed(2)}).`);

  const amount = round2(requested);
  const fee = round2(Math.max(0, num(cfg.fee)));
  return {
    allowed: true,
    amount,
    fee,
    charged: round2(purchase + amount + fee),
    reason: `Cash back ${amount.toFixed(2)} on a ${tender} tender.`,
    options: denominations.filter((d) => d <= max),
    max,
  };
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// ── check conversion / guaranteed ACH ───────────────────────────────────────

export interface CheckAcceptanceConfig {
  enabled?: boolean | null;
  mode?: 'CONVERSION' | 'GUARANTEED' | 'COLLECTION' | 'REFUSE' | null;
  /** Guaranteed ACH approves on a risk verdict and the merchant is paid even if it later returns. */
  guaranteeLimit?: number | null;
  /** Above this, only conversion (one-time debit) or collection is offered. */
  largeCheckThreshold?: number | null;
  /** Fee the merchant pays for a guaranteed item. */
  feePercent?: number | null;
  feeFixed?: number | null;
  requireId?: boolean | null;
  /** Reject when the risk vendor returns these verdicts. */
  blockVerdicts?: string[] | null;
  /** How many prior returns make this customer radioactive. */
  maxPriorReturns?: number | null;
  maxDaysPostdated?: number | null;
}

export const DEFAULT_CHECK_CONFIG: {
  enabled: boolean;
  mode: 'CONVERSION' | 'GUARANTEED' | 'COLLECTION' | 'REFUSE';
  guaranteeLimit: number;
  largeCheckThreshold: number;
  feePercent: number;
  feeFixed: number;
  requireId: boolean;
  blockVerdicts: string[];
  maxPriorReturns: number;
  maxDaysPostdated: number;
} = {
  enabled: true,
  mode: 'CONVERSION',
  guaranteeLimit: 500,
  largeCheckThreshold: 1000,
  feePercent: 1,
  feeFixed: 0.5,
  requireId: true,
  blockVerdicts: ['DECLINE', 'FRAUD', 'STOP_PAYMENT', 'NSF_MULTIPLE'],
  maxPriorReturns: 2,
  maxDaysPostdated: 30,
};

export interface CheckInput {
  amount: number;
  /** Risk vendor verdict, when one was obtained. */
  verdict?: string | null;
  priorReturns?: number | null;
  accountAgeMonths?: number | null;
  isPostdated?: boolean | null;
  postdateDays?: number | null;
  hasId?: boolean | null;
  idType?: string | null;
  state?: string | null;
  isBusiness?: boolean | null;
  micrValid?: boolean | null;
  fieldsComplete?: boolean | null;
}

export interface CheckDecision {
  accepted: boolean;
  mode: 'CONVERSION' | 'GUARANTEED' | 'COLLECTION' | 'REFUSE';
  fee: number;
  net: number;
  reasons: string[];
  requiresSignature?: boolean;
  requiresId?: boolean;
  holdDays?: number;
  advice: string;
}

/**
 * Decide how to take a paper item.
 *
 * Conversion = a one-time debit authorised on the spot (risk stays with the
 * merchant, cheap). Guaranteed = the processor warrants the funds and the
 * merchant is made whole on an NSF, for a fee. Collection = send it to the bank
 * and wait. Refuse = the customer keeps the cheque. The escalation to
 * COLLECTION/REFUSE is driven by the risk verdict plus the hard rules a check
 * vendor applies (post-date beyond the window, missing MICR, too many returns).
 */
export function decideCheckAcceptance(input: CheckInput, config: CheckAcceptanceConfig = {}): CheckDecision {
  const cfg = { ...DEFAULT_CHECK_CONFIG, ...(config || {}) };
  // A cheque is never negative; keep the sign so a mis-keyed "-50" fails the
  // zero/unreadable guard instead of being silently taken as a $50 item.
  const amount = round2(num(input.amount));
  const reasons: string[] = [];
  const verdict = String(input.verdict || '').toUpperCase();
  const blockList = (cfg.blockVerdicts || []).map((v) => String(v).toUpperCase());

  const refuse = (why: string, advice: string): CheckDecision => ({ accepted: false, mode: 'REFUSE', fee: 0, net: 0, reasons: [...reasons, why], advice });
  if (!cfg.enabled) return refuse('Cheque acceptance is disabled at this location.', 'Take card or cash instead.');
  // "REFUSE" is a location policy, not just a fallback band: honouring it here keeps
  // a merchant who switched paper items off from silently still taking them.
  if (cfg.mode === 'REFUSE') return refuse('Cheque acceptance is set to refuse at this location.', 'Take card, cash or a money order.');
  if (amount <= 0) return refuse('Cheque amount is zero or unreadable.', 'Re-key the amount or refuse the item.');
  if (input.micrValid === false) return refuse('MICR line failed validation.', 'A damaged MICR line cannot be converted or guaranteed — refuse the item.');
  if (input.fieldsComplete === false) return refuse('Required cheque fields are incomplete (date, signature, payee).', 'Ask the customer to complete it, then re-run.');
  if (input.isPostdated) {
    const days = Math.round(num(input.postdateDays));
    if (days > num(cfg.maxDaysPostdated)) return refuse(`Post-dated beyond the ${num(cfg.maxDaysPostdated)}-day window.`, 'Hold the item or take another tender.');
    if (amount > num(cfg.guaranteeLimit) * 4) return refuse(`Post-dated item of ${amount.toFixed(2)} is beyond the guarantee band and cannot be converted.`, 'Take it for deposit after the date, or refuse it.');
    reasons.push(`Post-dated by ${days} day(s): deposit on or after that date.`);
    return { accepted: true, mode: 'COLLECTION', fee: 0, net: amount, reasons, requiresId: Boolean(cfg.requireId), holdDays: days, advice: 'Book as collection; do not convert a post-dated item.' };
  }
  if (cfg.requireId && !input.hasId) return refuse('Identification is required to accept a cheque here.', 'Ask for a government photo ID, then re-run.');
  if (num(input.priorReturns) > num(cfg.maxPriorReturns)) return refuse(`${input.priorReturns} prior returned items on this account.`, 'This account is not acceptable; take another form of payment.');
  if (verdict && blockList.includes(verdict)) return refuse(`Risk verdict ${verdict} is on the block list.`, 'Do not accept this item; offer card, cash or a money order.');

  // Only a *known* young account escalates; an absent accountAgeMonths (a walk-in
  // whose history the vendor did not return) must not coerce to 0 and force a guarantee.
  const youngAccount = input.accountAgeMonths != null && num(input.accountAgeMonths) < 6;
  const wantsGuarantee = amount > num(cfg.largeCheckThreshold) || verdict === 'REVIEW' || youngAccount;
  const fee = round2(Math.max(amount * (num(cfg.feePercent) / 100) + num(cfg.feeFixed, 0), 0));

  if (amount <= num(cfg.guaranteeLimit) && !wantsGuarantee) {
    reasons.push('Within the conversion limit; standard one-time debit (RTN) risk stays with the merchant.');
    return { accepted: true, mode: cfg.mode === 'GUARANTEED' ? 'GUARANTEED' : 'CONVERSION', fee: cfg.mode === 'GUARANTEED' ? fee : 0, net: round2(amount - (cfg.mode === 'GUARANTEED' ? fee : 0)), reasons, requiresSignature: true, requiresId: Boolean(cfg.requireId), advice: 'Obtain the customer signature and phone number on the item, then key the conversion.' };
  }
  if (amount <= num(cfg.guaranteeLimit) * 4) {
    reasons.push(`Above the plain conversion comfort band (${num(cfg.guaranteeLimit).toFixed(2)}) — guaranteeing for ${fee.toFixed(2)} so the sale is not lost.`);
    return { accepted: true, mode: 'GUARANTEED', fee, net: round2(amount - fee), reasons, requiresSignature: true, requiresId: true, advice: 'Guaranteed funds: the processor warrants the item; capture ID and signature.' };
  }
  reasons.push(`Amount ${amount.toFixed(2)} exceeds what this account will guarantee (${(num(cfg.guaranteeLimit) * 4).toFixed(2)}).`);
  return { accepted: true, mode: 'COLLECTION', fee: 0, net: amount, reasons, requiresId: true, holdDays: 7, advice: 'Accept for collection only: funds arrive on clearance and can still be reversed.' };
}

/** Text the cashier reads aloud when a benefit tender cannot cover the basket. */
export function tenderMessageFor(split: BasketSplit): string {
  if (split.declineAll) return `None of the items in this basket are payable with ${split.program.replace('_', ' ')} — please pay by another method.`;
  if (split.residualDue > 0) return `${split.program.replace('_', ' ')} covers ${split.appliedFromBenefit.toFixed(2)}; ${split.residualDue.toFixed(2)} remains due on another tender.`;
  return `${split.program.replace('_', ' ')} covers the full ${split.total.toFixed(2)}.`;
}

export interface SplitTenderValidation {
  ok: boolean;
  total: number;
  applied: number;
  overpay: number;
  remaining: number;
  errors: string[];
  warnings: string[];
}

/** Guard the arithmetic before a partial-tender sale is committed. */
export function validateSplitTenders(tenders: { kind: string; amount: number }[], total: number, opts: { allowOverpayTolerance?: number } = {}): SplitTenderValidation {
  const tolerance = round2(num(opts.allowOverpayTolerance, 0.01));
  const target = round2(Math.abs(num(total)));
  const errors: string[] = [];
  const warnings: string[] = [];
  let applied = 0;
  for (const tender of tenders || []) {
    const amount = round2(num(tender.amount));
    if (!String(tender.kind || '').trim()) errors.push('A tender line has no payment kind.');
    if (amount <= 0) errors.push(`${tender.kind || 'tender'} must be greater than zero.`);
    if (PARTIAL_PROGRAMS.includes(String(tender.kind).toUpperCase() as RestrictedTender)) warnings.push(`${tender.kind} may only be applied to eligible items.`);
    applied = round2(applied + Math.max(0, amount));
  }
  const overpay = round2(Math.max(0, applied - target));
  const remaining = round2(Math.max(0, target - applied));
  if (overpay > tolerance) errors.push(`Tenders overpay by ${overpay.toFixed(2)}.`);
  if (!tenders?.length && target > 0) errors.push('No tenders supplied for a non-zero total.');
  return { ok: errors.length === 0, total: target, applied, overpay, remaining, errors, warnings };
}

/** Catalogue the POS screens read, so labels and rules live in one place. */
export function tenderCatalogue(): { kind: RestrictedTender; label: string; partial: boolean; requiresPinPad: boolean; note: string }[] {
  return [
    { kind: 'EBT_SNAP', label: 'EBT — food benefits (SNAP)', partial: true, requiresPinPad: true, note: 'Pays only eligible food; never hot prepared food, alcohol, tobacco or non-food.' },
    { kind: 'EBT_CASH', label: 'EBT — cash benefits (TANF)', partial: false, requiresPinPad: true, note: 'Can pay the whole basket and may carry cash back where the state permits.' },
    { kind: 'WIC', label: 'WIC', partial: true, requiresPinPad: true, note: 'State approved-food list only; the exact brand and size must match.' },
    { kind: 'FSA', label: 'FSA card', partial: true, requiresPinPad: true, note: 'IIAS/SIGIS eligible medical items; substantiation may still be requested.' },
    { kind: 'HSA', label: 'HSA card', partial: true, requiresPinPad: true, note: 'Same 213(d) rules as FSA, no use-it-or-lose-it balance.' },
    { kind: 'MEDICAID', label: 'Medicaid / state health card', partial: true, requiresPinPad: true, note: 'Coverage-limited; only copay amounts are collected at the counter.' },
    { kind: 'CASH_BACK', label: 'Cash back on debit', partial: false, requiresPinPad: true, note: 'Debit and EBT cash benefits only, never credit.' },
    { kind: 'CHECK_CONVERSION', label: 'Cheque conversion (RTN)', partial: false, requiresPinPad: false, note: 'One-time debit of a paper item; merchant carries NSF risk.' },
    { kind: 'GUARANTEED_ACH', label: 'Guaranteed ACH', partial: false, requiresPinPad: false, note: 'Processor warrants the funds for a fee; NSF is made whole.' },
    { kind: 'GIFT_CARD', label: 'Gift card', partial: false, requiresPinPad: false, note: 'Stored value; never surcharged and never convertible to cash.' },
    { kind: 'STORE_CREDIT', label: 'Store credit', partial: false, requiresPinPad: false, note: 'Liability already recognised at issue.' },
    { kind: 'CASH', label: 'Cash', partial: false, requiresPinPad: false, note: 'The reference tender for cash discounting and dual pricing.' },
    { kind: 'CARD', label: 'Card', partial: false, requiresPinPad: false, note: 'Subject to the surcharge/cash-discount program verdict.' },
  ];
}
