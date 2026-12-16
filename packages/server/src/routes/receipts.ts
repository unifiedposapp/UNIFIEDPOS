import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware } from '../middleware/auth.js';
import { handleError } from '../middleware/error.js';
import { complianceFor, receiptFooterFor } from '../data/complianceProfiles.js';
import { cardViewsForPayments } from '../services/cardLedger.js';
import { receiptCompletenessReport } from '../services/receiptCardData.js';
import { sendEmail, appBaseUrl } from '../services/email.js';
import { sendSms } from '../services/sms.js';
import { getJwtSecret } from '../services/crypto.js';

const router = Router();

// ─── Receipt delivery (§ checkout) ───────────────────────────────────────────
// A purchase receipt can be handed to the customer five ways, matching the modern
// POS standard (Square / Shopify / Toast / Clover / Lightspeed):
//   • Print        — thermal ESC/POS or browser/PDF on the receipt screen (client)
//   • Email        — POST /:orderId/email  (reuses services/email.ts)
//   • Text (SMS)   — POST /:orderId/sms    (reuses services/sms.ts, Twilio)
//   • QR / digital — POST /:orderId/share mints a signed link; GET /public/:token
//                    serves it with no login so a customer can scan and view it
//   • No receipt   — a pure client choice (nothing to persist)
// The email/SMS/share routes are authenticated and tenant-scoped; only the signed
// /public/:token GET is open, and it returns the CUSTOMER copy (no merchant cost).

const ORDER_INCLUDE = {
  items: { include: { product: true } },
  payments: true,
  customer: true,
  employee: { include: { user: { select: { name: true, email: true } } } },
  location: true,
  register: true,
} as const;

type Copy = 'customer' | 'merchant';

function loadOrderScoped(orderId: string, orgId: string) {
  return prisma.order.findFirst({
    where: { id: String(orderId), organizationId: orgId },
    include: ORDER_INCLUDE,
  });
}

/** Build the receipt payload for an order. `merchant` adds cost/verification lines. */
async function buildReceiptData(order: any, orgId: string, copy: Copy) {
  const settings = await prisma.storeSettings.findFirst({ where: { organizationId: orgId } });
  const merchant = copy === 'merchant';

  const subtotal = Number(order.subtotal);
  const tax = Number(order.taxAmount);
  const discount = Number(order.discountAmount);
  const total = Number(order.totalAmount);
  const tip = Number(order.tipAmount);
  const paid = order.payments.reduce((sum: number, p: any) => sum + Number(p.amount), 0);
  const change = paid - total;
  const currencySymbol =
    String(order.currency || 'USD') === 'USD' ? '$' : `${String(order.currency || 'USD')} `;

  // Processor-grade card data: approval code, masked PAN, entry mode, AID, TVR,
  // terminal and descriptor the networks require on a card-present slip. Cost and
  // verification lines appear on the merchant copy only.
  const cardViews = await cardViewsForPayments(
    String(orgId),
    order.payments.map((p: any) => ({
      id: p.id,
      method: p.method,
      amount: p.amount,
      currency: p.currency,
      createdAt: p.createdAt,
      tipAmount: p.tipAmount == null ? null : Number(p.tipAmount),
    })),
    {
      merchantName: settings?.storeName || order.location?.name || null,
      merchantAddress: settings?.address || order.location?.address || null,
      currencySymbol,
      showMerchantCost: merchant,
      includeVerification: merchant,
    },
  );
  const blocks = [...cardViews.values()].map((v: any) => v.card);
  const primary = blocks.find((b: any) => b.cardPresent) ?? blocks[0] ?? null;

  return {
    storeName: settings?.storeName || 'POS Store',
    storeAddress: settings?.address || order.location?.address || '',
    storePhone: settings?.phone || order.location?.phone || '',
    storeEmail: settings?.email || '',

    orderNumber: order.orderNumber,
    orderDate: order.createdAt.toISOString(),
    orderStatus: order.status,

    locationName: order.location?.name || '',
    registerName: order.register?.name || '',
    cashierName: order.employee?.user.name || 'N/A',

    customerName: order.customer?.name || 'Walk-in Customer',
    customerEmail: order.customer?.email || '',
    customerPhone: order.customer?.phone || '',

    items: order.items.map((item: any) => ({
      name: item.productName,
      variant: item.variantName || null,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      discount: Number(item.discountAmt),
      total: Number(item.totalAmount),
    })),

    subtotal,
    discount,
    tax,
    tip,
    total,

    payments: order.payments.map((p: any) => {
      const view = cardViews.get(p.id);
      return {
        method: p.method,
        amount: Number(p.amount),
        status: p.status,
        tipAmount: p.tipAmount == null ? 0 : Number(p.tipAmount),
        reference: p.reference || null,
        card: view?.card ?? null,
        feeLines: view?.feeLines ?? [],
        costLines: view?.costLines ?? [],
        cost: view?.cost ?? null,
      };
    }),

    paid,
    change: change > 0 ? change : 0,

    receiptFooter: settings?.receiptFooter || 'Thank you for your business!',

    compliance: (() => {
      const cc = settings?.countryCode;
      const prof = complianceFor(cc);
      return {
        countryCode: cc || null,
        privacyLaw: prof.privacyLaw,
        dataResidency: prof.dataResidency,
        taxIdLabel: prof.taxIdLabel,
        eInvoiceFormat: prof.eInvoiceFormat || null,
        legalFooter: receiptFooterFor(cc, {
          taxId: settings?.taxId || prof.taxIdLabel,
          receiptNumber: order.orderNumber,
        }),
      };
    })(),

    currency: order.currency,

    card: primary
      ? {
          headline: primary.headline,
          approvalLabel: primary.approvalLabel,
          signatureLine: primary.signatureLine,
          retainLine: primary.retainLine,
          lines: primary.lines,
        }
      : null,
    cardCompleteness: receiptCompletenessReport(blocks),
    currencySymbol,
  };
}

