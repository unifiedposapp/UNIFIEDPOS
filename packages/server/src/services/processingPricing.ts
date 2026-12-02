// ─── PROCESSING PRICING + COST TRANSPARENCY ─────────────────────────────────
// Every merchant-services competitor on this list — Stax, Payment Depot, Helcim,
// Merchant One, Leaders — sells on one thing above all others: the merchant can
// see what acceptance actually cost. That is only credible when the agreed
// pricing model is itself a versioned record and the per-transaction
// decomposition is computed the same way every month.
//
// Pure module: no Prisma, no clock, no network. The interchange figures below
// are an indicative model used for merchant-facing transparency and
// plan comparison. They are NOT the network rate tables — an imported acquirer
// statement always overrides them (`estimated: false` on CardCostLine), and the
// route layer says so in the response.
import { round2 } from './moneyMath.js';

export type PricingModel = 'INTERCHANGE_PLUS' | 'TIERED' | 'FLAT' | 'MEMBERSHIP';
export const PRICING_MODELS: PricingModel[] = ['INTERCHANGE_PLUS', 'TIERED', 'FLAT', 'MEMBERSHIP'];

export type CardBrand = 'VISA' | 'MASTERCARD' | 'AMEX' | 'DISCOVER' | 'JCB' | 'DINERS' | 'UNIONPAY' | 'OTHER';
export const CARD_BRANDS: CardBrand[] = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY', 'OTHER'];

export type CardType = 'CREDIT' | 'DEBIT' | 'PREPAID' | 'COMMERCIAL';
export const CARD_TYPES: CardType[] = ['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL'];

/** A card-present tap/insert is cheaper than a keyed or e-commerce card. */
export type EntryClass = 'CONTACTLESS' | 'CHIP' | 'SWIPE' | 'MANUAL' | 'ECOMMERCE' | 'TOKEN';

export interface PlanInput {
  model: PricingModel;
  /** Acquirer/platform markup in basis points (INTERCHANGE_PLUS, MEMBERSHIP). */
  markupBps?: number;
  /** Per-transaction add-on in major units. */
  perTransaction?: number;
  /** Recurring platform charges, for total-cost comparison. */
  monthlyFee?: number;
  pciFee?: number;
  statementFee?: number;
  batchFee?: number;
  chargebackFee?: number;
  /** FLAT / TIERED blended rates. */
  flatRatePercent?: number;
  flatPerTransaction?: number;
  /** TIERED: qualified/mid/other blended rates. */
  qualifiedRatePercent?: number;
  midRatePercent?: number;
  otherRatePercent?: number;
  /** Auto-discount ladder: applies the LAST tier whose ceiling the volume reaches. */
  volumeTiers?: VolumeTier[] | null;
}

export interface VolumeTier {
  /** Monthly processed volume ceiling in major units; null/omitted = unbounded. */
  upTo?: number | null;
  markupBps: number;
  label?: string;
}

export interface EstimateInput {
  amount: number;
  brand?: CardBrand | string | null;
  cardType?: CardType | string | null;
  entry?: EntryClass | string | null;
  /** Issuer with >$10bn assets: Dodd-Frank/Reg II caps the debit interchange. */
  regulated?: boolean | null;
  /** True when the transaction carries Level 2/3 business data. */
  level?: number | null;
  /** Issuer country differs from the acquirer country: networks price it higher. */
  crossBorder?: boolean | null;
  /** Month-to-date processed volume the auto-discount ladder is applied against. */
  monthlyVolume?: number | null;
  currency?: string;
  at?: Date;
}

export interface CostBreakdown {
  amount: number;
  currency: string;
  brand: CardBrand;
  cardType: CardType;
  entry: EntryClass;
  level: 1 | 2 | 3;
  regulated: boolean;
  interchange: number;
  scheme: number;
  acquirerFee: number;
  platformFee: number;
  totalCost: number;
  /** Total cost per 10,000 of gross — the number a merchant compares on. */
  effectiveBps: number;
  effectiveRatePercent: number;
  tierLabel?: string;
  markupBps: number;
  estimated: boolean;
}

