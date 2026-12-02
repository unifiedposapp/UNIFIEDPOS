// ─── CARD CHARGE EVIDENCE & COST LEDGER ─────────────────────────────────────
// Two things exist for microseconds after an authorisation and are impossible to
// recover later: the EMV data the connector echoed (approval code, AID, TVR, ARN)
// and the rate that was in force at the moment of the sale. A Square or Clover
// merchant gets both on the slip because the terminal reports them; our receipts
// printed "CARD $40.00", which is why a cardholder who did not recognise a
// transaction filed a dispute we had no evidence to answer.
//
// This module writes them at charge time — one CardChargeDetail (the network's
// evidence) and one CardCostLine (what the sale actually cost under the plan in
// force) — and reads them back as the printable block. Nothing here invents a
// value: a field the connector did not report stays null, and the gaps are
// returned so the receipt can say "data not available" rather than print a slip
// that quietly omits the line item that wins the dispute.
import { prisma } from '../db/client.js';
import { costBreakdown, planInputFrom, normalizeBrand, normalizeCardType, normalizeEntry, type CostBreakdown, type PlanInput } from './processingPricing.js';
import { buildCardBlock, feeReceiptLines, receiptExtras, type CardDetailLike, type CardReceiptBlock, type ReceiptLine } from './receiptCardData.js';
import { round2 } from './moneyMath.js';
import type { CardEvidence } from './paymentProvider.js';

export interface StatementCost {
  interchange?: number | null;
  scheme?: number | null;
  acquirerFee?: number | null;
  platformFee?: number | null;
  totalCost?: number | null;
}

export interface RecordCardChargeInput {
  organizationId: string;
  paymentId: string;
  amount: number;
  currency?: string | null;
  /** What the PSP reported about the card. Null on a card-not-present sale. */
  card?: CardEvidence | null;
  provider?: string | null;
  mid?: string | null;
  terminalId?: string | null;
  statementDescriptor?: string | null;
  surcharge?: number | null;
  cashDiscount?: number | null;
  /** 2/3 when the sale carries business data — it is what lowered the rate. */
  level?: number | null;
  regulated?: boolean | null;
  capturedAt?: Date | null;
  /** Active ProcessingPlan row; fetched when omitted so the route stays thin. */
  planRow?: Record<string, any> | null;
  /** Figures from an imported processor statement: override the model. */
  statement?: StatementCost | null;
  monthlyVolume?: number | null;
  at?: Date;
}

export interface RecordCardChargeResult {
  detailId: string;
  costLineId: string;
  breakdown: CostBreakdown;
  /** Receipt-critical fields the connector did not report. */
  gaps: string[];
}

/**
 * Provider evidence → the stored detail row.
 *
 * The AID column takes the application *label* when the connector gives one,
 * because that is what a card-present slip must show; the raw AID hex is kept
 * when no label exists. The cryptogram goes to its own column — it is the single
 * strongest answer to a "card never present / chip not read" dispute.
 */
export function detailFromEvidence(input: RecordCardChargeInput): CardDetailLike & Record<string, unknown> {
  const card = input.card || {};
  const entry = card.entryMode
    ?? (input.terminalId ? 'CONTACTLESS' : null);
  return {
    organizationId: input.organizationId,
    paymentId: input.paymentId,
    cardBrand: card.brand ?? null,
    cardLast4: card.last4 ?? null,
    cardFunding: card.funding ?? null,
    expiryMonth: card.expiryMonth ?? null,
    expiryYear: card.expiryYear ?? null,
    entryMode: entry,
    authCode: card.authCode ?? null,
    aid: card.applicationLabel ?? null,
    applicationCryptogram: card.applicationCryptogram ?? null,
    tvr: card.tvr ?? null,
    acquirerRef: card.acquirerRef ?? null,
    mid: input.mid ?? card.network ?? null,
    terminalId: input.terminalId ?? card.readerSerial ?? null,
    statementDescriptor: input.statementDescriptor ?? null,
    cvvResult: card.cvvResult ?? null,
    avsResult: card.avsResult ?? null,
    threeDSResult: card.threeDSResult ?? null,
    liabilityShift: card.liabilityShift ?? false,
    networkToken: card.networkToken ?? false,
    level: input.level ?? 1,
    provider: input.provider ?? null,
    capturedAt: input.capturedAt ?? null,
    amount: input.amount,
    currency: input.currency ?? 'USD',
    tipAmount: null,
  };
}

