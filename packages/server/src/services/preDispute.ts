// ─── PRE-DISPUTE ALERT INGESTION + AUTO-REFUND DECISION ─────────────────────
// An alert is a network message that arrives *before* the chargeback: the issuer
// is telling us the cardholder complained and giving us a short window to refund
// and close the item. Mastercard Ethica/Verifi alerts, Visa Compliance Alerts and
// RDR (Rapid Dispute Resolution) notifications all cost a fraction of a
// chargeback fee, and — unlike a chargeback — a refunded alert does not count
// toward VAMP/ECM ratios. Every provider on the benchmark list that serves
// ecommerce merchants resells this as a product; the platform-side work is
// normalising four different payload shapes into one record and deciding fast.
//
// Pure module: raw provider JSON in, canonical alert + verdict out.
import { round2 } from './moneyMath.js';

export type AlertProvider = 'ETHOCA' | 'VERIFI_ALERTS' | 'VERIFI_RDR' | 'VROL' | 'ACQUIRER_RDR' | 'UNKNOWN';
export const ALERT_PROVIDERS: AlertProvider[] = ['ETHOCA', 'VERIFI_ALERTS', 'VERIFI_RDR', 'VROL', 'ACQUIRER_RDR', 'UNKNOWN'];

export type AlertType =
  | 'RETRIEVAL'              // issuer asks for documents; refusing feeds a chargeback
  | 'COMPLIANCE_REQUEST'     // Visa VROL compliance item
  | 'ALERT_FRAUD'            // Ethoca fraud alert
  | 'ALERT_NON_FRAUD'        // Ethoca customer-dispute alert
  | 'RDR_FRAUD'              // RDR auto-resolution, fraud reason
  | 'RDR_NON_FRAUD'          // RDR auto-resolution, consumer reason
  | 'PRE_COMPLIANCE'
  | 'UNKNOWN';

export const ALERT_TYPES: AlertType[] = ['RETRIEVAL', 'COMPLIANCE_REQUEST', 'ALERT_FRAUD', 'ALERT_NON_FRAUD', 'RDR_FRAUD', 'RDR_NON_FRAUD', 'PRE_COMPLIANCE', 'UNKNOWN'];

export type AlertAction = 'NONE' | 'REFUND' | 'CANCEL_SUBSCRIPTION' | 'REPRESENT' | 'ACCEPT' | 'SEND_EVIDENCE' | 'NO_ACTION';

export const DEFAULT_ALERT_POLICY = {
  /** Refund automatically at or below this amount (fraud + non-fraud alerts). */
  autoRefundThreshold: 500,
  /** Never auto-refund above this, even if the merchant asks — human review. */
  hardCap: 5000,
  /** Alert response windows, hours from receivedAt. */
  respondHours: { ETHOCA: 24, VERIFI_ALERTS: 24, VERIFI_RDR: 24, VROL: 72, ACQUIRER_RDR: 24, UNKNOWN: 48 } as Record<AlertProvider, number>,
  /** An RDR notification is already resolved; refunding again would double-pay. */
  refundOnRdr: false,
  /** Refund alerts for subscription renewals AND stop the next cycle. */
  cancelOnSubscription: true,
  /** Chargeback fee the alert avoids, used for the savings figure. */
  chargebackFee: 15,
  /** Per-alert network fee, when the acquirer passes one through. */
  alertFee: 0,
};

export interface AlertPaymentLike {
  id: string;
  amount?: number | string | null;
  currency?: string | null;
  providerRef?: string | null;
  acquirerRef?: string | null;
  reference?: string | null;
  cardLast4?: string | null;
  cardBrand?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  orderId?: string | null;
  status?: string | null;
  capturedAt?: Date | string | null;
  createdAt?: Date | string | null;
  refundedAmount?: number | string | null;
  settledAmount?: number | string | null;
  metadata?: unknown;
}

export interface NormalizedAlert {
  provider: AlertProvider;
  network: string | null;
  networkRef: string | null;
  providerRef: string | null;
  alertType: AlertType;
  amount: number;
  currency: string;
  arn: string | null;
  last4: string | null;
  cardToken: string | null;
  bin: string | null;
  merchantId: string | null;
  reasonCode: string | null;
  receivedAt: Date | null;
  respondBy: Date | null;
  raw: unknown;
}

