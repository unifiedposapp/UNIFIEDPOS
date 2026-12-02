// ─── MERCHANT PROCESSING PRICING ────────────────────────────────────────────
// Versioned processing plans, transparent per-transaction cost decomposition
// and statement rollups. All arithmetic lives in services/processingPricing.ts;
// this route is auth scoping, validation and response shape only.
// Mounted at /api/processing and /api/v1/processing.

import { Router, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import {
  PRICING_MODELS,
  auditRateHistory,
  compareMonthly,
  costBreakdown,
  diffPlans,
  fixedMonthlyCharges,
  governingPlan,
  periodKey,
  planSavings,
  rollupStatement,
  type CostLineLike,
  type PlanInput,
  type PlanVersionLike,
  type VolumeTier,
} from '../services/processingPricing.js';
import {
  buildLevelPayload,
  bestEffortLevel,
  levelSavingsAmount,
  levelDataWorthCollecting,
  type LevelBuildInput,
} from '../services/levelData.js';

const router = Router();

/** Prisma returns Decimal objects; the API contract is plain numbers. */
const num = (value: unknown): number | null => (value == null ? null : Number(value));

const PLAN_DECIMAL_FIELDS = ['perTransaction', 'monthlyFee', 'pciFee', 'statementFee', 'batchFee', 'chargebackFee', 'flatRatePercent', 'flatPerTransaction', 'qualifiedRatePercent', 'midRatePercent', 'otherRatePercent'] as const;

const shapePlan = <T extends Record<string, any>>(plan: T) => {
  const out: Record<string, any> = { ...plan };
  for (const field of PLAN_DECIMAL_FIELDS) if (field in out) out[field] = num(out[field]);
  return out;
};

/** Map a stored plan row onto the pure module's plan input. */
const toPlanInput = (plan: Record<string, any>): PlanInput => ({
  model: String(plan.model || 'INTERCHANGE_PLUS') as PlanInput['model'],
  markupBps: Number(plan.markupBps) || 0,
  perTransaction: num(plan.perTransaction) ?? 0,
  monthlyFee: num(plan.monthlyFee) ?? 0,
  pciFee: num(plan.pciFee) ?? 0,
  statementFee: num(plan.statementFee) ?? 0,
  batchFee: num(plan.batchFee) ?? 0,
  chargebackFee: num(plan.chargebackFee) ?? 0,
  volumeTiers: (plan.volumeTiers as VolumeTier[] | null) ?? null,
  ...(plan.flatRatePercent != null ? { flatRatePercent: Number(plan.flatRatePercent) } : {}),
  ...(plan.flatPerTransaction != null ? { flatPerTransaction: Number(plan.flatPerTransaction) } : {}),
  ...(plan.qualifiedRatePercent != null ? { qualifiedRatePercent: Number(plan.qualifiedRatePercent) } : {}),
  ...(plan.midRatePercent != null ? { midRatePercent: Number(plan.midRatePercent) } : {}),
  ...(plan.otherRatePercent != null ? { otherRatePercent: Number(plan.otherRatePercent) } : {}),
});

const toVersionLike = (plan: Record<string, any>): PlanVersionLike => ({
  ...shapePlan(plan),
  version: Number(plan.version) || 1,
  effectiveFrom: plan.effectiveFrom ? new Date(plan.effectiveFrom) : null,
  effectiveTo: plan.effectiveTo ? new Date(plan.effectiveTo) : null,
});

// ─── Plan CRUD & versioning ──────────────────────────────────────────────────

const planSchema = z.object({
  name: z.string().min(1).max(80),
  model: z.enum(PRICING_MODELS as [string, ...string[]]).optional(),
  markupBps: z.number().min(0).max(10000).optional(),
  perTransaction: z.number().min(0).max(100).optional(),
  monthlyFee: z.number().min(0).max(1e6).optional(),
  pciFee: z.number().min(0).max(1000).optional(),
  statementFee: z.number().min(0).max(1000).optional(),
  batchFee: z.number().min(0).max(1000).optional(),
  chargebackFee: z.number().min(0).max(1000).optional(),
  currency: z.string().length(3).optional(),
  acquirerCode: z.string().max(40).optional(),
  volumeTiers: z.array(z.object({
    upTo: z.number().min(0).nullable().optional(),
    markupBps: z.number().min(0).max(10000),
    label: z.string().max(60).optional(),
  })).optional(),
  flatRatePercent: z.number().min(0).max(30).nullable().optional(),
  flatPerTransaction: z.number().min(0).max(20).nullable().optional(),
  qualifiedRatePercent: z.number().min(0).max(30).nullable().optional(),
  midRatePercent: z.number().min(0).max(30).nullable().optional(),
  otherRatePercent: z.number().min(0).max(30).nullable().optional(),
  effectiveFrom: z.coerce.date().optional(),
  notes: z.string().max(500).optional(),
});

// An inline plan quote: anything the stored shape carries, all optional.
const planInlineSchema = planSchema.partial().omit({ name: true });
type PlanInline = z.infer<typeof planInlineSchema>;

// POST /api/processing/plans
router.post('/plans', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(planSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof planSchema>;
    const prior = await prisma.processingPlan.findFirst({
      where: { organizationId, name: body.name, status: 'ACTIVE' },
      orderBy: { version: 'desc' },
    });
    const created = await prisma.processingPlan.create({
      data: {
        organizationId,
        name: body.name,
        model: body.model || 'INTERCHANGE_PLUS',
        markupBps: body.markupBps ?? 0,
        perTransaction: body.perTransaction ?? 0,
        monthlyFee: body.monthlyFee ?? 0,
        pciFee: body.pciFee ?? 0,
        statementFee: body.statementFee ?? 0,
        batchFee: body.batchFee ?? 0,
        chargebackFee: body.chargebackFee ?? 0,
        flatRatePercent: body.flatRatePercent ?? null,
        flatPerTransaction: body.flatPerTransaction ?? null,
        qualifiedRatePercent: body.qualifiedRatePercent ?? null,
        midRatePercent: body.midRatePercent ?? null,
        otherRatePercent: body.otherRatePercent ?? null,
        currency: (body.currency || 'USD').toUpperCase(),
        acquirerCode: body.acquirerCode || null,
        volumeTiers: (body.volumeTiers ?? undefined) as Prisma.InputJsonValue | undefined,
        version: prior ? prior.version + 1 : 1,
        status: 'ACTIVE',
        effectiveFrom: body.effectiveFrom || new Date(),
        notes: body.notes || null,
      },
    });
    // A v2+ plan is a rate change on a live agreement: the previous version is
    // closed off so the statement can still prove what was charged when.
    const superseded = prior ? await prisma.processingPlan.update({
      where: { id: prior.id },
      data: { status: 'SUPERSEDED', effectiveTo: created.effectiveFrom },
    }) : null;
    const changes = superseded ? diffPlans(toVersionLike(superseded), toVersionLike(created)) : [];
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: superseded ? 'PROCESSING_PLAN_VERSIONED' : 'PROCESSING_PLAN_CREATED',
      resourceType: 'PROCESSING_PLAN',
      resourceId: created.id,
      previousValue: superseded ? shapePlan(superseded) : null,
      newValue: { ...shapePlan(created), changes },
    });
    res.status(201).json({ success: true, data: { ...shapePlan(created), changes, previousPlanId: superseded?.id ?? null } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/processing/plans?status=
router.get('/plans', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const plans = await prisma.processingPlan.findMany({
      where,
      orderBy: [{ name: 'asc' }, { version: 'desc' }],
      take: Math.min(500, Number(req.query.limit) || 200),
    });
    res.json({ success: true, data: plans.map(shapePlan) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/processing/plans/current?at= — which terms governed a given day
router.get('/plans/current', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const at = req.query.at ? new Date(String(req.query.at)) : new Date();
    if (Number.isNaN(at.getTime())) throw new HttpError(400, 'Invalid `at` date');
    const name = req.query.name ? String(req.query.name) : null;
    const versions = await prisma.processingPlan.findMany({
      where: { organizationId, ...(name ? { name } : {}) },
      orderBy: { version: 'asc' },
    });
    const governing = governingPlan(versions.map(toVersionLike), at);
    res.json({
      success: true,
      data: {
        at: at.toISOString(),
        plan: governing ? shapePlan(governing) : null,
        versionCount: versions.length,
        unacknowledged: versions.filter((v) => !v.acknowledgedAt && v.status === 'ACTIVE').map((v) => v.id),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/processing/plans/:id — detail plus the full rate history
router.get('/plans/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const plan = await prisma.processingPlan.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });
    const siblings = await prisma.processingPlan.findMany({
      where: { organizationId, name: plan.name },
      orderBy: { version: 'asc' },
    });
    const history = auditRateHistory(siblings.map(toVersionLike));
    const index = siblings.findIndex((s) => s.id === plan.id);
    const previous = index > 0 ? siblings[index - 1] : null;
    res.json({
      success: true,
      data: {
        ...shapePlan(plan),
        fixedMonthly: fixedMonthlyCharges(toPlanInput(plan)),
        changesFromPrevious: previous ? diffPlans(toVersionLike(previous), toVersionLike(plan)) : [],
        // findings/increases/decreases/clean — the price-lock proof for this name
        history,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const planUpdateSchema = planInlineSchema.extend({
  status: z.enum(['ACTIVE', 'CANCELLED', 'SUPERSEDED']).optional(),
  effectiveTo: z.coerce.date().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  replaceInsteadOfEdit: z.boolean().optional(),
});

// PUT /api/processing/plans/:id
// An acknowledged plan is never edited in place — that would destroy the
// price-lock evidence. `replaceInsteadOfEdit` (default) opens a new version.
router.put('/plans/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(planUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.processingPlan.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Plan not found' });
    const body = req.body as z.infer<typeof planUpdateSchema>;
    const rateFields = ['model', 'markupBps', 'perTransaction', 'monthlyFee', 'pciFee', 'statementFee', 'batchFee', 'chargebackFee', 'volumeTiers', 'acquirerCode', 'flatRatePercent', 'flatPerTransaction', 'qualifiedRatePercent', 'midRatePercent', 'otherRatePercent'] as const;
    const touchesRates = rateFields.some((field) => body[field] !== undefined);

    if (existing.acknowledgedAt && touchesRates && body.replaceInsteadOfEdit !== false) {
      const created = await prisma.processingPlan.create({
        data: {
          organizationId,
          name: existing.name,
          model: String(body.model || existing.model),
          markupBps: body.markupBps ?? existing.markupBps,
          perTransaction: body.perTransaction ?? num(existing.perTransaction) ?? 0,
          monthlyFee: body.monthlyFee ?? num(existing.monthlyFee) ?? 0,
          pciFee: body.pciFee ?? num(existing.pciFee) ?? 0,
          statementFee: body.statementFee ?? num(existing.statementFee) ?? 0,
          batchFee: body.batchFee ?? num(existing.batchFee) ?? 0,
          chargebackFee: body.chargebackFee ?? num(existing.chargebackFee) ?? 0,
          flatRatePercent: body.flatRatePercent !== undefined ? body.flatRatePercent : num(existing.flatRatePercent),
          flatPerTransaction: body.flatPerTransaction !== undefined ? body.flatPerTransaction : num(existing.flatPerTransaction),
          qualifiedRatePercent: body.qualifiedRatePercent !== undefined ? body.qualifiedRatePercent : num(existing.qualifiedRatePercent),
          midRatePercent: body.midRatePercent !== undefined ? body.midRatePercent : num(existing.midRatePercent),
          otherRatePercent: body.otherRatePercent !== undefined ? body.otherRatePercent : num(existing.otherRatePercent),
          currency: existing.currency,
          acquirerCode: body.acquirerCode !== undefined ? body.acquirerCode : existing.acquirerCode,
          volumeTiers: (body.volumeTiers ?? existing.volumeTiers) as Prisma.InputJsonValue | undefined,
          version: existing.version + 1,
          status: 'ACTIVE',
          effectiveFrom: body.effectiveFrom || new Date(),
          notes: body.notes ?? existing.notes,
        },
      });
      await prisma.processingPlan.update({ where: { id: existing.id }, data: { status: 'SUPERSEDED', effectiveTo: created.effectiveFrom } });
      const changes = diffPlans(toVersionLike(existing), toVersionLike(created));
      await createAuditEvent({
        organizationId,
        actorId: req.user!.employeeId,
        action: 'PROCESSING_PLAN_REPLACED',
        resourceType: 'PROCESSING_PLAN',
        resourceId: created.id,
        previousValue: shapePlan(existing),
        newValue: { ...shapePlan(created), changes },
      });
      return res.status(201).json({
        success: true,
        data: { ...shapePlan(created), changes },
        message: 'Acknowledged terms are immutable; opened a new version awaiting merchant acknowledgement.',
      });
    }

    const updated = await prisma.processingPlan.update({
      where: { id: existing.id },
      data: {
        ...(body.model ? { model: body.model } : {}),
        ...(body.markupBps !== undefined ? { markupBps: body.markupBps } : {}),
        ...(body.perTransaction !== undefined ? { perTransaction: body.perTransaction } : {}),
        ...(body.monthlyFee !== undefined ? { monthlyFee: body.monthlyFee } : {}),
        ...(body.pciFee !== undefined ? { pciFee: body.pciFee } : {}),
        ...(body.statementFee !== undefined ? { statementFee: body.statementFee } : {}),
        ...(body.batchFee !== undefined ? { batchFee: body.batchFee } : {}),
        ...(body.chargebackFee !== undefined ? { chargebackFee: body.chargebackFee } : {}),
        ...(body.flatRatePercent !== undefined ? { flatRatePercent: body.flatRatePercent } : {}),
        ...(body.flatPerTransaction !== undefined ? { flatPerTransaction: body.flatPerTransaction } : {}),
        ...(body.qualifiedRatePercent !== undefined ? { qualifiedRatePercent: body.qualifiedRatePercent } : {}),
        ...(body.midRatePercent !== undefined ? { midRatePercent: body.midRatePercent } : {}),
        ...(body.otherRatePercent !== undefined ? { otherRatePercent: body.otherRatePercent } : {}),
        ...(body.currency ? { currency: body.currency.toUpperCase() } : {}),
        ...(body.acquirerCode !== undefined ? { acquirerCode: body.acquirerCode } : {}),
        ...(body.volumeTiers !== undefined ? { volumeTiers: body.volumeTiers as Prisma.InputJsonValue } : {}),
        ...(body.effectiveFrom ? { effectiveFrom: body.effectiveFrom } : {}),
        ...(body.effectiveTo !== undefined ? { effectiveTo: body.effectiveTo } : {}),
        ...(body.status ? { status: body.status } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PROCESSING_PLAN_UPDATED',
      resourceType: 'PROCESSING_PLAN',
      resourceId: updated.id,
      previousValue: shapePlan(existing),
      newValue: shapePlan(updated),
    });
    res.json({ success: true, data: shapePlan(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/processing/plans/:id/acknowledge — merchant accepts the terms
router.post('/plans/:id/acknowledge', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.processingPlan.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Plan not found' });
    const updated = await prisma.processingPlan.update({
      where: { id: existing.id },
      data: { acknowledgedAt: new Date(), acknowledgedBy: String(req.body?.actor || req.user!.employeeId || 'OWNER') },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PROCESSING_PLAN_ACKNOWLEDGED',
      resourceType: 'PROCESSING_PLAN',
      resourceId: existing.id,
      newValue: { version: updated.version, acknowledgedAt: updated.acknowledgedAt },
    });
    res.json({ success: true, data: shapePlan(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Estimation & comparison ────────────────────────────────────────────────

const estimateSchema = z.object({
  amount: z.number().min(0).max(1e9),
  brand: z.string().max(20).optional(),
  cardType: z.string().max(20).optional(),
  entry: z.string().max(20).optional(),
  regulated: z.boolean().optional(),
  level: z.number().int().min(1).max(3).optional(),
  crossBorder: z.boolean().optional(),
  monthlyVolume: z.number().min(0).max(1e12).optional(),
  currency: z.string().length(3).optional(),
  at: z.coerce.date().optional(),
  planId: z.string().optional(),
  plan: planInlineSchema.optional(),
});

// POST /api/processing/estimate — full decomposition of one hypothetical charge
router.post('/estimate', authMiddleware, validateRequest(estimateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof estimateSchema>;
    let planInput: PlanInput | null = null;
    let planRow: Record<string, any> | null = null;
    if (body.planId) {
      planRow = await prisma.processingPlan.findFirst({ where: { id: body.planId, organizationId } });
      if (!planRow) return res.status(404).json({ success: false, message: 'Plan not found' });
      planInput = toPlanInput(planRow);
    } else if (body.plan) {
      planInput = toPlanInput(body.plan as Record<string, any>);
    } else {
      planRow = await prisma.processingPlan.findFirst({ where: { organizationId, status: 'ACTIVE' }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }] });
      planInput = planRow ? toPlanInput(planRow) : { model: 'INTERCHANGE_PLUS', markupBps: 0 };
    }
    const breakdown = costBreakdown(planInput, {
      amount: body.amount,
      brand: body.brand,
      cardType: body.cardType,
      entry: body.entry,
      regulated: body.regulated,
      level: body.level,
      crossBorder: body.crossBorder,
      monthlyVolume: body.monthlyVolume,
      currency: body.currency,
      at: body.at,
    });
    res.json({
      success: true,
      data: {
        breakdown,
        plan: planRow ? shapePlan(planRow) : planInput,
        // What the same sale costs in ancillary charges, so a "0.25% markup"
        // quote cannot hide a monthly statement/PCI/batch fee load.
        monthlyFixed: fixedMonthlyCharges(planInput),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/processing/level-assess — is this sale worth a Level 2/3 submission,
// what is still missing, and what it saves. The register calls this before
// asking the cashier to type a tax id, so the prompt is one specific field
// instead of a wall of optional boxes. Pure: it never touches the PSP.
const levelAssessSchema = z.object({
  amount: z.number().min(0).max(1e9),
  cardBrand: z.string().max(20).optional().nullable(),
  cardType: z.string().max(20).optional().nullable(),
  cardPresent: z.boolean().optional().nullable(),
  merchantCountry: z.string().max(2).optional().nullable(),
  ...{
    level: z.number().int().min(1).max(3).optional(),
    invoiceNumber: z.string().max(40).optional().nullable(),
    purchaseOrderNumber: z.string().max(40).optional().nullable(),
    taxId: z.string().max(40).optional().nullable(),
    taxIdType: z.string().max(6).optional().nullable(),
    customerCode: z.string().max(40).optional().nullable(),
    taxAmount: z.number().min(0).optional().nullable(),
    freightAmount: z.number().min(0).optional().nullable(),
    dutyAmount: z.number().min(0).optional().nullable(),
    discountAmount: z.number().min(0).optional().nullable(),
    shipToPostal: z.string().max(10).optional().nullable(),
    shipToCountry: z.string().max(2).optional().nullable(),
    summaryCommodityCode: z.string().max(8).optional().nullable(),
    dateServiceEnded: z.string().max(40).optional().nullable(),
    items: z.array(z.object({
      name: z.string().max(120).optional().nullable(),
      sku: z.string().max(60).optional().nullable(),
      quantity: z.number().min(0).optional().nullable(),
      unitPrice: z.number().min(0).optional().nullable(),
      lineTotal: z.number().min(0).optional().nullable(),
      discountAmount: z.number().min(0).optional().nullable(),
      taxAmount: z.number().min(0).optional().nullable(),
      commodityCode: z.string().max(8).optional().nullable(),
      unitOfMeasure: z.string().max(8).optional().nullable(),
      productCode: z.string().max(20).optional().nullable(),
    })).max(500).optional().nullable(),
  },
});

router.post('/level-assess', authMiddleware, validateRequest(levelAssessSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as LevelBuildInput & { amount: number; cardType?: string | null };
    const amount = Number(body.amount) || 0;
    const assessment = buildLevelPayload(body);
    const best = bestEffortLevel(body);
    const worth = levelDataWorthCollecting({
      brand: body.cardBrand,
      cardType: body.cardType,
      amount,
    });
    res.json({
      success: true,
      data: {
        worthCollecting: worth,
        requestedLevel: assessment.level,
        bestEffortLevel: best.level,
        qualifiable: assessment.qualifiable,
        downgradeTo: assessment.downgradeTo ?? null,
        savingsBps: assessment.savingsBps,
        savingsAmount: levelSavingsAmount(amount, assessment.savingsBps),
        lineCount: assessment.lineCount,
        missing: assessment.missing,
        errors: assessment.errors,
        prompts: assessment.prompts,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const compareSchema = z.object({
  currentPlanId: z.string().optional(),
  current: planInlineSchema.optional(),
  candidatePlanId: z.string().optional(),
  candidate: planInlineSchema.optional(),
  month: z.object({
    volume: z.number().min(0).max(1e12),
    transactions: z.number().int().min(0).max(1e8),
    batches: z.number().int().min(0).max(1e6).optional(),
    brandMix: z.string().max(20).optional(),
    regulated: z.boolean().optional(),
    cardPresentShare: z.number().min(0).max(100).optional(),
  }),
});

// POST /api/processing/compare — "what would they charge me vs. what I pay now"
router.post('/compare', authMiddleware, validateRequest(compareSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof compareSchema>;
    const resolve = async (planId?: string, inline?: PlanInline): Promise<PlanInput> => {
      if (inline) return toPlanInput(inline);
      if (!planId) throw new HttpError(400, 'Provide a planId or an inline plan for both sides of the comparison');
      const row = await prisma.processingPlan.findFirst({ where: { id: planId, organizationId } });
      if (!row) throw new HttpError(404, 'Plan not found');
      return toPlanInput(row);
    };
    const current = await resolve(body.currentPlanId, body.current);
    const candidate = await resolve(body.candidatePlanId, body.candidate);
    const currentCost = compareMonthly(current, body.month);
    const candidateCost = compareMonthly(candidate, body.month);
    res.json({
      success: true,
      data: {
        month: body.month,
        current: currentCost,
        candidate: candidateCost,
        savings: planSavings(current, candidate, body.month),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Cost lines & statements ────────────────────────────────────────────────

// GET /api/processing/costs?limit=&brand=&paymentId=
router.get('/costs', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.brand) where.cardBrand = String(req.query.brand).toUpperCase();
    if (req.query.paymentId) where.paymentId = String(req.query.paymentId);
    const rows = await prisma.cardCostLine.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(500, Number(req.query.limit) || 100),
    });
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        interchange: num(r.interchange),
        scheme: num(r.scheme),
        acquirerFee: num(r.acquirerFee),
        platformFee: num(r.platformFee),
        surcharge: num(r.surcharge),
        cashDiscount: num(r.cashDiscount),
        totalCost: num(r.totalCost),
      })),
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/processing/statement?period=YYYY-MM — the wholesale-style rollup
router.get('/statement', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const now = new Date();
    const period = String(req.query.period || periodKey(now));
    if (!/^\d{4}-\d{2}$/.test(period)) throw new HttpError(400, 'period must be YYYY-MM');
    const [year, month] = period.split('-').map(Number);
    const from = new Date(Date.UTC(year, month - 1, 1));
    const to = new Date(Date.UTC(year, month, 1));
    const [lines, plans] = await Promise.all([
      prisma.cardCostLine.findMany({ where: { organizationId, createdAt: { gte: from, lt: to } } }),
      prisma.processingPlan.findMany({ where: { organizationId }, orderBy: { version: 'asc' } }),
    ]);
    const asCostLines: CostLineLike[] = lines.map((l) => ({
      amount: 0,
      interchange: Number(l.interchange),
      scheme: Number(l.scheme),
      acquirerFee: Number(l.acquirerFee),
      platformFee: Number(l.platformFee),
      totalCost: Number(l.totalCost),
      level: l.level,
      cardBrand: l.cardBrand,
      createdAt: l.createdAt,
    }));
    // The gross is on the payment, not the cost line; join once by paymentId.
    const paymentIds = lines.map((l) => l.paymentId);
    const payments = paymentIds.length
      ? await prisma.payment.findMany({ where: { id: { in: paymentIds } }, select: { id: true, amount: true, method: true, status: true, createdAt: true } })
      : [];
    const amountById = new Map(payments.map((p) => [p.id, Number(p.amount)]));
    for (let i = 0; i < lines.length; i += 1) asCostLines[i].amount = amountById.get(lines[i].paymentId) ?? 0;

    const currentPlan = plans.filter((p) => p.status === 'ACTIVE').slice(-1)[0] || null;
    res.json({
      success: true,
      data: {
        period,
        rollup: rollupStatement(asCostLines, { period }),
        charges: lines.length,
        grossMatched: asCostLines.reduce((sum, l) => sum + (l.amount || 0), 0),
        plan: currentPlan ? shapePlan(currentPlan) : null,
        cardDataGaps: await gapCount(organizationId, from, to),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

/** Card charges in the window whose receipt-critical columns are still empty. */
async function gapCount(organizationId: string, from: Date, to: Date): Promise<number> {
  const details = await prisma.cardChargeDetail.findMany({
    where: { organizationId, createdAt: { gte: from, lt: to } },
    select: { authCode: true, cardBrand: true, cardLast4: true, entryMode: true, terminalId: true },
    take: 2000,
  });
  return details.filter((d) => !d.authCode || !d.cardBrand || !d.cardLast4 || !d.entryMode || !d.terminalId).length;
}

// POST /api/processing/costs/backfill — model cost lines for card payments that
// have none yet (imports, or charges taken before this feature was switched on).
router.post('/costs/backfill', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const from = req.body?.from ? new Date(String(req.body.from)) : new Date(Date.now() - 30 * 86400000);
    const to = req.body?.to ? new Date(String(req.body.to)) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new HttpError(400, 'Invalid from/to date');
    const planRow = await prisma.processingPlan.findFirst({ where: { organizationId, status: 'ACTIVE' }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }] });
    const planInput = planRow ? toPlanInput(planRow) : { model: 'INTERCHANGE_PLUS' as const, markupBps: Number(process.env.PROCESSING_BACKFILL_MARKUP_BPS || 0) };

    const candidates = await prisma.payment.findMany({
      where: {
        createdAt: { gte: from, lte: to },
        status: { in: ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED', 'AUTHORIZED'] },
        method: { in: ['CARD', 'CHIP', 'TAP', 'APPLE_PAY', 'GOOGLE_PAY', 'KEYED', 'MOTO'] },
        order: { organizationId },
      },
      take: Math.min(2000, Number(req.body?.limit) || 500),
    });
    // CardCostLine/CardChargeDetail carry no Prisma relation back to Payment by
    // design, so the two lookups are done here instead of through an include.
    const candidateIds = candidates.map((p) => p.id);
    const [existingLines, details] = await Promise.all([
      candidateIds.length ? prisma.cardCostLine.findMany({ where: { paymentId: { in: candidateIds } }, select: { paymentId: true } }) : Promise.resolve([]),
      candidateIds.length ? prisma.cardChargeDetail.findMany({ where: { paymentId: { in: candidateIds } } }) : Promise.resolve([]),
    ]);
    const costedIds = new Set(existingLines.map((l) => l.paymentId));
    const detailByPayment = new Map(details.map((d) => [d.paymentId, d]));
    const payments = candidates.filter((p) => !costedIds.has(p.id));

    let written = 0;
    for (const payment of payments) {
      const amount = Number(payment.amount);
      const detail = detailByPayment.get(payment.id);
      const breakdown = costBreakdown(planInput, {
        amount,
        brand: detail?.cardBrand,
        cardType: detail?.cardFunding,
        entry: detail?.entryMode,
        level: detail?.level || 1,
        currency: payment.currency,
        at: payment.createdAt,
      });
      await prisma.cardCostLine.upsert({
        where: { paymentId: payment.id },
        create: {
          organizationId,
          paymentId: payment.id,
          planId: planRow?.id ?? null,
          cardBrand: breakdown.brand,
          cardType: breakdown.cardType,
          regulated: breakdown.regulated,
          level: breakdown.level,
          interchange: breakdown.interchange,
          scheme: breakdown.scheme,
          acquirerFee: breakdown.acquirerFee,
          platformFee: breakdown.platformFee,
          totalCost: breakdown.totalCost,
          effectiveBps: breakdown.effectiveBps,
          estimated: true,
          currency: breakdown.currency,
        },
        update: {
          cardBrand: breakdown.brand,
          cardType: breakdown.cardType,
          level: breakdown.level,
          interchange: breakdown.interchange,
          scheme: breakdown.scheme,
          acquirerFee: breakdown.acquirerFee,
          platformFee: breakdown.platformFee,
          totalCost: breakdown.totalCost,
          effectiveBps: breakdown.effectiveBps,
        },
      });
      written += 1;
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'CARD_COST_BACKFILLED',
      resourceType: 'CARD_COST_LINE',
      newValue: { written, from: from.toISOString(), to: to.toISOString(), planId: planRow?.id ?? null },
    });
    res.json({
      success: true,
      data: { written, scanned: candidates.length, skipped: candidates.length - payments.length, plan: planRow ? shapePlan(planRow) : planInput },
      message: written ? `${written} cost line(s) modelled (estimated=true; replace with the acquirer statement when it arrives).` : 'No card payments without a cost line in that window.',
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Overview ───────────────────────────────────────────────────────────────

// GET /api/processing/overview
router.get('/overview', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [plans, lines, costLines] = await Promise.all([
      prisma.processingPlan.findMany({ where: { organizationId }, orderBy: [{ name: 'asc' }, { version: 'desc' }] }),
      prisma.payment.aggregate({
        _count: { _all: true },
        _sum: { amount: true },
        where: { createdAt: { gte: monthStart }, status: { in: ['COMPLETED', 'CAPTURED', 'SETTLED', 'RECONCILED'] }, order: { organizationId } },
      }),
      prisma.cardCostLine.findMany({ where: { organizationId, createdAt: { gte: monthStart } } }),
    ]);
    const active = plans.filter((p) => p.status === 'ACTIVE');
    const totalCost = costLines.reduce((sum, l) => sum + Number(l.totalCost), 0);
    // Gross of exactly the costed charges, so effectiveBps compares like with like.
    const costedPaymentIds = costLines.map((l) => l.paymentId);
    const costedPayments = costedPaymentIds.length
      ? await prisma.payment.findMany({ where: { id: { in: costedPaymentIds } }, select: { amount: true } })
      : [];
    const gross = Number(costedPayments.reduce((sum, p) => sum + Number(p.amount), 0).toFixed(2));
    const byBrand = new Map<string, { charges: number; cost: number }>();
    for (const line of costLines) {
      const key = line.cardBrand || 'UNKNOWN';
      const row = byBrand.get(key) || { charges: 0, cost: 0 };
      row.charges += 1;
      row.cost = Number((row.cost + Number(line.totalCost)).toFixed(4));
      byBrand.set(key, row);
    }
    const levelDiscounts = costLines.filter((l) => l.level > 1).length;
    res.json({
      success: true,
      data: {
        period: periodKey(now),
        planInForce: active.length ? shapePlan(active[0]) : null,
        awaitingAcknowledgement: active.filter((p) => !p.acknowledgedAt).map((p) => ({ id: p.id, name: p.name, version: p.version })),
        supersededCount: plans.filter((p) => p.status === 'SUPERSEDED').length,
        month: {
          charges: lines._count._all,
          gross: num(lines._sum.amount) ?? 0,
          costed: costLines.length,
          totalCost: Number(totalCost.toFixed(2)),
          effectiveBps: gross > 0 ? Math.round((totalCost / gross) * 10000) : 0,
          levelDiscountedCharges: levelDiscounts,
        },
        byBrand: [...byBrand.entries()].map(([brand, row]) => ({ brand, ...row })),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
