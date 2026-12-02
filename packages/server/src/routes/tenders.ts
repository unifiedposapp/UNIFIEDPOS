// ─── RESTRICTED TENDERS: BENEFITS, CASH BACK, CHEQUES ───────────────────────
// The tenders every US competitor advertises and a generic POS gets wrong: SNAP/
// WIC/FSA/HSA benefits that may only pay for eligible lines, cash back on debit,
// and cheque conversion vs guaranteed ACH. The rules live in services/tenderRules.ts;
// this route holds the merchant's configured limits and applies them.
// Mounted at /api/tenders and /api/v1/tenders.

import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import {
  DEFAULT_CASHBACK,
  DEFAULT_CHECK_CONFIG,
  PARTIAL_PROGRAMS,
  RESTRICTED_TENDERS,
  decideCheckAcceptance,
  evaluateCashBack,
  itemEligibility,
  splitForProgram,
  tenderCatalogue,
  tenderMessageFor,
  validateSplitTenders,
  type CashBackConfig,
  type CheckInput,
  type EligibilityInput,
  type Program,
} from '../services/tenderRules.js';

const router = Router();

const PROGRAMS: Program[] = ['EBT_SNAP', 'WIC', 'FSA', 'HSA'];

const itemSchema = z.object({
  name: z.string().max(200).nullable().optional(),
  sku: z.string().max(80).nullable().optional(),
  barcode: z.string().max(80).nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  subcategory: z.string().max(80).nullable().optional(),
  department: z.string().max(80).nullable().optional(),
  price: z.number().min(0).max(1e9).nullable().optional(),
  quantity: z.number().min(0).max(1e6).nullable().optional(),
  snapEligible: z.boolean().nullable().optional(),
  fsaEligible: z.boolean().nullable().optional(),
  wicEligible: z.boolean().nullable().optional(),
  rxNumber: z.string().max(60).nullable().optional(),
  isPrescription: z.boolean().nullable().optional(),
  otcWithoutRx: z.boolean().nullable().optional(),
  sigisCode: z.string().max(40).nullable().optional(),
  serviceType: z.string().max(40).nullable().optional(),
  preparationState: z.string().max(20).nullable().optional(),
  alcohol: z.boolean().nullable().optional(),
  tobacco: z.boolean().nullable().optional(),
  ageRestricted: z.boolean().nullable().optional(),
  isDelivery: z.boolean().nullable().optional(),
  isTip: z.boolean().nullable().optional(),
});

const cashBackSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  limit: z.number().min(0).max(10000).nullable().optional(),
  allowedTenders: z.array(z.string().max(20)).nullable().optional(),
  denominations: z.array(z.number().min(0).max(10000)).nullable().optional(),
  fee: z.number().min(0).max(1000).nullable().optional(),
  perTransactionLimit: z.number().min(0).max(10000).nullable().optional(),
  dailyLimit: z.number().min(0).max(100000).nullable().optional(),
  minPurchase: z.number().min(0).max(100000).nullable().optional(),
});

const checkSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  mode: z.enum(['CONVERSION', 'GUARANTEED', 'COLLECTION', 'REFUSE']).nullable().optional(),
  guaranteeLimit: z.number().min(0).max(100000).nullable().optional(),
  largeCheckThreshold: z.number().min(0).max(100000).nullable().optional(),
  feePercent: z.number().min(0).max(30).nullable().optional(),
  feeFixed: z.number().min(0).max(1000).nullable().optional(),
  requireId: z.boolean().nullable().optional(),
  blockVerdicts: z.array(z.string().max(30)).nullable().optional(),
  maxPriorReturns: z.number().min(0).max(100).nullable().optional(),
  maxDaysPostdated: z.number().min(0).max(365).nullable().optional(),
});

/**
 * Merge stored overrides onto the code defaults. A stored `null` means "unset",
 * not "zero" — letting it through would silently turn a $500 guarantee limit into
 * a refusal of every cheque.
 */
const mergeDefined = <T extends Record<string, any>>(defaults: T, overrides: unknown): T => {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries((overrides as Record<string, unknown> | null) || {})) {
    if (value !== null && value !== undefined) clean[key] = value;
  }
  return { ...defaults, ...(clean as Partial<T>) } as T;
};

const policyShape = (row: Record<string, any> | null) => ({
  cashBack: mergeDefined(DEFAULT_CASHBACK, row?.cashBack),
  check: mergeDefined(DEFAULT_CHECK_CONFIG, row?.check),
  enabledTenders: (row?.enabledTenders as string[] | undefined) ?? [],
  requireEligibility: row?.requireEligibility ?? true,
  configured: Boolean(row),
});

/** The merchant's stored overrides, or the code defaults when nothing was saved. */
async function loadPolicy(organizationId: string) {
  const row = await prisma.tenderPolicy.findUnique({ where: { organizationId } });
  return { row, policy: policyShape(row) };
}

