import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware } from '../middleware/auth.js';
import { requirePaymentPermission } from '../middleware/paymentPermission.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { requireUnlockedRegister, requireOrderRegisterAccess } from '../middleware/registerAccess.js';
import { requireRefundPermission } from '../middleware/refundPermission.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import { isValidCurrency, normalizeCurrency } from '../data/currencies.js';
import {
  normalizePaymentMethod,
  isGatewayMethod,
  PAYMENT_METHOD_CATALOG,
  PAYMENT_METHOD_CATEGORIES,
  PAYMENT_METHOD_STATS,
  methodsByCategory,
  paymentMethodsForCountry,
} from '../data/paymentMethods.js';
import { createCharge, refundCharge, activeProvider, isStripeConfigured, resolveConnector, scaRequiredForMandate, type CardEvidence } from '../services/paymentProvider.js';
import { recordCardCharge } from '../services/cardLedger.js';
import { authorizeCharge, type ChargeOrigin, type MandateLike, type StoredMethodLike } from '../services/cardVault.js';
import { evaluateFraud } from '../services/fraud.js';
import { recordPaymentAttempt, fraudVelocitySignals, clientIp } from '../services/ipTelemetry.js';

const router = Router();

// Routing is driven by the global payment-methods catalog (data/paymentMethods.ts):
// `gateway` methods go through the PSP, everything else (cash, store value,
// offline, deferred) stays on the internal ledger. See isGatewayMethod().
const SUCCESS_STATUSES = ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED'];

const processPaymentSchema = z.object({
  orderId: z.string().uuid(),
  // Validated against the global payment-methods catalog; aliases (CONTACTLESS,
  // BTC…) are accepted and folded to their canonical id in the handler.
  method: z.string().refine((m) => normalizePaymentMethod(m) !== null, {
    message: 'Unknown payment method — see GET /api/payments/methods for the full catalog',
  }),
  amount: z.number().positive(),
  idempotencyKey: z.string().optional(),
  provider: z.string().optional(),
  reference: z.string().optional(),
  // Tokenized payment method id (pm_...) from Stripe Elements — card data never
  // reaches this server. Omit to get a clientSecret for client-side confirmation.
  paymentMethodId: z.string().optional(),
  // false = authorize only (capture later); default captures immediately.
  capture: z.boolean().optional(),
  // ─── Card-on-file / mandate plumbing ────────────────────────────────────
  /** Charge a token already in the vault instead of a freshly collected one. */
  storedMethodId: z.string().optional(),
  /**
   * Who is initiating the charge. CIT is the normal checkout; MOTO is a stored
   * card used while the customer is on the phone (on-premise MIT); MIT is a
   * merchant-initiated charge and is refused without a live mandate.
   */
  initiation: z.enum(['CIT', 'MIT', 'MOTO']).optional(),
  chargeOrigin: z.enum(['RECURRING_SUBSCRIPTION', 'UNSCHEDULED_CONSENT', 'DELAYED_CHARGE', 'NO_SHOW']).optional(),
  /** Remember this card for later charges (raises the PSP-side mandate). */
  saveCardForLater: z.boolean().optional(),
  /**
   * Reader that took the card, when the sale was rung up at a terminal. It belongs
   * on the slip: a cardholder scanning a statement line looks for the terminal as
   * much as the merchant name.
   */
  terminalId: z.string().max(60).optional(),
  /** Override the entry mode when the connector reported none (keyed/MOTO sales). */
  entryMode: z.enum(['CONTACTLESS', 'CHIP', 'SWIPE', 'MANUAL', 'CARD_ON_FILE', 'FEDERATED_TOKEN']).optional(),
  /** Consent wording recorded alongside the PSP mandate. Nothing is invented here. */
  mandate: z.object({
    type: z.enum(['RECURRING', 'UNSPECIFIED', 'UNACCOUNTPROMISSORY']).optional(),
    interval: z.enum(['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR', 'ADHOC']).optional(),
    amountCap: z.number().min(0).max(1e9).nullable().optional(),
    consentText: z.string().min(10).max(2000).optional(),
    consentChannel: z.enum(['WEB', 'IN_STORE', 'PHONE', 'API']).optional(),
  }).nullable().optional(),
  /**
   * Level 2/3 commercial-card detail collected at the register. The provider
   * validates it before sending; an incomplete submission is dropped rather than
   * billed at the consumer rate, so the POS may post it optimistically.
   */
  levelData: z.object({
    level: z.number().int().min(1).max(3).optional(),
    invoiceNumber: z.string().max(40).nullable().optional(),
    purchaseOrderNumber: z.string().max(40).nullable().optional(),
    taxId: z.string().max(40).nullable().optional(),
    taxIdType: z.string().max(6).nullable().optional(),
    customerCode: z.string().max(40).nullable().optional(),
    taxAmount: z.number().min(0).nullable().optional(),
    freightAmount: z.number().min(0).nullable().optional(),
    dutyAmount: z.number().min(0).nullable().optional(),
    discountAmount: z.number().min(0).nullable().optional(),
    shipToPostal: z.string().max(10).nullable().optional(),
    shipToCountry: z.string().max(2).nullable().optional(),
    merchantCountry: z.string().max(2).nullable().optional(),
    summaryCommodityCode: z.string().max(8).nullable().optional(),
    items: z.array(z.object({
      name: z.string().max(120).nullable().optional(),
      sku: z.string().max(60).nullable().optional(),
      quantity: z.number().min(0).nullable().optional(),
      unitPrice: z.number().min(0).nullable().optional(),
      lineTotal: z.number().min(0).nullable().optional(),
      discountAmount: z.number().min(0).nullable().optional(),
      taxAmount: z.number().min(0).nullable().optional(),
      commodityCode: z.string().max(8).nullable().optional(),
      unitOfMeasure: z.string().max(8).nullable().optional(),
      productCode: z.string().max(20).nullable().optional(),
    })).max(500).nullable().optional(),
  }).nullable().optional(),
  /** Force a 3-D Secure challenge (first CIT raising an off-session mandate in an SCA region). */
  requireThreeDS: z.boolean().optional(),
});

