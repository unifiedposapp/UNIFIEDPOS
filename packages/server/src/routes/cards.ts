// ─── CARD-ON-FILE VAULT & MANDATES ──────────────────────────────────────────
// Stored payment methods (provider token only — never a PAN) and the consent
// mandates that make a merchant-initiated charge legal. Gate logic lives in
// services/cardVault.ts; this route is auth scoping, validation, persistence.
// Mounted at /api/cards and /api/v1/cards.

import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import {
  EXPIRY_WARNING_MONTHS,
  MANDATE_STALE_MONTHS,
  MANDATE_TYPES,
  authorizeCharge,
  consentTextFor,
  isExpired,
  mandateTypeFor,
  maskPan,
  methodDisplay,
  monthsToExpiry,
  needsUpdator,
  reusableWithoutConsent,
  selectDefaultMethod,
  type ChargeOrigin,
  type MandateLike,
  type StoredMethodLike,
} from '../services/cardVault.js';
import { attachPaymentMethod, createSetupIntent, detachPaymentMethod, ensureCustomer, isStripeConfigured } from '../services/paymentProvider.js';

const router = Router();

const CHARGE_ORIGINS: ChargeOrigin[] = [
  'CUSTOMER_PRESENT',
  'RECURRING_SUBSCRIPTION',
  'UNSCHEDULED_CONSENT',
  'DELAYED_CHARGE',
  'NO_SHOW',
];
const INTERVALS = ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR', 'ADHOC'] as const;

const shape = <T extends Record<string, any>>(row: T) => ({
  ...row,
  amountCap: row.amountCap == null ? null : Number(row.amountCap),
  firstAmount: row.firstAmount == null ? null : Number(row.firstAmount),
});

const withDisplay = <T extends StoredMethodLike>(method: T, at = new Date()) => ({
  ...method,
  display: methodDisplay(method),
  expired: isExpired(method, at),
  monthsToExpiry: monthsToExpiry(method, at),
  needsUpdator: needsUpdator(method, at),
});

type MandateRow = { id: string } & Record<string, any>;
/** Prisma hands back Decimal; the vault rules compare plain numbers. */
const toMandateLike = (mandate: MandateRow | null | undefined): MandateLike | null =>
  (mandate ? { ...mandate, amountCap: numOrNull(mandate.amountCap), firstAmount: numOrNull(mandate.firstAmount) } : null);

/** The legal name the consent text has to name — a mandate that hides the
 *  merchant is not informed consent. */
async function orgName(organizationId: string): Promise<string> {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  return org?.name || 'this business';
}

// ─── Stored methods ─────────────────────────────────────────────────────────

// GET /api/cards?customerId=&status=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.customerId) where.customerId = String(req.query.customerId);
    where.status = req.query.status ? String(req.query.status).toUpperCase() : 'ACTIVE';
    const methods = await prisma.cardMethod.findMany({ where, orderBy: { addedAt: 'desc' }, take: Math.min(500, Number(req.query.limit) || 100) });
    const at = new Date();
    res.json({ success: true, data: methods.map((m) => withDisplay(m, at)) });
  } catch (error) {
    handleError(error, res);
  }
});