// ─── indicative interchange model ────────────────────────────────────────────
// Basis points per (brand, cardType), before entry-mode and data-level
// adjustments. Commercial/Level-3-eligible cards are the ones where the network
// genuinely discounts; consumer credit sits in the middle; prepaid is capped.
const INTERCHANGE_BPS: Record<string, Partial<Record<CardType, number>>> = {
  VISA: { CREDIT: 176, DEBIT: 190, PREPAID: 180, COMMERCIAL: 226 },
  MASTERCARD: { CREDIT: 180, DEBIT: 195, PREPAID: 185, COMMERCIAL: 235 },
  AMEX: { CREDIT: 245, DEBIT: 245, PREPAID: 245, COMMERCIAL: 265 },
  DISCOVER: { CREDIT: 195, DEBIT: 205, PREPAID: 200, COMMERCIAL: 215 },
  JCB: { CREDIT: 210, DEBIT: 210, PREPAID: 210, COMMERCIAL: 220 },
  DINERS: { CREDIT: 195, DEBIT: 195, PREPAID: 195, COMMERCIAL: 205 },
  UNIONPAY: { CREDIT: 170, DEBIT: 170, PREPAID: 170, COMMERCIAL: 180 },
  OTHER: { CREDIT: 190, DEBIT: 195, PREPAID: 190, COMMERCIAL: 210 },
};

/** Regulated debit is capped at 21 bps + 5¢ by the networks' own rules. */
const REGULATED_DEBIT_BPS = 21;
const REGULATED_DEBIT_FIXED = 0.05;

const SCHEME_BPS: Record<CardBrand, number> = {
  VISA: 13, MASTERCARD: 14, AMEX: 0, DISCOVER: 15, JCB: 15, DINERS: 15, UNIONPAY: 12, OTHER: 15,
};

/** Entry-mode adjustments: keyed/e-commerce loses the discounted rate. */
const ENTRY_ADJUST: Record<EntryClass, number> = {
  CONTACTLESS: 0,
  CHIP: 0,
  SWIPE: 20,
  MANUAL: 40,
  ECOMMERCE: 30,
  TOKEN: 10,
};

/** Level 2/3 data earns a lower interchange band when the ticket qualifies. */
const LEVEL_DISCOUNT_BPS = { 1: 0, 2: 20, 3: 30 } as const;

/** Small-ticket (<= 3.99) debit compensation, a real network programme. */
const SMALL_TICKET_MAX = 3.99;
const SMALL_TICKET_DEBIT_BPS = 160;

/** Cross-border uplift: the issuer's country differs from the acquirer's. */
const CROSS_BORDER_BPS = 120;

export function normalizeBrand(value: unknown): CardBrand {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!raw) return 'OTHER';
  if (raw.includes('VIS')) return 'VISA';
  if (raw.includes('MAST') || raw === 'MC' || raw.includes('MSTR')) return 'MASTERCARD';
  if (raw.includes('AMEX') || raw.includes('AMERICAN')) return 'AMEX';
  if (raw.includes('DISC')) return 'DISCOVER';
  if (raw.includes('JCB')) return 'JCB';
  if (raw.includes('DIN')) return 'DINERS';
  if (raw.includes('UNION') || raw === 'UP') return 'UNIONPAY';
  return (CARD_BRANDS as string[]).includes(raw) ? (raw as CardBrand) : 'OTHER';
}

export function normalizeCardType(value: unknown): CardType {
  const raw = String(value || '').toUpperCase();
  if (raw.includes('DEB')) return 'DEBIT';
  if (raw.includes('PRE')) return 'PREPAID';
  // "Purchasing" is how Visa labels a commercial card, and providers echo the
  // string verbatim; reading it as consumer credit understates the interchange.
  if (raw.includes('COMM') || raw === 'B2B' || raw.includes('CORP') || raw.includes('PURCH')) return 'COMMERCIAL';
  return 'CREDIT';
}