// ─── POLICY ─────────────────────────────────────────────────────────────────

// GET /api/tenders/config
router.get('/config', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const { policy } = await loadPolicy(organizationId);
    res.json({ success: true, data: policy });
  } catch (error) {
    handleError(error, res);
  }
});

const tenderConfigSchema = z.object({
  cashBack: cashBackSchema.optional(),
  check: checkSchema.optional(),
  enabledTenders: z.array(z.enum(RESTRICTED_TENDERS as [string, ...string[]])).optional(),
  requireEligibility: z.boolean().optional(),
});

// PUT /api/tenders/config — the limits a counter is allowed to apply
router.put('/config', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(tenderConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof tenderConfigSchema>;
    const existing = await prisma.tenderPolicy.findUnique({ where: { organizationId } });

    // A guarantee mode with no guarantee limit would promise funds nobody backs.
    if (body.check?.mode === 'GUARANTEED' && Number(body.check.guaranteeLimit ?? DEFAULT_CHECK_CONFIG.guaranteeLimit) <= 0) {
      throw new HttpError(422, 'Guaranteed ACH needs a guarantee limit above zero.');
    }
    const perTx = body.cashBack?.perTransactionLimit;
    const daily = body.cashBack?.dailyLimit;
    if (perTx != null && daily != null && perTx > daily) {
      throw new HttpError(422, 'The per-transaction cash-back limit cannot exceed the daily limit.');
    }

    const saved = await prisma.tenderPolicy.upsert({
      where: { organizationId },
      update: {
        ...(body.cashBack ? { cashBack: body.cashBack as unknown as Record<string, never> } : {}),
        ...(body.check ? { check: body.check as unknown as Record<string, never> } : {}),
        ...(body.enabledTenders ? { enabledTenders: body.enabledTenders } : {}),
        ...(body.requireEligibility !== undefined ? { requireEligibility: body.requireEligibility } : {}),
      },
      create: {
        organizationId,
        cashBack: (body.cashBack as Record<string, never> | undefined) ?? {},
        check: (body.check as Record<string, never> | undefined) ?? {},
        enabledTenders: body.enabledTenders ?? [],
        requireEligibility: body.requireEligibility ?? true,
      },
    });

    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'TENDER_POLICY_UPDATED',
      resourceType: 'TENDER_POLICY',
      resourceId: saved.id,
      previousValue: existing ? { cashBack: existing.cashBack, check: existing.check, enabledTenders: existing.enabledTenders } : null,
      newValue: { cashBack: saved.cashBack, check: saved.check, enabledTenders: saved.enabledTenders },
    });
    res.json({ success: true, data: policyShape(saved) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/tenders/catalogue — what the payment sheet should offer
router.get('/catalogue', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const { policy } = await loadPolicy(organizationId);
    const allowed = policy.enabledTenders.length ? policy.enabledTenders.map((t) => String(t).toUpperCase()) : null;
    const catalogue = tenderCatalogue().filter((entry) => !allowed || allowed.includes(entry.kind));
    res.json({
      success: true,
      data: {
        tenders: catalogue,
        partialPrograms: PARTIAL_PROGRAMS,
        requireEligibility: policy.requireEligibility,
        note: 'Partial programs pay eligible lines only; the remainder must be settled on another tender.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── BENEFIT ELIGIBILITY ────────────────────────────────────────────────────

const eligibilitySchema = z.object({
  program: z.enum(PROGRAMS as [string, ...string[]]).optional(),
  programs: z.array(z.enum(PROGRAMS as [string, ...string[]])).optional(),
  items: z.array(itemSchema).min(1).max(500),
});

// POST /api/tenders/eligibility — line-by-line SNAP/WIC/FSA/HSA verdicts
router.post('/eligibility', authMiddleware, validateRequest(eligibilitySchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof eligibilitySchema>;
    const programs = (body.programs?.length ? body.programs : [body.program || 'EBT_SNAP']) as Program[];
    const results = programs.map((program) => {
      const verdicts = body.items.map((item, index) => ({ index, ...itemEligibility(item as EligibilityInput, program) }));
      return {
        program,
        verdicts,
        eligibleAmount: verdicts.filter((v) => v.eligible).reduce((sum, v) => sum + v.amount, 0),
        ineligibleCount: verdicts.filter((v) => !v.eligible).length,
      };
    });
    res.json({ success: true, data: results });
  } catch (error) {
    handleError(error, res);
  }
});

const splitSchema = eligibilitySchema.extend({
  benefitAvailable: z.number().min(0).max(1e9).optional(),
  taxTreatment: z.enum(['INCLUDE_TAX', 'EXCLUDE_TAX']).nullable().optional(),
  taxAmount: z.number().min(0).max(1e9).nullable().optional(),
});

// POST /api/tenders/split — how a benefit card divides this basket
router.post('/split', authMiddleware, validateRequest(splitSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof splitSchema>;
    const program = (body.program || body.programs?.[0] || 'EBT_SNAP') as Program;
    const { policy } = await loadPolicy(organizationId);
    if (policy.enabledTenders.length && !policy.enabledTenders.map((t) => t.toUpperCase()).includes(program)) {
      throw new HttpError(422, `${program} is disabled for this business; enable it in the tender policy first.`);
    }
    const split = splitForProgram({
      program,
      items: body.items as EligibilityInput[],
      benefitAvailable: body.benefitAvailable ?? null,
      taxTreatment: body.taxTreatment ?? null,
      taxAmount: body.taxAmount ?? null,
    });
    res.json({ success: true, data: { ...split, message: tenderMessageFor(split) } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── CASH BACK ──────────────────────────────────────────────────────────────

// POST /api/tenders/cashback — is this cash-back request permissible
router.post('/cashback', authMiddleware, validateRequest(z.object({
  tender: z.string().max(20),
  purchase: z.number().min(0).max(1e9).optional(),
  requested: z.number().min(0).max(1e9),
  dailyAlreadyGiven: z.number().min(0).max(1e9).optional(),
  config: cashBackSchema.optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as {
      tender: string;
      purchase?: number;
      requested: number;
      dailyAlreadyGiven?: number;
      config?: CashBackConfig;
    };
    const { policy } = await loadPolicy(organizationId);
    const verdict = evaluateCashBack({
      // An explicit request override wins: a register may be stricter than the chain.
      config: mergeDefined(policy.cashBack, body.config) as CashBackConfig,
      tender: body.tender,
      purchase: body.purchase,
      requested: body.requested,
      dailyAlreadyGiven: body.dailyAlreadyGiven,
    });
    res.json({ success: true, data: verdict });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── CHEQUES ────────────────────────────────────────────────────────────────

const checkInputSchema = z.object({
  amount: z.number().min(0).max(1e9),
  verdict: z.string().max(30).nullable().optional(),
  priorReturns: z.number().min(0).max(1000).nullable().optional(),
  accountAgeMonths: z.number().min(0).max(1200).nullable().optional(),
  isPostdated: z.boolean().nullable().optional(),
  postdateDays: z.number().min(0).max(3650).nullable().optional(),
  hasId: z.boolean().nullable().optional(),
  idType: z.string().max(30).nullable().optional(),
  state: z.string().max(8).nullable().optional(),
  isBusiness: z.boolean().nullable().optional(),
  micrValid: z.boolean().nullable().optional(),
  fieldsComplete: z.boolean().nullable().optional(),
});

// POST /api/tenders/check — conversion, guarantee, collection or refuse
router.post('/check', authMiddleware, validateRequest(checkInputSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as CheckInput;
    const { policy } = await loadPolicy(organizationId);
    const decision = decideCheckAcceptance(body, policy.check);
    res.json({ success: true, data: decision });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SPLIT-TENDER ARITHMETIC ────────────────────────────────────────────────

// POST /api/tenders/validate — final guard before a partial-tender sale commits
router.post('/validate', authMiddleware, validateRequest(z.object({
  total: z.number().min(0).max(1e9),
  allowOverpayTolerance: z.number().min(0).max(100).optional(),
  tenders: z.array(z.object({
    kind: z.string().max(20),
    amount: z.number().min(0).max(1e9),
    /** Eligible subtotal when a benefit card only covers part of the basket. */
    eligibleAmount: z.number().min(0).max(1e9).nullable().optional(),
  })).min(1).max(20),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as {
      total: number;
      allowOverpayTolerance?: number;
      tenders: { kind: string; amount: number; eligibleAmount?: number | null }[];
    };
    const { policy } = await loadPolicy(organizationId);
    const result = validateSplitTenders(body.tenders, body.total, { allowOverpayTolerance: body.allowOverpayTolerance });

    // Policy layer on top of the arithmetic: disabled tenders and over-claiming
    // benefit cards, both of which produce a sale the merchant cannot collect.
    const allowed = policy.enabledTenders.length ? policy.enabledTenders.map((t) => t.toUpperCase()) : null;
    for (const tender of body.tenders) {
      const kind = String(tender.kind || '').toUpperCase();
      if (allowed && !allowed.includes(kind)) result.errors.push(`${tender.kind} is disabled for this business.`);
      if (PARTIAL_PROGRAMS.includes(kind as (typeof PARTIAL_PROGRAMS)[number]) && tender.eligibleAmount != null && tender.amount > tender.eligibleAmount + 0.005) {
        result.errors.push(`${tender.kind} is being charged ${tender.amount.toFixed(2)} but only ${tender.eligibleAmount.toFixed(2)} of this basket is eligible.`);
      }
    }
    result.ok = result.errors.length === 0;

    res.json({ success: true, data: result });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
