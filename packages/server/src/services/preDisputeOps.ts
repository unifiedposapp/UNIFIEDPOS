// ─── PRE-DISPUTE ORCHESTRATION (shared by routes and scheduled jobs) ────────
// `services/preDispute.ts` is pure: it turns a provider payload into a verdict and
// never touches the database. This module is the thin DB leg both the HTTP routes
// and the alert-sweep job need — environment policy, payment candidate lookup, the
// subscription behind a renewal and the expiry sweep — so a job runs exactly the
// same matching an operator's screen does rather than a second copy of it.
//
// Auto-refunding on a schedule moves real money with nobody looking, so it is
// strictly opt-in: `PREDISPUTE_AUTO_REFUND_ENABLED=true` and a HIGH/EXACT match is
// required. Everything else is queued for review, which is the honest default.
import { prisma } from '../db/client.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from './eventBus.js';
import { refundCapturedPayment } from './refundOps.js';
import {
  ALERT_PROVIDERS,
  DEFAULT_ALERT_POLICY,
  autoRefundDecision,
  matchPayment,
  normalizeAlert,
  sweepExpired,
  type AlertPaymentLike,
  type MatchResult,
  type NormalizedAlert,
} from './preDispute.js';

type AlertPolicyInput = Partial<typeof DEFAULT_ALERT_POLICY>;

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/**
 * Alert-handling policy. Env-driven because the auto-refund threshold is a
 * financial-risk decision made once by the owner, not per alert by a cashier.
 */
export function alertPolicy(): AlertPolicyInput {
  const respondHours: Record<string, number> = {};
  for (const provider of ALERT_PROVIDERS) {
    const raw = process.env[`PREDISPUTE_RESPOND_HOURS_${provider}`];
    const value = raw == null || raw === '' ? NaN : Number(raw);
    if (Number.isFinite(value) && value > 0) respondHours[provider] = value;
  }
  return {
    autoRefundThreshold: envNum('PREDISPUTE_AUTO_REFUND_THRESHOLD', DEFAULT_ALERT_POLICY.autoRefundThreshold),
    hardCap: envNum('PREDISPUTE_HARD_CAP', DEFAULT_ALERT_POLICY.hardCap),
    refundOnRdr: (process.env.PREDISPUTE_REFUND_ON_RDR || '').toLowerCase() === 'true',
    cancelOnSubscription: (process.env.PREDISPUTE_CANCEL_ON_SUBSCRIPTION ?? 'true').toLowerCase() !== 'false',
    chargebackFee: envNum('PREDISPUTE_CHARGEBACK_FEE', DEFAULT_ALERT_POLICY.chargebackFee),
    alertFee: envNum('PREDISPUTE_ALERT_FEE', DEFAULT_ALERT_POLICY.alertFee),
    ...(Object.keys(respondHours).length ? { respondHours: { ...DEFAULT_ALERT_POLICY.respondHours, ...respondHours } } : {}),
  };
}

/** Schedule-time gate: refunding without a human is opt-in, never a surprise. */
export function autoRefundEnabled(): boolean {
  return (process.env.PREDISPUTE_AUTO_REFUND_ENABLED || '').toLowerCase() === 'true';
}

/**
 * Payments a given alert could refer to, in the shape matchPayment expects.
 * The ARN lives on CardChargeDetail, so it is joined in manually — the new
 * tables deliberately carry no Prisma relations.
 */