export function normalizeEntry(value: unknown): EntryClass {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!raw) return 'ECOMMERCE';
  if (raw.includes('TAP') || raw.includes('CONTACT') || raw.includes('NFC')) return 'CONTACTLESS';
  if (raw.includes('CHIP') || raw.includes('EMV') || raw.includes('INSERT') || raw.includes('DIP')) return 'CHIP';
  if (raw.includes('SWIPE') || raw.includes('MAG')) return 'SWIPE';
  if (raw.includes('KEY') || raw.includes('MANUAL') || raw.includes('MOTO') || raw.includes('CNP')) return 'MANUAL';
  if (raw.includes('TOKEN') || raw.includes('VAULT') || raw.includes('CIT') || raw.includes('MIT')) return 'TOKEN';
  return 'ECOMMERCE';
}

/** `true` when the charge is card-present (a counter, not a browser). */
export function isCardPresent(entry: EntryClass): boolean {
  return entry === 'CONTACTLESS' || entry === 'CHIP' || entry === 'SWIPE';
}

/**
 * The interchange component alone, in basis points plus a fixed cent amount.
 * Exposed because a plan comparison ("what would Depot charge me vs Square")
 * is entirely a question of what sits on top of this figure.
 */
export function estimateInterchange(input: EstimateInput): { bps: number; fixed: number; basis: string } {
  const brand = normalizeBrand(input.brand);
  const cardType = normalizeCardType(input.cardType);
  const entry = normalizeEntry(input.entry);
  const amount = Math.max(0, Number(input.amount) || 0);
  const level = Math.min(3, Math.max(1, Math.round(Number(input.level) || 1))) as 1 | 2 | 3;

  if (cardType === 'DEBIT' && input.regulated) {
    return { bps: REGULATED_DEBIT_BPS, fixed: amount > 0 ? REGULATED_DEBIT_FIXED : 0, basis: 'REGULATED_DEBIT_CAPPED' };
  }
  if (cardType === 'DEBIT' && amount > 0 && amount <= SMALL_TICKET_MAX) {
    return { bps: SMALL_TICKET_DEBIT_BPS, fixed: 0, basis: 'SMALL_TICKET_DEBIT' };
  }

  const base = INTERCHANGE_BPS[brand]?.[cardType] ?? INTERCHANGE_BPS.OTHER.CREDIT!;
  let bps = base + (ENTRY_ADJUST[entry] ?? 0) - LEVEL_DISCOUNT_BPS[level];
  // Amex publishes a single rate; entry mode never discounts it further.
  if (brand === 'AMEX') bps = Math.max(200, base - LEVEL_DISCOUNT_BPS[level]);
  if (input.crossBorder) bps += CROSS_BORDER_BPS;
  bps = Math.max(0, bps);
  return { bps, fixed: 0, basis: `${brand}_${cardType}_L${level}${input.crossBorder ? '_XB' : ''}` };
}

/** The volume tier a monthly figure earns, from an auto-discount ladder. */
export function tierForVolume(tiers: VolumeTier[] | null | undefined, monthlyVolume: number): VolumeTier | null {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const volume = Math.max(0, Number(monthlyVolume) || 0);
  const sorted = [...tiers]
    .filter((t) => t && Number.isFinite(Number(t.markupBps)))
    .sort((a, b) => (a.upTo == null ? Number.MAX_SAFE_INTEGER : Number(a.upTo)) - (b.upTo == null ? Number.MAX_SAFE_INTEGER : Number(b.upTo)));
  if (!sorted.length) return null;
  for (const tier of sorted) {
    if (tier.upTo == null || volume <= Number(tier.upTo)) return tier;
  }
  return sorted[sorted.length - 1];
}