const refundPaymentSchema = z.object({
  paymentId: z.string().uuid(),
  amount: z.number().positive(),
  reason: z.string().optional(),
  method: z.string().default('ORIGINAL'),
});

/**
 * Decide whether this charge must carry an SCA challenge. An explicit request
 * always wins. Otherwise a card-not-present charge that raises a stored mandate
 * (`saveCardForLater`) in a PSD2 market is forced to challenge, because a renewal
 * taken later against a mandate the cardholder never authenticated has no
 * liability shift and is a chargeback waiting to happen.
 */
async function resolveRequireThreeDS(
  organizationId: string,
  ctx: { saveCardForLater?: boolean; requireThreeDS?: boolean; currency?: string; merchantCountry?: string | null; terminalId?: string | null },
): Promise<boolean | undefined> {
  if (ctx.requireThreeDS) return true;
  if (!ctx.saveCardForLater || ctx.terminalId) return undefined;
  const application = await prisma.merchantApplication.findFirst({
    where: { organizationId, status: 'APPROVED' },
    orderBy: { decidedAt: 'desc' },
    select: { country: true },
  });
  return scaRequiredForMandate({ country: ctx.merchantCountry || application?.country, currency: ctx.currency }) || undefined;
}

// GET /api/payments - List payments with filters
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { status, method, orderId, limit = '50' } = req.query;
    const where: any = {
      order: { organizationId: req.user!.organizationId },
    };

    if (status) where.status = String(status);
    if (method) where.method = String(method);
    if (orderId) where.orderId = String(orderId);

    const payments = await prisma.payment.findMany({
      where,
      include: {
        order: { select: { orderNumber: true, totalAmount: true, status: true } },
        refunds: true,
      },
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
    });

    const summary = await prisma.payment.aggregate({
      where,
      _sum: { amount: true },
      _count: true,
    });

    res.json({
      success: true,
      data: {
        items: payments,
        summary: {
          total: Number(summary._sum.amount || 0),
          count: summary._count,
        },
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/payments/refunds - List refunds (must precede /:id to avoid param capture)
router.get('/refunds', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const refunds = await prisma.refund.findMany({
      where: { organizationId: req.user!.organizationId },
      include: {
        order: { select: { orderNumber: true } },
        payment: { select: { method: true, amount: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: refunds });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/payments/config - active PSP config the client needs to collect a
// tokenized payment method (Stripe Elements). The publishable key is public-safe.
router.get('/config', authMiddleware, (_req: AuthRequest, res: Response) => {
  const secret = process.env.STRIPE_SECRET_KEY || '';
  res.json({
    success: true,
    data: {
      provider: activeProvider(),
      simulator: !isStripeConfigured(),
      live: isStripeConfigured() && !secret.startsWith('sk_test_'),
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    },
  });
});

// GET /api/payments/methods - the full global payment-methods catalog so a
// business can accept every payment type worldwide. Optionally filter by market
// (?country=NG) and/or channel (?channel=IN_STORE|ONLINE); with no country the
// complete catalog (worldwide + every regional method) is returned, grouped by
// category. Mirrors GET /api/settings/currencies and /api/developer/catalog.
router.get('/methods', authMiddleware, (req: AuthRequest, res: Response) => {
  const countryRaw = req.query.country ? String(req.query.country).trim().toUpperCase() : '';
  const channelRaw = String(req.query.channel || '').toUpperCase();
  const channel = channelRaw === 'ONLINE' || channelRaw === 'IN_STORE' ? channelRaw : '';

  let list = countryRaw ? paymentMethodsForCountry(countryRaw) : PAYMENT_METHOD_CATALOG;
  if (channel) list = list.filter((m) => m.channels.includes(channel as 'ONLINE' | 'IN_STORE'));

  res.json({
    success: true,
    data: {
      categories: PAYMENT_METHOD_CATEGORIES,
      groups: methodsByCategory(list),
      methods: list,
      stats: PAYMENT_METHOD_STATS,
      filteredBy: { country: countryRaw || null, channel: channel || null },
    },
  });
});

// ─── Chargebacks / Disputes / Payouts / Settlements (§10) ────
// NOTE: these literal GET routes MUST be registered before GET /:id below.

const chargebackSchema = z.object({
  paymentId: z.string().uuid(),
  amount: z.number().positive(),
  reason: z.string().optional(),
});

const resolveSchema = z.object({
  status: z.enum(['UNDER_REVIEW', 'WON', 'LOST']),
});

const payoutSchema = z.object({
  amount: z.number().positive(),
  currency: z.string().optional()
    .refine((c) => !c || isValidCurrency(c), 'Currency must be a valid ISO 4217 code'),
  paymentId: z.string().uuid().optional(),
  scheduledAt: z.string().optional(),
});

const payoutStatusSchema = z.object({
  status: z.enum(['PROCESSING', 'COMPLETED', 'FAILED']),
});

// GET /api/payments/chargebacks
router.get('/chargebacks', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const chargebacks = await prisma.chargeback.findMany({
      where: { organizationId: req.user!.organizationId! },
      orderBy: { filedAt: 'desc' },
    });
    res.json({ success: true, data: chargebacks });
  } catch (error) { handleError(error, res); }
});

// POST /api/payments/chargebacks
router.post('/chargebacks', authMiddleware, validateRequest(chargebackSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const { paymentId, amount, reason } = req.body;
    // The referenced payment must belong to this tenant; otherwise a chargeback
    // could be filed against another organisation's payment id.
    const owned = await prisma.payment.findFirst({
      where: { id: paymentId, order: { organizationId: orgId } },
      select: { id: true },
    });
    if (!owned) return res.status(404).json({ success: false, message: 'Payment not found' });
    const chargeback = await prisma.chargeback.create({
      data: { organizationId: orgId, paymentId, amount, reason, status: 'OPEN' },
    });
    await emitEvent({ organizationId: orgId, event: 'chargeback.created', data: { id: chargeback.id, paymentId, amount, reason } });
    await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'CHARGEBACK_CREATED', resourceType: 'PAYMENT', resourceId: paymentId, newValue: { amount, reason } });
    res.status(201).json({ success: true, data: chargeback });
  } catch (error) { handleError(error, res); }
});

// PUT /api/payments/chargebacks/:id/resolve
router.put('/chargebacks/:id/resolve', authMiddleware, validateRequest(resolveSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const existing = await prisma.chargeback.findFirst({ where: { id: String(req.params.id), organizationId: orgId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Chargeback not found' });
    const updated = await prisma.chargeback.update({
      where: { id: existing.id },
      data: { status: req.body.status, resolvedAt: req.body.status === 'UNDER_REVIEW' ? null : new Date() },
    });
    res.json({ success: true, data: updated });
  } catch (error) { handleError(error, res); }
});

// GET /api/payments/disputes
router.get('/disputes', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const disputes = await prisma.dispute.findMany({
      where: { organizationId: req.user!.organizationId! },
      orderBy: { filedAt: 'desc' },
    });
    res.json({ success: true, data: disputes });
  } catch (error) { handleError(error, res); }
});

// POST /api/payments/disputes
router.post('/disputes', authMiddleware, validateRequest(chargebackSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const { paymentId, amount, reason } = req.body;
    const owned = await prisma.payment.findFirst({
      where: { id: paymentId, order: { organizationId: orgId } },
      select: { id: true },
    });
    if (!owned) return res.status(404).json({ success: false, message: 'Payment not found' });
    const dispute = await prisma.dispute.create({
      data: { organizationId: orgId, paymentId, amount, reason, status: 'OPEN' },
    });
    await emitEvent({ organizationId: orgId, event: 'dispute.created', data: { id: dispute.id, paymentId, amount, reason } });
    await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'DISPUTE_CREATED', resourceType: 'PAYMENT', resourceId: paymentId, newValue: { amount, reason } });
    res.status(201).json({ success: true, data: dispute });
  } catch (error) { handleError(error, res); }
});

