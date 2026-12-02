// ─── CHANNEL PARTNERS: ISO RESIDUALS, REFERRALS & ISV REVENUE SHARE ───────────
// Every company on the audit list runs a partner machine behind the product: Stax
// and Merchant One grow through ISOs with residuals, Payment Depot and Helcim pay a
// one-time referral, Clover and Square pay ISVs a marketplace share. None of it is a
// spreadsheet the day finance has to defend it. This route keeps the book: who the
// partner is, which merchants they brought, what the platform actually earned on
// those merchants, and the accrual a payout can be justified against. The arithmetic
// is in services/revenueShare.ts.
// Mounted at /api/partners and /api/v1/partners.

import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import {
  ACCRUAL_STATUSES,
  PARTNER_KINDS,
  PAYMENT_TERMS,
  accrueResidual,
  aging,
  isvShare,
  normalizeTierTable,
  partnerPortfolio,
  payoutEligibility,
  referralCommission,
  residualStatement,
  settleIsvRows,
  splitResidual,
  tierBpsFor,
  validatePartner,
  type IsvEventInput,
  type ResidualRow,
} from '../services/revenueShare.js';
import { periodKey } from '../services/processingPricing.js';
// sharePolicy / toPartnerLike / merchantCosts live in services/partnerOps.ts so the
// monthly job and this interactive book read the same ledger and the same env policy.
import { merchantCosts, periodBounds, sharePolicy, toPartnerLike } from '../services/partnerOps.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

const shapeAccrual = <T extends Record<string, any>>(row: T) => ({
  ...row,
  volume: money(row.volume),
  qualifiedVolume: money(row.qualifiedVolume),
  gross: money(row.gross),
  chargebackDeductions: money(row.chargebackDeductions),
  reserveHeld: money(row.reserveHeld),
  net: money(row.net),
});

/**
 * What the platform earned on each merchant in the window is read through
 * `services/partnerOps.ts`, which the monthly residual job uses too: one ledger, one
 * definition of `platformFee`, so the dashboard figure and the paid figure match.
 */
async function loadPartner(organizationId: string | null, id: string) {
  return prisma.channelPartner.findFirst({
    where: organizationId ? { id, OR: [{ organizationId }, { organizationId: null }] } : { id, organizationId: null },
  });
}

/** Platform partners (organizationId null) may only be touched by SUPER_ADMIN. */
function assertScope(req: AuthRequest, partner: { organizationId: string | null }) {
  if (partner.organizationId === null && req.user?.role !== 'SUPER_ADMIN') {
    throw new HttpError(403, 'Platform-level partners are managed by the platform operator.');
  }
  if (partner.organizationId && partner.organizationId !== req.user?.organizationId && req.user?.role !== 'SUPER_ADMIN') {
    throw new HttpError(404, 'Partner not found');
  }
}

// ─── PARTNERS ────────────────────────────────────────────────────────────────