const attachSchema = z.object({
  customerId: z.string().max(60).optional(),
  provider: z.enum(['stripe', 'adyen']).default('stripe'),
  providerCustomerId: z.string().max(120).optional(),
  providerToken: z.string().min(6).max(120),
  displayBrand: z.string().max(20).optional(),
  last4: z.string().regex(/^\d{4}$/).optional(),
  expiryMonth: z.number().int().min(1).max(12).optional(),
  expiryYear: z.number().int().min(2000).max(2100).optional(),
  funding: z.string().max(20).optional(),
  networkTokenised: z.boolean().optional(),
  cardholderName: z.string().max(120).optional(),
  billingCountry: z.string().length(2).optional(),
  isDefault: z.boolean().optional(),
  consentSource: z.enum(['CIT_FIRST', 'MIGRATED', 'SUBSCRIPTION_SIGNUP']).optional(),
  /** Optional first-charge mandate captured with the card. */
  mandate: z.object({
    type: z.enum(MANDATE_TYPES as [string, ...string[]]).optional(),
    interval: z.enum(INTERVALS).optional(),
    amountCap: z.number().min(0).max(1e9).nullable().optional(),
    firstAmount: z.number().min(0).max(1e9).nullable().optional(),
    notificationDays: z.number().int().min(0).max(60).optional(),
    consentChannel: z.enum(['WEB', 'IN_STORE', 'PHONE', 'API']).optional(),
    consentText: z.string().max(2000).optional(),
    merchantName: z.string().max(120).optional(),
    cancelUrl: z.string().max(300).optional(),
  }).optional(),
  // Deliberately absent: a PAN. The vault stores a provider token; anything
  // number-shaped is refused so the tenant's PCI scope stays SAQ-A.
  pan: z.never().optional(),
  cardNumber: z.never().optional(),
});

