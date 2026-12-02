// ─── SURCHARGE / CASH-DISCOUNT / DUAL-PRICING PROGRAMS ──────────────────────
// A card fee is only legal if the brand, the funding type, the jurisdiction and
// the disclosure all line up. That arithmetic lives in services/cardFees.ts;
// this route stores programs, refuses to save an illegal one, and quotes a sale.
// Mounted at /api/fee-programs and /api/v1/fee-programs.

import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import {
  BRAND_CAPS,
  FEE_PROGRAM_KINDS,
  POST_DISCLOSURE_REQUIRED,
  SURCHARGE_BANNED_US_STATES,
  disclosureArtefacts,
  evaluateTender,
  programAvailability,
  programEconomics,
  refundSurchargePart,
  validateFeeProgram,
  type FeeProgramConfig,
  type TenderContext,
} from '../services/cardFees.js';

const router = Router();

const num = (value: unknown): number | null => (value == null ? null : Number(value));

const shape = <T extends Record<string, any>>(row: T) => ({
  ...row,
  fixedAmount: num(row.fixedAmount),
});

/** Row -> pure-config (the stored arrays are never null in the model). */
const toConfig = (row: Record<string, any>): FeeProgramConfig => ({
  kind: String(row.kind || 'SURCHARGE'),
  percent: Number(row.percent) || 0,
  capPercent: Number(row.capPercent) || 0,
  fixedAmount: num(row.fixedAmount) ?? 0,
  appliesToBrands: row.appliesToBrands ?? [],
  excludesFunding: row.excludesFunding ?? [],
  blockedRegions: row.blockedRegions ?? [],
  requiresDisclosure: Boolean(row.requiresDisclosure),
  disclosureText: row.disclosureText ?? '',
  receiptLabel: row.receiptLabel ?? '',
  defaultCashPrice: Boolean(row.defaultCashPrice),
  status: row.status ?? 'ACTIVE',
});

const programSchema = z.object({
  kind: z.enum(FEE_PROGRAM_KINDS as [string, ...string[]]),
  percent: z.number().min(0).max(20),
  capPercent: z.number().min(0).max(20).optional(),
  fixedAmount: z.number().min(0).max(1000).optional(),
  appliesToBrands: z.array(z.string().max(20)).min(1),
  excludesFunding: z.array(z.string().max(20)).optional(),
  blockedRegions: z.array(z.string().max(20)).optional(),
  requiresDisclosure: z.boolean().optional(),
  disclosureText: z.string().min(4).max(500),
  receiptLabel: z.string().min(2).max(60),
  defaultCashPrice: z.boolean().optional(),
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  effectiveFrom: z.coerce.date().optional(),
  effectiveTo: z.coerce.date().nullable().optional(),
});

// ─── Programs ───────────────────────────────────────────────────────────────

