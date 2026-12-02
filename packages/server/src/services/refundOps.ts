// ─── REFUND EXECUTION (shared by routes and scheduled jobs) ─────────────────
// `routes/payments.ts` owns the interactive refund flow, but a pre-dispute alert
// that must be refunded inside a 24-hour window, or a job that closes an
// Expired-authorization case, has no HTTP request to borrow. This is the same
// sequence extracted: move the money at the gateway first, then record the
// refund, flip the payment/order status and post the ledger entry in one
// transaction, so the books can never show a refund without its entry (§34).
import { prisma } from '../db/client.js';
import { refundCharge } from './paymentProvider.js';
import { isGatewayMethod } from '../data/paymentMethods.js';
import { emitEvent } from './eventBus.js';
import { createAuditEvent } from '../utils/audit.js';

export interface InternalRefundInput {
  organizationId: string;
  paymentId: string;
  amount: number;
  reason?: string | null;
  /** ORIGINAL pays back the way the customer paid; CASH/STORE_CREDIT stay local. */
  method?: 'ORIGINAL' | 'CASH' | 'STORE_CREDIT';
  actorId?: string | null;
  /** Which subsystem asked, so the audit trail explains itself later. */
  source?: string;
  idempotencyKey?: string;
}

export interface InternalRefundResult {
  ok: boolean;
  refundId?: string;
  gatewayRef?: string;
  paymentStatus?: string;
  message?: string;
}

export async function refundCapturedPayment(input: InternalRefundInput): Promise<InternalRefundResult> {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: 'Refund amount must be greater than zero.' };

  const payment = await prisma.payment.findFirst({
    where: { id: input.paymentId, order: { organizationId: input.organizationId } },
    include: { order: true, refunds: true },
  });
  if (!payment) return { ok: false, message: 'Payment not found for this organization.' };

  const totalRefunded = payment.refunds.reduce((sum, row) => sum + Number(row.amount), 0);
  const payable = Math.round((Number(payment.amount) - totalRefunded) * 100) / 100;
  if (payable <= 0) return { ok: false, message: 'Payment is already fully refunded.' };
  const refundAmount = Math.round(Math.min(amount, payable) * 100) / 100;

  // Gateway first: a recorded refund whose money never moved is a liability the
  // merchant believes they have settled.
  let gatewayRef: string | undefined;
  if (isGatewayMethod(payment.method) && payment.reference) {
    const gateway = await refundCharge({
      reference: payment.reference,
      amount: refundAmount,
      currency: payment.currency || 'USD',
      reason: input.reason ?? undefined,
      // Reverse at the gateway that took the money: an Adyen pspReference is not a
      // Stripe payment intent, and the wrong connector turns a clean refund into a
      // recorded credit the acquirer never honoured.
      connector: payment.provider,
      idempotencyKey: input.idempotencyKey || `${input.paymentId}:${totalRefunded}:${refundAmount}`,
    });
    if (gateway.status === 'FAILED') return { ok: false, message: gateway.message || 'Gateway refund failed' };
    gatewayRef = gateway.reference;
  }

  const refund = await prisma.$transaction(async (tx) => {
    const created = await tx.refund.create({
      data: {
        organizationId: input.organizationId,
        orderId: payment.orderId,
        paymentId: payment.id,
        customerId: payment.order.customerId,
        amount: refundAmount,
        reason: input.reason || (input.source ? `Refunded by ${input.source}` : null),
        method: input.method || 'ORIGINAL',
        status: 'PROCESSED',
        processedAt: new Date(),
        processedBy: input.actorId ?? null,
      },
    });
    const newTotal = totalRefunded + refundAmount;
    const paymentStatus = newTotal >= Number(payment.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    await tx.payment.update({ where: { id: payment.id }, data: { status: paymentStatus } });
    const orderPayments = await tx.payment.findMany({ where: { orderId: payment.orderId } });
    const allRefunded = orderPayments.every((row) => ['REFUNDED', 'VOIDED', 'FAILED', 'DECLINED'].includes(row.status));
    await tx.order.update({
      where: { id: payment.orderId },
      data: { status: allRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
    });
    await tx.accountingEntry.create({
      data: {
        organizationId: input.organizationId,
        type: 'REFUND',
        referenceType: 'REFUND',
        referenceId: created.id,
        amount: -refundAmount,
        description: `Refund: ${input.reason || input.source || 'No reason'}`,
        status: 'POSTED',
      },
    });
    return { created, paymentStatus };
  }, { timeout: 15000, maxWait: 5000 });

  await emitEvent({
    organizationId: input.organizationId,
    event: 'refund.created',
    data: { id: refund.created.id, orderId: payment.orderId, amount: refundAmount, source: input.source || null },
  });
  await createAuditEvent({
    organizationId: input.organizationId,
    actorId: input.actorId ?? undefined,
    action: 'REFUND_CREATED',
    resourceType: 'PAYMENT',
    resourceId: payment.id,
    newValue: { refundId: refund.created.id, amount: refundAmount, reason: input.reason, source: input.source || 'system', gatewayRef },
  });

  return { ok: true, refundId: refund.created.id, gatewayRef, paymentStatus: refund.paymentStatus };
}