function escapeHtml(s: any): string {
  return String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string),
  );
}

function money(n: number, sym: string): string {
  return `${sym}${Number(n || 0).toFixed(2)}`;
}

/** Render a receipt payload into an email (subject + plain text + HTML). */
function renderReceiptEmail(d: any) {
  const sym = d.currencySymbol || '$';
  const when = new Date(d.orderDate).toLocaleString();
  const subject = `Your receipt from ${d.storeName} — ${d.orderNumber}`;
  const itemLines = d.items
    .map((i: any) => `${i.quantity} × ${i.name}${i.variant ? ` (${i.variant})` : ''} — ${money(i.total, sym)}`)
    .join('\n');
  const text =
    `${d.storeName}\n${d.storeAddress || ''}\n\n` +
    `Receipt ${d.orderNumber}\n${when}\n\n` +
    `${itemLines}\n\n` +
    `Subtotal: ${money(d.subtotal, sym)}\n` +
    `Tax: ${money(d.tax, sym)}\n` +
    (d.tip > 0 ? `Tip: ${money(d.tip, sym)}\n` : '') +
    `Total: ${money(d.total, sym)}\n\n` +
    `${d.receiptFooter || 'Thank you for your business!'}`;
  const rows = d.items
    .map(
      (i: any) =>
        `<tr><td style="padding:4px 0">${i.quantity} × ${escapeHtml(i.name)}${
          i.variant ? ` <span style="color:#888">(${escapeHtml(i.variant)})</span>` : ''
        }</td><td align="right" style="padding:4px 0">${money(i.total, sym)}</td></tr>`,
    )
    .join('');
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1f2430">` +
    `<h2 style="margin:0 0 4px">${escapeHtml(d.storeName)}</h2>` +
    `<p style="margin:0 0 16px;color:#666">${escapeHtml(d.storeAddress || '')}</p>` +
    `<p style="margin:0 0 12px"><strong>Receipt ${escapeHtml(d.orderNumber)}</strong> · ${escapeHtml(when)}</p>` +
    `<table style="width:100%;border-collapse:collapse">${rows}</table>` +
    `<table style="width:100%;border-collapse:collapse;margin-top:12px">` +
    `<tr><td>Subtotal</td><td align="right">${money(d.subtotal, sym)}</td></tr>` +
    `<tr><td>Tax</td><td align="right">${money(d.tax, sym)}</td></tr>` +
    (d.tip > 0 ? `<tr><td>Tip</td><td align="right">${money(d.tip, sym)}</td></tr>` : '') +
    `<tr style="font-weight:bold"><td>Total</td><td align="right">${money(d.total, sym)}</td></tr>` +
    `</table>` +
    `<p style="margin-top:20px;color:#666">${escapeHtml(d.receiptFooter || 'Thank you for your business!')}</p>` +
    `</div>`;
  return { subject, text, html };
}