/**
 * Write the evidence and its cost line for a card payment that was authorised.
 *
 * Idempotent on `paymentId` (both tables are unique there) so a retried webhook
 * or a replayed charge updates the row instead of duplicating the cost.
 */
export async function recordCardCharge(input: RecordCardChargeInput): Promise<RecordCardChargeResult> {
  const detail = detailFromEvidence(input);
  const currency = input.currency || 'USD';
  const at = input.at ?? new Date();

  const planRow = input.planRow ?? await prisma.processingPlan.findFirst({
    where: { organizationId: input.organizationId, status: 'ACTIVE' },
    orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
  });
  // The MID and the statement descriptor are issued at underwriting, not typed at
  // the register: without them on the slip, a cardholder cannot tie the charge to
  // this merchant and the dispute is filed as unrecognised.
  const merchant = (input.mid == null || input.statementDescriptor == null)
    ? await prisma.merchantApplication.findFirst({
      where: { organizationId: input.organizationId, status: 'APPROVED' },
      orderBy: { decidedAt: 'desc' },
      select: { mid: true, tradingName: true, legalName: true },
    })
    : null;
  const mid = input.mid ?? merchant?.mid ?? null;
  const statementDescriptor = input.statementDescriptor ?? merchant?.tradingName ?? merchant?.legalName ?? null;
  const plan: PlanInput = planInputFrom(planRow as Record<string, any> | null, {
    model: 'INTERCHANGE_PLUS',
    markupBps: Number(process.env.PROCESSING_BACKFILL_MARKUP_BPS || 0),
  });

  const breakdown = costBreakdown(plan, {
    amount: Number(input.amount) || 0,
    brand: detail.cardBrand,
    cardType: detail.cardFunding,
    entry: detail.entryMode,
    regulated: input.regulated ?? null,
    level: input.level ?? 1,
    monthlyVolume: input.monthlyVolume ?? null,
    currency,
    at,
  });

  const upsert = await prisma.cardChargeDetail.upsert({
    where: { paymentId: input.paymentId },
    create: {
      organizationId: input.organizationId,
      paymentId: input.paymentId,
      cardBrand: detail.cardBrand ? normalizeBrand(detail.cardBrand) : null,
      cardLast4: detail.cardLast4,
      cardFunding: detail.cardFunding ? normalizeCardType(detail.cardFunding) : null,
      expiryMonth: detail.expiryMonth == null ? null : Number(detail.expiryMonth) || null,
      expiryYear: detail.expiryYear == null ? null : Number(detail.expiryYear) || null,
      entryMode: detail.entryMode ? normalizeEntry(detail.entryMode) : null,
      authCode: detail.authCode,
      aid: detail.aid,
      applicationCryptogram: detail.applicationCryptogram,
      tvr: detail.tvr,
      acquirerRef: detail.acquirerRef,
      mid,
      terminalId: detail.terminalId,
      statementDescriptor,
      cvvResult: detail.cvvResult,
      avsResult: detail.avsResult,
      threeDSResult: detail.threeDSResult,
      liabilityShift: Boolean(detail.liabilityShift),
      networkToken: Boolean(detail.networkToken),
      level: input.level ?? 1,
      provider: input.provider ?? null,
      capturedAt: input.capturedAt ?? null,
    },
    update: {
      cardBrand: detail.cardBrand ? normalizeBrand(detail.cardBrand) : undefined,
      cardLast4: detail.cardLast4 ?? undefined,
      cardFunding: detail.cardFunding ? normalizeCardType(detail.cardFunding) : undefined,
      entryMode: detail.entryMode ? normalizeEntry(detail.entryMode) : undefined,
      authCode: detail.authCode ?? undefined,
      aid: detail.aid ?? undefined,
      applicationCryptogram: detail.applicationCryptogram ?? undefined,
      tvr: detail.tvr ?? undefined,
      acquirerRef: detail.acquirerRef ?? undefined,
      mid: mid ?? undefined,
      terminalId: detail.terminalId ?? undefined,
      statementDescriptor: statementDescriptor ?? undefined,
      cvvResult: detail.cvvResult ?? undefined,
      avsResult: detail.avsResult ?? undefined,
      threeDSResult: detail.threeDSResult ?? undefined,
      liabilityShift: Boolean(detail.liabilityShift) || undefined,
      networkToken: Boolean(detail.networkToken) || undefined,
      level: input.level ?? undefined,
      provider: input.provider ?? undefined,
      capturedAt: input.capturedAt ?? undefined,
    },
  });

  // A statement figure beats our model: the acquirer's own numbers are what the
  // merchant will be reconciled against, so `estimated` flips to false.
  const st = input.statement;
  const hasStatement = Boolean(st && (st.interchange != null || st.totalCost != null));
  const costLine = await prisma.cardCostLine.upsert({
    where: { paymentId: input.paymentId },
    create: {
      organizationId: input.organizationId,
      paymentId: input.paymentId,
      planId: (planRow as { id?: string } | null)?.id ?? null,
      cardBrand: breakdown.brand,
      cardType: breakdown.cardType,
      regulated: breakdown.regulated,
      level: breakdown.level,
      interchange: hasStatement ? Number(st!.interchange) || 0 : breakdown.interchange,
      scheme: hasStatement ? Number(st!.scheme) || 0 : breakdown.scheme,
      acquirerFee: hasStatement ? Number(st!.acquirerFee) || 0 : breakdown.acquirerFee,
      platformFee: hasStatement ? Number(st!.platformFee) || 0 : breakdown.platformFee,
      surcharge: round2(Number(input.surcharge) || 0),
      cashDiscount: round2(Number(input.cashDiscount) || 0),
      totalCost: hasStatement ? Number(st!.totalCost) || 0 : breakdown.totalCost,
      effectiveBps: breakdown.effectiveBps,
      estimated: !hasStatement,
      currency: breakdown.currency,
    },
    update: {
      planId: (planRow as { id?: string } | null)?.id ?? undefined,
      cardBrand: breakdown.brand,
      cardType: breakdown.cardType,
      regulated: breakdown.regulated,
      level: breakdown.level,
      interchange: hasStatement ? Number(st!.interchange) || 0 : breakdown.interchange,
      scheme: hasStatement ? Number(st!.scheme) || 0 : breakdown.scheme,
      acquirerFee: hasStatement ? Number(st!.acquirerFee) || 0 : breakdown.acquirerFee,
      platformFee: hasStatement ? Number(st!.platformFee) || 0 : breakdown.platformFee,
      surcharge: round2(Number(input.surcharge) || 0),
      cashDiscount: round2(Number(input.cashDiscount) || 0),
      totalCost: hasStatement ? Number(st!.totalCost) || 0 : breakdown.totalCost,
      effectiveBps: breakdown.effectiveBps,
      estimated: !hasStatement,
    },
  });

  const block = buildCardBlock({ ...detail, mid, statementDescriptor }, { currencySymbol: currency === 'USD' ? '$' : `${currency} ` });
  return {
    detailId: upsert.id,
    costLineId: costLine.id,
    breakdown,
    gaps: block.missing,
  };
}