export async function candidatePayments(organizationId: string, alert: { amount: number; receivedAt: Date | null; windowDays?: number }): Promise<AlertPaymentLike[]> {
  const since = alert.receivedAt ? new Date(alert.receivedAt.getTime() - (alert.windowDays || 45) * 86400000) : new Date(Date.now() - 45 * 86400000);
  const payments = await prisma.payment.findMany({
    where: { order: { organizationId }, createdAt: { gte: since }, status: { in: ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CHARGEBACK', 'DISPUTED'] } },
    include: { order: { select: { customerId: true, orderNumber: true } }, refunds: { select: { amount: true } } },
    take: 400,
  });
  if (!payments.length) return [];
  const details = await prisma.cardChargeDetail.findMany({ where: { paymentId: { in: payments.map((p) => p.id) } } });
  const byPayment = new Map(details.map((d) => [d.paymentId, d]));
  return payments.map((payment) => {
    const detail = byPayment.get(payment.id);
    const refunded = payment.refunds.reduce((sum, row) => sum + money(row.amount), 0);
    return {
      id: payment.id,
      amount: money(payment.amount),
      currency: payment.currency,
      providerRef: payment.reference,
      acquirerRef: detail?.acquirerRef ?? null,
      reference: payment.reference,
      cardLast4: detail?.cardLast4 ?? null,
      cardBrand: detail?.cardBrand ?? null,
      customerId: payment.order?.customerId ?? null,
      orderId: payment.orderId,
      status: payment.status,
      createdAt: payment.createdAt,
      refundedAmount: refunded,
    } as AlertPaymentLike;
  });
}

/** The subscription behind a payment, when the sale was a renewal. */
export async function subscriptionForPayment(payment: AlertPaymentLike | null) {
  if (!payment?.customerId) return null;
  const subscription = await prisma.subscription.findFirst({
    where: { customerId: payment.customerId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
    orderBy: { createdAt: 'desc' },
  });
  return subscription ? { id: subscription.id, status: subscription.status } : null;
}

/** Re-derive the normalized alert stored against a row (raw payload is canonical). */
export function alertFromRow(row: { provider: string; rawPayload?: unknown; receivedAt?: Date | null }, policy: AlertPolicyInput = alertPolicy()): NormalizedAlert {
  return normalizeAlert({ provider: row.provider, body: (row.rawPayload as Record<string, any> | null) ?? {}, receivedAt: row.receivedAt ?? null }, policy);
}

/** Link an alert to its payment, preferring the link an operator already made. */
export async function linkAlert(alert: { organizationId: string; paymentId?: string | null }, normalized: NormalizedAlert) {
  const candidates = await candidatePayments(alert.organizationId, normalized);
  const match: MatchResult = matchPayment(normalized, candidates);
  // An operator link outranks the scorer: they are looking at the acquirer case.
  if (alert.paymentId) {
    const payment = candidates.find((c) => c.id === alert.paymentId) || null;
    return { match: { ...match, paymentId: alert.paymentId, confidence: 'HIGH' as const, reason: 'operator link' }, payment };
  }
  return { match, payment: match.paymentId ? candidates.find((c) => c.id === match.paymentId) || null : null };
}

export interface SweepOutcome {
  recordsProcessed: number;
  expired: number;
  refunded: number;
  saved: number;
  review: number;
  orgs: number;
  message?: string;
}

/**
 * One scheduler tick over every tenant's alert queue.
 *
 * Two things happen: alerts nobody answered are marked EXPIRED (the queue must
 * reflect reality, and an expired alert is a chargeback the merchant should expect)
 * and, only when auto-refunding is switched on, alerts the policy says are safe to
 * refund are refunded and the savings recorded.
 */
export async function runAlertSweep(opts: { now?: Date; autoRefund?: boolean; limit?: number } = {}): Promise<SweepOutcome> {
  const now = opts.now || new Date();
  const policy = alertPolicy();
  const mayRefund = opts.autoRefund ?? autoRefundEnabled();
  const take = Math.max(1, Math.min(500, opts.limit ?? 200));
  const outcome: SweepOutcome = { recordsProcessed: 0, expired: 0, refunded: 0, saved: 0, review: 0, orgs: 0 };

  const open = await prisma.preDisputeAlert.findMany({
    where: { status: { in: ['OPEN', 'ACTIONED'] } },
    orderBy: { respondBy: 'asc' },
    take,
  });
  const orgs = [...new Set(open.map((row) => row.organizationId))];
  outcome.orgs = orgs.length;

  // ─── Expiry: per org, because the audit event is per org ───────────────────
  const byOrg = new Map<string, string[]>();
  for (const orgId of orgs) {
    const rows = open.filter((row) => row.organizationId === orgId);
    const { expired } = sweepExpired(rows.map((row) => ({ id: row.id, status: row.status, action: row.action, respondBy: row.respondBy })), now);
    if (!expired.length) continue;
    await prisma.preDisputeAlert.updateMany({ where: { id: { in: expired } }, data: { status: 'EXPIRED' } });
    await createAuditEvent({
      organizationId: orgId,
      action: 'PRE_DISPUTE_ALERTS_EXPIRED',
      resourceType: 'PRE_DISPUTE_ALERT',
      newValue: { count: expired.length, ids: expired, by: 'system:predispute.alert-sweep' },
    });
    await emitEvent({ organizationId: orgId, event: 'predispute.expired', data: { count: expired.length, ids: expired } });
    byOrg.set(orgId, expired);
    outcome.expired += expired.length;
  }

  if (!mayRefund) {
    return { ...outcome, recordsProcessed: outcome.expired, message: outcome.expired ? `${outcome.expired} alert(s) expired; auto-refund disabled.` : undefined };
  }

  // ─── Auto-refund: only EXACT/HIGH matches, only what policy allows ─────────
  const stillOpen = await prisma.preDisputeAlert.findMany({
    where: { status: 'OPEN', autoRefundEligible: true, paymentId: { not: null } },
    orderBy: { respondBy: 'asc' },
    take: 50,
  });
  for (const row of stillOpen) {
    const normalized = alertFromRow(row, policy);
    const { match, payment } = await linkAlert(row, normalized);
    if (!payment || !['EXACT', 'HIGH'].includes(match.confidence)) {
      outcome.review += 1;
      continue;
    }
    const subscription = await subscriptionForPayment(payment);
    const decision = autoRefundDecision({ alert: normalized, payment, match, policy, subscription, now });
    if (!decision.refund) {
      // ACCEPT/SEND_EVIDENCE/REPRESENT are all operator calls, not job calls.
      if (decision.requiresReview) outcome.review += 1;
      continue;
    }
    const refund = await refundCapturedPayment({
      organizationId: row.organizationId,
      paymentId: payment.id,
      amount: decision.amount,
      reason: `Pre-dispute auto-refund (${row.provider} ${row.alertType})`,
      source: 'PRE_DISPUTE_ALERT',
      idempotencyKey: `predispute:${row.id}`,
    });
    if (!refund.ok) {
      await emitEvent({ organizationId: row.organizationId, event: 'predispute.needs_review', data: { id: row.id, reason: refund.message || 'Refund failed' } });
      outcome.review += 1;
      continue;
    }
    let cancelled = false;
    if (decision.cancelSubscription && subscription?.id) {
      await prisma.subscription.update({ where: { id: subscription.id }, data: { status: 'CANCELLED', canceledAt: now, cancelAt: now, cancelAtPeriodEnd: false } });
      cancelled = true;
    }
    await prisma.preDisputeAlert.update({
      where: { id: row.id },
      data: {
        action: cancelled ? 'CANCEL_SUBSCRIPTION' : 'REFUND',
        status: 'ACTIONED',
        refundedPaymentId: refund.refundId ?? null,
        resolvedAt: now,
        autoRefundEligible: false,
      },
    });
    await createAuditEvent({
      organizationId: row.organizationId,
      action: 'PRE_DISPUTE_REFUNDED',
      resourceType: 'PRE_DISPUTE_ALERT',
      resourceId: row.id,
      newValue: { refundId: refund.refundId, amount: decision.amount, gatewayRef: refund.gatewayRef, cancelledSubscription: cancelled, by: 'system:predispute.alert-sweep' },
    });
    await emitEvent({ organizationId: row.organizationId, event: 'predispute.resolved', data: { id: row.id, amount: decision.amount, refundId: refund.refundId, auto: true } });
    outcome.refunded += 1;
    outcome.saved = money(outcome.saved + decision.savings);
  }

  return {
    ...outcome,
    recordsProcessed: outcome.expired + outcome.refunded,
    message: `${outcome.expired} expired, ${outcome.refunded} auto-refunded${outcome.review ? `, ${outcome.review} need review` : ''}.`,
  };
}
