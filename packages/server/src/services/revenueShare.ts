// ─── ISO / AGENT RESIDUALS + ISV REVENUE SHARE ──────────────────────────────
// Square's App Marketplace pays ISVs a revenue share, and every ISO on the
// benchmark list (Stax, Merchant One, Payment Depot, Leaders) lives on residuals:
// a basis-point slice of the platform fee, month after month, for as long as the
// merchant keeps processing. Both are accrual ledgers. The moment a residual is
// paid from a spreadsheet rather than from the same cost lines the statement was
// built from, the first merchant dispute becomes an untraceable argument.
//
// Pure module: cost lines + partner terms in, accrual rows and payout verdicts out.
import { round2 } from './moneyMath.js';
import { periodKey } from './processingPricing.js';

export type PartnerKind = 'ISO' | 'REFERRAL' | 'RESELLER' | 'ISV';
export const PARTNER_KINDS: PartnerKind[] = ['ISO', 'REFERRAL', 'RESELLER', 'ISV'];

export type PaymentTerm = 'MONTHLY' | 'QUARTERLY' | 'ON_THRESHOLD';
export const PAYMENT_TERMS: PaymentTerm[] = ['MONTHLY', 'QUARTERLY', 'ON_THRESHOLD'];

export type AccrualStatus = 'CALCULATED' | 'APPROVED' | 'PAID' | 'DISPUTED';
export const ACCRUAL_STATUSES: AccrualStatus[] = ['CALCULATED', 'APPROVED', 'PAID', 'DISPUTED'];

/** A residual stops accruing after this many months of zero qualified volume. */
export const DORMANT_MONTHS = 6;
/** Residuals are customarily held against future chargebacks. */
export const DEFAULT_RESERVE_PERCENT = 10;
/** What an acquirer typically bills the platform for each chargeback filed. */
export const DEFAULT_CHARGEBACK_FEE = 15;
/** How long an accrual may sit unpaid before it is an ageing problem. */
export const AGING_DAYS = 45;

export interface PartnerLike {
  id?: string;
  kind?: string | null;
  residualBps?: number | string | null;
  tierTable?: unknown;
  revenueSharePercent?: number | string | null;
  paymentTerms?: string | null;
  payoutThreshold?: number | string | null;
  parentId?: string | null;
  status?: string | null;
  effectiveFrom?: Date | string | null;
}

export interface VolumeTier {
  minVolume: number;
  bps: number;
}

/** Normalise a JSON tier table, tolerating `upTo`-style ladders and stringified JSON. */
export function normalizeTierTable(raw: unknown): VolumeTier[] {
  const rows = typeof raw === 'string' ? tryParse(raw) : raw;
  if (!Array.isArray(rows)) return [];
  const out: VolumeTier[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    const minVolume = Number(entry.minVolume ?? entry.from ?? entry.floor ?? entry.volume);
    const bps = Number(entry.bps ?? entry.markup ?? entry.rate ?? entry.rateBps);
    if (!Number.isFinite(minVolume) || !Number.isFinite(bps)) continue;
    out.push({ minVolume: round2(minVolume), bps: round2(bps) });
  }
  return out.sort((a, b) => a.minVolume - b.minVolume);
}

function tryParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function n(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Escalating residual tier: the highest rung the volume reaches applies. */
export function tierBpsFor(partner: PartnerLike, qualifiedVolume: number): { bps: number; tier: VolumeTier | null; flatBps: number } {
  const flat = n(partner.residualBps);
  const tiers = normalizeTierTable(partner.tierTable);
  const volume = Math.max(0, n(qualifiedVolume));
  let matched: VolumeTier | null = null;
  for (const tier of tiers) if (volume >= tier.minVolume) matched = tier;
  return { bps: matched ? matched.bps : flat, tier: matched, flatBps: flat };
}

export interface MerchantCostInput {
  organizationId: string;
  /** Fees the platform actually earned on this merchant in the period. */
  platformFee?: number | string | null;
  grossVolume?: number | string | null;
  /** Optional richer rows: { volume, fee, chargebacks, currency, qualified }. */
  transactions?: number | null;
  chargebacks?: number | null;
  /** Per-chargeback fees the acquirer billed for this merchant in the period. */
  chargebackFees?: number | string | null;
  /** Value of the chargebacks filed in the period; the residual on it is reversed. */
  chargebackAmount?: number | string | null;
  qualified?: boolean | null;
  currency?: string | null;
  /** Merchant left the programme: residuals stop but the period still settles. */
  terminatedAt?: Date | string | null;
  volumeBasis?: boolean | null;
}

export interface ResidualRow {
  partnerId: string;
  period: string;
  organizationIds: string[];
  volume: number;
  qualifiedVolume: number;
  bps: number;
  gross: number;
  chargebacks: number;
  chargebackFees: number;
  chargebackDeductions: number;
  reserveHeld: number;
  reservePercent: number;
  net: number;
  currency: string;
  status: AccrualStatus;
  merchants: { organizationId: string; volume: number; qualified: boolean; platformFee: number; note: string }[];
  notes: string[];
}

/**
 * Accrue one partner's residual for one month.
 *
 * The residual is a share of what the platform *earned*, not of the merchant's
 * volume — paying bps on gross is how a residual programme goes insolvent the
 * month a merchant negotiates a lower rate. Chargeback debits that land in the
 * same period claw back against the residual, and the rolling reserve holds the
 * rest until the chargeback window has closed.
 */
export function accrueResidual(input: {
  partner: PartnerLike;
  partnerId?: string;
  merchants: MerchantCostInput[];
  period?: string | null;
  reservePercent?: number | null;
  /** Per-chargeback fee billed to the platform; defaults to DEFAULT_CHARGEBACK_FEE. */
  chargebackFee?: number | null;
  currency?: string | null;
  /** Only merchants flagged `volumeBasis` earn residuals unless overridden. */
  ignoreVolumeBasisFlag?: boolean | null;
  now?: Date;
}): ResidualRow {
  const partner = input.partner || {};
  const period = String(input.period || periodKey(input.now || new Date())).slice(0, 7);
  const notes: string[] = [];
  const merchants: ResidualRow['merchants'] = [];
  let volume = 0;
  let qualifiedVolume = 0;
  let platformFees = 0;
  let chargebackCount = 0;
  let chargebackAmount = 0;
  let chargebackFeeTotal = 0;
  const currencies = new Set<string>();
  const ids: string[] = [];

  for (const merchant of input.merchants || []) {
    if (!merchant?.organizationId) continue;
    const orgVolume = round2(Math.abs(n(merchant.grossVolume)));
    const fee = round2(Math.abs(n(merchant.platformFee)));
    const terminated = merchant.terminatedAt ? new Date(merchant.terminatedAt as any) : null;
    const excludedByTermination = Boolean(terminated && terminated.getTime() < new Date(`${period}-01T00:00:00Z`).getTime());
    const needsFlag = input.ignoreVolumeBasisFlag !== true && merchant.volumeBasis === false;
    const qualified = merchant.qualified !== false && !excludedByTermination && !needsFlag && orgVolume > 0;

    volume = round2(volume + orgVolume);
    if (qualified) {
      qualifiedVolume = round2(qualifiedVolume + orgVolume);
      platformFees = round2(platformFees + fee);
      chargebackCount += Math.max(0, Math.round(n(merchant.chargebacks)));
      chargebackAmount = round2(chargebackAmount + Math.abs(n(merchant.chargebackAmount)));
      chargebackFeeTotal = round2(chargebackFeeTotal + Math.abs(n(merchant.chargebackFees)));
      ids.push(merchant.organizationId);
    }
    currencies.add(String(merchant.currency || input.currency || 'USD').toUpperCase());
    merchants.push({
      organizationId: merchant.organizationId,
      volume: orgVolume,
      qualified,
      platformFee: fee,
      note: excludedByTermination ? 'Merchant terminated before the period: no residual.'
        : needsFlag ? 'Merchant flagged non-volume-basis (transferred account).'
          : merchant.qualified === false ? 'Excluded by merchant flag.'
            : qualified ? 'Qualifying volume.' : 'No volume in period.',
    });
  }

  if (currencies.size > 1) notes.push(`Mixed currencies in one accrual (${[...currencies].join(', ')}); settled at the ledger currency.`);

  const { bps, tier } = tierBpsFor(partner, qualifiedVolume);
  if (tier) notes.push(`Tier ${tier.minVolume.toFixed(2)} applied at ${tier.bps} bps.`);
  const gross = round2(platformFees * (bps / 10000));
  // A chargeback costs the programme two things: the per-case fee the acquirer
  // billed us, and the residual we were about to pay on a sale the cardholder took
  // back. Deducting the whole chargeback amount from the residual — the obvious
  // shortcut — wipes out a partner's month over one $500 dispute.
  const perChargebackFee = Math.max(0, n(input.chargebackFee, DEFAULT_CHARGEBACK_FEE));
  const feeDeduction = chargebackFeeTotal > 0 ? chargebackFeeTotal : round2(chargebackCount * perChargebackFee);
  const volumeDeduction = round2(chargebackAmount * (bps / 10000));
  const chargebackDeductions = round2(feeDeduction + volumeDeduction);
  const afterClawback = round2(Math.max(0, gross - chargebackDeductions));
  const reservePercent = Math.min(100, Math.max(0, n(input.reservePercent, DEFAULT_RESERVE_PERCENT)));
  const reserveHeld = round2(afterClawback * (reservePercent / 100));
  const net = round2(afterClawback - reserveHeld);
  if (chargebackDeductions > 0) notes.push(`${chargebackCount} chargeback(s) clawed back ${chargebackDeductions.toFixed(2)} (${feeDeduction.toFixed(2)} in fees, ${volumeDeduction.toFixed(2)} of residual on the chargebacked volume).`);
  if (chargebackDeductions > gross) notes.push('Clawback exceeded the residual: the shortfall carries into the next period.');
  // Only call it "reserved" when the reserve is what took the money; a month wiped
  // out by clawback has nothing held back and nothing to release later.
  if (afterClawback > 0 && net === 0) notes.push('Fully reserved pending the chargeback window.');
  if (qualifiedVolume === 0) notes.push('No qualified volume: nothing accrued.');

  return {
    partnerId: String(input.partnerId || partner.id || ''),
    period,
    organizationIds: ids,
    volume,
    qualifiedVolume,
    bps,
    gross,
    chargebacks: chargebackCount,
    chargebackFees: feeDeduction,
    chargebackDeductions,
    reserveHeld,
    reservePercent,
    net,
    currency: [...currencies][0] || String(input.currency || 'USD').toUpperCase(),
    status: 'CALCULATED',
    merchants,
    notes,
  };
}

export interface PayoutEligibility {
  payable: boolean;
  amount: number;
  reasons: string[];
  blockedBy: 'THRESHOLD' | 'STATUS' | 'PARTNER_INACTIVE' | 'NOT_APPROVED' | 'PERIOD_NOT_CLOSED' | null;
  nextReview: string;
}

/**
 * Should this accrual be paid now?
 *
 * `ON_THRESHOLD` partners get paid when their balance crosses the figure, not on a
 * calendar — which is the difference between a happy reseller and one who emails
 * every fortnight asking where their $18 is.
 */
export function payoutEligibility(input: {
  accrual: { net?: number | string | null; gross?: number | string | null; status?: string | null; period?: string | null; reserveHeld?: number | string | null };
  partner: PartnerLike;
  carriedBalance?: number | null;
  now?: Date;
}): PayoutEligibility {
  const now = input.now || new Date();
  const net = round2(n(input.accrual.net));
  const carried = round2(Math.max(0, n(input.carriedBalance)));
  const total = round2(net + carried);
  const threshold = round2(Math.max(0, n(input.partner.payoutThreshold)));
  const status = String(input.accrual.status || 'CALCULATED').toUpperCase();
  const term = String(input.partner.paymentTerms || 'MONTHLY').toUpperCase() as PaymentTerm;
  const reasons: string[] = [];
  let blockedBy: PayoutEligibility['blockedBy'] = null;

  if (String(input.partner.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
    blockedBy = 'PARTNER_INACTIVE';
    reasons.push(`Partner is ${String(input.partner.status || 'UNKNOWN').toUpperCase()}; payouts are suspended.`);
  } else if (status === 'DISPUTED') {
    blockedBy = 'STATUS';
    reasons.push('Accrual is disputed; nothing is paid until the dispute is resolved.');
  } else if (status === 'PAID') {
    blockedBy = 'STATUS';
    reasons.push('Accrual already paid.');
  } else if (status === 'CALCULATED') {
    blockedBy = 'NOT_APPROVED';
    reasons.push('Accrual has not been approved by finance yet.');
  } else if (term === 'ON_THRESHOLD' && total < threshold) {
    blockedBy = 'THRESHOLD';
    reasons.push(`Balance ${total.toFixed(2)} is below the ${threshold.toFixed(2)} payout threshold; it carries forward.`);
  }

  const [year, month] = String(input.accrual.period || periodKey(now)).split('-').map(Number);
  const periodEnd = year && month ? new Date(Date.UTC(year, month, 0, 23, 59, 59)) : null;
  if (!blockedBy && periodEnd && now.getTime() < periodEnd.getTime()) {
    blockedBy = 'PERIOD_NOT_CLOSED';
    reasons.push('The accrual period has not closed yet.');
  }

  const payable = !blockedBy && total > 0;
  const nextReview = term === 'QUARTERLY'
    ? 'Next quarter close.'
    : term === 'ON_THRESHOLD'
      ? `Pays when the balance reaches ${threshold.toFixed(2)}.`
      : 'Next month close.';
  return { payable, amount: payable ? total : 0, reasons, blockedBy, nextReview };
}

export interface IsvEventInput {
  appCode: string;
  organizationId: string;
  period?: string | null;
  grossAmount?: number | string | null;
  kind?: string | null;
  sharePercent?: number | string | null;
  currency?: string | null;
  occurredAt?: Date | string | null;
  refunded?: boolean | null;
}

export interface IsvShareRow {
  partnerId: string;
  appCode: string;
  period: string;
  grossAmount: number;
  sharePercent: number;
  netAmount: number;
  kind: string;
  currency: string;
  refunds: number;
}

/**
 * Marketplace revenue share for one ISV.
 *
 * The share applies to what the merchant actually paid, so a refunded
 * subscription reduces the event rather than creating a negative line nobody can
 * explain. App-store-style 15% (not 30%) is the default: the platform's cost to
 * distribute an app inside itself is close to zero, and pretending otherwise is
 * how marketplaces lose their developers.
 */
export function isvShare(input: { partner: PartnerLike; events: IsvEventInput[]; defaultSharePercent?: number | null; period?: string | null; now?: Date }): { rows: IsvShareRow[]; totalGross: number; totalNet: number; refundsNet: number } {
  const defaultPercent = Math.min(100, Math.max(0, n(input.defaultSharePercent, 15)));
  // An explicit 0% on the partner record means a free listing, not "unset, so use
  // the default": treating it as unset silently pays out 15% on every event.
  const configured = input.partner?.revenueSharePercent;
  const partnerPercent = configured != null && configured !== '' && Number.isFinite(Number(configured))
    ? Math.min(100, Math.max(0, Number(configured)))
    : defaultPercent;
  const rows: IsvShareRow[] = [];
  let totalGross = 0;
  let totalNet = 0;
  let refundsNet = 0;

  for (const event of input.events || []) {
    const gross = round2(Math.abs(n(event.grossAmount)));
    if (!event.appCode || gross <= 0) continue;
    // A null/empty per-event rate means "inherit the partner share", not "0%": a
    // stored event has no rate column filled, and paying the ISV nothing on every
    // one of them would zero the whole marketplace book.
    const rawPercent = event.sharePercent == null || event.sharePercent === '' ? partnerPercent : Number(event.sharePercent);
    const percent = Math.min(100, Math.max(0, Number.isFinite(rawPercent) ? rawPercent : partnerPercent));
    const period = String(event.period || input.period || periodKey(event.occurredAt ? new Date(event.occurredAt as any) : input.now || new Date())).slice(0, 7);
    const isRefund = Boolean(event.refunded);
    const netAmount = round2(gross * (percent / 100));
    rows.push({
      partnerId: String(input.partner?.id || ''),
      appCode: event.appCode,
      period,
      grossAmount: isRefund ? round2(-gross) : gross,
      sharePercent: percent,
      netAmount: isRefund ? round2(-netAmount) : netAmount,
      kind: String(event.kind || 'SUBSCRIPTION').toUpperCase(),
      currency: String(event.currency || 'USD').toUpperCase(),
      refunds: isRefund ? gross : 0,
    });
    totalGross = round2(totalGross + (isRefund ? -gross : gross));
    totalNet = round2(totalNet + (isRefund ? -netAmount : netAmount));
    if (isRefund) refundsNet = round2(refundsNet + netAmount);
  }
  return { rows, totalGross, totalNet, refundsNet };
}

/** Group per-event rows into the statement an ISV is actually paid against. */
export function settleIsvRows(rows: IsvShareRow[]): { partnerId: string; period: string; appCode: string; gross: number; net: number; events: number }[] {
  const map = new Map<string, { partnerId: string; period: string; appCode: string; gross: number; net: number; events: number }>();
  for (const row of rows || []) {
    const key = `${row.partnerId}|${row.period}|${row.appCode}`;
    const entry = map.get(key) || { partnerId: row.partnerId, period: row.period, appCode: row.appCode, gross: 0, net: 0, events: 0 };
    entry.gross = round2(entry.gross + row.grossAmount);
    entry.net = round2(entry.net + row.netAmount);
    entry.events += 1;
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => a.period.localeCompare(b.period) || a.appCode.localeCompare(b.appCode));
}

/** Sub-agent split: a parent ISO sharing its residual with the sourcing agent. */
export function splitResidual(input: { gross: number; parentId: string; childId?: string | null; childSharePercent?: number | null }) {
  const gross = round2(Math.abs(n(input.gross)));
  const share = Math.min(100, Math.max(0, n(input.childSharePercent)));
  const child = input.childId ? round2(gross * (share / 100)) : 0;
  return [
    { partnerId: input.parentId, amount: round2(gross - child) },
    ...(input.childId ? [{ partnerId: input.childId, amount: child }] : []),
  ].filter((row) => row.amount > 0);
}

/** One-time referral commission (the Payment Depot / Helcim "pay once" model). */
export function referralCommission(input: { platformFee: number; bps?: number | null; flat?: number | null; months?: number | null }) {
  const fee = round2(Math.abs(n(input.platformFee)));
  const bps = n(input.bps);
  const months = Math.max(1, Math.round(n(input.months, 1)));
  const perPeriod = bps > 0 ? round2(fee * (bps / 10000)) : round2(n(input.flat));
  return {
    perPeriod,
    months,
    total: round2(perPeriod * months),
    basis: bps > 0 ? `${bps} bps of platform fee` : perPeriod > 0 ? 'flat commission' : 'no commission terms on the partner record',
  };
}

/** Validate partner terms before saving: a residual is a promise with arithmetic. */
export function validatePartner(partner: PartnerLike): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const kind = String(partner.kind || 'ISO').toUpperCase();
  if (!PARTNER_KINDS.includes(kind as PartnerKind)) errors.push(`Unknown partner kind "${partner.kind}".`);
  const residual = n(partner.residualBps);
  if (residual < 0) errors.push('residualBps cannot be negative.');
  if (residual > 3000) errors.push('residualBps above 3000 (30%) is not a credible residual; check the units.');
  const share = n(partner.revenueSharePercent);
  if (share < 0 || share > 100) errors.push('revenueSharePercent must be between 0 and 100.');
  if (n(partner.payoutThreshold) < 0) errors.push('payoutThreshold cannot be negative.');
  const tiers = normalizeTierTable(partner.tierTable);
  if (partner.tierTable && !tiers.length) errors.push('tierTable is present but contains no usable { minVolume, bps } rows.');
  if (tiers.length) {
    for (let i = 1; i < tiers.length; i++) if (tiers[i].bps < tiers[i - 1].bps) warnings.push(`Tier ${i + 1} pays fewer bps than tier ${i}; escalating ladders normally increase.`);
    if (tiers[0].minVolume > 0) warnings.push('First tier starts above zero; volume below it falls back to the flat residualBps.');
  }
  if (kind === 'ISV' && share <= 0) warnings.push('An ISV with no revenueSharePercent will accrue nothing.');
  if (kind === 'ISO' && residual <= 0 && !tiers.length) warnings.push('An ISO with no residual rate has no economics; confirm this is intentional.');
  if (!['MONTHLY', 'QUARTERLY', 'ON_THRESHOLD'].includes(String(partner.paymentTerms || 'MONTHLY').toUpperCase())) errors.push('paymentTerms must be MONTHLY, QUARTERLY or ON_THRESHOLD.');
  // A typo in a numeric field used to read as zero, which quietly turns a partner's
  // economics off; refuse the record instead of paying nobody by accident.
  for (const [field, value] of [['residualBps', partner.residualBps], ['revenueSharePercent', partner.revenueSharePercent], ['payoutThreshold', partner.payoutThreshold]] as [string, unknown][]) {
    if (value != null && value !== '' && !Number.isFinite(Number(value))) errors.push(`${field} is not a number ("${String(value)}").`);
  }
  return { valid: errors.length === 0, errors, warnings };
}

/** Statement lines a partner can reconcile against their own merchant list. */
export function residualStatement(row: ResidualRow, partner: PartnerLike) {
  const heldFrom = round2(row.net + row.reserveHeld);
  // Quote the reserve the row was actually built with, not the platform default:
  // a partner on a 20% programme reading "10%" off their own statement has every
  // reason to dispute the number.
  const heldPercent = row.reserveHeld > 0 && heldFrom > 0 ? round2((row.reserveHeld / heldFrom) * 100) : DEFAULT_RESERVE_PERCENT;
  const lines = [
    `Period ${row.period}`,
    `Merchants producing residuals: ${row.organizationIds.length}`,
    `Qualified volume: ${row.qualifiedVolume.toFixed(2)} ${row.currency}`,
    `Residual rate: ${row.bps} bps${normalizeTierTable(partner.tierTable).length ? ' (tiered)' : ''}`,
    `Gross residual: ${row.gross.toFixed(2)}`,
  ];
  if (row.chargebackDeductions) lines.push(`Chargeback clawback: -${row.chargebackDeductions.toFixed(2)}${row.chargebacks ? ` (${row.chargebacks} case${row.chargebacks === 1 ? '' : 's'})` : ''}`);
  if (row.reserveHeld) lines.push(`Reserve held (${heldPercent}%): -${row.reserveHeld.toFixed(2)}`);
  lines.push(`Payable: ${row.net.toFixed(2)} ${row.currency}`);
  return { lines, currency: row.currency, period: row.period, payable: row.net };
}

/** Ageing for the partner-payables screen: what is approved but unpaid. */
export function aging(accruals: { id?: string; partnerId?: string; period?: string; net?: number | string | null; status?: string | null; approvedAt?: Date | string | null }[], opts: { now?: Date; days?: number } = {}) {
  const now = opts.now || new Date();
  const band = Math.max(1, Math.round(n(opts.days, AGING_DAYS)));
  const buckets = { current: 0, over30: 0, over60: 0, over90: 0 };
  const items: { partnerId: string; period: string; amount: number; days: number }[] = [];
  for (const accrual of accruals || []) {
    if (String(accrual.status || '').toUpperCase() !== 'APPROVED') continue;
    const amount = round2(n(accrual.net));
    const at = accrual.approvedAt ? new Date(accrual.approvedAt as any).getTime() : 0;
    const days = at ? Math.max(0, Math.round((now.getTime() - at) / 86400000)) : 0;
    if (!amount) continue;
    if (days <= band) buckets.current = round2(buckets.current + amount);
    else if (days <= band * 2) buckets.over30 = round2(buckets.over30 + amount);
    else if (days <= band * 3) buckets.over60 = round2(buckets.over60 + amount);
    else buckets.over90 = round2(buckets.over90 + amount);
    if (days > band) items.push({ partnerId: String(accrual.partnerId || ''), period: String(accrual.period || ''), amount, days });
  }
  return { ...buckets, bandDays: band, total: round2(buckets.current + buckets.over30 + buckets.over60 + buckets.over90), items };
}

/** Portfolio view for the platform console: books, concentration and churn. */
export function partnerPortfolio(partners: PartnerLike[], accruals: { partnerId?: string; period?: string; net?: number | string | null; qualifiedVolume?: number | string | null; organizationIds?: string[] }[], opts: { now?: Date; months?: number; dormantMonths?: number } = {}) {
  const months = Math.max(1, Math.round(n(opts.months, 3)));
  const dormantMonths = Math.max(1, Math.round(n(opts.dormantMonths, DORMANT_MONTHS)));
  const window: string[] = [];
  const now = opts.now || new Date();
  for (let i = 0; i < months; i++) {
    window.push(periodKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  }
  // The dormancy horizon is its own window: a three-month portfolio view must not
  // quietly rename every partner who traded in month four as dormant.
  const quietWindow: string[] = [];
  for (let i = 0; i < dormantMonths; i++) {
    quietWindow.push(periodKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  }
  const rows = (partners || []).map((partner) => {
    const mine = (accruals || []).filter((a) => a.partnerId === partner.id);
    const inWindow = mine.filter((a) => window.includes(String(a.period || '')));
    const net = round2(inWindow.reduce((sum, a) => sum + n(a.net), 0));
    const volume = round2(inWindow.reduce((sum, a) => sum + n(a.qualifiedVolume), 0));
    const merchantIds = new Set<string>();
    for (const a of inWindow) for (const id of a.organizationIds || []) merchantIds.add(id);
    return {
      partnerId: String(partner.id || ''),
      kind: String(partner.kind || 'ISO').toUpperCase(),
      merchants: merchantIds.size,
      volume,
      net,
      bps: volume > 0 ? round2((net / volume) * 10000) : 0,
      dormant: mine.length > 0 && !mine.some((a) => quietWindow.includes(String(a.period || '')) && n(a.qualifiedVolume) > 0),
    };
  }).sort((a, b) => b.net - a.net);
  const totalNet = round2(rows.reduce((sum, row) => sum + row.net, 0));
  const top = rows[0];
  return {
    partners: rows.length,
    totalNet,
    totalMerchants: rows.reduce((sum, row) => sum + row.merchants, 0),
    concentration: totalNet > 0 && top ? round2((top.net / totalNet) * 100) : 0,
    rows,
    dormant: rows.filter((row) => row.dormant).length,
    dormantAfterMonths: dormantMonths,
    window,
  };
}