// POST /api/cards — attach a tokenised method (optionally with its mandate)
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(attachSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof attachSchema>;
    if (body.customerId) {
      const customer = await prisma.customer.findFirst({ where: { id: body.customerId, organizationId }, select: { id: true } });
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found in this organization' });
    }
    const existing = await prisma.cardMethod.findUnique({
      where: { provider_providerToken: { provider: body.provider, providerToken: body.providerToken } },
    });
    if (existing && existing.organizationId !== organizationId) {
      return res.status(409).json({ success: false, message: 'That token belongs to another tenant' });
    }
    if (existing && (
      (body.customerId !== undefined && body.customerId !== existing.customerId)
      || (existing.providerCustomerId && body.providerCustomerId !== undefined && body.providerCustomerId !== existing.providerCustomerId)
    )) {
      return res.status(409).json({ success: false, message: 'That stored card cannot be transferred to a different customer' });
    }
    // A `pm_...` token is not number-shaped, so this only ever yields a fragment
    // for legacy numeric references — never a stored PAN.
    const last4 = body.last4 || maskPan(body.providerToken);
    const method = existing
      ? await prisma.cardMethod.update({
        where: { id: existing.id, providerCustomerId: existing.providerCustomerId },
        data: {
          status: 'ACTIVE',
          providerCustomerId: body.providerCustomerId,
          expiryMonth: body.expiryMonth ?? existing.expiryMonth,
          expiryYear: body.expiryYear ?? existing.expiryYear,
          displayBrand: body.displayBrand ?? existing.displayBrand,
          last4: last4 ?? existing.last4,
          isDefault: body.isDefault ?? existing.isDefault,
        },
      })
      : await prisma.cardMethod.create({
        data: {
          organizationId,
          customerId: body.customerId || null,
          provider: body.provider,
          providerCustomerId: body.providerCustomerId || null,
          providerToken: body.providerToken,
          displayBrand: body.displayBrand || null,
          last4: last4 || null,
          expiryMonth: body.expiryMonth ?? null,
          expiryYear: body.expiryYear ?? null,
          funding: body.funding || null,
          networkTokenised: Boolean(body.networkTokenised),
          cardholderName: body.cardholderName || null,
          billingCountry: body.billingCountry ? body.billingCountry.toUpperCase() : null,
          status: 'ACTIVE',
          isDefault: Boolean(body.isDefault),
          consentSource: body.consentSource || 'CIT_FIRST',
        },
      });
    if (body.isDefault) {
      await prisma.cardMethod.updateMany({ where: { organizationId, customerId: method.customerId ?? null, id: { not: method.id } }, data: { isDefault: false } });
    }

    // A token that only exists in our database cannot be charged again: the PSP
    // has to hold it against a customer before any merchant-initiated charge is
    // legal. Do that leg here so the vault row and the processor agree.
    let providerCustomerId: string | null = method.providerCustomerId ?? null;
    let vaultWarning: string | null = null;
    const psp = String(method.provider || 'stripe').toLowerCase();
    // Stripe hands out prefixed ids; an Adyen RECURRING detail reference is a long
    // digit string. Anything else is a value the caller invented, and inventing a
    // token is how a vault row looks chargeable when nothing at the PSP agrees.
    const isProviderToken = /^(pm_|card_|src_|token_)/.test(body.providerToken)
      || (psp === 'adyen' && (/^\d{12,20}$/.test(body.providerToken) || body.providerToken.startsWith('recurring:')));
    if ((psp === 'stripe' || psp === 'adyen') && isProviderToken) {
      const party = method.customerId
        ? await prisma.customer.findFirst({ where: { id: method.customerId }, select: { email: true, name: true, phone: true } })
        : null;
      const cust = await ensureCustomer({
        providerCustomerId,
        email: party?.email ?? null,
        name: party?.name ?? null,
        phone: party?.phone ?? null,
        metadata: { organizationId, localCustomerId: method.customerId ?? '', customerId: method.customerId ?? '' },
        connector: psp,
      });
      if (!cust.providerCustomerId) {
        vaultWarning = 'Nothing to key a PSP customer on: the card is vaulted locally but a merchant-initiated charge will be refused.';
      } else {
        providerCustomerId = cust.providerCustomerId;
        const attach = await attachPaymentMethod({ providerCustomerId, paymentMethodId: body.providerToken, setAsDefault: Boolean(body.isDefault), connector: psp });
        if (attach.status === 'FAILED') vaultWarning = `Card not attached at the PSP: ${attach.message}`;
        if (providerCustomerId !== method.providerCustomerId) {
          await prisma.cardMethod.update({ where: { id: method.id, providerCustomerId: method.providerCustomerId }, data: { providerCustomerId } });
        }
      }
    } else if (psp === 'stripe' || psp === 'adyen') {
      vaultWarning = 'That reference is not a provider token, so it cannot be attached to a PSP customer.';
    }

    let mandate = null;
    if (body.mandate) {
      const merchantName = body.mandate.merchantName || await orgName(organizationId);
      const consentText = body.mandate.consentText || consentTextFor({
        merchantName,
        amount: body.mandate.firstAmount ?? body.mandate.amountCap ?? null,
        interval: body.mandate.interval ?? null,
        cancelUrl: body.mandate.cancelUrl ?? null,
        type: body.mandate.type ?? 'RECURRING',
      });
      // Ask the PSP for the mandate as well: our row proves the customer agreed,
      // their mandate is what lets the charge through the issuer.
      let mandateReference: string | null = null;
      if (providerCustomerId) {
        const setup = await createSetupIntent({
          providerCustomerId,
          paymentMethodId: body.providerToken,
          mandateType: body.mandate.type === 'UNSPECIFIED' ? 'UNSPECIFIED' : 'RECURRING',
          consentIp: String(req.ip || ''),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
          metadata: { organizationId, cardMethodId: method.id },
          connector: psp,
        });
        mandateReference = setup.mandateReference ?? null;
        if (setup.status === 'FAILED') vaultWarning = `Mandate not raised at the PSP: ${setup.message}`;
      } else {
        vaultWarning = vaultWarning ?? 'No PSP customer on this card, so the consent is recorded only on our side.';
      }
      mandate = await prisma.paymentMandate.create({
        data: {
          organizationId,
          cardMethodId: method.id,
          customerId: method.customerId,
          type: body.mandate.type || mandateTypeFor(body.mandate.interval === 'ADHOC' ? 'UNSCHEDULED_CONSENT' : 'RECURRING_SUBSCRIPTION'),
          interval: body.mandate.interval || 'MONTH',
          amountCap: body.mandate.amountCap ?? null,
          firstAmount: body.mandate.firstAmount ?? null,
          notificationDays: body.mandate.notificationDays ?? 3,
          consentText,
          consentAt: new Date(),
          consentIp: String(req.ip || ''),
          consentChannel: body.mandate.consentChannel || 'WEB',
          mandateReference,
          status: 'ACTIVE',
        },
      });
    }

    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: existing ? 'CARD_METHOD_REFRESHED' : 'CARD_METHOD_SAVED',
      resourceType: 'CARD_METHOD',
      resourceId: method.id,
      // Only the display fragment is audited: never a token, never a number.
      newValue: { display: methodDisplay(method), provider: method.provider, mandateId: mandate?.id ?? null },
    });
    res.status(201).json({
      success: true,
      data: {
        ...withDisplay({ ...method, providerCustomerId }),
        mandate: mandate ? shape(mandate) : null,
        vault: { providerCustomerId, provider: method.provider, live: isStripeConfigured() },
      },
      warning: vaultWarning ?? undefined,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/cards/expiring?months= — the account-updater / re-consent worklist
router.get('/expiring', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const months = Math.max(1, Math.min(24, Number(req.query.months) || EXPIRY_WARNING_MONTHS + 1));
    const at = new Date();
    const methods = await prisma.cardMethod.findMany({ where: { organizationId, status: 'ACTIVE' }, orderBy: { addedAt: 'asc' }, take: 2000 });
    const rows = methods
      .map((m) => withDisplay(m, at))
      .filter((m) => m.expired || (m.monthsToExpiry != null && m.monthsToExpiry <= months));
    res.json({
      success: true,
      data: {
        withinMonths: months,
        staleAfterMonths: MANDATE_STALE_MONTHS,
        methods: rows,
        expiredCount: rows.filter((r) => r.expired).length,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/cards/overview
router.get('/overview', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const at = new Date();
    const [methods, mandates] = await Promise.all([
      prisma.cardMethod.findMany({ where: { organizationId }, select: { id: true, status: true, expiryMonth: true, expiryYear: true, lastUsedAt: true, addedAt: true, networkTokenised: true, provider: true }, take: 2000 }),
      prisma.paymentMandate.groupBy({ by: ['status'], where: { organizationId }, _count: { _all: true } }),
    ]);
    const active = methods.filter((m) => m.status === 'ACTIVE');
    res.json({
      success: true,
      data: {
        stored: methods.length,
        active: active.length,
        byProvider: [...new Set(methods.map((m) => m.provider))].map((provider) => ({ provider, count: methods.filter((m) => m.provider === provider).length })),
        networkTokenised: methods.filter((m) => m.networkTokenised).length,
        expiringSoon: active.filter((m) => needsUpdator(m, at)).length,
        expired: active.filter((m) => isExpired(m, at)).length,
        mandates: Object.fromEntries(mandates.map((g) => [g.status, g._count._all])),
        // Nothing card-shaped is stored here, so the SAQ-A claim is checkable.
        pciScope: 'TOKEN_ONLY',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/cards/mandates?status=&customerId= — declared before '/:id' so the
// literal path is not swallowed by the id route.
router.get('/mandates', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    if (req.query.customerId) where.customerId = String(req.query.customerId);
    const mandates = await prisma.paymentMandate.findMany({ where, orderBy: { consentAt: 'desc' }, take: Math.min(500, Number(req.query.limit) || 100) });
    const methods = await prisma.cardMethod.findMany({ where: { organizationId, id: { in: [...new Set(mandates.map((m) => m.cardMethodId))] } } });
    const byId = new Map(methods.map((m) => [m.id, withDisplay(m)]));
    res.json({ success: true, data: mandates.map((m) => ({ ...shape(m), method: byId.get(m.cardMethodId) || null })) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/cards/:id — method with its mandate history
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const method = await prisma.cardMethod.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!method) return res.status(404).json({ success: false, message: 'Stored card not found' });
    const mandates = await prisma.paymentMandate.findMany({ where: { organizationId, cardMethodId: method.id }, orderBy: { consentAt: 'desc' } });
    const activeMandate = mandates.find((m) => m.status === 'ACTIVE') || null;
    res.json({
      success: true,
      data: {
        ...withDisplay(method),
        mandates: mandates.map(shape),
        activeMandate: activeMandate ? shape(activeMandate) : null,
        mandateCount: mandates.length,
        reusableWithoutConsent: reusableWithoutConsent(method, toMandateLike(activeMandate)),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const updateSchema = z.object({
  isDefault: z.boolean().optional(),
  status: z.enum(['ACTIVE', 'DETACHED', 'EXPIRED', 'SUSPECT']).optional(),
  expiryMonth: z.number().int().min(1).max(12).nullable().optional(),
  expiryYear: z.number().int().min(2000).max(2100).nullable().optional(),
  cardholderName: z.string().max(120).nullable().optional(),
  billingCountry: z.string().length(2).nullable().optional(),
  /** Card-updater result reference, kept for the audit trail. */
  accountUpdaterSeq: z.string().max(60).optional(),
});

// PUT /api/cards/:id — including the account-updater's new expiry
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(updateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.cardMethod.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Stored card not found' });
    const body = req.body as z.infer<typeof updateSchema>;
    const updated = await prisma.cardMethod.update({
      where: { id: existing.id },
      data: {
        ...(body.status ? { status: body.status } : {}),
        ...(body.expiryMonth !== undefined ? { expiryMonth: body.expiryMonth } : {}),
        ...(body.expiryYear !== undefined ? { expiryYear: body.expiryYear } : {}),
        ...(body.cardholderName !== undefined ? { cardholderName: body.cardholderName } : {}),
        ...(body.billingCountry !== undefined ? { billingCountry: body.billingCountry?.toUpperCase() ?? null } : {}),
        ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      },
    });
    if (body.isDefault) {
      await prisma.cardMethod.updateMany({ where: { organizationId, customerId: updated.customerId ?? null, id: { not: updated.id } }, data: { isDefault: false } });
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'CARD_METHOD_UPDATED',
      resourceType: 'CARD_METHOD',
      resourceId: updated.id,
      previousValue: { status: existing.status, expiryMonth: existing.expiryMonth, expiryYear: existing.expiryYear },
      newValue: { status: updated.status, expiryMonth: updated.expiryMonth, expiryYear: updated.expiryYear, accountUpdaterSeq: body.accountUpdaterSeq ?? null },
    });
    res.json({ success: true, data: withDisplay(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/cards/:id/detach — forget the token and close its mandates
router.post('/:id/detach', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.cardMethod.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Stored card not found' });
    const reason = String(req.body?.reason || 'CUSTOMER_REQUEST').slice(0, 120);
    const [method] = await prisma.$transaction([
      prisma.cardMethod.update({ where: { id: existing.id }, data: { status: 'DETACHED', isDefault: false } }),
      prisma.paymentMandate.updateMany({ where: { cardMethodId: existing.id, status: 'ACTIVE' }, data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: reason } }),
    ]);
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'CARD_METHOD_DETACHED',
      resourceType: 'CARD_METHOD',
      resourceId: existing.id,
      newValue: { reason },
    });
    // Forget it at the processor too: a row marked DETACHED while Stripe still
    // holds the payment method is how a card keeps getting charged after removal.
    const remote = await detachPaymentMethod({
      paymentMethodId: existing.providerToken,
      providerCustomerId: existing.providerCustomerId,
      connector: existing.provider,
    });
    res.json({
      success: true,
      data: withDisplay(method),
      message: 'Token detached; every active mandate on it is revoked.',
      providerStatus: remote.status,
      warning: remote.status === 'FAILED' ? `Detached locally, but the PSP still holds the token: ${remote.message}` : undefined,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Mandates ───────────────────────────────────────────────────────────────

const mandateSchema = z.object({
  cardMethodId: z.string().min(1),
  customerId: z.string().max(60).nullable().optional(),
  type: z.enum(MANDATE_TYPES as [string, ...string[]]).optional(),
  interval: z.enum(INTERVALS).optional(),
  amountCap: z.number().min(0).max(1e9).nullable().optional(),
  firstAmount: z.number().min(0).max(1e9).nullable().optional(),
  notificationDays: z.number().int().min(0).max(60).optional(),
  consentText: z.string().min(10).max(2000),
  consentChannel: z.enum(['WEB', 'IN_STORE', 'PHONE', 'API']).default('WEB'),
  consentAt: z.coerce.date().optional(),
  mandateReference: z.string().max(120).optional(),
});

// POST /api/cards/mandates — record the consent that makes MIT legal
router.post('/mandates', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(mandateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof mandateSchema>;
    const method = await prisma.cardMethod.findFirst({ where: { id: body.cardMethodId, organizationId } });
    if (!method) return res.status(404).json({ success: false, message: 'Stored card not found' });
    if (method.status !== 'ACTIVE') throw new HttpError(422, 'A mandate cannot be raised on a detached or expired token');
    const clash = await prisma.paymentMandate.findFirst({ where: { organizationId, cardMethodId: method.id, status: 'ACTIVE', interval: body.interval || 'MONTH' } });
    if (clash) return res.status(409).json({ success: false, message: 'An active mandate already covers that interval', data: shape(clash) });
    // Without a PSP-side mandate, MIT charges on this card will be refused even
    // though our gate says yes — raise it now unless the caller brought a reference.
    let mandateReference = body.mandateReference || null;
    let vaultWarning: string | null = null;
    if (!mandateReference && method.providerCustomerId) {
      const setup = await createSetupIntent({
        providerCustomerId: method.providerCustomerId,
        paymentMethodId: method.providerToken,
        mandateType: body.type === 'UNSPECIFIED' ? 'UNSPECIFIED' : 'RECURRING',
        consentIp: String(req.ip || ''),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
        metadata: { organizationId, cardMethodId: method.id },
        connector: method.provider,
      });
      mandateReference = setup.mandateReference ?? null;
      if (setup.status === 'FAILED') vaultWarning = `Mandate not raised at the PSP: ${setup.message}`;
    } else if (!mandateReference) {
      vaultWarning = 'This card has no PSP customer, so the mandate exists only on our side and merchant-initiated charges will fail.';
    }
    const mandate = await prisma.paymentMandate.create({
      data: {
        organizationId,
        cardMethodId: method.id,
        customerId: body.customerId ?? method.customerId ?? null,
        type: body.type || mandateTypeFor(body.interval === 'ADHOC' ? 'UNSCHEDULED_CONSENT' : 'RECURRING_SUBSCRIPTION'),
        interval: body.interval || 'MONTH',
        amountCap: body.amountCap ?? null,
        firstAmount: body.firstAmount ?? null,
        notificationDays: body.notificationDays ?? 3,
        consentText: body.consentText,
        consentAt: body.consentAt || new Date(),
        consentIp: String(req.ip || ''),
        consentChannel: body.consentChannel,
        mandateReference: mandateReference || null,
        status: 'ACTIVE',
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYMENT_MANDATE_CREATED',
      resourceType: 'PAYMENT_MANDATE',
      resourceId: mandate.id,
      newValue: { cardMethodId: mandate.cardMethodId, type: mandate.type, interval: mandate.interval, amountCap: numOrNull(mandate.amountCap) },
    });
    res.status(201).json({ success: true, data: shape(mandate), warning: vaultWarning ?? undefined });
  } catch (error) {
    handleError(error, res);
  }
});

function numOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

// POST /api/cards/mandates/:id/revoke — the customer's right, exercised for them
router.post('/mandates/:id/revoke', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.paymentMandate.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Mandate not found' });
    const reason = String(req.body?.reason || 'CUSTOMER_REVOKED').slice(0, 200);
    const updated = await prisma.paymentMandate.update({
      where: { id: existing.id },
      data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: reason },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYMENT_MANDATE_REVOKED',
      resourceType: 'PAYMENT_MANDATE',
      resourceId: existing.id,
      previousValue: { status: existing.status },
      newValue: { status: updated.status, reason },
    });
    // With no live mandate left on the card, the token must stop working at the
    // PSP as well — revoking consent and keeping a chargeable token is not the
    // same thing.
    const remaining = await prisma.paymentMandate.count({ where: { cardMethodId: existing.cardMethodId, status: 'ACTIVE' } });
    let providerStatus: string | null = null;
    if (!remaining) {
      const method = await prisma.cardMethod.findFirst({ where: { id: existing.cardMethodId, organizationId }, select: { providerToken: true, providerCustomerId: true, provider: true } });
      const remote = await detachPaymentMethod({
        paymentMethodId: method?.providerToken ?? null,
        providerCustomerId: method?.providerCustomerId ?? null,
        connector: method?.provider ?? null,
      });
      providerStatus = remote.status;
      if (remote.status === 'FAILED') {
        await prisma.cardMethod.update({ where: { id: existing.cardMethodId }, data: { status: 'SUSPECT' } }).catch(() => null);
      }
    }
    res.json({
      success: true,
      data: shape(updated),
      message: remaining
        ? 'Recurring charges on this mandate stop immediately; other mandates on the card are untouched.'
        : 'Recurring charges on this mandate stop immediately; with no mandate left the stored token was detached.',
      providerStatus,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── The gate the POS asks before it tries a card-on-file charge ────────────

const authorizeSchema = z.object({
  methodId: z.string().optional(),
  customerId: z.string().optional(),
  mandateId: z.string().optional(),
  origin: z.enum(['CIT', 'MIT']),
  chargeOrigin: z.enum(CHARGE_ORIGINS as [string, ...string[]]).optional(),
  amount: z.number().min(0).max(1e9),
  currency: z.string().length(3).optional(),
});

// POST /api/cards/authorize — decide, don't charge. The payment itself still
// goes through /api/payments with the returned token.
router.post('/authorize', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(authorizeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof authorizeSchema>;
    let method = null;
    if (body.methodId) {
      method = await prisma.cardMethod.findFirst({ where: { id: body.methodId, organizationId } });
      if (!method) return res.status(404).json({ success: false, message: 'Stored card not found' });
    } else if (body.customerId) {
      const methods = await prisma.cardMethod.findMany({ where: { organizationId, customerId: body.customerId } });
      method = selectDefaultMethod(methods, { preferNetworkToken: true });
      if (!method) return res.status(404).json({ success: false, message: 'No usable stored card for that customer' });
    } else {
      throw new HttpError(400, 'Provide methodId or customerId');
    }

    const mandate = body.mandateId
      ? await prisma.paymentMandate.findFirst({ where: { id: body.mandateId, organizationId } })
      : await prisma.paymentMandate.findFirst({ where: { cardMethodId: method.id, organizationId, status: 'ACTIVE' }, orderBy: { consentAt: 'desc' } });
    if (body.mandateId && !mandate) return res.status(404).json({ success: false, message: 'Mandate not found' });

    const verdict = authorizeCharge({
      method,
      mandate: toMandateLike(mandate),
      origin: body.origin,
      chargeOrigin: body.chargeOrigin as ChargeOrigin | undefined,
      amount: body.amount,
      currency: body.currency,
      expectedCustomerId: body.customerId ?? null,
      methodCustomerId: (method as { customerId?: string | null }).customerId ?? null,
    });
    // A CIT that succeeds here is the moment to capture consent for what comes
    // after it, so surface the text rather than making the cashier improvise.
    res.json({
      success: verdict.ok,
      data: {
        ...verdict,
        method: withDisplay(method),
        mandate: mandate ? shape(mandate) : null,
        suggestedConsentText: !verdict.ok && verdict.code === 'NO_MANDATE'
          ? consentTextFor({
            merchantName: await orgName(organizationId),
            amount: body.amount,
            interval: 'MONTH',
            type: mandateTypeFor((body.chargeOrigin || 'RECURRING_SUBSCRIPTION') as ChargeOrigin),
          })
          : null,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