/**
 * Full decomposition of one charge against a plan. This is the arithmetic the
 * merchant-facing statement, the plan-comparison screen and the settlement
 * reconciliation all read from, so it exists in exactly one place.
 */
export function costBreakdown(plan: PlanInput, input: EstimateInput): CostBreakdown {
  const amount = round2(Math.max(0, Number(input.amount) || 0));
  const brand = normalizeBrand(input.brand);
  const cardType = normalizeCardType(input.cardType);
  const entry = normalizeEntry(input.entry);
  const level = Math.min(3, Math.max(1, Math.round(Number(input.level) || 1))) as 1 | 2 | 3;
  const currency = String(input.currency || 'USD').toUpperCase();
  const model: PricingModel = PRICING_MODELS.includes(String(plan.model).toUpperCase() as PricingModel)
    ? (String(plan.model).toUpperCase() as PricingModel)
    : 'INTERCHANGE_PLUS';

  const est = estimateInterchange({ ...input, brand, cardType, entry, level });
  let interchange = round2((amount * est.bps) / 10_000 + est.fixed);
  let scheme = round2((amount * (SCHEME_BPS[brand] ?? 13)) / 10_000);
  let markupBps = Math.max(0, Number(plan.markupBps) || 0);
  let tierLabel: string | undefined;
  let acquirerFee = 0;
  let platformFee = 0;

  if (model === 'FLAT') {
    // Flat-rate pricing bundles everything into one blended percentage: the
    // decomposition is reported as an allocation, not as network truth.
    const rate = Math.max(0, Number(plan.flatRatePercent) || 2.6);
    const perTx = Math.max(0, Number(plan.flatPerTransaction) || (isCardPresent(entry) ? 0.1 : 0.3));
    const total = round2((amount * rate) / 100 + perTx);
    interchange = round2(total * 0.62);
    scheme = round2(total * 0.12);
    acquirerFee = round2(total * 0.06);
    platformFee = round2(total - interchange - scheme - acquirerFee);
    markupBps = Math.round((rate * 100));
  } else if (model === 'MEMBERSHIP') {
    // Membership: at-cost acceptance, the subscription is the margin. The
    // monthly fee is reported separately so a per-transaction view stays honest.
    acquirerFee = round2((amount * 4) / 10_000);
    platformFee = round2((amount * markupBps) / 10_000);
  } else if (model === 'TIERED') {
    const tier = qualifiedTier({ brand, cardType, entry, level });
    const ratePercent = tier === 'QUALIFIED'
      ? (Number(plan.qualifiedRatePercent) || 1.79)
      : tier === 'MID'
        ? (Number(plan.midRatePercent) || 2.3)
        : (Number(plan.otherRatePercent) || 2.9);
    const total = round2((amount * ratePercent) / 100);
    interchange = round2(total * 0.66);
    scheme = round2(total * 0.1);
    acquirerFee = round2(total * 0.08);
    platformFee = round2(total - interchange - scheme - acquirerFee);
    markupBps = Math.round(ratePercent * 100);
    tierLabel = tier;
  } else {
    // The ladder is a monthly-volume construct; without a month figure the
    // charge itself is the only available proxy.
    const tier = tierForVolume(plan.volumeTiers, input.monthlyVolume ?? amount);
    if (tier) {
      markupBps = Math.max(0, Number(tier.markupBps) || markupBps);
      tierLabel = tier.label || `up to ${tier.upTo ?? '∞'}`;
    }
    acquirerFee = round2((amount * 5) / 10_000);
    platformFee = round2((amount * markupBps) / 10_000);
  }

  if (model !== 'FLAT' && model !== 'TIERED') {
    platformFee = round2(platformFee + (Number(plan.perTransaction) || 0));
  } else if (model === 'TIERED') {
    platformFee = round2(platformFee + (Number(plan.perTransaction) || 0));
  }

  const totalCost = round2(interchange + scheme + acquirerFee + platformFee);
  const effectiveBps = amount > 0 ? Math.round((totalCost / amount) * 10_000) : 0;
  return {
    amount,
    currency,
    brand,
    cardType,
    entry,
    level,
    regulated: Boolean(input.regulated),
    interchange,
    scheme,
    acquirerFee,
    platformFee,
    totalCost,
    effectiveBps,
    effectiveRatePercent: amount > 0 ? round2((totalCost / amount) * 100) : 0,
    tierLabel,
    markupBps,
    estimated: true,
  };
}