// GET /api/fee-programs?kind=&status=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.kind) where.kind = String(req.query.kind).toUpperCase();
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const rows = await prisma.feeProgram.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(200, Number(req.query.limit) || 50) });
    res.json({ success: true, data: rows.map(shape) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/fee-programs — an unlawful program is refused, not warned about
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(programSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof programSchema>;
    const config: FeeProgramConfig = { ...body };
    const check = validateFeeProgram(config);
    if (!check.valid) {
      return res.status(422).json({
        success: false,
        message: 'This program cannot be operated where it breaks a network rule or statute.',
        data: { findings: check.findings },
      });
    }
    const created = await prisma.feeProgram.create({
      data: {
        organizationId,
        kind: body.kind,
        percent: body.percent,
        capPercent: body.capPercent ?? BRAND_CAPS.VISA ?? 3,
        fixedAmount: body.fixedAmount ?? 0,
        appliesToBrands: body.appliesToBrands.map((b) => b.toUpperCase()),
        excludesFunding: (body.excludesFunding || ['DEBIT', 'PREPAID']).map((f) => f.toUpperCase()),
        blockedRegions: (body.blockedRegions || []).map((r) => r.toUpperCase()),
        requiresDisclosure: body.requiresDisclosure ?? true,
        disclosureText: body.disclosureText,
        receiptLabel: body.receiptLabel,
        defaultCashPrice: body.defaultCashPrice ?? false,
        status: body.status || 'ACTIVE',
        effectiveFrom: body.effectiveFrom || new Date(),
        effectiveTo: body.effectiveTo ?? null,
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'FEE_PROGRAM_CREATED',
      resourceType: 'FEE_PROGRAM',
      resourceId: created.id,
      newValue: { kind: created.kind, percent: Number(created.percent), advisories: check.findings.map((f) => f.message) },
    });
    res.status(201).json({
      success: true,
      data: { ...shape(created), findings: check.findings },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/fee-programs/rules — the caps the validator enforces, exposed to the UI
router.get('/rules', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    res.json({
      success: true,
      data: {
        brandCapsPercent: BRAND_CAPS,
        surchargeBannedUsStates: SURCHARGE_BANNED_US_STATES,
        postDisclosureRequired: POST_DISCLOSURE_REQUIRED,
        kinds: FEE_PROGRAM_KINDS,
        note: 'Debit can never be surcharged; Amex and Discover prohibit it outright; the UK/EEA prohibit consumer-credit surcharges.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/fee-programs/availability?country=&region=
router.get('/availability', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const country = req.query.country ? String(req.query.country).toUpperCase() : null;
    const region = req.query.region ? String(req.query.region).toUpperCase() : null;
    const jurisdiction = region || country;
    if (!jurisdiction) throw new HttpError(400, 'Provide country or region');
    const kinds = Object.fromEntries(FEE_PROGRAM_KINDS.map((kind) => [kind, programAvailability(jurisdiction, kind)])) as Record<string, { allowed: boolean; note: string }>;
    res.json({ success: true, data: { jurisdiction, country, region, kinds } });
  } catch (error) {
    handleError(error, res);
  }
});

const quoteSchema = z.object({
  programId: z.string().optional(),
  program: programSchema.partial().optional(),
  context: z.object({
    amount: z.number().min(0).max(1e9),
    brand: z.string().max(20).nullable().optional(),
    funding: z.string().max(20).nullable().optional(),
    country: z.string().max(4).nullable().optional(),
    region: z.string().max(8).nullable().optional(),
    costOfAcceptance: z.number().min(0).max(1e6).nullable().optional(),
    currency: z.string().length(3).optional(),
    cashPricePosted: z.boolean().nullable().optional(),
    isGiftInstrument: z.boolean().nullable().optional(),
  }),
});

// POST /api/fee-programs/quote — what the customer is asked for on THIS sale
router.post('/quote', authMiddleware, validateRequest(quoteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof quoteSchema>;
    let config: FeeProgramConfig | null = null;
    if (body.programId) {
      const row = await prisma.feeProgram.findFirst({ where: { id: body.programId, organizationId } });
      if (!row) return res.status(404).json({ success: false, message: 'Program not found' });
      config = toConfig(row);
    } else if (body.program) {
      config = toConfig({ ...body.program, percent: body.program.percent ?? 0, appliesToBrands: body.program.appliesToBrands ?? [], requiresDisclosure: body.program.requiresDisclosure ?? true, defaultCashPrice: body.program.defaultCashPrice ?? false });
    } else {
      const row = await prisma.feeProgram.findFirst({ where: { organizationId, status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
      config = row ? toConfig(row) : null;
    }
    if (!config) {
      return res.json({
        success: true,
        data: {
          allowed: true,
          fee: 0,
          discount: 0,
          payable: Number(body.context.amount),
          code: 'NO_PROGRAM',
          reason: 'No surcharge or cash-discount program is configured: the sticker price is charged.',
        },
      });
    }
    const verdict = evaluateTender(config, body.context as TenderContext);
    res.json({ success: true, data: { ...verdict, program: config } });
  } catch (error) {
    handleError(error, res);
  }
});

const refundPartSchema = z.object({
  originalAmount: z.number().min(0).max(1e9),
  originalFee: z.number().min(0).max(1e6),
  refundAmount: z.number().min(0).max(1e9),
});

// POST /api/fee-programs/refund-part — the fee follows the money back
router.post('/refund-part', authMiddleware, validateRequest(refundPartSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof refundPartSchema>;
    if (body.refundAmount > body.originalAmount) throw new HttpError(422, 'Refund exceeds the original sale');
    const fee = refundSurchargePart(body);
    res.json({
      success: true,
      data: fee,
      message: fee > 0
        ? 'A surcharge is refunded pro-rata with the goods — keeping it is an unearned fee.'
        : 'No surcharge was collected on the original sale.',
    });
  } catch (error) {
    handleError(error, res);
  }
});

const economicsSchema = z.object({
  volume: z.number().min(0).max(1e12),
  cardSharePercent: z.number().min(0).max(100),
  costPercent: z.number().min(0).max(30),
  cashHandlingCostPerSale: z.number().min(0).max(100).optional(),
  averageTicket: z.number().min(0).max(1e6).optional(),
  programId: z.string().optional(),
  program: programSchema.partial().optional(),
});

// POST /api/fee-programs/economics — does the program actually pay for itself
router.post('/economics', authMiddleware, validateRequest(economicsSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof economicsSchema>;
    let config: FeeProgramConfig | null = null;
    if (body.programId) {
      const row = await prisma.feeProgram.findFirst({ where: { id: body.programId, organizationId } });
      if (!row) return res.status(404).json({ success: false, message: 'Program not found' });
      config = toConfig(row);
    } else if (body.program) {
      config = toConfig({ ...body.program, percent: body.program.percent ?? 0 });
    } else {
      throw new HttpError(400, 'Provide programId or an inline program');
    }
    res.json({ success: true, data: programEconomics({ ...body, program: config }) });
  } catch (error) {
    handleError(error, res);
  }
});

const updateSchema = programSchema.partial();

// PUT /api/fee-programs/:id — re-validated on every edit
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(updateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.feeProgram.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Program not found' });
    const body = req.body as z.infer<typeof updateSchema>;
    const merged = toConfig({ ...existing, ...body });
    const check = validateFeeProgram(merged);
    if (!check.valid) return res.status(422).json({ success: false, message: 'That change makes the program unlawful.', data: { findings: check.findings } });
    const updated = await prisma.feeProgram.update({
      where: { id: existing.id },
      data: {
        ...(body.kind ? { kind: body.kind } : {}),
        ...(body.percent !== undefined ? { percent: body.percent } : {}),
        ...(body.capPercent !== undefined ? { capPercent: body.capPercent } : {}),
        ...(body.fixedAmount !== undefined ? { fixedAmount: body.fixedAmount } : {}),
        ...(body.appliesToBrands ? { appliesToBrands: body.appliesToBrands.map((b) => b.toUpperCase()) } : {}),
        ...(body.excludesFunding ? { excludesFunding: body.excludesFunding.map((f) => f.toUpperCase()) } : {}),
        ...(body.blockedRegions ? { blockedRegions: body.blockedRegions.map((r) => r.toUpperCase()) } : {}),
        ...(body.requiresDisclosure !== undefined ? { requiresDisclosure: body.requiresDisclosure } : {}),
        ...(body.disclosureText ? { disclosureText: body.disclosureText } : {}),
        ...(body.receiptLabel ? { receiptLabel: body.receiptLabel } : {}),
        ...(body.defaultCashPrice !== undefined ? { defaultCashPrice: body.defaultCashPrice } : {}),
        ...(body.status ? { status: body.status } : {}),
        ...(body.effectiveFrom ? { effectiveFrom: body.effectiveFrom } : {}),
        ...(body.effectiveTo !== undefined ? { effectiveTo: body.effectiveTo } : {}),
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'FEE_PROGRAM_UPDATED',
      resourceType: 'FEE_PROGRAM',
      resourceId: updated.id,
      previousValue: { percent: Number(existing.percent), status: existing.status, disclosureText: existing.disclosureText },
      newValue: { percent: Number(updated.percent), status: updated.status, disclosureText: updated.disclosureText },
    });
    res.json({ success: true, data: { ...shape(updated), findings: check.findings } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/fee-programs/:id/disclosures — where the notice has to physically appear
router.get('/:id/disclosures', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.feeProgram.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Program not found' });
    const config = toConfig(row);
    const check = validateFeeProgram(config);
    res.json({
      success: true,
      data: {
        program: shape(row),
        valid: check.valid,
        findings: check.findings,
        artefacts: disclosureArtefacts(config, { currency: 'USD' }),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/fee-programs/:id/status { status }
router.post('/:id/status', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ status: z.enum(['ACTIVE', 'PAUSED']) })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.feeProgram.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Program not found' });
    const status = String(req.body.status);
    const updated = await prisma.feeProgram.update({ where: { id: existing.id }, data: { status } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: status === 'ACTIVE' ? 'FEE_PROGRAM_RESUMED' : 'FEE_PROGRAM_PAUSED',
      resourceType: 'FEE_PROGRAM',
      resourceId: existing.id,
      previousValue: { status: existing.status },
      newValue: { status },
    });
    res.json({ success: true, data: shape(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