// PUT /api/payments/disputes/:id/resolve
router.put('/disputes/:id/resolve', authMiddleware, validateRequest(resolveSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const existing = await prisma.dispute.findFirst({ where: { id: String(req.params.id), organizationId: orgId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Dispute not found' });
    const updated = await prisma.dispute.update({
      where: { id: existing.id },
      data: { status: req.body.status, resolvedAt: req.body.status === 'UNDER_REVIEW' ? null : new Date() },
    });
    res.json({ success: true, data: updated });
  } catch (error) { handleError(error, res); }
});

// GET /api/payments/payouts
router.get('/payouts', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const payouts = await prisma.payout.findMany({
      where: { organizationId: req.user!.organizationId! },
      include: { payment: { select: { id: true, method: true, status: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: payouts });
  } catch (error) { handleError(error, res); }
});

// POST /api/payments/payouts
router.post('/payouts', authMiddleware, validateRequest(payoutSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const { amount, currency, paymentId, scheduledAt } = req.body;
    if (paymentId) {
      const owned = await prisma.payment.findFirst({
        where: { id: paymentId, order: { organizationId: orgId } },
        select: { id: true },
      });
      if (!owned) return res.status(404).json({ success: false, message: 'Payment not found' });
    }
    const payout = await prisma.payout.create({
      data: {
        organizationId: orgId, amount, currency: normalizeCurrency(currency) || 'USD',
        paymentId: paymentId ?? undefined,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
        status: 'PENDING',
      },
    });
    res.status(201).json({ success: true, data: payout });
  } catch (error) { handleError(error, res); }
});

// PUT /api/payments/payouts/:id/status
router.put('/payouts/:id/status', authMiddleware, validateRequest(payoutStatusSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const existing = await prisma.payout.findFirst({ where: { id: String(req.params.id), organizationId: orgId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Payout not found' });
    const updated = await prisma.payout.update({
      where: { id: existing.id },
      data: { status: req.body.status, completedAt: req.body.status === 'COMPLETED' ? new Date() : existing.completedAt },
    });
    res.json({ success: true, data: updated });
  } catch (error) { handleError(error, res); }
});

// GET /api/payments/settlements
router.get('/settlements', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const settlements = await prisma.settlement.findMany({
      where: { organizationId: req.user!.organizationId! },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: settlements });
  } catch (error) { handleError(error, res); }
});

// GET /api/payments/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const payment = await prisma.payment.findFirst({
      where: { id: String(req.params.id), order: { organizationId: req.user!.organizationId! } },
      include: {
        order: { select: { orderNumber: true, totalAmount: true, status: true } },
        refunds: true,
        payouts: true,
      },
    });

    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    res.json({ success: true, data: payment });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payments/process - Process a payment with idempotency
