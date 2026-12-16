// ─── Stripe webhook handler ───────────────────────────────────────────────
// Receives asynchronous payment lifecycle events from Stripe (payment success /
// failure, disputes). MUST be mounted with a RAW body parser (before the global
// express.json) so the HMAC signature can be verified against the exact bytes.
//
// Events are idempotent-ish: we look the local Payment up by its processor
// reference (the PaymentIntent id) and reconcile its status, then emit internal
// events so the rest of the system (orders, notifications) reacts.

import { Request, Response } from 'express';
import { prisma } from '../db/client.js';
import { verifyStripeWebhook, verifyAdyenWebhook } from '../services/paymentProvider.js';
import { reconcilePlatformStripeEvent } from '../services/addonBilling.js';
import { reconcilePlatformSubscription } from '../services/platformSubscription.js';
import { emitEvent } from '../services/eventBus.js';
import { createAuditEvent } from '../utils/audit.js';

const SUCCESS_STATUSES = ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED'];

export async function stripeWebhookHandler(req: Request, res: Response): Promise<void> {
  let event: any;
  try {
    event = verifyStripeWebhook((req as any).body, req.headers['stripe-signature'] as string | undefined);
  } catch {
    event = null;
  }

  if (!event) {
    // Always 400 on a bad signature so Stripe retries and alerts the operator.
    res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    return;
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded':
      case 'payment_intent.processing': {
        const pi = event.data?.object;
        const payment = await prisma.payment.findFirst({ where: { reference: pi?.id }, include: { order: true } });
        if (payment && payment.status !== 'COMPLETED') {
          await prisma.payment.update({ where: { id: payment.id }, data: { status: 'COMPLETED' } });
          await reconcileOrder(payment.orderId);
          if (payment.order?.organizationId) {
            await emitEvent({ organizationId: payment.order.organizationId, event: 'payment.completed', data: { id: payment.id, orderId: payment.orderId, reference: pi?.id } });
          }
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        const pi = event.data?.object;
        const payment = await prisma.payment.findFirst({ where: { reference: pi?.id } });
        if (payment) {
          await prisma.payment.update({
            where: { id: payment.id },
            data: { status: 'DECLINED', metadata: { declineCode: pi?.last_payment_error?.decline_code, message: pi?.last_payment_error?.message } },
          });
        }
        break;
      }

      case 'charge.dispute.created': {
        const dispute = event.data?.object;
        const piId = dispute?.payment_intent;
        const payment = piId
          ? await prisma.payment.findFirst({ where: { reference: piId }, include: { order: true } })
          : null;
        const orgId = payment?.order?.organizationId;
        if (payment && orgId) {
          await prisma.chargeback.create({
            data: {
              organizationId: orgId,
              paymentId: payment.id,
              amount: Number((dispute.amount ?? 0) / 100) || Number(payment.amount),
              reason: dispute.reason || 'DISPUTE',
              status: 'OPEN',
            },
          });
          await prisma.payment.update({ where: { id: payment.id }, data: { status: 'DISPUTED' } });
          await emitEvent({ organizationId: orgId, event: 'chargeback.created', data: { paymentId: payment.id, reference: piId } });
          await createAuditEvent({ organizationId: orgId, action: 'CHARGEBACK_CREATED', resourceType: 'PAYMENT', resourceId: payment.id, newValue: { source: 'stripe-webhook', reference: dispute.id } });
        }
        break;
      }

      default:
        // Unhandled event type — acknowledge so Stripe stops retrying.
        break;
    }

    res.json({ received: true });
  } catch (err) {
    // 500 makes Stripe retry the delivery later.
    console.error('[stripe-webhook] handler error:', err);
    res.status(500).json({ success: false, message: 'Webhook handler error' });
  }
}

// ─── Platform-collection Stripe webhook (paid add-ons) ───────────────────────
// A different money flow from the merchant→customer charges above: here the
// PLATFORM collects from a merchant for an add-on. It arrives on its own raw
// endpoint and is verified with a dedicated secret (STRIPE_PLATFORM_WEBHOOK_SECRET,
// falling back to STRIPE_WEBHOOK_SECRET). It fails closed with no secret set —
// without one, no entitlement may move from this channel.
export async function stripePlatformWebhookHandler(req: Request, res: Response): Promise<void> {
  const secret = process.env.STRIPE_PLATFORM_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    res.status(503).json({ success: false, message: 'Platform add-on webhooks are not configured: set STRIPE_PLATFORM_WEBHOOK_SECRET.' });
    return;
  }
  let event: any;
  try {
    event = verifyStripeWebhook((req as any).body, req.headers['stripe-signature'] as string | undefined, 300, secret);
  } catch {
    event = null;
  }
  if (!event) {
    res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    return;
  }
  try {
    // Platform SaaS-tier subscriptions take priority; anything that is not one of
    // ours (metadata.purpose !== 'platform_subscription') falls through to the
    // paid add-on reconciliation.
    const subOutcome = await reconcilePlatformSubscription(event);
    const outcome = subOutcome ?? (await reconcilePlatformStripeEvent(event));
    res.json({ received: true, ...outcome });
  } catch (err) {
    console.error('[stripe-platform-webhook] handler error:', err);
    res.status(500).json({ success: false, message: 'Webhook handler error' });
  }
}

