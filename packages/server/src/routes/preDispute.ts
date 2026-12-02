// ─── PRE-DISPUTE ALERTS (Ethoca / Verifi RDR / VROL) ────────────────────────
// A pre-dispute alert is the network telling you a chargeback is coming. Refund
// in the window and there is no chargeback on your ratio; ignore it and the fee,
// the debit and the monitoring-programme risk all land anyway. Every serious
// competitor is enrolled in these programs; being enrolled without a queue is
// worse than not being enrolled, because the alerts expire silently.
// Mounted at /api/pre-dispute and /api/v1/pre-dispute; the provider webhook is
// raw-mounted in index.ts as /api/webhooks/pre-dispute/:provider.

import crypto from 'node:crypto';
import { Request, Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import { refundCapturedPayment } from '../services/refundOps.js';
import { encryptText, decryptText } from '../services/crypto.js';
import {
  ALERT_PROVIDERS,
  ALERT_TYPES,
  DEFAULT_ALERT_POLICY,
  ACTION_LABELS,
  ALERT_TYPE_LABELS,
  alertDeadline,
  alertEffectiveness,
  autoRefundDecision,
  dedupeAlerts,
  matchPayment,
  normalizeAlert,
  sweepExpired,
  type AlertProvider,
} from '../services/preDispute.js';
// Policy + payment lookup live in the service layer so the scheduler's alert sweep
// matches an alert the same way this screen does (services/preDisputeOps.ts).
import { alertPolicy, candidatePayments, subscriptionForPayment } from '../services/preDisputeOps.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

const shapeAlert = (row: Record<string, any>) => ({
  ...row,
  amount: money(row.amount),
  typeLabel: ALERT_TYPE_LABELS?.[row.alertType as keyof typeof ALERT_TYPE_LABELS] ?? row.alertType,
  actionLabel: ACTION_LABELS?.[row.action as keyof typeof ACTION_LABELS] ?? row.action,
});

// ─── QUEUE ──────────────────────────────────────────────────────────────────

// GET /api/pre-dispute?status=OPEN&provider=&limit=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    if (req.query.provider) where.provider = String(req.query.provider).toUpperCase();
    if (req.query.alertType) where.alertType = String(req.query.alertType).toUpperCase();
    const take = Math.min(300, Number(req.query.limit) || 60);
    const rows = await prisma.preDisputeAlert.findMany({ where, orderBy: { receivedAt: 'desc' }, take });
    res.json({ success: true, data: rows.map((row) => shapeAlert(row as Record<string, any>)) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/pre-dispute/overview — program effectiveness, the number that justifies the fee
router.get('/overview', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = alertPolicy();
    const alerts = await prisma.preDisputeAlert.findMany({ where: { organizationId }, orderBy: { receivedAt: 'desc' }, take: 2000 });
    const chargebacks = await prisma.chargeback.findMany({
      where: { organizationId, filedAt: { gte: alerts.length ? new Date(Math.min(...alerts.map((a) => a.receivedAt.getTime()))) : new Date(0) } },
      select: { amount: true, filedAt: true },
    });
    const open = alerts.filter((a) => ['OPEN', 'ACTIONED'].includes(String(a.status).toUpperCase()));
    res.json({
      success: true,
      data: {
        effectiveness: alertEffectiveness({
          alerts: alerts.map((a) => ({ ...a, amount: money(a.amount) })),
          chargebacks: chargebacks.map((c) => ({ amount: money(c.amount) })),
          policy,
        }),
        labels: { types: ALERT_TYPE_LABELS, actions: ACTION_LABELS },
        types: ALERT_TYPES,
        providers: ALERT_PROVIDERS,
        policy,
        open: open.length,
        openValue: money(open.reduce((sum, a) => sum + money(a.amount), 0)),
        expiringSoon: open.filter((a) => a.respondBy && a.respondBy.getTime() - Date.now() < 24 * 3600000).length,
        overdue: open.filter((a) => a.respondBy && a.respondBy.getTime() < Date.now()).length,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/pre-dispute/ingest — a provider feed pushed by hand or by connector
const ingestSchema = z.object({
  provider: z.enum(ALERT_PROVIDERS as [string, ...string[]]),
  alerts: z.array(z.record(z.string(), z.any())).min(1).max(200),
});

router.post('/ingest', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(ingestSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof ingestSchema>;
    const result = await persistAlerts(organizationId, body.provider, body.alerts);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    handleError(error, res);
  }
});

/** Normalize, dedupe against the provider reference, match, decide, store. */
async function persistAlerts(organizationId: string, provider: string, payloads: Array<Record<string, any>>) {
  const policy = alertPolicy();
  const normalized = payloads.map((payload) => normalizeAlert({ provider, body: payload, receivedAt: new Date() }, policy));
  const { duplicates } = dedupeAlerts(normalized.map((alert) => ({ id: alert.networkRef || '', networkRef: alert.networkRef, provider: alert.provider })));
  const seenInBatch = new Set(duplicates.map((d) => d.of));
  const stored: Record<string, any>[] = [];
  const skipped: { ref: string | null; reason: string }[] = duplicates.map((d) => ({ ref: d.of, reason: 'duplicate of an alert already in this batch' }));

  for (const alert of normalized) {
    if (!alert.networkRef && !alert.providerRef) {
      skipped.push({ ref: null, reason: 'alert carries no network or provider reference' });
      continue;
    }
    if (alert.networkRef && seenInBatch.has(alert.networkRef)) continue; // already reported above
    const key = { provider: alert.provider, networkRef: alert.networkRef ?? '' };
    const dupe = await prisma.preDisputeAlert.findFirst({ where: { provider: key.provider, networkRef: key.networkRef } });
    if (dupe) {
      skipped.push({ ref: key.networkRef, reason: `already recorded as ${dupe.status}` });
      continue;
    }
    const candidates = await candidatePayments(organizationId, alert);
    const match = matchPayment(alert, candidates);
    const payment = match.paymentId ? candidates.find((c) => c.id === match.paymentId) || null : null;
    const decision = autoRefundDecision({ alert, payment, match, policy });
    const created = await prisma.preDisputeAlert.create({
      data: {
        organizationId,
        provider: alert.provider,
        networkRef: alert.networkRef ?? '',
        providerRef: alert.providerRef,
        paymentId: payment?.id ?? null,
        acquirerRef: alert.arn,
        cardToken: alert.cardToken,
        last4: alert.last4,
        amount: alert.amount,
        currency: alert.currency,
        alertType: alert.alertType,
        severity: alert.alertType.startsWith('RDR') ? 'HIGH' : 'STANDARD',
        receivedAt: alert.receivedAt || new Date(),
        respondBy: alert.respondBy || alertDeadline(alert.provider, alert.receivedAt, policy.respondHours ?? DEFAULT_ALERT_POLICY.respondHours),
        autoRefundEligible: decision.refund,
        action: decision.action,
        status: 'OPEN',
        rawPayload: (alert.raw as Prisma.InputJsonValue | undefined) ?? undefined,
      },
    });
    stored.push({ ...shapeAlert(created), decision, match, candidateCount: candidates.length });
  }

  if (stored.length) {
    await createAuditEvent({
      organizationId,
      action: 'PRE_DISPUTE_ALERTS_INGESTED',
      resourceType: 'PRE_DISPUTE_ALERT',
      newValue: { provider, count: stored.length, skipped: skipped.length },
    });
    await emitEvent({ organizationId, event: 'predispute.received', data: { count: stored.length } });
  }
  return { stored, skipped, policy };
}

// GET /api/pre-dispute/expiring?hours=48 — the ones about to be lost
router.get('/expiring', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const hours = Math.max(1, Number(req.query.hours) || 48);
    const until = new Date(Date.now() + hours * 3600000);
    const rows = await prisma.preDisputeAlert.findMany({
      where: { organizationId, status: { in: ['OPEN', 'ACTIONED'] }, respondBy: { not: null, lte: until } },
      orderBy: { respondBy: 'asc' },
      take: 200,
    });
    res.json({ success: true, data: { hours, rows: rows.map((row) => shapeAlert(row as Record<string, any>)) } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/pre-dispute/sweep — expire what nobody answered, honestly
router.post('/sweep', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const open = await prisma.preDisputeAlert.findMany({ where: { organizationId, status: { in: ['OPEN', 'ACTIONED'] } } });
    const { expired, openCount } = sweepExpired(open.map((a) => ({ id: a.id, status: a.status, action: a.action, respondBy: a.respondBy })));
    if (expired.length) {
      await prisma.preDisputeAlert.updateMany({ where: { id: { in: expired } }, data: { status: 'EXPIRED' } });
      await createAuditEvent({
        organizationId,
        actorId: req.user!.employeeId,
        action: 'PRE_DISPUTE_ALERTS_EXPIRED',
        resourceType: 'PRE_DISPUTE_ALERT',
        newValue: { count: expired.length },
      });
    }
    res.json({ success: true, data: { expired: expired.length, remainingOpen: openCount, ids: expired } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SINGLE ALERT ───────────────────────────────────────────────────────────

// GET /api/pre-dispute/:id — the alert with its match and verdict recomputed
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.preDisputeAlert.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Alert not found' });
    const policy = alertPolicy();
    const alert = normalizeAlert({ provider: row.provider, body: (row.rawPayload as Record<string, any> | null) ?? {}, receivedAt: row.receivedAt }, policy);
    const candidates = await candidatePayments(organizationId, alert);
    const match = row.paymentId
      ? { paymentId: row.paymentId, confidence: 'HIGH' as const, score: 100, reason: 'Linked when the alert arrived.', candidates: [] }
      : matchPayment(alert, candidates);
    const payment = match.paymentId ? candidates.find((c) => c.id === match.paymentId) || null : null;
    const subscription = await subscriptionForPayment(payment);
    const decision = autoRefundDecision({ alert, payment, match, policy, subscription });
    res.json({
      success: true,
      data: {
        ...shapeAlert(row),
        match,
        decision,
        subscription,
        deadlineRemainingHours: row.respondBy ? Math.round((row.respondBy.getTime() - Date.now()) / 3600000) : null,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/pre-dispute/:id/link — the merchant says which payment it is
router.post('/:id/link', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(z.object({ paymentId: z.string().min(1) })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.preDisputeAlert.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Alert not found' });
    const payment = await prisma.payment.findFirst({ where: { id: String(req.body.paymentId), order: { organizationId } } });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found for this business' });
    const updated = await prisma.preDisputeAlert.update({ where: { id: row.id }, data: { paymentId: payment.id } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PRE_DISPUTE_ALERT_LINKED',
      resourceType: 'PRE_DISPUTE_ALERT',
      resourceId: row.id,
      previousValue: { paymentId: row.paymentId },
      newValue: { paymentId: payment.id },
    });
    res.json({ success: true, data: shapeAlert(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

const actionSchema = z.object({
  action: z.enum(['NONE', 'REFUND', 'CANCEL_SUBSCRIPTION', 'REPRESENT', 'ACCEPT', 'SEND_EVIDENCE', 'NO_ACTION']),
  note: z.string().max(500).optional(),
});

// POST /api/pre-dispute/:id/action — record what the merchant chose to do
router.post('/:id/action', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(actionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.preDisputeAlert.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Alert not found' });
    const action = String(req.body.action);
    const updated = await prisma.preDisputeAlert.update({
      where: { id: row.id },
      data: { action, status: action === 'NONE' ? row.status : 'ACTIONED', resolvedAt: ['ACCEPT', 'NO_ACTION', 'REPRESENT'].includes(action) ? new Date() : row.resolvedAt },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PRE_DISPUTE_ALERT_ACTIONED',
      resourceType: 'PRE_DISPUTE_ALERT',
      resourceId: row.id,
      previousValue: { action: row.action, status: row.status },
      newValue: { action, note: req.body.note ?? null },
    });
    res.json({ success: true, data: shapeAlert(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/pre-dispute/:id/apply — execute the verdict (refund + optional cancel)
router.post('/:id/apply', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.preDisputeAlert.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Alert not found' });
    if (!row.paymentId) throw new HttpError(422, 'This alert is not linked to a payment; link it before refunding.');
    const policy = alertPolicy();
    const alert = normalizeAlert({ provider: row.provider, body: (row.rawPayload as Record<string, any> | null) ?? {}, receivedAt: row.receivedAt }, policy);
    const candidates = await candidatePayments(organizationId, alert);
    const payment = candidates.find((c) => c.id === row.paymentId) || null;
    const subscription = await subscriptionForPayment(payment);
    const decision = autoRefundDecision({
      alert,
      payment,
      match: { paymentId: payment?.id ?? null, confidence: 'HIGH', score: 100, reason: 'operator link', candidates: [] },
      policy,
      subscription,
    });
    if (!decision.refund) {
      throw new HttpError(422, decision.rationale);
    }
    const refund = await refundCapturedPayment({
      organizationId,
      paymentId: row.paymentId,
      amount: decision.amount,
      reason: `Pre-dispute (${row.provider} ${row.alertType})`,
      actorId: req.user!.employeeId ?? undefined,
      source: 'PRE_DISPUTE_ALERT',
      idempotencyKey: `predispute:${row.id}`,
    });
    if (!refund.ok) return res.status(502).json({ success: false, message: refund.message || 'Refund failed' });

    let cancelled = false;
    if (decision.cancelSubscription && subscription?.id) {
      await prisma.subscription.update({ where: { id: subscription.id }, data: { status: 'CANCELLED', canceledAt: new Date(), cancelAt: new Date(), cancelAtPeriodEnd: false } });
      cancelled = true;
    }
    const updated = await prisma.preDisputeAlert.update({
      where: { id: row.id },
      data: {
        action: cancelled ? 'CANCEL_SUBSCRIPTION' : 'REFUND',
        status: 'ACTIONED',
        refundedPaymentId: refund.refundId,
        resolvedAt: new Date(),
        // An RDR alert is already resolved by the network; recording the refund on
        // top of it would mean the cardholder was paid twice.
        autoRefundEligible: false,
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PRE_DISPUTE_REFUNDED',
      resourceType: 'PRE_DISPUTE_ALERT',
      resourceId: row.id,
      newValue: { refundId: refund.refundId, amount: decision.amount, gatewayRef: refund.gatewayRef, cancelledSubscription: cancelled },
    });
    await emitEvent({ organizationId, event: 'predispute.resolved', data: { id: row.id, amount: decision.amount, refundId: refund.refundId } });
    res.json({
      success: true,
      data: { ...shapeAlert(updated), decision, refundId: refund.refundId, cancelledSubscription: cancelled },
      message: `Refunded ${decision.amount} to avoid a chargeback (${decision.savings.toFixed(2)} in fees and ratio impact).`,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/pre-dispute/webhook-secret — rotate (or clear) this tenant's own
// signing secret. Stored encrypted. Once set, providers enrolled against this
// merchant must sign with it and hit the webhook with ?tenant=<orgId>; a leaked
// secret is then scoped to one business instead of the whole platform.
router.post('/webhook-secret', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ secret: z.string().min(16).max(200).nullable() })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const value = (req.body as { secret?: string | null }).secret ?? null;
    const application = await prisma.merchantApplication.findFirst({ where: { organizationId }, orderBy: { decidedAt: 'desc' } });
    if (!application) return res.status(404).json({ success: false, message: 'No merchant application to attach a secret to. Complete onboarding first.' });
    await prisma.merchantApplication.update({
      where: { id: application.id },
      data: { preDisputeSecretEncrypted: value ? encryptText(value) : null },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: value ? 'PREDISPUTE_SECRET_ROTATED' : 'PREDISPUTE_SECRET_CLEARED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: application.id,
    });
    res.json({
      success: true,
      message: value
        ? `Per-tenant secret stored. Enroll the provider to sign with it and post to ${process.env.APP_BASE_URL || ''}/api/webhooks/pre-dispute/<provider>?tenant=${organizationId}.`
        : 'Per-tenant secret cleared; the global PREDISPUTE_WEBHOOK_SECRET applies again.',
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── PROVIDER WEBHOOK (raw body; mounted in index.ts) ───────────────────────

/**
 * Inbound provider webhook.
 *
 * The signature is verified over the exact bytes; without a configured secret the
 * endpoint refuses rather than trusting an unsigned body, because an attacker who
 * can post alerts can also force refunds through the auto-refund path.
 *
 * Tenant resolution order: `?tenant=`, then the payload's merchant id looked up
 * against issued application MID, then the MID recorded on a stored charge.
 */
export async function preDisputeWebhookHandler(req: Request, res: Response): Promise<void> {
  try {
    const provider = String(req.params.provider || '').toUpperCase();
    if (!ALERT_PROVIDERS.includes(provider as AlertProvider)) {
      res.status(400).json({ success: false, message: `Unknown pre-dispute provider. Use one of ${ALERT_PROVIDERS.join(', ')}.` });
      return;
    }
    const raw: Buffer = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    const provided = String(req.headers['x-alert-signature'] || req.headers['x-webhook-signature'] || '');
    // Per-tenant secret wins when the provider pinned the tenant in the URL, so a
    // leaked secret is scoped to one merchant. Otherwise fall back to the global
    // env secret. Fail closed when neither is configured.
    const tenantParam = String(req.query.tenant || '');
    let secret = process.env.PREDISPUTE_WEBHOOK_SECRET || '';
    if (tenantParam) {
      const scoped = await prisma.merchantApplication.findFirst({
        where: { organizationId: tenantParam, preDisputeSecretEncrypted: { not: null } },
        orderBy: { decidedAt: 'desc' },
        select: { preDisputeSecretEncrypted: true },
      });
      if (scoped?.preDisputeSecretEncrypted) secret = decryptText(scoped.preDisputeSecretEncrypted);
    }
    if (!secret) {
      res.status(503).json({ success: false, message: 'Pre-dispute webhooks are not configured: set PREDISPUTE_WEBHOOK_SECRET or a per-tenant secret.' });
      return;
    }
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const signature = provided.replace(/^sha256=/i, '').trim();
    if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      res.status(401).json({ success: false, message: 'Invalid webhook signature' });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      res.status(400).json({ success: false, message: 'Webhook body is not valid JSON' });
      return;
    }
    const probes = Array.isArray(payload) ? payload : [payload];
    const normalized = probes.map((body) => normalizeAlert({ provider, body, receivedAt: new Date() }));
    const organizationId = await resolveAlertTenant(String(req.query.tenant || ''), normalized);
    if (!organizationId) {
      res.status(422).json({ success: false, message: 'Cannot attribute this alert to a business: add ?tenant=<id> at the provider or issue the MID on an application.' });
      return;
    }
    const bodies = (Array.isArray(payload) ? payload : [payload]) as Array<Record<string, any>>;
    const { stored, skipped } = await persistAlerts(organizationId, provider, bodies);
    // Providers retry on anything but 2xx; the queue is idempotent on networkRef.
    res.json({ success: true, data: { received: bodies.length, stored: stored.length, skipped: skipped.length } });
  } catch (error) {
    handleError(error, res);
  }
}

async function resolveAlertTenant(explicit: string, alerts: Array<{ merchantId: string | null }>): Promise<string | null> {
  if (explicit) {
    const org = await prisma.organization.findUnique({ where: { id: explicit }, select: { id: true } });
    if (org) return org.id;
  }
  const merchantId = alerts.find((a) => a.merchantId)?.merchantId;
  if (!merchantId) return null;
  const application = await prisma.merchantApplication.findFirst({ where: { mid: merchantId }, select: { organizationId: true } });
  if (application) return application.organizationId;
  const detail = await prisma.cardChargeDetail.findFirst({ where: { mid: merchantId }, select: { organizationId: true } });
  return detail?.organizationId ?? null;
}

export default router;
