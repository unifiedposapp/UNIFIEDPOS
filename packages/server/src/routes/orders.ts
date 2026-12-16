import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware } from '../middleware/auth.js';
import { requirePaymentPermission } from '../middleware/paymentPermission.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { RegisterRequest, requireUnlockedRegister } from '../middleware/registerAccess.js';
import { createAuditEvent } from '../utils/audit.js';
import { normalizePaymentMethod, isGatewayMethod } from '../data/paymentMethods.js';
import { refundCharge } from '../services/paymentProvider.js';
import { computeOrderTotals, planGiftCardDeduction, planStoreCreditDeduction, round2 } from '../services/moneyMath.js';
import { normalizeQuantity } from '../services/units.js';
import { planPromotions, type PromotionLike } from '../services/promotions.js';
import { depleteForOrder } from '../services/depletion.js';
import { isStockTracked, reconcileProductAvailability } from '../services/inventoryAvailability.js';

const router = Router();

const orderItemSchema = z.object({
  productId: z.string(),
  variantId: z.string().optional(),
  // Fractional on purpose: 0.375 kg of bananas is one sale, not zero. The unit
  // of the product decides whether a decimal is legitimate (services/units.ts).
  quantity: z.number().positive().max(1_000_000),
  unitPrice: z.number(),
  discountAmt: z.number().optional(),
  notes: z.string().optional(),
  uom: z.string().optional(),
  weighed: z.boolean().optional(),
});

const createOrderSchema = z.object({
  items: z.array(orderItemSchema).min(1),
  customerId: z.string().optional(),
  paymentMethod: z.string().optional(),
  amountPaid: z.number().optional(),
  giftCardNumber: z.string().optional(),
  payments: z.array(z.object({
    method: z.string(),
    amount: z.number(),
    giftCardNumber: z.string().optional(),
  })).optional(),
  notes: z.string().optional(),
  status: z.enum(['DRAFT', 'HELD']).optional(),
  couponCode: z.string().optional(),
  discount: z.number().min(0).optional(),
  discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(),
  channel: z.string().optional(),
  fulfillmentType: z.string().optional(),
  tipAmount: z.number().optional(),
  serviceCharge: z.number().optional(),
  // Auto-apply promotions at the till unless the register explicitly opted out.
  applyPromotions: z.boolean().optional(),
  // Age-restricted baskets settle only against a recorded verification.
  ageVerificationId: z.string().optional(),
});

// Roles that may see (and pull back) tickets held on somebody else's drawer.
const SUPERVISOR_ROLES = ['OWNER', 'ADMIN', 'MANAGER'];

/**
 * Load an order that the caller is entitled to change, answering 404/403 for them
 * when they are not. Two rules, both part of "each cashier's register is their
 * own": the ticket must live in the caller's business (a guessed uuid can never
 * reach another tenant's order), and a sale sitting on a drawer another cashier
 * still has OPEN belongs to that drawer — a colleague cannot cancel, hold, refund
 * or re-status it out from under them. Once the shift is closed, normal
 * reconciliation work is possible again, and supervisors are never blocked.
 */
async function loadMutableOrder(req: RegisterRequest, res: Response): Promise<any | null> {
  const order = await prisma.order.findFirst({
    where: { id: String(req.params.id), organizationId: req.user!.organizationId! },
  });
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return null;
  }
  const isSupervisor = SUPERVISOR_ROLES.includes(String(req.user!.role));
  if (!isSupervisor && order.sessionId && order.employeeId !== req.user!.employeeId) {
    const session = await prisma.registerSession.findUnique({
      where: { id: order.sessionId },
      select: { status: true },
    });
    if (session?.status === 'OPEN') {
      res.status(403).json({
        success: false,
        code: 'FOREIGN_REGISTER',
        message: 'This order belongs to another cashier\'s open register',
      });
      return null;
    }
  }
  return order;
}