/**
 * Mint a stateless, signed digital e-receipt link. The JWT carries the order id
 * and its organisation, so the public route can load the order with no DB token
 * storage and no migration. Signed with the canonical getJwtSecret() accessor so
 * signing and verification can never diverge.
 */
function receiptShareLink(order: any): { token: string; url: string } {
  const token = jwt.sign(
    { oid: order.id, org: order.organizationId, scope: 'receipt-share' },
    getJwtSecret(),
    { expiresIn: '30d' } as any,
  );
  return { token, url: `${appBaseUrl().replace(/\/$/, '')}/r/${token}` };
}

// GET /api/receipts/public/:token — unauthenticated digital e-receipt (signed link).
// Returns the CUSTOMER copy only: no merchant cost lines, no verification data.
router.get('/public/:token', async (req: Request, res: Response) => {
  try {
    let decoded: any;
    try {
      decoded = jwt.verify(String(req.params.token), getJwtSecret());
    } catch {
      return res.status(404).json({ success: false, message: 'Receipt link is invalid or has expired.' });
    }
    if (!decoded || decoded.scope !== 'receipt-share') {
      return res.status(404).json({ success: false, message: 'Receipt link is invalid.' });
    }
    const order = await prisma.order.findFirst({
      where: { id: String(decoded.oid), organizationId: String(decoded.org) },
      include: ORDER_INCLUDE,
    });
    if (!order) return res.status(404).json({ success: false, message: 'Receipt not found.' });
    const data = await buildReceiptData(order, String(decoded.org), 'customer');
    res.json({ success: true, data });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/receipts/:orderId - Generate receipt data for an order (authenticated).
router.get('/:orderId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const orgId = String(req.user!.organizationId!);
    const order = await loadOrderScoped(String(req.params.orderId), orgId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const copy: Copy = req.query.copy === 'merchant' ? 'merchant' : 'customer';
    const data = await buildReceiptData(order, orgId, copy);
    res.json({ success: true, data });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/receipts/:orderId/email — email the receipt to the customer.
router.post('/:orderId/email', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const orgId = String(req.user!.organizationId!);
    const order = await loadOrderScoped(String(req.params.orderId), orgId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const to = String(req.body?.to || order.customer?.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(400).json({ success: false, message: 'A valid recipient email is required.' });
    }
    const data = await buildReceiptData(order, orgId, 'customer');
    const { subject, text, html } = renderReceiptEmail(data);
    const result = await sendEmail({ to, subject, text, html });
    res.json({
      success: true,
      data: { delivered: result.delivered, provider: result.provider, reason: result.reason ?? null, to },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/receipts/:orderId/sms — text the receipt (summary + digital link).
router.post('/:orderId/sms', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const orgId = String(req.user!.organizationId!);
    const order = await loadOrderScoped(String(req.params.orderId), orgId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const to = String(req.body?.to || order.customer?.phone || '').trim();
    if (to.replace(/\D/g, '').length < 7) {
      return res.status(400).json({ success: false, message: 'A valid recipient mobile number is required.' });
    }
    const data = await buildReceiptData(order, orgId, 'customer');
    const { url } = receiptShareLink(order);
    const body = `${data.storeName}: receipt ${data.orderNumber}, total ${money(data.total, data.currencySymbol)}. View: ${url}`;
    const result = await sendSms({ to, body });
    res.json({
      success: true,
      data: { delivered: result.delivered, provider: result.provider, reason: result.reason ?? null, to },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/receipts/:orderId/share — mint the public digital e-receipt link + QR target.
router.post('/:orderId/share', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const orgId = String(req.user!.organizationId!);
    const order = await loadOrderScoped(String(req.params.orderId), orgId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    const { token, url } = receiptShareLink(order);
    res.json({ success: true, data: { token, url } });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