export interface CardView {
  paymentId: string;
  card: CardReceiptBlock;
  feeLines: ReceiptLine[];
  costLines: ReceiptLine[];
  /** What the sale cost us, for the merchant-copy receipt. */
  cost: { interchange: number; scheme: number; acquirerFee: number; platformFee: number; totalCost: number; effectiveBps: number; estimated: boolean } | null;
}

/**
 * The read side: evidence rows for a set of payments, already shaped into the
 * printable blocks. Missing rows come back as an empty map entry rather than a
 * synthetic block — a cash payment has no card data and saying so is correct.
 */
export async function cardViewsForPayments(
  organizationId: string,
  payments: Array<{ id: string; method: string; amount: unknown; currency?: string | null; createdAt?: Date | null; tipAmount?: number | null }>,
  opts: { merchantName?: string | null; merchantAddress?: string | null; currencySymbol?: string; showMerchantCost?: boolean; includeVerification?: boolean } = {},
): Promise<Map<string, CardView>> {
  const ids = payments.map((p) => p.id);
  if (!ids.length) return new Map();
  const [details, costs] = await Promise.all([
    prisma.cardChargeDetail.findMany({ where: { paymentId: { in: ids }, organizationId } }),
    prisma.cardCostLine.findMany({ where: { paymentId: { in: ids }, organizationId } }),
  ]);
  const costById = new Map(costs.map((row) => [row.paymentId, row]));
  const views = new Map<string, CardView>();
  for (const detail of details) {
    const payment = payments.find((p) => p.id === detail.paymentId);
    if (!payment) continue;
    const cost = costById.get(detail.paymentId);
    const sym = opts.currencySymbol ?? (String(payment.currency || 'USD') === 'USD' ? '$' : `${String(payment.currency)} `);
    const extras = receiptExtras({
      detail: {
        ...detail,
        amount: Number(payment.amount),
        tipAmount: payment.tipAmount ?? null,
        capturedAt: detail.capturedAt ?? payment.createdAt ?? null,
      },
      fee: cost && (Number(cost.surcharge) > 0 || Number(cost.cashDiscount) > 0)
        ? { fee: Number(cost.surcharge), discount: Number(cost.cashDiscount) }
        : null,
      cost: cost
        ? { interchange: Number(cost.interchange), scheme: Number(cost.scheme), acquirerFee: Number(cost.acquirerFee), platformFee: Number(cost.platformFee) }
        : null,
      merchant: { name: opts.merchantName, address: opts.merchantAddress },
      currencySymbol: sym,
      showMerchantCost: Boolean(opts.showMerchantCost),
    });
    // The verification block (CVV/AVS/3DS) belongs on the merchant copy only.
    if (opts.includeVerification) {
      const verification = buildCardBlock({ ...detail, amount: Number(payment.amount) } as CardDetailLike, {
        currencySymbol: sym,
        merchantName: opts.merchantName,
        includeVerification: true,
      });
      for (const line of verification.lines.filter((l) => ['CVV', 'Address Check', '3-D Secure'].includes(l.label))) {
        if (!extras.card.lines.some((existing) => existing.label === line.label)) extras.card.lines.push(line);
      }
      extras.card.text = extras.card.lines.map((line) => `${line.label}: ${line.value}`).join('\n');
    }
    views.set(detail.paymentId, {
      paymentId: detail.paymentId,
      card: extras.card,
      feeLines: extras.feeLines,
      costLines: extras.costLines,
      cost: cost
        ? {
          interchange: Number(cost.interchange),
          scheme: Number(cost.scheme),
          acquirerFee: Number(cost.acquirerFee),
          platformFee: Number(cost.platformFee),
          totalCost: Number(cost.totalCost),
          effectiveBps: cost.effectiveBps == null ? 0 : Number(cost.effectiveBps),
          estimated: Boolean(cost.estimated),
        }
        : null,
    });
  }
  return views;
}

/** Surcharge/discount lines for a payment that has a cost line but no detail row. */
export function feeLinesFromCost(cost: { surcharge?: unknown; cashDiscount?: unknown } | null | undefined, currencySymbol = '$'): ReceiptLine[] {
  if (!cost) return [];
  return feeReceiptLines({ fee: Number(cost.surcharge) || 0, discount: Number(cost.cashDiscount) || 0, currencySymbol });
}