// Mark the order PAID once captured funds cover its total.
async function reconcileOrder(orderId: string): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  if (!order) return;
  const paid = order.payments.filter((p) => SUCCESS_STATUSES.includes(p.status)).reduce((s, p) => s + Number(p.amount), 0);
  if (paid >= Number(order.totalAmount) && order.status !== 'PAID') {
    await prisma.order.update({ where: { id: orderId }, data: { status: 'PAID' } });
  }
}

// ─── Adyen webhook handler ────────────────────────────────────────────────
// Adyen is a real acquirer on this platform, so it needs the same asynchronous
// lifecycle channel Stripe has: an authorisation that settles later, a refund,
// or a chargeback all arrive as notifications we must reconcile against the
// stored payment. The signature lives inside the payload (additionalData), not a
// header, and covers the parsed field values — so verification is over the
// decoded object, and it fails closed without ADYEN_WEBHOOK_SECRET configured.

/** Adyen sends "Accept" to stop retries; anything else makes it redeliver. */
function adyenAck(res: Response, received = true): void {
  res.status(200).json(received ? '[accepted]' : '[not accepted]');
}

export async function adyenWebhookHandler(req: Request, res: Response): Promise<void> {
  let payload: any;
  try {
    const raw: Buffer = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    payload = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    res.status(400).json({ success: false, message: 'Webhook body is not valid JSON' });
    return;
  }

  if (!process.env.ADYEN_WEBHOOK_SECRET) {
    // Fail closed rather than trust an unsigned notification: without a secret
    // configured no money state may move from this channel.
    res.status(503).json({ success: false, message: 'Adyen webhooks are not configured: set ADYEN_WEBHOOK_SECRET.' });
    return;
  }
  if (!verifyAdyenWebhook(payload)) {
    res.status(401).json({ success: false, message: 'Invalid Adyen webhook signature' });
    return;
  }

  try {
    const items: any[] = Array.isArray(payload?.notificationItems)
      ? payload.notificationItems.map((n: any) => n?.notificationItem ?? n)
      : [payload];
    let handled = 0;
    for (const item of items) {
      const eventCode = String(item?.eventCode || '').toUpperCase();
      const success = String(item?.success).toLowerCase() === 'true';
      const pspReference = String(item?.pspReference || '');
      const merchantReference = String(item?.merchantReference || '');
      const payment = pspReference
        ? await prisma.payment.findFirst({ where: { reference: pspReference }, include: { order: true } })
        : merchantReference
          ? await prisma.payment.findFirst({ where: { order: { orderNumber: merchantReference } }, include: { order: true } })
          : null;
      const orgId = payment?.order?.organizationId;

      if (['AUTHORISATION', 'CAPTURE', 'REFUND', 'CANCELLATION', 'EXPIRE', 'RECURRING_CONTRACT'].includes(eventCode) && payment) {
        if (eventCode === 'AUTHORISATION' && payment.status !== 'COMPLETED') {
          await prisma.payment.update({
            where: { id: payment.id },
            data: success
              ? { status: 'COMPLETED' }
              : { status: 'DECLINED', metadata: { declineCode: String(item?.reason ?? 'adyen_auth_failed') } },
          });
          await reconcileOrder(payment.orderId);
          if (orgId) await emitEvent({ organizationId: orgId, event: success ? 'payment.completed' : 'payment.failed', data: { id: payment.id, reference: pspReference } });
          handled += 1;
        } else if (eventCode === 'REFUND' || eventCode === 'CANCELLATION') {
          if (payment.status !== 'REFUNDED') {
            await prisma.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } });
            if (orgId) await emitEvent({ organizationId: orgId, event: 'payment.refunded', data: { id: payment.id, reference: item?.originalReference || pspReference } });
            handled += 1;
          }
        }
      }

      if (eventCode === 'CHARGEBACK' && payment && orgId) {
        const amount = Number(item?.amount?.value ?? 0);
        await prisma.chargeback.create({
          data: {
            organizationId: orgId,
            paymentId: payment.id,
            amount: amount > 0 ? amount / 100 : Number(payment.amount),
            reason: String(item?.reason || 'CHARGEBACK').slice(0, 60),
            status: 'OPEN',
          },
        });
        await prisma.payment.update({ where: { id: payment.id }, data: { status: 'DISPUTED' } });
        await emitEvent({ organizationId: orgId, event: 'chargeback.created', data: { paymentId: payment.id, reference: pspReference } });
        await createAuditEvent({ organizationId: orgId, action: 'CHARGEBACK_CREATED', resourceType: 'PAYMENT', resourceId: payment.id, newValue: { source: 'adyen-webhook', reference: pspReference } });
        handled += 1;
      }
    }
    adyenAck(res);
    if (handled) void 0; // handled count kept for future metrics; no response impact
  } catch (err) {
    // 500 makes Adyen redeliver the notification later.
    console.error('[adyen-webhook] handler error:', err);
    res.status(500).json({ success: false, message: 'Webhook handler error' });
  }
}