/** Which tiered-pricing bucket a charge lands in (the opacity merchants hate). */
export function qualifiedTier(input: {
  brand: CardBrand;
  cardType: CardType;
  entry: EntryClass;
  level: number;
}): 'QUALIFIED' | 'MID' | 'OTHER' {
  if (!isCardPresent(input.entry)) return 'OTHER';
  if (input.brand === 'AMEX' || input.brand === 'DINERS') return 'MID';
  if (input.cardType === 'PREPAID') return 'MID';
  if (input.cardType === 'COMMERCIAL' && Number(input.level) < 3) return 'MID';
  return 'QUALIFIED';
}

/** Recurring monthly charges that belong in a total-cost comparison. */
export function fixedMonthlyCharges(plan: PlanInput): number {
  return round2(
    (Number(plan.monthlyFee) || 0) +
    (Number(plan.pciFee) || 0) +
    (Number(plan.statementFee) || 0),
  );
}

export interface MonthlyComparison {
  plan: PricingModel;
  volume: number;
  transactions: number;
  averageTicket: number;
  processingCost: number;
  fixedCost: number;
  totalCost: number;
  effectiveRatePercent: number;
}

/**
 * What a month of trading actually costs under a plan. This is the single most
 * persuasive screen in a merchant-services sale, so it is computed from the same
 * `costBreakdown` used for real charges rather than a simplified copy.
 */
export function compareMonthly(plan: PlanInput, month: { volume: number; transactions: number; batches?: number; brandMix?: string; regulated?: boolean; cardPresentShare?: number }): MonthlyComparison {
  const volume = round2(Math.max(0, Number(month.volume) || 0));
  const transactions = Math.max(0, Math.trunc(Number(month.transactions) || 0));
  const averageTicket = transactions > 0 ? round2(volume / transactions) : volume;
  const cardPresentShare = Math.min(1, Math.max(0, (Number(month.cardPresentShare) || 60) / 100));
  const brand = normalizeBrand(month.brandMix || 'VISA');

  let processingCost = 0;
  for (let i = 0; i < transactions; i++) {
    const entry: EntryClass = i < Math.round(transactions * cardPresentShare) ? 'CONTACTLESS' : 'ECOMMERCE';
    processingCost += costBreakdown(plan, { amount: averageTicket, brand, entry, regulated: month.regulated }).totalCost;
  }
  const batches = Math.max(0, Math.trunc(Number(month.batches) || 0));
  const fixedCost = round2(fixedMonthlyCharges(plan) + batches * (Number(plan.batchFee) || 0));
  const totalCost = round2(processingCost + fixedCost);
  return {
    plan: plan.model as PricingModel,
    volume,
    transactions,
    averageTicket,
    processingCost: round2(processingCost),
    fixedCost,
    totalCost,
    effectiveRatePercent: volume > 0 ? round2((totalCost / volume) * 100) : 0,
  };
}

/** Where `candidate` costs more or less than the merchant's current plan. */
export function planSavings(current: PlanInput, candidate: PlanInput, month: Parameters<typeof compareMonthly>[1]): {
  current: MonthlyComparison;
  candidate: MonthlyComparison;
  savings: number;
  savingsPercent: number;
} {
  const a = compareMonthly(current, month);
  const b = compareMonthly(candidate, month);
  const savings = round2(a.totalCost - b.totalCost);
  return {
    current: a,
    candidate: b,
    savings,
    savingsPercent: a.totalCost > 0 ? round2((savings / a.totalCost) * 100) : 0,
  };
}