function pick(obj: any, ...keys: string[]): any {
  for (const key of keys) {
    const direct = obj?.[key];
    if (direct !== undefined && direct !== null && direct !== '') return direct;
    // Providers nest payloads differently: {"data":{"attributes":{...}}}
    const needle = key.toLowerCase();
    for (const container of [obj?.data, obj?.attributes, obj?.payload, obj?.alert, obj?.event, obj?.Data, obj?.body]) {
      if (!container || typeof container !== 'object') continue;
      for (const [k, v] of Object.entries(container)) {
        if (k.toLowerCase() === needle && v !== undefined && v !== null && v !== '') return v;
        const nested = (v as any)?.[key] ?? (v as any)?.[needle];
        if (nested !== undefined && nested !== null && nested !== '') return nested;
      }
    }
  }
  return undefined;
}

function asDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const numeric = Number(value);
  // Millisecond epoches from some feeds; ISO strings from others.
  if (Number.isFinite(numeric) && numeric > 1_000_000_000_000) return new Date(numeric);
  const d = new Date(String(value));
  return Number.isFinite(d.getTime()) ? d : null;
}

function moneyValue(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(String(value).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? round2(Math.abs(n)) : null;
}

/** Locate an amount even when the feed splits it into amount + cents. */
function readAmount(source: any): { amount: number; currency: string } {
  const rawCurrency = String(pick(source, 'currency', 'currencyCode', 'txnCurrency', 'amount_currency') || 'USD').toUpperCase();
  const currency = rawCurrency.length === 3 ? rawCurrency : 'USD';
  const candidates = [
    pick(source, 'transactionAmount', 'txnAmount', 'disputeAmount', 'alertAmount', 'amount', 'Amt', 'transaction_amount'),
  ];
  for (const candidate of candidates) {
    const value = moneyValue(candidate);
    if (value != null) return { amount: value, currency };
  }
  // Some feeds send minor units only (e.g. 1299 for 12.99); scale back to major units
  // here, or a $12.99 coffee would auto-refund as $1,299.
  const minor = moneyValue(pick(source, 'transactionAmountMinor', 'amountMinor', 'cents'));
  if (minor != null) return { amount: round2(minor / 100), currency };
  return { amount: 0, currency };
}

/** Detect a minor-unit amount: "1299" for a $12.99 coffee is not a $1,299 coffee. */
function coerceAmount(amount: number, minorFlagged: boolean): number {
  if (!amount) return 0;
  if (minorFlagged) return round2(amount / 100);
  return round2(amount);
}

function providerFrom(value: unknown, fallback: AlertProvider = 'UNKNOWN'): AlertProvider {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!raw) return fallback;
  if (raw.includes('ETHOCA')) return 'ETHOCA';
  if (raw.includes('RDR') && raw.includes('VERIFI')) return 'VERIFI_RDR';
  if (raw.includes('VERIFI')) return 'VERIFI_ALERTS';
  if (raw.includes('VROL') || raw.includes('VISALERT')) return 'VROL';
  if (raw.includes('ACQUIRER') || raw.includes('PROCESSOR')) return 'ACQUIRER_RDR';
  return fallback;
}

function typeFrom(provider: AlertProvider, rawType: unknown, reason: string | null): AlertType {
  const t = String(rawType || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!t) {
    if (provider === 'VERIFI_RDR' || provider === 'ACQUIRER_RDR') return /10\.|4837|4863|fraud/.test(String(reason || '').toLowerCase()) ? 'RDR_FRAUD' : 'RDR_NON_FRAUD';
    if (provider === 'VROL') return 'COMPLIANCE_REQUEST';
    if (provider === 'ETHOCA') return 'ALERT_FRAUD';
    return 'UNKNOWN';
  }
  if (t.includes('RETRIEVAL') || t === 'RFI') return 'RETRIEVAL';
  if (t.includes('COMPLIANCE')) return provider === 'VROL' ? 'COMPLIANCE_REQUEST' : 'PRE_COMPLIANCE';
  if (t.includes('RDR')) return /FRAUD|10\.|4837|4860/.test(t) ? 'RDR_FRAUD' : 'RDR_NON_FRAUD';
  if (t.includes('NON_FRAUD') || t.includes('CUSTOMER_DISPUTE') || t.includes('CHARGEBACK_ALERT')) return 'ALERT_NON_FRAUD';
  if (t.includes('FRAUD')) return 'ALERT_FRAUD';
  if (t.includes('ALERT')) return provider === 'ETHOCA' ? 'ALERT_FRAUD' : 'UNKNOWN';
  return 'UNKNOWN';
}