router.post('/process', authMiddleware, requireUnlockedRegister, validateRequest(processPaymentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { orderId, amount, idempotencyKey, provider, reference, paymentMethodId, capture, storedMethodId, initiation, chargeOrigin, saveCardForLater, mandate, terminalId, entryMode, levelData, requireThreeDS } = req.body;
    // Fold aliases + upper-case to the canonical catalog id before storing.
    const method = normalizePaymentMethod(req.body.method) || String(req.body.method).toUpperCase();
    const orgId = req.user!.organizationId!;

    // Idempotency check, scoped through the order so a key reused by another
    // tenant can never return someone else's payment record.
    if (idempotencyKey) {
      const existing = await prisma.payment.findFirst({
        where: { idempotencyKey, order: { organizationId: orgId } },
      });
      if (existing) {
        return res.json({ success: true, data: existing, idempotent: true });
      }
    }

    // Validate order
    const order = await prisma.order.findFirst({
      where: { id: orderId, organizationId: orgId },
      include: { payments: true },
    });

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Check if total payments already cover the order (only successful ones count)
    const totalPaid = order.payments
      .filter(p => SUCCESS_STATUSES.includes(p.status))
      .reduce((sum, p) => sum + Number(p.amount), 0);

    if (totalPaid + amount > Number(order.totalAmount)) {
      return res.status(400).json({ success: false, message: 'Payment exceeds order total' });
    }

    // §37 Fraud detection — score the attempt before authorising. BLOCK stops the
    // charge (the FraudAlert is already persisted by evaluateFraud); REVIEW
    // proceeds but the response is flagged for manual follow-up.
    //
    // The IP telemetry layer (§37) now supplies the per-source velocity that the
    // scorer's DEVICE_VELOCITY rule used to leave at zero: distinct accounts seen
    // from this address in the last hour is the closest available proxy for one
    // terminal / device being run through many customers.
    recordPaymentAttempt(req, orgId);
    const velocity = await fraudVelocitySignals(clientIp(req), 60 * 60 * 1000).catch(() => ({ distinctAccounts: 0, payments: 0 }));
    const fraud = await evaluateFraud({
      organizationId: orgId,
      amount,
      currency: order.currency || 'USD',
      method,
      customerId: order.customerId,
      orderId,
      signals: { distinctCustomersOnDevice: velocity.distinctAccounts },
    });
    if (fraud.action === 'BLOCK') {
      await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'PAYMENT_BLOCKED_FRAUD', resourceType: 'ORDER', resourceId: orderId, newValue: { amount, method, score: fraud.score, rules: fraud.rules.map((r) => r.rule) } });
      return res.status(403).json({ success: false, message: 'Payment blocked by fraud detection', fraud: { score: fraud.score, level: fraud.level, action: fraud.action, rules: fraud.rules } });
    }

    const currency = order.currency || 'USD';
    const isCardLike = isGatewayMethod(method);

    // Route card-like methods through the PSP (real Stripe when configured, else
    // the simulator). Non-card methods stay on the internal ledger.
    let status = 'COMPLETED';
    let providerName = provider;
    let processorRef = reference;
    let authorizationId: string | undefined;
    let metadata: any;
    let clientSecret: string | undefined;
    /** What the PSP came back with about the card: echoed into the vault below. */
    let chargeInfo: { customerId?: string | null; mandateReference?: string | null; card?: CardEvidence | null; provider: string; storedMethodToken?: string | null; level?: { level: number; qualifiable: boolean; savingsBps: number; missing: string[] } | null } | null = null;
    let storedCard: (StoredMethodLike & { providerToken: string; provider: string }) | null = null;
    let effectivePaymentMethodId: string | undefined;
    let vaultWarning: string | null = null;

    if (isCardLike) {
      // Resolve the card before selecting the token, customer, connector or mandate.
      if (storedMethodId !== undefined) {
        storedCard = await prisma.cardMethod.findFirst({
          where: { id: storedMethodId, organizationId: orgId, status: 'ACTIVE' },
        });
        if (!storedCard) return res.status(404).json({ success: false, message: 'Stored card not found or not active' });
        // Tenant and card status do not establish ownership: a vaulted card may only
        // be charged against the order of the customer it was saved for.
        if (!order.customerId || storedCard.customerId !== order.customerId) {
          return res.status(422).json({
            success: false,
            code: 'CUSTOMER_MISMATCH',
            message: 'The stored card does not belong to the order customer.',
            requiresCustomerPresent: false,
          });
        }
        if (paymentMethodId !== undefined && paymentMethodId !== storedCard.providerToken) {
          return res.status(422).json({ success: false, message: 'Payment token does not match the stored card' });
        }
      } else if (paymentMethodId) {
        const connector = resolveConnector(provider);
        let tokens = [paymentMethodId];
        if (connector === 'adyen') {
          // Adyen accepts a bare reference or the connector's recurring: alias.
          const token = paymentMethodId.replace(/^recurring:/, '');
          tokens = [token, `recurring:${token}`];
          // The connector also accepts encrypted checkout JSON. Stored references
          // inside that payload must come through the vault, not the JSON path.
          if (paymentMethodId.trim().startsWith('{')) {
            try {
              const details = JSON.parse(paymentMethodId);
              if (['id', 'storedPaymentMethodId', 'recurringDetailReference'].some(key => Object.hasOwn(details, key))) {
                return res.status(422).json({ success: false, message: 'Submit Adyen stored card references using storedMethodId' });
              }
            } catch {
              return res.status(422).json({ success: false, message: 'Invalid Adyen payment details' });
            }
          }
        }
        const matches = await prisma.cardMethod.findMany({
          where: { provider: connector, providerToken: { in: tokens } },
          take: 2,
        });
        // Include inactive rows and other tenants in the lookup so neither can
        // fall through as a fresh token. Never disclose another tenant's record.
        const [found] = matches;
        if (matches.length > 1 || (found && (found.organizationId !== orgId || found.status !== 'ACTIVE'))) {
          return res.status(404).json({ success: false, message: 'Stored card not found or not active' });
        }
        storedCard = found ?? null;
      }

      effectivePaymentMethodId = storedCard?.providerToken ?? paymentMethodId;
      if (storedCard?.provider === 'adyen' && storedCard.providerToken.replace(/^recurring:/, '').trim().startsWith('{')) {
        return res.status(422).json({ success: false, message: 'Invalid Adyen stored card reference' });
      }
      const providerCustomerId = storedCard
        ? storedCard.providerCustomerId
        : (order.customerId
          ? (await prisma.cardMethod.findFirst({
            where: { organizationId: orgId, customerId: order.customerId, provider: 'stripe', status: 'ACTIVE' },
            orderBy: { isDefault: 'desc' },
            select: { providerCustomerId: true },
          }))?.providerCustomerId ?? null
          : null);

      // A merchant-initiated charge is only legal with a live mandate under the
      // same customer. Refuse it here rather than let the issuer approve a charge
      // the networks will reverse three months later with no liability shift.
      let mandateForGate: MandateLike | null = null;
      if (initiation === 'MIT' && !storedMethodId) {
        return res.status(422).json({ success: false, message: 'A merchant-initiated charge needs a stored card (storedMethodId).' });
      }
      if (storedCard) {
        if (initiation === 'MIT') {
          const mandateRow = await prisma.paymentMandate.findFirst({
            where: { cardMethodId: storedCard.id, organizationId: orgId, status: 'ACTIVE' },
            orderBy: { consentAt: 'desc' },
          });
          mandateForGate = mandateRow
            ? { ...mandateRow, amountCap: mandateRow.amountCap == null ? null : Number(mandateRow.amountCap), firstAmount: mandateRow.firstAmount == null ? null : Number(mandateRow.firstAmount) }
            : null;
        }
        const verdict = authorizeCharge({
          method: storedCard,
          mandate: mandateForGate,
          origin: initiation === 'MIT' ? 'MIT' : 'CIT',
          chargeOrigin: (chargeOrigin || 'UNSCHEDULED_CONSENT') as ChargeOrigin,
          amount,
          currency,
          expectedCustomerId: order.customerId ?? null,
          methodCustomerId: storedCard.customerId,
        });
        if (!verdict.ok) {
          if (initiation === 'MIT') {
            await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'PAYMENT_REFUSED_NO_MANDATE', resourceType: 'ORDER', resourceId: orderId, newValue: { amount, code: verdict.code, storedMethodId: storedCard.id } });
          }
          return res.status(422).json({
            success: false,
            message: verdict.reason,
            code: verdict.code,
            requiresCustomerPresent: verdict.requiresCustomerPresent ?? false,
          });
        }
      }

      const charge = await createCharge({
        amount,
        currency,
        paymentMethodId: effectivePaymentMethodId,
        customerId: providerCustomerId ?? undefined,
        // A token only means something at the gateway that issued it, so the
        // vault row decides the connector rather than the org-wide default.
        connector: storedCard?.provider ?? provider,
        // CIT stays customer-present; a phone order is an on-premise MIT; a renewal
        // or penalty is a full off-session charge against the mandate.
        offSession: initiation === 'MIT' ? true : initiation === 'MOTO' ? 'on_premise' : undefined,
        mandateReference: mandateForGate?.mandateReference ?? undefined,
        storeForLater: Boolean(saveCardForLater) || undefined,
        terminalId,
        idempotencyKey,
        capture,
        description: `Order ${order.orderNumber}`,
        metadata: { orderId, orderNumber: order.orderNumber },
        // Commercial-card detail travels with the charge; the invoice number
        // defaults to the order number so a B2B sale qualifies without retyping.
        levelData: levelData ? { invoiceNumber: order.orderNumber, ...levelData } : undefined,
        requireThreeDS: await resolveRequireThreeDS(orgId, { saveCardForLater, requireThreeDS, currency, merchantCountry: levelData?.merchantCountry, terminalId }),
      });
      providerName = charge.provider;
      processorRef = charge.reference || processorRef;
      authorizationId = charge.authorizationId;
      clientSecret = charge.clientSecret;
      chargeInfo = {
        customerId: charge.customerId ?? providerCustomerId,
        mandateReference: charge.mandateReference ?? mandateForGate?.mandateReference ?? null,
        card: charge.card ?? null,
        provider: charge.provider,
        storedMethodToken: charge.storedMethodToken ?? null,
        level: charge.level ?? null,
      };

      if (charge.status === 'FAILED') {
        const declined = await prisma.payment.create({
          data: {
            orderId, method, amount, currency,
            provider: providerName, reference: processorRef,
            idempotencyKey, status: 'DECLINED',
            metadata: { declineCode: charge.declineCode, message: charge.message },
          },
        });
        await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'PAYMENT_DECLINED', resourceType: 'PAYMENT', resourceId: declined.id, newValue: { orderId, amount, method, declineCode: charge.declineCode } });
        return res.status(402).json({ success: false, message: charge.message || 'Payment declined', data: declined });
      }

      status = (charge.status === 'SUCCEEDED' || charge.status === 'SIMULATED') ? 'COMPLETED' : 'AUTHORIZED';
      if (clientSecret) metadata = { clientSecret };
    }

    // Create payment
    const payment = await prisma.payment.create({
      data: {
        orderId,
        method,
        amount,
        currency,
        provider: providerName,
        reference: processorRef,
        authorizationId,
        idempotencyKey,
        status,
        metadata,
      },
    });

    // Card evidence and the rate in force exist only in this instant: the connector
    // echoes the approval code/AID/TVR/ARN on the authorisation response and never
    // repeats them, and the plan's markup can be re-versioned tomorrow. Writing both
    // now is what lets the receipt print processor-grade detail and a dispute answer
    // itself. A failure here never loses the sale — /processing/costs/backfill and
    // the statement importer recover what the response could not hold.
    let cardLedger: { gaps: string[] } | null = null;
    if (isCardLike && chargeInfo && !['DECLINED', 'FAILED'].includes(status)) {
      const card: CardEvidence = {
        ...(chargeInfo.card ?? {}),
        entryMode: chargeInfo.card?.entryMode ?? entryMode ?? (initiation === 'MIT' ? 'CARD_ON_FILE' : initiation === 'MOTO' ? 'MANUAL' : null),
      };
      cardLedger = await recordCardCharge({
        organizationId: orgId,
        paymentId: payment.id,
        amount,
        currency,
        card,
        provider: chargeInfo.provider,
        terminalId,
        // A Level 2/3 submission that qualified is what lowered the rate; carry
        // it into the cost model so the ledger shows the discount, not Level 1.
        level: chargeInfo.level?.qualifiable ? chargeInfo.level.level : 1,
        capturedAt: status === 'COMPLETED' ? new Date() : null,
        surcharge: typeof payment.metadata === 'object' && payment.metadata && typeof (payment.metadata as any).surcharge === 'number'
          ? Number((payment.metadata as any).surcharge)
          : null,
        monthlyVolume: Number(order.payments.reduce((sum, p) => sum + Number(p.amount), 0)) || null,
        at: payment.createdAt,
      }).then((r) => ({ gaps: r.gaps })).catch(() => null);
      if (!cardLedger) vaultWarning = vaultWarning ?? 'The payment cleared but its card evidence could not be stored; re-run POST /api/processing/costs/backfill before printing a merchant copy.';
    }

    // Check if order is now fully paid (only captured/settled funds count).
    const updatedPayments = await prisma.payment.findMany({
      where: { orderId, status: { in: SUCCESS_STATUSES } },
    });
    const newTotalPaid = updatedPayments.reduce((sum, p) => sum + Number(p.amount), 0);

    if (newTotalPaid >= Number(order.totalAmount)) {
      await prisma.order.update({
        where: { id: orderId },
        data: { status: 'PAID' },
      });
    }

    // Emit payment event
    await emitEvent({
      organizationId: orgId,
      event: status === 'COMPLETED' ? 'payment.completed' : 'payment.authorized',
      data: { id: payment.id, orderId, amount, method },
    });

    // "Save this card" has to leave the checkout with a vault row, or the mandate
    // the PSP just raised is unusable and the next visit starts from nothing.
    let vaulted: { cardMethodId: string; mandateId: string | null } | null = null;
    if (isCardLike && saveCardForLater && chargeInfo && status !== 'DECLINED') {
      // The PSP's own stored reference wins: for Adyen the RECURRING detail id the
      // gateway mints is not the token we sent, and vaulting the request value
      // would store a card that can never be charged again.
      const token = chargeInfo.storedMethodToken ?? effectivePaymentMethodId;
      if (token && chargeInfo.customerId) {
        const known = await prisma.cardMethod.findUnique({ where: { provider_providerToken: { provider: chargeInfo.provider, providerToken: token } } });
        const vaultMethod = known
          ? await prisma.cardMethod.updateMany({
            // Saving after checkout must not transfer the token or its consent.
            where: {
              id: known.id,
              organizationId: orgId,
              customerId: order.customerId ?? null,
              OR: [{ providerCustomerId: null }, { providerCustomerId: chargeInfo.customerId }],
            },
            data: {
              status: 'ACTIVE',
              providerCustomerId: chargeInfo.customerId,
              lastUsedAt: new Date(),
            },
          }).then(({ count }) => count ? known : null)
          : await prisma.cardMethod.create({
            data: {
              organizationId: orgId,
              customerId: order.customerId ?? null,
              provider: chargeInfo.provider,
              providerCustomerId: chargeInfo.customerId,
              providerToken: token,
              displayBrand: chargeInfo.card?.brand ?? null,
              last4: chargeInfo.card?.last4 ?? null,
              expiryMonth: chargeInfo.card?.expiryMonth ?? null,
              expiryYear: chargeInfo.card?.expiryYear ?? null,
              funding: chargeInfo.card?.funding ?? null,
              networkTokenised: Boolean(chargeInfo.card?.networkToken),
              status: 'ACTIVE',
              consentSource: 'CIT_FIRST',
              lastUsedAt: new Date(),
            },
          });
        let mandateId: string | null = null;
        if (!vaultMethod) {
          vaultWarning = 'The card could not be saved because it is already linked to a different customer.';
        } else if (mandate?.consentText) {
          const row = await prisma.paymentMandate.create({
            data: {
              organizationId: orgId,
              cardMethodId: vaultMethod.id,
              customerId: vaultMethod.customerId,
              type: mandate.type || 'RECURRING',
              interval: mandate.interval || 'MONTH',
              amountCap: mandate.amountCap ?? null,
              firstAmount: amount,
              consentText: mandate.consentText,
              consentChannel: mandate.consentChannel || 'WEB',
              consentIp: String(clientIp(req)),
              mandateReference: chargeInfo.mandateReference ?? null,
              status: 'ACTIVE',
            },
          });
          mandateId = row.id;
        } else if (mandate) {
          vaultWarning = 'The PSP mandate was raised but no consent wording was supplied, so it is not recorded locally — add it via POST /api/cards/mandates before charging again.';
        }
        if (vaultMethod) vaulted = { cardMethodId: vaultMethod.id, mandateId };
      } else {
        vaultWarning = 'The card could not be saved: the PSP returned no customer for this charge.';
      }
    }

    // Audit
    await createAuditEvent({
      organizationId: orgId,
      actorId: req.user!.employeeId,
      action: 'PAYMENT_CREATED',
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      newValue: { orderId, amount, method },
    });

    res.status(201).json({ success: true, data: payment, requiresAction: status === 'AUTHORIZED', clientSecret, vault: vaulted, warning: vaultWarning ?? undefined, cardGaps: cardLedger?.gaps ?? undefined, fraud: { score: fraud.score, level: fraud.level, action: fraud.action, review: fraud.action === 'REVIEW' } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payments/:id/void - Void a payment
router.post('/:id/void', authMiddleware, requireUnlockedRegister, requirePaymentPermission('VOID'), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.user!.organizationId!;
    const payment = await prisma.payment.findFirst({
      where: { id: String(req.params.id), order: { organizationId: orgId } },
    });

    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    if (['VOIDED', 'REFUNDED', 'SETTLED', 'RECONCILED'].includes(payment.status)) {
      return res.status(400).json({ success: false, message: `Cannot void payment in ${payment.status} status` });
    }

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'VOIDED' },
    });

    await emitEvent({
      organizationId: orgId,
      event: 'payment.voided',
      data: { id: payment.id, orderId: payment.orderId, amount: Number(payment.amount) },
    });

    await createAuditEvent({
      organizationId: orgId,
      actorId: req.user!.employeeId,
      action: 'PAYMENT_VOIDED',
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      newValue: { amount: Number(payment.amount), method: payment.method },
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payments/refund - Process a refund
router.post('/refund', authMiddleware, requireUnlockedRegister, requireRefundPermission('PAYMENT'), validateRequest(refundPaymentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { paymentId, amount, reason, method } = req.body;
    const orgId = req.user!.organizationId!;

    const payment = await prisma.payment.findFirst({
      where: { id: paymentId, order: { organizationId: orgId } },
      include: { order: true, refunds: true },
    });

    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });

    if (!(await requireOrderRegisterAccess(req, res, payment.order))) return;

    const totalRefunded = payment.refunds.reduce((sum, r) => sum + Number(r.amount), 0);
    if (totalRefunded + amount > Number(payment.amount)) {
      return res.status(400).json({ success: false, message: 'Refund exceeds payment amount' });
    }

    // If this payment was captured through a gateway, refund it there first so
    // the money actually moves back to the customer before we record it.
    const isCardLike = isGatewayMethod(payment.method);
    let gatewayRef: string | undefined;
    if (isCardLike && payment.reference) {
      const gw = await refundCharge({
        reference: payment.reference,
        amount,
        currency: payment.currency || 'USD',
        reason,
        connector: payment.provider,
        idempotencyKey: `${paymentId}:${totalRefunded}:${amount}`,
      });
      if (gw.status === 'FAILED') {
        return res.status(502).json({ success: false, message: gw.message || 'Gateway refund failed' });
      }
      gatewayRef = gw.reference;
    }

    // Record the refund, flip payment + order status, and post the accounting
    // entry atomically. The gateway refund above already moved the money; these
    // are the internal records of that movement, so the books can never show a
    // refund without its matching ledger entry (§34 transactional integrity).
    // The transaction client is named `prisma` to shadow the module import.
    const refund = await prisma.$transaction(async (prisma) => {
      const created = await prisma.refund.create({
        data: {
          organizationId: orgId,
          orderId: payment.orderId,
          paymentId,
          customerId: payment.order.customerId,
          amount,
          reason,
          method,
          status: 'PROCESSED',
          processedAt: new Date(),
          processedBy: req.user!.employeeId,
        },
      });

      // Update payment status
      const newTotalRefunded = totalRefunded + amount;
      const newPaymentStatus = newTotalRefunded >= Number(payment.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
      await prisma.payment.update({
        where: { id: paymentId },
        data: { status: newPaymentStatus },
      });

      // Update order status (sees this transaction's own payment update)
      const orderPayments = await prisma.payment.findMany({ where: { orderId: payment.orderId } });
      const allRefunded = orderPayments.every(p => ['REFUNDED', 'VOIDED', 'FAILED', 'DECLINED'].includes(p.status));
      await prisma.order.update({
        where: { id: payment.orderId },
        data: { status: allRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
      });

      // Create accounting entry for refund
      await prisma.accountingEntry.create({
        data: {
          organizationId: orgId,
          type: 'REFUND',
          referenceType: 'REFUND',
          referenceId: created.id,
          amount: -amount,
          description: `Refund: ${reason || 'No reason'}`,
          status: 'POSTED',
        },
      });

      return created;
    }, { timeout: 15000, maxWait: 5000 });

    // Emit event
    await emitEvent({
      organizationId: orgId,
      event: 'refund.created',
      data: { id: refund.id, orderId: payment.orderId, amount, reason },
    });

    // Audit
    await createAuditEvent({
      organizationId: orgId,
      actorId: req.user!.employeeId,
      action: 'REFUND_CREATED',
      resourceType: 'PAYMENT',
      resourceId: paymentId,
      newValue: { refundId: refund.id, amount, reason, gatewayRef },
    });

    res.status(201).json({ success: true, data: refund });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/payments/:id/settle - Mark payment as settled
router.put('/:id/settle', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const payment = await prisma.payment.findFirst({
      where: { id: String(req.params.id), order: { organizationId: req.user!.organizationId! } },
    });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    if (!['COMPLETED', 'CAPTURED'].includes(payment.status)) {
      return res.status(400).json({ success: false, message: 'Payment must be COMPLETED or CAPTURED to settle' });
    }

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'SETTLED' },
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/payments/:id/reconcile - Mark payment as reconciled
router.put('/:id/reconcile', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const payment = await prisma.payment.findFirst({
      where: { id: String(req.params.id), order: { organizationId: req.user!.organizationId! } },
    });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });
    if (payment.status !== 'SETTLED') {
      return res.status(400).json({ success: false, message: 'Payment must be SETTLED to reconcile' });
    }

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'RECONCILED' },
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