// ─── rate-history integrity (the "we never raised your rate" proof) ──────────
export interface PlanVersionLike {
  id?: string;
  version?: number;
  model?: string;
  markupBps?: number | null;
  perTransaction?: number | null;
  monthlyFee?: number | null;
  pciFee?: number | null;
  statementFee?: number | null;
  batchFee?: number | null;
  chargebackFee?: number | null;
  effectiveFrom?: Date | string | null;
  effectiveTo?: Date | string | null;
  acknowledgedAt?: Date | string | null;
  status?: string | null;
}

export const RATE_FIELDS = [
  'markupBps', 'perTransaction', 'monthlyFee', 'pciFee', 'statementFee', 'batchFee', 'chargebackFee',
] as const;
export type RateField = (typeof RATE_FIELDS)[number];

export interface RateChange {
  field: RateField;
  from: number;
  to: number;
  direction: 'INCREASE' | 'DECREASE';
}

/** Field-by-field diff of two plan versions, ignoring unchanged terms. */
export function diffPlans(previous: PlanVersionLike, next: PlanVersionLike): RateChange[] {
  const changes: RateChange[] = [];
  for (const field of RATE_FIELDS) {
    const from = Number(previous?.[field]) || 0;
    const to = Number(next?.[field]) || 0;
    if (from === to) continue;
    changes.push({ field, from, to, direction: to > from ? 'INCREASE' : 'DECREASE' });
  }
  if (String(previous?.model || '').toUpperCase() !== String(next?.model || '').toUpperCase() && next?.model) {
    // Re-papering onto a different model changes what the merchant agreed to, so a
    // markup that moved silently alongside it must still surface — but only as an
    // INCREASE when the paid figure actually went up. Labelling every model change
    // an increase would turn a benign move onto a cheaper structure into a price-lock
    // breach and have the merchant calling their rep over a non-event.
    const from = Number(previous?.markupBps) || 0;
    const to = Number(next?.markupBps) || 0;
    if (from !== to && !changes.some((c) => c.field === 'markupBps')) {
      changes.push({ field: 'markupBps', from, to, direction: to > from ? 'INCREASE' : 'DECREASE' });
    }
  }
  return changes;
}

/**
 * The integrity rule a price-lock pledge depends on: any increase in the paid
 * terms must have been acknowledged by the merchant AFTER it was proposed. An
 * unacknowledged increase is a finding, not a business decision.
 */
export function auditRateHistory(versions: PlanVersionLike[]): {
  findings: { version: number; changes: RateChange[]; reason: string }[];
  increases: number;
  decreases: number;
  clean: boolean;
} {
  const ordered = [...(versions || [])].sort((a, b) => timeOf(a.effectiveFrom) - timeOf(b.effectiveFrom));
  const findings: { version: number; changes: RateChange[]; reason: string }[] = [];
  let increases = 0;
  let decreases = 0;
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    for (const change of diffPlans(prev, cur)) {
      if (change.direction === 'INCREASE') increases++;
      else decreases++;
      if (change.direction !== 'INCREASE') continue;
      const acknowledged = timeOf(cur.acknowledgedAt);
      const proposed = timeOf(cur.effectiveFrom);
      if (!acknowledged || acknowledged < proposed) {
        findings.push({
          version: Number(cur.version) || i + 1,
          changes: [change],
          reason: acknowledged ? 'ACKNOWLEDGED_BEFORE_EFFECTIVE' : 'NOT_ACKNOWLEDGED',
        });
      }
    }
  }
  return { findings, increases, decreases, clean: findings.length === 0 };
}