/** Response-by derived from the provider SLA when the payload omits it. */
export function alertDeadline(provider: AlertProvider, receivedAt: Date | null, respondHours: Record<string, number> = DEFAULT_ALERT_POLICY.respondHours): Date | null {
  if (!receivedAt) return null;
  const hours = Number(respondHours?.[provider]) > 0 ? Number(respondHours[provider]) : DEFAULT_ALERT_POLICY.respondHours.UNKNOWN;
  return new Date(receivedAt.getTime() + hours * 3600_000);
}

/**
 * One canonical shape for every feed. Accepts the raw JSON body; unknown fields
 * are preserved in `raw` so the alert can be re-parsed after a rule change
 * without losing the original bytes.
 */
export function normalizeAlert(input: { provider?: unknown; body?: unknown; receivedAt?: Date | string | null }, policy: Partial<typeof DEFAULT_ALERT_POLICY> = {}): NormalizedAlert {
  const source = (input?.body ?? {}) as any;
  const provider = providerFrom(input?.provider ?? pick(source, 'provider', 'source', 'feed', 'notificationType'));
  const network = (() => {
    const explicit = String(pick(source, 'network', 'cardBrand', 'scheme', 'brand') || '').toUpperCase();
    if (explicit) return explicit.replace(/[^A-Z]/g, '').slice(0, 20);
    if (provider === 'VROL') return 'VISA';
    if (provider === 'ETHOCA' || provider === 'VERIFI_ALERTS' || provider === 'VERIFI_RDR') return 'MASTERCARD';
    return null;
  })();
  const { amount, currency } = readAmount(source);
  const minorFlagged = Boolean(pick(source, 'amountInMinorUnits', 'minorUnits', 'isMinorUnits'));
  const reasonCode = (() => {
    const raw = pick(source, 'reasonCode', 'disputeReason', 'conditionCode', 'reason', 'messageReason');
    return raw == null ? null : String(raw).trim().toUpperCase().slice(0, 12) || null;
  })();
  const arn = (() => {
    const raw = String(pick(source, 'acquirerReferenceNumber', 'arn', 'acquirerRef', 'retrieveReferenceNumber') || '').replace(/\D/g, '');
    return raw.length >= 12 ? raw.slice(-23) : null;
  })();
  const last4 = (() => {
    const raw = String(pick(source, 'cardLast4', 'last4', 'panLast4', 'accountNumberLast4') || '').replace(/\D/g, '');
    return raw.length >= 4 ? raw.slice(-4) : null;
  })();
  const bin = (() => {
    const raw = String(pick(source, 'bin', 'iin', 'cardBin') || '').replace(/\D/g, '');
    return raw.length >= 6 ? raw.slice(0, 8) : null;
  })();
  const receivedAt = asDate(pick(source, 'notificationDate', 'alertDate', 'receivedAt', 'timestamp', 'eventTime', 'created')) || asDate(input.receivedAt) || new Date();
  const respondBy = asDate(pick(source, 'respondBy', 'dueDate', 'responseDueDate', 'replyBy', 'deadline')) || alertDeadline(provider, receivedAt, { ...DEFAULT_ALERT_POLICY.respondHours, ...(policy.respondHours || {}) });
  const networkRef = (() => {
    const raw = pick(source, 'ethocaId', 'alertId', 'caseId', 'networkCaseId', 'referenceId', 'notificationId', 'id');
    return raw == null ? null : String(raw).trim().slice(0, 64) || null;
  })();

  return {
    provider,
    network,
    networkRef,
    providerRef: (() => {
      const raw = pick(source, 'merchantReference', 'providerReference', 'transactionId', 'paymentReference');
      return raw == null ? null : String(raw).trim().slice(0, 64) || null;
    })(),
    alertType: typeFrom(provider, pick(source, 'alertType', 'notificationType', 'type', 'eventType'), reasonCode),
    amount: coerceAmount(amount, minorFlagged),
    currency,
    arn,
    last4,
    cardToken: (() => {
      const raw = pick(source, 'cardReferenceId', 'token', 'networkToken', 'cardId');
      return raw == null ? null : String(raw).trim().slice(0, 64) || null;
    })(),
    bin,
    merchantId: (() => {
      const raw = pick(source, 'merchantId', 'acquirerMerchantId', 'mid', 'subMerchantId');
      return raw == null ? null : String(raw).trim().slice(0, 32) || null;
    })(),
    reasonCode,
    receivedAt,
    respondBy,
    raw: source,
  };
}