// GET /api/orders
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { status, search, limit = '50' } = req.query;
    const where: any = { organizationId: req.user!.organizationId };
    
    if (status) where.status = String(status);
    if (search) {
      where.OR = [
        { orderNumber: { contains: String(search) } },
        { customer: { name: { contains: String(search), mode: 'insensitive' } } },
      ];
    }
    
    const orders = await prisma.order.findMany({
      where,
      include: {
        items: true,
        payments: true,
        customer: true,
        employee: { include: { user: { select: { name: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
    });
    
    res.json({ success: true, data: orders });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/orders/held - List held orders (must precede /:id to avoid param capture)
// A cashier only ever sees the tickets parked on THEIR OWN drawer; recalling a
// colleague's held order would move that sale onto this cash drawer and corrupt
// the other cashier's count, so held tickets are private unless you supervise.
router.get('/held', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const ownOnly = !SUPERVISOR_ROLES.includes(String(req.user!.role));
    const orders = await prisma.order.findMany({
      where: {
        organizationId: req.user!.organizationId,
        status: 'HELD',
        ...(ownOnly ? { employeeId: req.user!.employeeId } : {}),
      },
      include: { items: true, customer: true },
      orderBy: { updatedAt: 'desc' },
    });
    res.json({ success: true, data: orders });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/orders/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const order = await prisma.order.findFirst({
      where: { id: String(req.params.id), organizationId: req.user!.organizationId! },
      include: {
        items: true,
        payments: true,
        discounts: true,
        taxes: true,
        fulfillments: true,
        refunds: true,
        customer: true,
        employee: { include: { user: { select: { name: true } } } },
      },
    });
    
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    res.json({ success: true, data: order });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/orders - Create order
// `requireUnlockedRegister` is what makes the lock screen real: while the
// caller's drawer is locked, every sale on that session is refused with 423
// (see middleware/registerAccess.ts).
router.post('/', authMiddleware, requireUnlockedRegister, validateRequest(createOrderSchema), async (req: RegisterRequest, res: Response) => {
  try {
    const { items, customerId, paymentMethod, amountPaid, giftCardNumber, payments, notes, status, couponCode, discount, discountType, channel, fulfillmentType, tipAmount, serviceCharge, applyPromotions, ageVerificationId } = req.body;
    
    // Get default location for organization
    const location = await prisma.location.findFirst({
      where: { organizationId: req.user!.organizationId },
    });
    
    if (!location) return res.status(400).json({ success: false, message: 'No location configured' });

    // Tenant-scope every referenced record: a guessed product or customer id
    // from another business must never be attached to this order.
    if (customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, organizationId: req.user!.organizationId! },
        select: { id: true },
      });
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    // Bind the sale to the drawer it is rung on. The session was resolved by the
    // lock middleware from the CALLER's token, so an order can never be parked on
    // another cashier's session — and closing that session now counts every sale
    // that belongs to it (§7 drawer reconciliation).
    const session = req.registerSession ?? null;
    let activeLocationId = location.id;
    if (session?.registerId) {
      const register = await prisma.register.findFirst({
        where: { id: session.registerId, organizationId: req.user!.organizationId! },
        select: { locationId: true },
      });
      if (register?.locationId) activeLocationId = register.locationId;
    }
    
    // Build persisted line items; order-level totals are computed by the pure,
    // unit-tested moneyMath module below (§10/§34).
    const orderItems = items.map((item: any) => {
      const discount = item.discountAmt || 0;
      const lineTotal = item.unitPrice * item.quantity - discount;
      return {
        productId: item.productId,
        variantId: item.variantId,
        productName: '', // Will be filled from product
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discountAmt: discount,
        taxAmt: 0,
        totalAmount: lineTotal,
        notes: item.notes,
      };
    });
    
    // Get product names
    const productIds = items.map((i: any) => i.productId);
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, organizationId: req.user!.organizationId! },
    });
    if (products.length !== new Set(productIds).size) {
      return res.status(400).json({ success: false, message: 'One or more products are not available' });
    }
    
    const productMap = new Map(products.map(p => [p.id, p]));

    // Automatic availability gate: refuse to oversell a stock-tracked product
    // (a stale cart adding the last unit twice, a race across tills). Gated by
    // the org's sync switch and only applied to products that actually carry
    // balances, so composed/menu items drawn from ingredients are unaffected.
    {
      const orgSettings = await prisma.storeSettings.findUnique({
        where: { organizationId: req.user!.organizationId! },
        select: { autoAvailabilitySync: true },
      });
      if (orgSettings?.autoAvailabilitySync !== false) {
        const requestedByProduct = new Map<string, number>();
        for (const it of items as any[]) {
          requestedByProduct.set(it.productId, (requestedByProduct.get(it.productId) || 0) + Number(it.quantity));
        }
        for (const [pid, qty] of requestedByProduct) {
          const prod = productMap.get(pid);
          if (!prod || !isStockTracked(prod.type, prod.trackInventory)) continue;
          const bs = await prisma.inventoryBalance.findMany({ where: { productId: pid }, select: { quantity: true, reserved: true } });
          if (!bs.length) continue; // never stock-tracked at any location
          const net = bs.reduce((s, b) => s + b.quantity - b.reserved, 0);
          if (net + 1e-6 < qty) {
            return res.status(409).json({ success: false, message: `"${prod.name}" is out of stock (only ${net} available)` });
          }
        }
      }
    }

    // A weighed line is legal only on a product that sells by a fractional
    // amount. An each-only product carrying 0.375 is a mis-keyed scale, not a
    // sale, so the same rule the cart enforces is applied again at commit time.
    for (const oi of orderItems as any[]) {
      const product = productMap.get(oi.productId)!;
      const uom = String(product.unitOfMeasure ?? 'EACH');
      const verdict = normalizeQuantity(oi.quantity, uom as any, product.isWeighed);
      if (!verdict.ok) {
        return res.status(400).json({
          success: false,
          code: verdict.reason,
          productId: product.id,
          message: `${product.name}: invalid quantity (${verdict.reason})`,
        });
      }
      oi.quantity = verdict.quantity;
      oi.uom = uom;
      oi.weighed = Boolean(product.isWeighed);
      oi.productName = product.name;
      oi.totalAmount = round2(oi.unitPrice * verdict.quantity - oi.discountAmt);
    }

    // ── Age gate (alcohol, tobacco, pharmacy) ──
    // Product-level restriction is authoritative: the store setting only supplies
    // the default age. A basket that needs a check cannot be rung without one.
    const shopSettings = await prisma.storeSettings.findUnique({
      where: { organizationId: req.user!.organizationId! },
      select: { ageVerificationEnabled: true, ageVerificationMinAge: true },
    });
    const ageRestrictedProducts = products.filter((p) => p.ageRestricted);
    const requiredMinAge = ageRestrictedProducts.length
      ? Math.max(...ageRestrictedProducts.map((p) => Number(p.minAge ?? shopSettings?.ageVerificationMinAge ?? 18)))
      : 0;

    if (ageRestrictedProducts.length > 0) {
      if (!ageVerificationId) {
        return res.status(403).json({
          success: false,
          code: 'AGE_VERIFICATION_REQUIRED',
          minAge: requiredMinAge,
          items: ageRestrictedProducts.map((p) => ({ id: p.id, name: p.name, minAge: Number(p.minAge ?? requiredMinAge) })),
          message: `This basket contains an age-restricted item (${requiredMinAge}+). Check ID and record the verification.`,
        });
      }

      const verification = await prisma.ageVerification.findFirst({
        where: { id: ageVerificationId, organizationId: req.user!.organizationId! },
      });
      if (!verification) return res.status(404).json({ success: false, message: 'Age verification not found' });
      if (!verification.passed) {
        return res.status(403).json({ success: false, code: 'AGE_CHECK_FAILED', message: 'The recorded verification did not pass' });
      }
      if (verification.minAge < requiredMinAge) {
        return res.status(403).json({
          success: false,
          code: 'AGE_CHECK_INSUFFICIENT',
          message: `The recorded verification covers ${verification.minAge}+ but this basket requires ${requiredMinAge}+`,
        });
      }
    }

    // ── Auto-apply promotions (§19) ──
    // Runs before tax so the discount sits inside the taxable amount, which is
    // how a retail discount is taxed everywhere. The allocation lands on the
    // lines as `discountAmt` so the receipt and the order agree to the cent.
    let appliedPromotions: { applied: unknown[]; perLine: Record<string, number> } | null = null;
    let promoTotal = 0;
    if (applyPromotions !== false) {
      const rows = await prisma.promotion.findMany({
        where: { organizationId: req.user!.organizationId!, isActive: true, autoApply: true },
        orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
        take: 200,
      });

      if (rows.length > 0) {
        const promotions: PromotionLike[] = rows.map((row) => ({
          id: row.id,
          name: row.name,
          type: row.type,
          value: Number(row.value),
          rule: (row.rule ?? null) as PromotionLike['rule'],
          minPurchase: row.minPurchase === null ? null : Number(row.minPurchase),
          maxDiscount: row.maxDiscount === null ? null : Number(row.maxDiscount),
          applicableProducts: row.applicableProducts ?? [],
          autoApply: row.autoApply,
          priority: row.priority,
          stackable: row.stackable,
          daysOfWeek: row.daysOfWeek ?? [],
          startMinute: row.startMinute,
          endMinute: row.endMinute,
          channels: row.channels ?? [],
          startDate: row.startDate,
          endDate: row.endDate,
          isActive: row.isActive,
        }));

        const plan = planPromotions(
          promotions,
          (orderItems as any[]).map((oi) => ({
            productId: oi.productId,
            categoryId: productMap.get(oi.productId)?.categoryId ?? null,
            quantity: oi.quantity,
            unitPrice: oi.unitPrice,
          })),
          { now: new Date(), channel: String(channel ?? 'IN_STORE').toUpperCase() },
        );

        if (plan.applied.length > 0) {
          // `perLine` is per product, so two lines of the same SKU share the pool
          // instead of each claiming the full allocation.
          const remaining: Record<string, number> = { ...plan.perLine };
          for (const oi of orderItems as any[]) {
            const available = remaining[oi.productId] ?? 0;
            if (available <= 0) continue;
            const lineValue = round2(oi.unitPrice * oi.quantity - oi.discountAmt);
            const extra = round2(Math.min(available, Math.max(0, lineValue)));
            if (extra <= 0) continue;
            oi.discountAmt = round2(oi.discountAmt + extra);
            oi.totalAmount = round2(oi.unitPrice * oi.quantity - oi.discountAmt);
            remaining[oi.productId] = round2(available - extra);
          }
          promoTotal = round2(plan.totalDiscount);
          appliedPromotions = { applied: plan.applied, perLine: plan.perLine };
        }
      }
    }

    // A composed product (one with a recipe) does not decrement its own balance:
    // its ingredients leave the shelf instead. Depleting both would halve stock on
    // every plate sold.
    const composedRecipes = await prisma.recipe.findMany({
      where: {
        organizationId: req.user!.organizationId!,
        isActive: true,
        productId: { in: [...new Set((orderItems as any[]).map((o) => o.productId))] },
      },
      select: { productId: true },
    });
    const composedIds = new Set(composedRecipes.map((r) => r.productId));
    const isPaidOrder = status === 'PAID' || Boolean(payments?.length) || Boolean(paymentMethod);
    
    // Calculate tax
    const org = await prisma.organization.findUnique({
      where: { id: req.user!.organizationId! },
    });
    const taxRate = Number(org?.taxRate || 0);
    // Pure, unit-tested order math (subtotal → tax → total), rounded to 2dp.
    // An order-level discount (the POS "Discount" action) reduces the taxable
    // subtotal exactly as the register displays it, and is persisted so the
    // receipt and the payment can never disagree.
    const { subtotal } = computeOrderTotals(orderItems as any[], taxRate);
    const requestedDiscount = Number(discount) || 0;
    const orderDiscount = discountType === 'PERCENTAGE'
      ? round2(subtotal * (Math.min(100, requestedDiscount) / 100))
      : round2(Math.min(subtotal, Math.max(0, requestedDiscount)));
    const taxableAmount = round2(subtotal - orderDiscount);
    const taxAmount = round2(taxableAmount * (taxRate / 100));
    const totalAmount = round2(taxableAmount + taxAmount);

    // A sale may only be marked paid when the tendered amount actually covers
    // the total; otherwise the register would record a short payment as PAID.
    if (payments && payments.length > 0) {
      const tendered = payments.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
      if (tendered + 0.005 < totalAmount) {
        return res.status(400).json({ success: false, message: 'Payment does not cover the order total' });
      }
    } else if (paymentMethod && amountPaid !== undefined && Number(amountPaid) + 0.005 < totalAmount) {
      return res.status(400).json({ success: false, message: 'Payment does not cover the order total' });
    }
    
    // Generate order number
    const orderCount = await prisma.order.count({
      where: { organizationId: req.user!.organizationId },
    });
    const orderNumber = `ORD-${Date.now()}-${orderCount + 1}`;
    
    // Create order + settle payment + decrement inventory atomically. The
    // transaction client is named `prisma` to shadow the module import, so every
    // write below runs inside ONE transaction. A thrown HttpError rolls the whole
    // thing back, so the register can never record a payment without deducting
    // stored value or decrementing stock (§34 transactional database rules).
    const orderId = await prisma.$transaction(async (prisma) => {
    const order = await prisma.order.create({
      data: {
        orderNumber,
        organizationId: req.user!.organizationId!,
        locationId: activeLocationId,
        registerId: session?.registerId,
        sessionId: session?.id,
        employeeId: req.user!.employeeId,
        customerId,
        subtotal,
        discountAmount: orderDiscount,
        taxAmount,
        totalAmount,
        tipAmount: tipAmount || 0,
        serviceCharge: serviceCharge || 0,
        notes,
        status: status || 'DRAFT',
        channel: channel || 'IN_STORE',
        couponCode: couponCode || null,
        fulfillmentType: fulfillmentType || 'PICKUP',
        // Audit trail: which promotions priced this basket, and that the age gate
        // was passed at the moment of sale (not on a later reconciliation).
        appliedPromotions: (appliedPromotions ?? undefined) as any,
        ageVerifiedAt: ageRestrictedProducts.length > 0 ? new Date() : null,
        ageVerifiedBy: ageRestrictedProducts.length > 0 ? req.user!.employeeId ?? null : null,
        items: { create: orderItems },
      },
      include: { items: true, payments: true, customer: true },
    });
    
    // If payment provided, process it
    if (payments && payments.length > 0) {
      // Split payments: process each payment method
      for (const pmt of payments) {
        // Fold aliases + upper-case to the canonical catalog id.
        const pmtMethod = normalizePaymentMethod(pmt.method) || String(pmt.method).toUpperCase();
        if (pmtMethod === 'GIFT_CARD') {
          // Deduct from gift card (pure plan → applied inside this transaction).
          const giftCard = await prisma.giftCard.findFirst({
            where: { organizationId: req.user!.organizationId!, cardNumber: pmt.giftCardNumber, status: 'ACTIVE' },
          });
          const gcPlan = giftCard ? planGiftCardDeduction(Number(giftCard.balance), pmt.amount) : null;
          if (!giftCard || !gcPlan || !gcPlan.ok) {
            throw new HttpError(400, 'Insufficient gift card balance');
          }
          await prisma.giftCard.update({
            where: { id: giftCard.id },
            data: { balance: gcPlan.newBalance, lastUsedAt: new Date(), status: gcPlan.status },
          });
        } else if (pmtMethod === 'STORE_CREDIT') {
          // Deduct from store credit (pure plan → applied inside this transaction).
          const credit = await prisma.storeCredit.findFirst({
            where: { organizationId: req.user!.organizationId!, customerId: customerId || '', status: 'ACTIVE' },
          });
          const scPlan = credit
            ? planStoreCreditDeduction([{ id: credit.id, balance: Number(credit.balance) }], pmt.amount)
            : null;
          if (!credit || !scPlan || !scPlan.ok) {
            throw new HttpError(400, 'Insufficient store credit');
          }
          for (const alloc of scPlan.allocations) {
            await prisma.storeCredit.update({
              where: { id: alloc.id },
              data: { balance: alloc.newBalance, lastUsedAt: new Date(), status: alloc.status },
            });
          }
        }

        const payment = await prisma.payment.create({
          data: {
            orderId: order.id,
            method: pmtMethod,
            amount: pmt.amount,
            status: 'COMPLETED',
          },
        });

        // Create payment transaction record (§10)
        await prisma.paymentTransaction.create({
          data: {
            organizationId: req.user!.organizationId!,
            paymentId: payment.id,
            type: 'CAPTURED',
            amount: pmt.amount,
            status: 'COMPLETED',
          },
        });
      }

      // Update order status
      await prisma.order.update({
        where: { id: order.id },
        data: { status: 'PAID' },
      });
    } else if (paymentMethod && amountPaid) {
      // Legacy single payment — normalise to the canonical catalog id.
      const singleMethod = normalizePaymentMethod(paymentMethod) || String(paymentMethod).toUpperCase();

      // Redeem stored-value tenders against their balances before recording the payment.
      if (singleMethod === 'GIFT_CARD') {
        if (!giftCardNumber) {
          throw new HttpError(400, 'Gift card number is required');
        }
        const giftCard = await prisma.giftCard.findFirst({
          where: { organizationId: req.user!.organizationId!, cardNumber: giftCardNumber, status: 'ACTIVE' },
        });
        if (!giftCard) {
          throw new HttpError(404, 'Gift card not found or inactive');
        }
        if (giftCard.expiresAt && giftCard.expiresAt.getTime() < Date.now()) {
          throw new HttpError(400, 'Gift card has expired');
        }
        const gcPlan = planGiftCardDeduction(Number(giftCard.balance), amountPaid);
        if (!gcPlan.ok) {
          throw new HttpError(400, 'Insufficient gift card balance');
        }
        await prisma.giftCard.update({
          where: { id: giftCard.id },
          data: { balance: gcPlan.newBalance, lastUsedAt: new Date(), status: gcPlan.status },
        });
      } else if (singleMethod === 'STORE_CREDIT') {
        if (!customerId) {
          throw new HttpError(400, 'A customer is required to redeem store credit');
        }
        const credits = await prisma.storeCredit.findMany({
          where: { organizationId: req.user!.organizationId!, customerId, status: 'ACTIVE' },
          orderBy: { createdAt: 'asc' }, // FIFO — consume the oldest credit first
        });
        const scPlan = planStoreCreditDeduction(
          credits.map((c) => ({ id: c.id, balance: Number(c.balance) })),
          amountPaid,
        );
        if (!scPlan.ok) {
          if (scPlan.reason === 'NO_CREDIT') {
            throw new HttpError(404, 'No active store credit for this customer');
          }
          throw new HttpError(400, `Insufficient store credit balance (available $${scPlan.available.toFixed(2)})`);
        }
        for (const alloc of scPlan.allocations) {
          await prisma.storeCredit.update({
            where: { id: alloc.id },
            data: { balance: alloc.newBalance, lastUsedAt: new Date(), status: alloc.status },
          });
        }
      }

      const payment = await prisma.payment.create({
        data: {
          orderId: order.id,
          method: singleMethod,
          amount: amountPaid,
          status: 'COMPLETED',
        },
      });

      // Create payment transaction record (§10)
      await prisma.paymentTransaction.create({
        data: {
          organizationId: req.user!.organizationId!,
          paymentId: payment.id,
          type: 'CAPTURED',
          amount: amountPaid,
          status: 'COMPLETED',
        },
      });

      // Update order status
      await prisma.order.update({
        where: { id: order.id },
        data: { status: 'PAID' },
      });
    }
    
    // Update inventory (only if order was paid). A composed product is skipped:
    // `depleteForOrder` below draws its ingredients instead.
    if (status === 'PAID' || payments || paymentMethod) {
      for (const item of orderItems as any[]) {
        if (composedIds.has(item.productId)) continue;
        const inventory = await prisma.inventoryBalance.findUnique({
          where: {
            productId_locationId: {
              productId: item.productId,
              locationId: activeLocationId,
            },
          },
        });
        
        if (inventory) {
          await prisma.inventoryBalance.update({
            where: { id: inventory.id },
            data: { quantity: { decrement: item.quantity } },
          });
          
          await prisma.inventoryMovement.create({
            data: {
              balanceId: inventory.id,
              type: 'SALE',
              quantity: -item.quantity,
              reference: order.id,
              performedBy: req.user!.employeeId,
            },
          });

          // A sale can empty the shelf: re-derive sellability for this product.
          await reconcileProductAvailability(item.productId);
        }
      }
      
      // Update customer totals
      if (customerId) {
        const customerOrders = await prisma.order.count({
          where: { customerId, status: { in: ['PAID', 'COMPLETED'] } },
        });
        const customerTotal = await prisma.order.aggregate({
          where: { customerId, status: { in: ['PAID', 'COMPLETED'] } },
          _sum: { totalAmount: true },
        });
        
        await prisma.customer.update({
          where: { id: customerId },
          data: {
            totalOrders: customerOrders,
            totalSpent: Number(customerTotal._sum?.totalAmount || 0),
            averageOrderValue: customerOrders > 0 ? Number(customerTotal._sum?.totalAmount || 0) / customerOrders : 0,
          },
        });
      }
      
      // Audit event
      await createAuditEvent({
        organizationId: req.user!.organizationId!,
        actorId: req.user!.employeeId,
        action: 'ORDER_CREATED',
        resourceType: 'ORDER',
        resourceId: order.id,
        newValue: { orderId: order.id, total: totalAmount, items: items.length, promotionDiscount: promoTotal, ageVerified: ageRestrictedProducts.length > 0 },
      });
    }
    
    return order.id;
    }, { timeout: 15000, maxWait: 5000 });

    // Recipe depletion runs after the sale is committed: a kitchen that has not
    // finished entering recipes must still be able to sell the dish.
    if (isPaidOrder && composedIds.size > 0) {
      const soldLines = (orderItems as any[])
        .filter((oi) => composedIds.has(oi.productId))
        .map((oi) => ({ productId: oi.productId, quantity: Number(oi.quantity) }));
      await depleteForOrder(
        req.user!.organizationId!,
        activeLocationId,
        soldLines,
        orderNumber,
        req.user!.employeeId ?? null,
      ).catch(() => undefined);
    }

    const result = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, payments: true, customer: true },
    });
    
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/orders/:id/status
router.put('/:id/status', authMiddleware, requireUnlockedRegister, async (req: RegisterRequest, res: Response) => {
  try {
    const { status } = req.body;
    if (!(await loadMutableOrder(req, res))) return;
    const order = await prisma.order.update({
      where: { id: String(req.params.id) },
      data: { status },
      include: { items: true, payments: true },
    });
    
    await createAuditEvent({
      organizationId: req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: `ORDER_${status.toUpperCase()}`,
      resourceType: 'ORDER',
      resourceId: order.id,
    });
    
    res.json({ success: true, data: order });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/orders/:id/cancel
router.post('/:id/cancel', authMiddleware, requireUnlockedRegister, async (req: RegisterRequest, res: Response) => {
  try {
    if (!(await loadMutableOrder(req, res))) return;
    const order = await prisma.order.update({
      where: { id: String(req.params.id) },
      data: { status: 'CANCELLED' },
    });
    
    await createAuditEvent({
      organizationId: req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: 'ORDER_CANCELLED',
      resourceType: 'ORDER',
      resourceId: order.id,
    });
    
    res.json({ success: true, data: order });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/orders/:id/refund
router.post('/:id/refund', authMiddleware, requireUnlockedRegister, requirePaymentPermission('REFUND'), async (req: RegisterRequest, res: Response) => {
  try {
    const loaded = await loadMutableOrder(req, res);
    if (!loaded) return;

    // No amount means "refund the whole order", which is what the Back Office
    // button asks for. Refunds are allocated across the order's captured
    // payments, oldest first, and each one is recorded against its payment so
    // the order and payment states can never drift apart.
    const orderTotal = Number(loaded.totalAmount);
    const requested = req.body?.amount;
    const amount = requested === undefined || requested === null ? orderTotal : Number(requested);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Refund amount must be greater than zero' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const refundMethod = typeof req.body?.method === 'string' ? req.body.method : 'ORIGINAL';

    const payments = await prisma.payment.findMany({
      where: {
        orderId: loaded.id,
        status: { in: ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED', 'PARTIALLY_REFUNDED'] },
      },
      include: { refunds: true },
      orderBy: { createdAt: 'asc' },
    });
    const refundable = payments.reduce(
      (sum, p) => sum + Math.max(0, Number(p.amount) - p.refunds.reduce((s, r) => s + Number(r.amount), 0)),
      0,
    );
    if (amount > refundable + 0.005) {
      return res.status(400).json({ success: false, message: 'Refund exceeds the refundable payment amount' });
    }

    let remaining = Math.round(amount * 100) / 100;
    for (const payment of payments) {
      if (remaining <= 0) break;
      const alreadyRefunded = payment.refunds.reduce((s, r) => s + Number(r.amount), 0);
      const available = Math.max(0, Number(payment.amount) - alreadyRefunded);
      const refundAmount = Math.round(Math.min(available, remaining) * 100) / 100;
      if (refundAmount <= 0) continue;

      // Card money must move back through the gateway before the internal
      // refund record is written, mirroring POST /api/payments/refund.
      let gatewayRef: string | undefined;
      if (isGatewayMethod(payment.method) && payment.reference) {
        const gw = await refundCharge({
          reference: payment.reference,
          amount: refundAmount,
          currency: payment.currency || 'USD',
          reason,
          // Reverse each payment at the gateway that authorised it, not whichever
          // connector is configured today.
          connector: payment.provider,
          idempotencyKey: `${payment.id}:${alreadyRefunded}:${refundAmount}`,
        });
        if (gw.status === 'FAILED') {
          return res.status(502).json({ success: false, message: gw.message || 'Gateway refund failed' });
        }
        gatewayRef = gw.reference;
      }

      await prisma.$transaction(async (tx) => {
        const refund = await tx.refund.create({
          data: {
            organizationId: req.user!.organizationId!,
            orderId: loaded.id,
            paymentId: payment.id,
            customerId: loaded.customerId,
            amount: refundAmount,
            reason,
            method: refundMethod,
            status: 'PROCESSED',
            processedAt: new Date(),
            processedBy: req.user!.employeeId,
          },
        });
        const newPaymentStatus =
          alreadyRefunded + refundAmount >= Number(payment.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
        await tx.payment.update({ where: { id: payment.id }, data: { status: newPaymentStatus } });
        await tx.accountingEntry.create({
          data: {
            organizationId: req.user!.organizationId!,
            type: 'REFUND',
            referenceType: 'REFUND',
            referenceId: refund.id,
            amount: -refundAmount,
            description: `Order ${loaded.orderNumber} refund${gatewayRef ? ` (${gatewayRef})` : ''}`,
            status: 'POSTED',
          },
        });
      });
      remaining = Math.round((remaining - refundAmount) * 100) / 100;
    }

    // Derive the order state from everything refunded so far, not from the
    // amount on this one request, so successive partials converge on REFUNDED.
    const refunds = await prisma.refund.aggregate({
      where: { orderId: loaded.id, status: 'PROCESSED' },
      _sum: { amount: true },
    });
    const totalRefunded = Number(refunds._sum.amount || 0);
    const updated = await prisma.order.update({
      where: { id: loaded.id },
      data: { status: totalRefunded >= orderTotal - 0.005 ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
    });

    await createAuditEvent({
      organizationId: req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: 'REFUND_CREATED',
      resourceType: 'ORDER',
      resourceId: updated.id,
      newValue: { amount, reason, totalRefunded },
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/orders/:id/hold - Hold/suspend order
router.put('/:id/hold', authMiddleware, requireUnlockedRegister, async (req: RegisterRequest, res: Response) => {
  try {
    if (!(await loadMutableOrder(req, res))) return;
    const order = await prisma.order.update({
      where: { id: String(req.params.id) },
      data: { status: 'HELD' },
    });
    
    await createAuditEvent({
      organizationId: req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: 'ORDER_HELD',
      resourceType: 'ORDER',
      resourceId: order.id,
    });
    
    res.json({ success: true, data: order });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/orders/:id/recall - Recall held order
router.put('/:id/recall', authMiddleware, requireUnlockedRegister, async (req: RegisterRequest, res: Response) => {
  try {
    const order = await loadMutableOrder(req, res);
    if (!order) return;
    if (order.status !== 'HELD') {
      return res.status(400).json({ success: false, message: 'Order is not on hold' });
    }

    // Pulling a ticket back onto a register moves its cash there, so a cashier
    // may only recall a ticket they parked themselves (supervisors may resolve
    // a colleague's ticket at end of shift).
    if (!SUPERVISOR_ROLES.includes(String(req.user!.role)) && order.employeeId !== req.user!.employeeId) {
      return res.status(403).json({ success: false, message: 'This held order belongs to another cashier' });
    }
    
    const updated = await prisma.order.update({
      where: { id: String(req.params.id) },
      data: { status: 'DRAFT' },
    });
    
    await createAuditEvent({
      organizationId: req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: 'ORDER_RECALLED',
      resourceType: 'ORDER',
      resourceId: order.id,
    });
    
    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