function timeOf(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** True when `plan` was the governing agreement on `date`. */
export function planActiveOn(plan: PlanVersionLike, date: Date): boolean {
  const at = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (!Number.isFinite(at)) return false;
  const from = timeOf(plan.effectiveFrom);
  const to = timeOf(plan.effectiveTo);
  if (!from || at < from) return false;
  if (to && at > to) return false;
  return true;
}

/** The single plan in force on a date; ties break on the higher version. */
export function governingPlan(versions: PlanVersionLike[], date: Date): PlanVersionLike | null {
  const active = (versions || []).filter((v) => planActiveOn(v, date));
  if (!active.length) return null;
  return active.sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0))[0];
}

export interface StatementRollup {
  period: string;
  transactions: number;
  gross: number;
  interchange: number;
  scheme: number;
  acquirerFees: number;
  platformFees: number;
  fixedFees: number;
  totalCost: number;
  effectiveRatePercent: number;
  byBrand: { brand: CardBrand; transactions: number; gross: number; cost: number }[];
  byLevel: Record<1 | 2 | 3, { transactions: number; gross: number; savingsBps: number }>;
  /** Cost attributed to manual/e-commerce entry — the addressable saving. */
  downgradeCost: number;
}

export interface CostLineLike {
  amount?: number | null;
  totalCost?: number | null;
  interchange?: number | null;
  scheme?: number | null;
  acquirerFee?: number | null;
  platformFee?: number | null;
  cardBrand?: string | null;
  level?: number | null;
  entry?: string | null;
  createdAt?: Date | string | null;
}

/**
 * Roll per-charge cost lines into the monthly statement view. Also quantifies
 * what richer data (L2/L3) and lower-friction entry modes would have saved,
 * because "your costs went up" is only actionable when the reason is on the page.
 */
export function rollupStatement(lines: CostLineLike[], opts: { period?: string; savingsBpsPerLevel?: number; downgradeBps?: number } = {}): StatementRollup {
  const savingsPerLevel = Number(opts.savingsBpsPerLevel) || 20;
  const downgradeBps = Number(opts.downgradeBps) || 30;
  const rows = (lines || []).map((l) => ({
    gross: round2(Number(l?.amount) || 0),
    interchange: round2(Number(l?.interchange) || 0),
    scheme: round2(Number(l?.scheme) || 0),
    acquirer: round2(Number(l?.acquirerFee) || 0),
    platform: round2(Number(l?.platformFee) || 0),
    total: round2(Number(l?.totalCost) || 0) || round2((Number(l?.interchange) || 0) + (Number(l?.scheme) || 0) + (Number(l?.acquirerFee) || 0) + (Number(l?.platformFee) || 0)),
    brand: normalizeBrand(l?.cardBrand),
    level: (Math.min(3, Math.max(1, Math.round(Number(l?.level) || 1))) as 1 | 2 | 3),
    entry: normalizeEntry(l?.entry),
  }));

  const gross = round2(rows.reduce((s, r) => s + r.gross, 0));
  const byBrandMap = new Map<CardBrand, { transactions: number; gross: number; cost: number }>();
  const byLevel: Record<1 | 2 | 3, { transactions: number; gross: number; savingsBps: number }> = {
    1: { transactions: 0, gross: 0, savingsBps: 0 },
    2: { transactions: 0, gross: 0, savingsBps: savingsPerLevel },
    3: { transactions: 0, gross: 0, savingsBps: savingsPerLevel + 10 },
  };
  let downgradeCost = 0;

  for (const r of rows) {
    const bucket = byBrandMap.get(r.brand) || { transactions: 0, gross: 0, cost: 0 };
    bucket.transactions += 1;
    bucket.gross = round2(bucket.gross + r.gross);
    bucket.cost = round2(bucket.cost + r.total);
    byBrandMap.set(r.brand, bucket);

    const lvl = byLevel[r.level];
    lvl.transactions += 1;
    lvl.gross = round2(lvl.gross + r.gross);
    if (r.level === 1) {
      // What this L1 charge would have saved had it carried business data.
      downgradeCost = round2(downgradeCost + (r.gross * savingsPerLevel) / 10_000);
    }
    if (r.entry === 'MANUAL' || r.entry === 'ECOMMERCE') {
      downgradeCost = round2(downgradeCost + (r.gross * downgradeBps) / 10_000);
    }
  }

  const totalCost = round2(rows.reduce((s, r) => s + r.total, 0));
  return {
    period: String(opts.period || periodKey(new Date())),
    transactions: rows.length,
    gross,
    interchange: round2(rows.reduce((s, r) => s + r.interchange, 0)),
    scheme: round2(rows.reduce((s, r) => s + r.scheme, 0)),
    acquirerFees: round2(rows.reduce((s, r) => s + r.acquirer, 0)),
    platformFees: round2(rows.reduce((s, r) => s + r.platform, 0)),
    fixedFees: 0,
    totalCost,
    effectiveRatePercent: gross > 0 ? round2((totalCost / gross) * 100) : 0,
    byBrand: [...byBrandMap.entries()].map(([brand, v]) => ({ brand, ...v })).sort((a, b) => b.gross - a.gross),
    byLevel,
    downgradeCost,
  };
}