// GET /api/partners?kind=&status=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = req.user?.role === 'SUPER_ADMIN' ? {} : { organizationId };
    if (req.query.kind) where.kind = String(req.query.kind).toUpperCase();
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const partners = await prisma.channelPartner.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 });
    const links = await prisma.partnerMerchant.groupBy({ by: ['partnerId'], where: { partnerId: { in: partners.map((p) => p.id) } }, _count: { _all: true } });
    const policy = sharePolicy();
    res.json({
      success: true,
      data: {
        partners: partners.map((partner) => ({
          ...partner,
          payoutThreshold: money(partner.payoutThreshold),
          merchants: links.find((l) => l.partnerId === partner.id)?._count._all ?? 0,
          tiers: normalizeTierTable(partner.tierTable),
          check: validatePartner(toPartnerLike(partner)),
        })),
        kinds: PARTNER_KINDS,
        terms: PAYMENT_TERMS,
        statuses: ['ACTIVE', 'PAUSED', 'TERMINATED'],
        policy,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const partnerSchema = z.object({
  name: z.string().min(2).max(140),
  kind: z.enum(PARTNER_KINDS as [string, ...string[]]).optional(),
  externalRef: z.string().max(60).nullable().optional(),
  contactEmail: z.string().email().max(160).nullable().optional(),
  residualBps: z.number().min(0).max(3000).optional(),
  tierTable: z.array(z.object({ minVolume: z.number().min(0), bps: z.number().min(0) })).max(40).optional(),
  revenueSharePercent: z.number().min(0).max(100).optional(),
  paymentTerms: z.enum(PAYMENT_TERMS as [string, ...string[]]).optional(),
  payoutThreshold: z.number().min(0).max(1e9).optional(),
  parentId: z.string().nullable().optional(),
  status: z.enum(['ACTIVE', 'PAUSED', 'TERMINATED']).optional(),
  effectiveFrom: z.coerce.date().optional(),
  organizationId: z.string().nullable().optional(),
});

// POST /api/partners — sign a partner; terms that cannot be honoured are refused
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(partnerSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof partnerSchema>;
    const isPlatform = (body.organizationId ?? null) === null;
    if (isPlatform && req.user!.role !== 'SUPER_ADMIN') throw new HttpError(403, 'Only the platform operator can create a platform-level partner.');
    const organizationId = isPlatform ? null : (body.organizationId ?? req.user!.organizationId!);
    const draft = toPartnerLike({ ...body, organizationId });
    const check = validatePartner(draft);
    if (!check.valid) throw new HttpError(422, check.errors.join(' '));
    if (body.parentId) {
      const parent = await loadPartner(organizationId, body.parentId);
      if (!parent) throw new HttpError(422, 'Parent partner not found in this scope.');
      if (parent.id === body.externalRef) throw new HttpError(422, 'A partner cannot be its own parent.');
    }
    if (body.externalRef) {
      const clash = await prisma.channelPartner.findFirst({ where: { externalRef: body.externalRef } });
      if (clash) throw new HttpError(422, `External reference "${body.externalRef}" is already used by ${clash.name}.`);
    }
    const created = await prisma.channelPartner.create({
      data: {
        organizationId,
        name: body.name,
        kind: body.kind ?? 'ISO',
        externalRef: body.externalRef ?? null,
        contactEmail: body.contactEmail ?? null,
        residualBps: body.residualBps ?? 0,
        tierTable: (body.tierTable ?? null) as unknown as Prisma.InputJsonValue,
        revenueSharePercent: body.revenueSharePercent ?? 0,
        paymentTerms: body.paymentTerms ?? 'MONTHLY',
        payoutThreshold: body.payoutThreshold ?? 0,
        parentId: body.parentId ?? null,
        status: body.status ?? 'ACTIVE',
        effectiveFrom: body.effectiveFrom ?? new Date(),
      },
    });
    await createAuditEvent({
      organizationId: organizationId ?? req.user!.organizationId!,
      actorId: req.user!.employeeId,
      action: 'PARTNER_CREATED',
      resourceType: 'CHANNEL_PARTNER',
      resourceId: created.id,
      newValue: { name: created.name, kind: created.kind, residualBps: created.residualBps, terms: created.paymentTerms, platform: created.organizationId === null },
    });
    res.status(201).json({ success: true, data: created, warnings: check.warnings });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/partners/portfolio — books, concentration and dormancy
router.get('/portfolio', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = sharePolicy();
    const months = Math.max(1, Math.min(24, Number(req.query.months) || 3));
    const where: Record<string, unknown> = req.user?.role === 'SUPER_ADMIN' ? {} : { organizationId };
    const [partners, accruals] = await Promise.all([
      prisma.channelPartner.findMany({ where, take: 500 }),
      prisma.residualAccrual.findMany({ take: 5000, orderBy: { period: 'desc' } }),
    ]);
    const portfolio = partnerPortfolio(partners.map(toPartnerLike), accruals.map(shapeAccrual), { months, dormantMonths: policy.dormantMonths });
    const activeIds = new Set(partners.map((p) => p.id));
    res.json({
      success: true,
      data: {
        ...portfolio,
        rows: portfolio.rows.filter((row) => activeIds.has(row.partnerId)),
        dormantAfterMonths: policy.dormantMonths,
        aging: aging(accruals.map(shapeAccrual), { days: policy.agingDays }),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/partners/accruals?partnerId=&period=&status=
router.get('/accruals', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const partners = await prisma.channelPartner.findMany({
      where: req.user?.role === 'SUPER_ADMIN' ? {} : { organizationId },
      select: { id: true },
    });
    const where: Record<string, unknown> = { partnerId: { in: partners.map((p) => p.id) } };
    if (req.query.partnerId) where.partnerId = String(req.query.partnerId);
    if (req.query.period) where.period = String(req.query.period).slice(0, 7);
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const rows = await prisma.residualAccrual.findMany({ where, orderBy: [{ period: 'desc' }, { createdAt: 'desc' }], take: 300 });
    const policy = sharePolicy();
    const partnerRows = await prisma.channelPartner.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.partnerId))] } } });
    res.json({
      success: true,
      data: {
        accruals: rows.map((row) => {
          const partner = partnerRows.find((p) => p.id === row.partnerId);
          const shaped = shapeAccrual(row);
          return {
            ...shaped,
            partnerName: partner?.name ?? row.partnerId,
            eligibility: partner ? payoutEligibility({ accrual: shaped, partner: toPartnerLike(partner) }) : null,
          };
        }),
        aging: aging(rows.map(shapeAccrual), { days: policy.agingDays }),
        statuses: ACCRUAL_STATUSES,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const accrueSchema = z.object({
  partnerId: z.string(),
  period: z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM').optional(),
  reservePercent: z.number().min(0).max(50).optional(),
  commit: z.boolean().optional(),
});

// POST /api/partners/accrue — compute (and optionally book) one month's residual
router.post('/accrue', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(accrueSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof accrueSchema>;
    const partner = await loadPartner(organizationId, body.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const policy = sharePolicy();
    const period = body.period ?? periodKey(new Date());
    const { from, to } = periodBounds(period);
    const links = await prisma.partnerMerchant.findMany({ where: { partnerId: partner.id } });
    const merchants = await merchantCosts([...new Set(links.map((l) => l.organizationId))], from, to);
    const row: ResidualRow = accrueResidual({
      partner: toPartnerLike(partner),
      partnerId: partner.id,
      merchants,
      period,
      reservePercent: body.reservePercent ?? policy.reservePercent,
      chargebackFee: policy.chargebackFee,
    });
    const statement = residualStatement(row, toPartnerLike(partner));
    if (body.commit) {
      const accrual = await prisma.residualAccrual.upsert({
        where: { partnerId_period: { partnerId: partner.id, period } },
        update: {
          organizationIds: row.organizationIds,
          volume: row.volume,
          qualifiedVolume: row.qualifiedVolume,
          bps: row.bps,
          gross: row.gross,
          chargebackDeductions: row.chargebackDeductions,
          reserveHeld: row.reserveHeld,
          net: row.net,
          currency: row.currency,
          status: 'CALCULATED',
        },
        create: {
          partnerId: partner.id,
          period,
          organizationIds: row.organizationIds,
          volume: row.volume,
          qualifiedVolume: row.qualifiedVolume,
          bps: row.bps,
          gross: row.gross,
          chargebackDeductions: row.chargebackDeductions,
          reserveHeld: row.reserveHeld,
          net: row.net,
          currency: row.currency,
          status: 'CALCULATED',
        },
      });
      await createAuditEvent({
        organizationId: partner.organizationId ?? organizationId,
        actorId: req.user!.employeeId,
        action: 'PARTNER_ACCRUAL_COMMITTED',
        resourceType: 'RESIDUAL_ACCRUAL',
        resourceId: accrual.id,
        newValue: { period, gross: row.gross, net: row.net, bps: row.bps, merchants: row.organizationIds.length, notes: row.notes },
      });
      res.json({ success: true, data: { accrual: shapeAccrual(accrual), statement, notes: row.notes, committed: true } });
      return;
    }
    res.json({ success: true, data: { accrual: row, statement, notes: row.notes, committed: false, message: 'Dry run: pass commit=true to book it.' } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/partners/isv — record marketplace revenue events for a period
router.post('/isv/events', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(z.object({
  partnerId: z.string(),
  events: z.array(z.object({
    appCode: z.string().min(1).max(60),
    organizationId: z.string(),
    period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    grossAmount: z.number().min(0).max(1e9),
    kind: z.enum(['SUBSCRIPTION', 'USAGE', 'ONE_TIME']).optional(),
    sharePercent: z.number().min(0).max(100).nullable().optional(),
    currency: z.string().length(3).optional(),
    refunded: z.boolean().optional(),
    occurredAt: z.coerce.date().optional(),
  })).min(1).max(500),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as { partnerId: string; events: IsvEventInput[] };
    const partner = await loadPartner(organizationId, body.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const policy = sharePolicy();
    const created = await prisma.$transaction(body.events.map((event) => {
      const percent = event.sharePercent != null ? Number(event.sharePercent) : (partner.revenueSharePercent > 0 ? partner.revenueSharePercent : policy.isvSharePercent);
      const gross = money(event.grossAmount) * (event.refunded ? -1 : 1);
      return prisma.isvRevenueEvent.create({
        data: {
          partnerId: partner.id,
          appCode: event.appCode,
          organizationId: event.organizationId,
          period: event.period ?? periodKey(event.occurredAt ? new Date(event.occurredAt) : new Date()),
          grossAmount: Math.abs(gross),
          sharePercent: percent,
          netAmount: money(Math.abs(gross) * (percent / 100)) * (event.refunded ? -1 : 1),
          kind: event.kind ?? 'SUBSCRIPTION',
          currency: (event.currency ?? 'USD').toUpperCase(),
          occurredAt: event.occurredAt ? new Date(event.occurredAt) : new Date(),
        },
      });
    }));
    await createAuditEvent({
      organizationId: partner.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: 'ISV_EVENTS_RECORDED',
      resourceType: 'CHANNEL_PARTNER',
      resourceId: partner.id,
      newValue: { count: created.length, apps: [...new Set(body.events.map((e) => e.appCode))] },
    });
    res.status(201).json({ success: true, data: { recorded: created.length, sharePercent: partner.revenueSharePercent > 0 ? partner.revenueSharePercent : policy.isvSharePercent } });
  } catch (error) {
    handleError(error, res);
  }
});

const isvSettleSchema = z.object({
  partnerId: z.string(),
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  commit: z.boolean().optional(),
});

// POST /api/partners/isv/settle — turn open ISV events into a payable accrual
router.post('/isv/settle', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(isvSettleSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof isvSettleSchema>;
    const partner = await loadPartner(organizationId, body.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const policy = sharePolicy();
    const period = body.period ?? periodKey(new Date());
    const events = await prisma.isvRevenueEvent.findMany({ where: { partnerId: partner.id, period, settledAccrualId: null }, take: 5000 });
    const shared = isvShare({
      partner: toPartnerLike(partner),
      events: events.map((e) => ({ appCode: e.appCode, organizationId: e.organizationId, period: e.period, grossAmount: money(e.grossAmount), sharePercent: e.sharePercent, kind: e.kind, currency: e.currency, occurredAt: e.occurredAt })),
      defaultSharePercent: policy.isvSharePercent,
      period,
    });
    const settled = settleIsvRows(shared.rows);
    const net = money(shared.totalNet);
    if (!body.commit) {
      res.json({ success: true, data: { period, rows: settled, totalGross: shared.totalGross, totalNet: net, refundsNet: shared.refundsNet, committed: false, message: 'Dry run: pass commit=true to book it.' } });
      return;
    }
    if (net <= 0) throw new HttpError(422, 'Nothing payable for this period: refunds cancelled out the share.');
    const accrual = await prisma.residualAccrual.upsert({
      where: { partnerId_period: { partnerId: partner.id, period } },
      update: { gross: shared.totalGross, net, qualifiedVolume: shared.totalGross, currency: 'USD', status: 'CALCULATED', organizationIds: [...new Set(events.map((e) => e.organizationId))] },
      create: {
        partnerId: partner.id,
        period,
        organizationIds: [...new Set(events.map((e) => e.organizationId))],
        volume: shared.totalGross,
        qualifiedVolume: shared.totalGross,
        bps: 0,
        gross: shared.totalGross,
        net,
        currency: 'USD',
        status: 'CALCULATED',
      },
    });
    // Stamping the events is what makes double-settlement impossible; the per-app
    // breakdown stays queryable from the event rows themselves.
    await prisma.isvRevenueEvent.updateMany({ where: { id: { in: events.map((e) => e.id) } }, data: { settledAccrualId: accrual.id } });
    await createAuditEvent({
      organizationId: partner.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: 'ISV_SETTLED',
      resourceType: 'RESIDUAL_ACCRUAL',
      resourceId: accrual.id,
      newValue: { period, gross: shared.totalGross, net, apps: settled.map((s) => s.appCode), events: events.length },
    });
    res.json({ success: true, data: { accrual: shapeAccrual(accrual), rows: settled, totalNet: net, committed: true } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/partners/split — sub-agent split of a gross residual (calculation only)
router.post('/split', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(z.object({
  gross: z.number().min(0).max(1e9),
  parentId: z.string(),
  childId: z.string().nullable().optional(),
  childSharePercent: z.number().min(0).max(100).nullable().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof splitSchema>;
    res.json({ success: true, data: { lines: splitResidual({ gross: body.gross, parentId: body.parentId, childId: body.childId, childSharePercent: body.childSharePercent }) } });
  } catch (error) {
    handleError(error, res);
  }
});

const splitSchema = z.object({
  gross: z.number().min(0).max(1e9),
  parentId: z.string(),
  childId: z.string().nullable().optional(),
  childSharePercent: z.number().min(0).max(100).nullable().optional(),
});

// POST /api/partners/referral — one-time commission quote (the Payment Depot model)
router.post('/referral', authMiddleware, validateRequest(z.object({
  platformFee: z.number().min(0).max(1e9),
  bps: z.number().min(0).max(3000).nullable().optional(),
  flat: z.number().min(0).max(1e6).nullable().optional(),
  months: z.number().int().min(1).max(120).nullable().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof referralSchema>;
    res.json({ success: true, data: referralCommission(body) });
  } catch (error) {
    handleError(error, res);
  }
});

const referralSchema = z.object({
  platformFee: z.number().min(0).max(1e9),
  bps: z.number().min(0).max(3000).nullable().optional(),
  flat: z.number().min(0).max(1e6).nullable().optional(),
  months: z.number().int().min(1).max(120).nullable().optional(),
});

// GET /api/partners/dormant — partners whose book has stopped producing
router.get('/dormant', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = sharePolicy();
    const partners = await prisma.channelPartner.findMany({ where: { ...(req.user?.role === 'SUPER_ADMIN' ? {} : { organizationId }), status: 'ACTIVE' } });
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - policy.dormantMonths + 1, 1));
    const active = await prisma.residualAccrual.findMany({ where: { period: { gte: periodKey(since) } }, select: { partnerId: true, period: true, net: true }, take: 5000 });
    const dormant = partners.filter((partner) => !active.some((a) => a.partnerId === partner.id));
    res.json({ success: true, data: { months: policy.dormantMonths, since: periodKey(since), partners: dormant.map((p) => ({ id: p.id, name: p.name, kind: p.kind, externalRef: p.externalRef })) } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/partners/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const partner = await loadPartner(organizationId, String(req.params.id));
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    const accruals = await prisma.residualAccrual.findMany({ where: { partnerId: partner.id }, orderBy: { period: 'desc' }, take: 36 });
    const links = await prisma.partnerMerchant.findMany({ where: { partnerId: partner.id } });
    const shaped = accruals.map(shapeAccrual);
    const like = toPartnerLike(partner);
    res.json({
      success: true,
      data: {
        partner: { ...partner, payoutThreshold: money(partner.payoutThreshold), tiers: normalizeTierTable(partner.tierTable) },
        check: validatePartner(like),
        tierCurve: normalizeTierTable(partner.tierTable).map((tier) => ({ ...tier, ...tierBpsFor(like, tier.minVolume) })),
        merchants: links,
        accruals: shaped.map((row) => ({ ...row, eligibility: payoutEligibility({ accrual: row, partner: like }) })),
        unpaidTotal: money(shaped.filter((r) => ['APPROVED', 'CALCULATED'].includes(String(r.status))).reduce((sum, r) => sum + r.net, 0)),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/partners/:id — terms are re-validated on every save
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(partnerSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await loadPartner(organizationId, String(req.params.id));
    if (!existing) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, existing);
    const body = req.body as Partial<z.infer<typeof partnerSchema>>;
    const check = validatePartner(toPartnerLike({ ...existing, ...body }));
    if (!check.valid) throw new HttpError(422, check.errors.join(' '));
    // A prospective rate applies to the next period, never to a booked one.
    const booked = await prisma.residualAccrual.count({ where: { partnerId: existing.id, status: { in: ['APPROVED', 'PAID'] } } });
    const updated = await prisma.channelPartner.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.contactEmail !== undefined ? { contactEmail: body.contactEmail } : {}),
        ...(body.residualBps !== undefined ? { residualBps: body.residualBps } : {}),
        ...(body.tierTable !== undefined ? { tierTable: (body.tierTable ?? null) as unknown as Prisma.InputJsonValue } : {}),
        ...(body.revenueSharePercent !== undefined ? { revenueSharePercent: body.revenueSharePercent } : {}),
        ...(body.paymentTerms !== undefined ? { paymentTerms: body.paymentTerms } : {}),
        ...(body.payoutThreshold !== undefined ? { payoutThreshold: body.payoutThreshold } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      } as Prisma.ChannelPartnerUncheckedUpdateInput,
    });
    await createAuditEvent({
      organizationId: existing.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: 'PARTNER_UPDATED',
      resourceType: 'CHANNEL_PARTNER',
      resourceId: existing.id,
      previousValue: { residualBps: existing.residualBps, terms: existing.paymentTerms, status: existing.status, share: existing.revenueSharePercent },
      newValue: { residualBps: updated.residualBps, terms: updated.paymentTerms, status: updated.status, share: updated.revenueSharePercent },
    });
    res.json({
      success: true,
      data: { ...updated, payoutThreshold: money(updated.payoutThreshold) },
      warnings: [...check.warnings, ...(booked ? [`${booked} booked period(s) keep the terms that were in force when they accrued.`] : [])],
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/partners/:id/merchants — attribute a merchant to the partner's book
router.post('/:id/merchants', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(z.object({
  organizationId: z.string(),
  source: z.enum(['REFERRAL', 'TRANSFER', 'MARKETPLACE']).optional(),
  volumeBasis: z.boolean().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const partner = await loadPartner(organizationId, String(req.params.id));
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const body = req.body as z.infer<typeof linkSchema>;
    const merchant = await prisma.organization.findUnique({ where: { id: body.organizationId }, select: { id: true, name: true } });
    if (!merchant) throw new HttpError(422, 'That merchant does not exist.');
    if (partner.organizationId && partner.organizationId !== body.organizationId && req.user!.role !== 'SUPER_ADMIN') {
      throw new HttpError(403, 'A tenant can only add its own business to a partner book.');
    }
    const link = await prisma.partnerMerchant.upsert({
      where: { partnerId_organizationId: { partnerId: partner.id, organizationId: merchant.id } },
      update: { source: body.source ?? 'REFERRAL', volumeBasis: body.volumeBasis ?? true },
      create: { partnerId: partner.id, organizationId: merchant.id, source: body.source ?? 'REFERRAL', volumeBasis: body.volumeBasis ?? true },
    });
    await createAuditEvent({
      organizationId: partner.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: 'PARTNER_MERCHANT_LINKED',
      resourceType: 'PARTNER_MERCHANT',
      resourceId: link.id,
      newValue: { partnerId: partner.id, merchantId: merchant.id, source: link.source },
    });
    res.status(201).json({ success: true, data: link });
  } catch (error) {
    handleError(error, res);
  }
});

const linkSchema = z.object({
  organizationId: z.string(),
  source: z.enum(['REFERRAL', 'TRANSFER', 'MARKETPLACE']).optional(),
  volumeBasis: z.boolean().optional(),
});

// DELETE /api/partners/:id/merchants/:organizationId — unlink going forward
router.delete('/:id/merchants/:organizationId', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const partner = await loadPartner(organizationId, String(req.params.id));
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const removed = await prisma.partnerMerchant.deleteMany({ where: { partnerId: partner.id, organizationId: String(req.params.organizationId) } });
    await createAuditEvent({
      organizationId: partner.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: 'PARTNER_MERCHANT_UNLINKED',
      resourceType: 'PARTNER_MERCHANT',
      newValue: { partnerId: partner.id, merchantId: String(req.params.organizationId), removed: removed.count },
    });
    res.json({ success: true, data: { removed: removed.count, note: 'Booked periods are untouched: a residual already earned stays earned.' } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/partners/accruals/:id/statement — the printable explanation
router.get('/accruals/:id/statement', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const accrual = await prisma.residualAccrual.findUnique({ where: { id: String(req.params.id) } });
    if (!accrual) return res.status(404).json({ success: false, message: 'Accrual not found' });
    const partner = await loadPartner(organizationId, accrual.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const shaped = shapeAccrual(accrual);
    const row = { ...shaped, merchants: [], notes: [], status: String(shaped.status) } as unknown as ResidualRow;
    res.json({ success: true, data: { statement: residualStatement(row, toPartnerLike(partner)), accrual: shaped, eligibility: payoutEligibility({ accrual: shaped, partner: toPartnerLike(partner) }) } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/partners/accruals/:id/status — approve, pay or dispute a booked period
router.post('/accruals/:id/status', authMiddleware, requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'), validateRequest(z.object({
  status: z.enum(['APPROVED', 'PAID', 'DISPUTED']),
  paymentRef: z.string().max(80).nullable().optional(),
  note: z.string().max(400).nullable().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const accrual = await prisma.residualAccrual.findUnique({ where: { id: String(req.params.id) } });
    if (!accrual) return res.status(404).json({ success: false, message: 'Accrual not found' });
    const partner = await loadPartner(organizationId, accrual.partnerId);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    assertScope(req, partner);
    const body = req.body as z.infer<typeof accrualStatusSchema>;
    const shaped = shapeAccrual(accrual);
    // Approval and payment are gated on the same rules the pure module states: an
    // accrual below a threshold partner's minimum does not get paid out early.
    if (body.status === 'PAID') {
      const eligibility = payoutEligibility({ accrual: shaped, partner: toPartnerLike(partner) });
      if (!eligibility.payable) throw new HttpError(422, `${eligibility.blockedBy}: ${eligibility.reasons.join(' ') || eligibility.nextReview}`);
      if (String(accrual.status) !== 'APPROVED') throw new HttpError(422, 'Finance must approve the accrual before it can be paid.');
    }
    if (body.status === 'APPROVED' && String(accrual.status) === 'PAID') throw new HttpError(422, 'A paid accrual cannot be reverted to APPROVED.');
    const updated = await prisma.residualAccrual.update({
      where: { id: accrual.id },
      data: {
        status: body.status,
        ...(body.status === 'APPROVED' ? { approvedAt: new Date() } : {}),
        ...(body.status === 'PAID' ? { paidAt: new Date(), paymentRef: body.paymentRef ?? accrual.paymentRef } : {}),
      },
    });
    await createAuditEvent({
      organizationId: partner.organizationId ?? organizationId,
      actorId: req.user!.employeeId,
      action: `PARTNER_ACCRUAL_${body.status}`,
      resourceType: 'RESIDUAL_ACCRUAL',
      resourceId: accrual.id,
      previousValue: { status: accrual.status, net: shaped.net },
      newValue: { status: updated.status, net: shaped.net, paymentRef: updated.paymentRef, note: body.note ?? null },
    });
    await emitEvent({ organizationId: partner.organizationId ?? organizationId, event: `partner.accrual.${body.status.toLowerCase()}`, data: { id: updated.id, partnerId: partner.id, period: updated.period, net: shaped.net } });
    res.json({ success: true, data: shapeAccrual(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

const accrualStatusSchema = z.object({
  status: z.enum(['APPROVED', 'PAID', 'DISPUTED']),
  paymentRef: z.string().max(80).nullable().optional(),
  note: z.string().max(400).nullable().optional(),
});

export default router;