export interface MatchResult {
  paymentId: string | null;
  confidence: 'EXACT' | 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  score: number;
  reason: string;
  candidates: { paymentId: string; score: number; why: string }[];
}

function timeOfDay(amountA: number, amountB: number) {
  if (!amountA || !amountB) return 0;
  return Math.abs(amountA - amountB) / Math.max(amountA, amountB);
}

/**
 * Link an alert to a payment.
 *
 * ARN is the only identifier the networks guarantee, so an ARN hit is EXACT and
 * nothing else can outrank it. Without it we fall back to the
 * (last4, amount, ±45-day window) triple, which is what acquirer portals use
 * manually, and report the confidence rather than pretending certainty — a
 * wrong auto-refund on the same card twice a month is its own dispute.
 */
export function matchPayment(alert: NormalizedAlert, payments: AlertPaymentLike[], opts: { windowDays?: number; amountTolerancePercent?: number } = {}): MatchResult {
  const windowDays = Number(opts.windowDays) > 0 ? Number(opts.windowDays) : 45;
  const tolerance = Number(opts.amountTolerancePercent) > 0 ? Number(opts.amountTolerancePercent) : 1;
  const asOf = alert.receivedAt || new Date();
  const scored: { paymentId: string; score: number; why: string }[] = [];
  let arnPaymentId: string | null = null;

  for (const payment of payments || []) {
    if (!payment?.id) continue;
    const amount = moneyValue(payment.amount);
    const paidAt = asDate(payment.capturedAt) || asDate(payment.createdAt);
    const reasons: string[] = [];
    let score = 0;

    if (alert.arn && (payment.acquirerRef || payment.providerRef)) {
      const ref = String(payment.acquirerRef || payment.providerRef || '').replace(/\D/g, '');
      if (ref && ref === alert.arn.replace(/\D/g, '')) {
        arnPaymentId = arnPaymentId || payment.id;
        scored.push({ paymentId: payment.id, score: 100, why: 'ARN matches the acquirer reference on the payment' });
        continue;
      }
    }
    if (alert.providerRef && (payment.providerRef || payment.reference) && String(alert.providerRef) === String(payment.providerRef || payment.reference)) {
      score += 80;
      reasons.push('provider reference');
    }
    if (alert.last4 && payment.cardLast4 && String(alert.last4).slice(-4) === String(payment.cardLast4).slice(-4)) {
      score += 25;
      reasons.push('last4');
    }
    if (amount != null && alert.amount && timeOfDay(amount, alert.amount) * 100 <= tolerance) {
      score += 30;
      reasons.push('amount');
    } else if (amount != null && alert.amount && timeOfDay(amount, alert.amount) * 100 <= 10) {
      score += 12;
      reasons.push('amount within 10%');
    }
    if (paidAt && Math.abs(asOf.getTime() - paidAt.getTime()) <= windowDays * 86400000) {
      score += 20;
      reasons.push('inside window');
    } else if (paidAt) {
      score -= 25;
      reasons.push('outside window');
    }
    if (alert.currency && payment.currency && alert.currency !== String(payment.currency).toUpperCase()) score -= 15;
    if (score > 0) scored.push({ paymentId: payment.id, score, why: reasons.join(', ') || 'weak signals' });
  }

  scored.sort((a, b) => b.score - a.score);
  // ARN is the only identifier the networks guarantee, so it is EXACT and nothing a
  // heuristic combo can score can outrank it — otherwise a strong guess would displace
  // the definitive hit and an auto-refund could land on the wrong transaction.
  if (arnPaymentId) {
    return { paymentId: arnPaymentId, confidence: 'EXACT', score: 100, reason: 'ARN matches the acquirer reference on the payment', candidates: scored.slice(0, 5) };
  }
  const best = scored[0];
  if (!best) return { paymentId: null, confidence: 'NONE', score: 0, reason: 'No payment matches the alert identifiers.', candidates: [] };
  const ambiguous = scored.length > 1 && best.score - scored[1].score < 15;
  const confidence: MatchResult['confidence'] = ambiguous || best.score < 45 ? 'LOW' : best.score >= 75 ? 'HIGH' : 'MEDIUM';
  return {
    paymentId: confidence === 'LOW' ? null : best.paymentId,
    confidence,
    score: best.score,
    reason: ambiguous ? 'Two payments score alike; refusing to guess so the refund lands on the right one.' : best.why,
    candidates: scored.slice(0, 5),
  };
}