export function periodKey(date: Date): string {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return 'UNKNOWN';
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Chargeback and gateway fees are the line items that surprise merchants most.
 * Given the plan, price a month's ancillary events so the quote is complete.
 */
export function ancillaryFees(plan: PlanInput, events: { chargebacks?: number; batches?: number; statements?: number; pciMonths?: number }): number {
  const chargebacks = Math.max(0, Math.trunc(Number(events?.chargebacks) || 0));
  const batches = Math.max(0, Math.trunc(Number(events?.batches) || 0));
  const statements = Math.max(0, Math.trunc(Number(events?.statements) || 0));
  const pciMonths = Math.max(0, Math.trunc(Number(events?.pciMonths) || 0));
  return round2(
    chargebacks * (Number(plan.chargebackFee) || 0) +
    batches * (Number(plan.batchFee) || 0) +
    statements * (Number(plan.statementFee) || 0) +
    pciMonths * (Number(plan.pciFee) || 0),
  );
}

/**
 * Stored plan row → PlanInput. Prisma hands back Decimal objects and loose
 * strings, and a NaN rate silently turns a cost comparison into a coin flip: a
 * missing figure must read as zero, never as "cheaper". Optional rates stay
 * absent when the row has none, because FLAT with a 0% rate and FLAT with no
 * rate are different statements.
 */
export function planInputFrom(row: Record<string, any> | null | undefined, fallback: Partial<PlanInput> = {}): PlanInput {
  const number = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  const optional = (key: keyof PlanInput): Partial<PlanInput> =>
    row?.[key] == null && fallback[key] == null ? {} : ({ [key]: number(row?.[key] ?? fallback[key]) } as Partial<PlanInput>);
  const tiers = Array.isArray(row?.volumeTiers) ? (row.volumeTiers as VolumeTier[]) : Array.isArray(fallback.volumeTiers) ? fallback.volumeTiers : null;
  return {
    model: String(row?.model || fallback.model || 'INTERCHANGE_PLUS').toUpperCase() as PricingModel,
    markupBps: number(row?.markupBps ?? fallback.markupBps),
    perTransaction: number(row?.perTransaction ?? fallback.perTransaction),
    monthlyFee: number(row?.monthlyFee ?? fallback.monthlyFee),
    pciFee: number(row?.pciFee ?? fallback.pciFee),
    statementFee: number(row?.statementFee ?? fallback.statementFee),
    batchFee: number(row?.batchFee ?? fallback.batchFee),
    chargebackFee: number(row?.chargebackFee ?? fallback.chargebackFee),
    ...optional('flatRatePercent'),
    ...optional('flatPerTransaction'),
    ...optional('qualifiedRatePercent'),
    ...optional('midRatePercent'),
    ...optional('otherRatePercent'),
    volumeTiers: tiers,
  };
}