export interface AutoRefundVerdict {
  action: AlertAction;
  refund: boolean;
  amount: number;
  rationale: string;
  /** What a chargeback would have cost instead of this refund. */
  avoided: number;
  /** Savings figure for the dashboard: avoided chargeback fee + case-avoided. */
  savings: number;
  requiresReview: boolean;
  cancelSubscription: boolean;
  match: MatchResult['confidence'];
}

/**
 * Decide what to do with one alert.
 *
 * Refunding is nearly always cheaper than a chargeback, but only when the refund
 * is real: the payment must exist, still be refundable, and not already be
 * refunded. RDR notifications are resolved by the network itself — refunding on
 * top of one gives the customer their money twice.
 */
export function autoRefundDecision(input: {
  alert: NormalizedAlert;
  payment?: AlertPaymentLike | null;
  match?: MatchResult | null;
  policy?: Partial<typeof DEFAULT_ALERT_POLICY>;
  subscription?: { id?: string | null; status?: string | null } | null;
  now?: Date;
}): AutoRefundVerdict {
  const policy = { ...DEFAULT_ALERT_POLICY, ...(input.policy || {}) };
  const alert = input.alert;
  const payment = input.payment || null;
  const confidence = input.match?.confidence || (payment ? 'HIGH' : 'NONE');
  const amount = round2(alert.amount || 0);
  const avoided = round2(policy.chargebackFee + (policy.alertFee || 0));
  const base = { amount, avoided, savings: 0, match: confidence, cancelSubscription: false, requiresReview: false };

  if (confidence === 'NONE' || !payment) {
    return { ...base, action: 'NONE', refund: false, rationale: 'Alert could not be matched to a payment; forward to the acquirer retrieval queue rather than refunding blind.', requiresReview: true, savings: 0 };
  }
  const refunded = moneyValue(payment.refundedAmount) || 0;
  const payable = round2(Math.max(0, (moneyValue(payment.amount) || amount) - refunded));
  if (payable <= 0 || String(payment.status || '').toUpperCase() === 'REFUNDED') {
    return { ...base, action: 'ACCEPT', refund: false, rationale: 'The transaction is already fully refunded; acknowledge the alert so it closes without a chargeback.', savings: avoided };
  }
  const isRdr = alert.alertType === 'RDR_FRAUD' || alert.alertType === 'RDR_NON_FRAUD';
  if (isRdr && !policy.refundOnRdr) {
    return { ...base, action: 'ACCEPT', refund: false, rationale: 'RDR resolves automatically at the network; refunding here would double-pay the cardholder.', savings: avoided };
  }
  if (alert.alertType === 'RETRIEVAL' || alert.alertType === 'COMPLIANCE_REQUEST' || alert.alertType === 'PRE_COMPLIANCE') {
    return { ...base, action: 'SEND_EVIDENCE', refund: false, rationale: 'A retrieval/compliance request needs documents by the deadline, not money. Refunding here would concede an unproven claim.', requiresReview: true };
  }
  if (amount > policy.hardCap) {
    return { ...base, action: 'REPRESENT', refund: false, rationale: `Above the ${policy.hardCap.toFixed(2)} auto-refund cap — a human reviews the fraud likelihood before conceding.`, requiresReview: true };
  }
  if (amount > policy.autoRefundThreshold) {
    return { ...base, action: 'REFUND', refund: true, amount: Math.min(amount, payable), rationale: `Over the auto-refund threshold (${policy.autoRefundThreshold.toFixed(2)}); queued for one-click approval inside the alert window.`, requiresReview: true, savings: avoided };
  }

  const refundAmount = round2(Math.min(amount, payable));
  const cancel = Boolean(policy.cancelOnSubscription && (input.subscription?.id || payment.subscriptionId) && String(input.subscription?.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
  return {
    ...base,
    action: cancel ? 'CANCEL_SUBSCRIPTION' : 'REFUND',
    refund: true,
    amount: refundAmount,
    cancelSubscription: cancel,
    rationale: `${alert.alertType} of ${refundAmount.toFixed(2)} ${alert.currency} is cheaper than a chargeback (${avoided.toFixed(2)} fee plus ratio impact); refunding${cancel ? ' and stopping the next cycle' : ''}.`,
    savings: round2(avoided),
  };
}

/** Expire alerts nobody answered so the queue reflects reality, not optimism. */
export function sweepExpired(alerts: { id: string; status?: string | null; action?: string | null; respondBy?: Date | string | null }[], now: Date = new Date()) {
  const open = (alerts || []).filter((a) => ['OPEN', 'ACTIONED'].includes(String(a.status || 'OPEN').toUpperCase()));
  const expired = open.filter((a) => {
    const due = asDate(a.respondBy);
    return due ? due.getTime() < now.getTime() && String(a.action || 'NONE') === 'NONE' : false;
  });
  return { expired: expired.map((a) => a.id), openCount: open.length - expired.length };
}

/** Deduplicate a burst of provider retries on the same network reference. */
export function dedupeAlerts(alerts: { networkRef?: string | null; provider?: string | null; id?: string }[]) {
  const seen = new Map<string, string>();
  const unique: typeof alerts = [];
  const duplicates: { id: string; of: string }[] = [];
  for (const alert of alerts || []) {
    const key = `${String(alert.provider || 'UNKNOWN').toUpperCase()}:${alert.networkRef || alert.id}`;
    const first = seen.get(key);
    if (first) duplicates.push({ id: alert.id!, of: first });
    else {
      seen.set(key, alert.id!);
      unique.push(alert);
    }
  }
  return { unique, duplicates };
}

/** Program effectiveness: alerts handled vs chargebacks that still landed. */
export function alertEffectiveness(input: {
  alerts: { status?: string | null; action?: string | null; amount?: number | string | null; refundedPaymentId?: string | null }[];
  chargebacks?: { amount?: number | string | null }[];
  policy?: Partial<typeof DEFAULT_ALERT_POLICY>;
}) {
  const policy = { ...DEFAULT_ALERT_POLICY, ...(input.policy || {}) };
  const alerts = input.alerts || [];
  const actioned = alerts.filter((a) => String(a.status || '').toUpperCase() === 'ACTIONED' || (String(a.action || 'NONE') !== 'NONE' && String(a.action || 'NONE') !== 'ACCEPT'));
  const refunded = alerts.filter((a) => a.refundedPaymentId);
  const expired = alerts.filter((a) => String(a.status || '').toUpperCase() === 'EXPIRED');
  const resolvedWithoutRefund = actioned.length - refunded.length;
  const chargebacks = input.chargebacks || [];
  const chargebackValue = round2(chargebacks.reduce((sum, c) => sum + Math.abs(Number(c.amount) || 0), 0));
  const feesPaid = round2(chargebacks.length * policy.chargebackFee);
  return {
    alerts: alerts.length,
    actioned: actioned.length,
    refunded: refunded.length,
    resolvedWithoutRefund: Math.max(0, resolvedWithoutRefund),
    expired: expired.length,
    interceptionRate: alerts.length ? round2((actioned.length / alerts.length) * 100) : 0,
    refundRate: actioned.length ? round2((refunded.length / actioned.length) * 100) : 0,
    feesAvoided: round2(actioned.length * policy.chargebackFee),
    chargebacksAfterAlerts: chargebacks.length,
    chargebackValue,
    feesPaid,
    ratioImpactAvoided: actioned.length, // one chargeback-count avoided per handled alert
  };
}

/** Human-readable labels for the alert table (kept here so i18n keys match). */
export const ALERT_TYPE_LABELS: Record<AlertType, string> = {
  RETRIEVAL: 'Retrieval request',
  COMPLIANCE_REQUEST: 'Compliance request',
  ALERT_FRAUD: 'Fraud alert',
  ALERT_NON_FRAUD: 'Customer-dispute alert',
  RDR_FRAUD: 'Rapid dispute (fraud)',
  RDR_NON_FRAUD: 'Rapid dispute (consumer)',
  PRE_COMPLIANCE: 'Pre-compliance notice',
  UNKNOWN: 'Unclassified alert',
};

export const ACTION_LABELS: Record<AlertAction, string> = {
  NONE: 'No action',
  REFUND: 'Refunded',
  CANCEL_SUBSCRIPTION: 'Refunded + subscription cancelled',
  REPRESENT: 'Representing',
  ACCEPT: 'Accepted / acknowledged',
  SEND_EVIDENCE: 'Evidence sent',
  NO_ACTION: 'Closed — nothing owed',
};
