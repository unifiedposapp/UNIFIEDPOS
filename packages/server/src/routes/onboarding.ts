// ─── MERCHANT ONBOARDING & KYB UNDERWRITING ──────────────────────────────────
// Every processor on the audit list (Stax, Merchant One, Helcim, Chase, Clover)
// either onboards merchants or hands them to an ISO, and none of them can do it
// without a know-your-business file: entity type, tax identifier, MCC, beneficial
// owners at the 25% threshold, and a decision that says why. This route owns the
// application, the document trail and the decision. The scoring maths and the FinCEN
// CDD rule live in services/merchantUnderwriting.ts.
// Mounted at /api/onboarding and /api/v1/onboarding.

import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import {
  APPLICATION_STATUSES,
  ENTITY_TYPES,
  MCC_CATALOGUE,
  PROHIBITED_INDUSTRIES,
  RECHECK_MONTHS,
  RISK_TIERS,
  UBO_OWNERSHIP_THRESHOLD,
  decideApplication,
  detectProhibitedIndustry,
  documentChecklist,
  mccLookup,
  mccTier,
  recheckQueue,
  scoreApplication,
  termsFor,
  underwritingSummary,
  validateBeneficialOwners,
  validateDescriptor,
  type ApplicationInput,
  type OwnerInput,
  type RiskTier,
} from '../services/merchantUnderwriting.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;
const envNum = (key: string, fallback: number): number => {
  const raw = process.env[key];
  const value = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

/**
 * How strict the gate is. An ISO with a staffed underwriting desk sets a low
 * auto-approve line and requires identity verification; a self-serve tenant leaves
 * the defaults and everything lands in CHANGES_REQUESTED for a human.
 */
function gatePolicy() {
  const band = (process.env.KYB_REVIEW_BAND || '').split(',').map((v) => Number(v.trim()));
  return {
    autoApproveAbove: envNum('KYB_AUTO_APPROVE_ABOVE', 80),
    reviewBand: band.length === 2 && band.every((v) => Number.isFinite(v)) ? ([band[0], band[1]] as [number, number]) : undefined,
    requireOwnerVerification: String(process.env.KYB_REQUIRE_OWNER_VERIFICATION || '').toLowerCase() === 'true',
  };
}

/** Legal moves on the pipeline. Anything else is refused rather than silently saved. */
const STATUS_FLOW: Record<string, string[]> = {
  DRAFT: ['SUBMITTED', 'DECLINED'],
  SUBMITTED: ['UNDER_REVIEW', 'APPROVED', 'DECLINED', 'CHANGES_REQUESTED'],
  UNDER_REVIEW: ['APPROVED', 'DECLINED', 'CHANGES_REQUESTED'],
  CHANGES_REQUESTED: ['SUBMITTED', 'UNDER_REVIEW', 'DECLINED'],
  APPROVED: [],
  DECLINED: ['DRAFT'],
};

const ownersOf = (row: Record<string, any> | null | undefined): OwnerInput[] => (Array.isArray(row?.beneficialOwners) ? (row.beneficialOwners as OwnerInput[]) : []);

/** recheckQueue only reads the KYB-refresh columns; screening is Json in the database. */
const toRecheckRow = (row: Record<string, any>) => ({
  id: String(row.id),
  status: row.status ?? null,
  riskTier: row.riskTier ?? null,
  decidedAt: row.decidedAt ?? null,
  recheckDueAt: row.recheckDueAt ?? null,
  screening: row.screening && typeof row.screening === 'object' && !Array.isArray(row.screening)
    ? { asOf: String((row.screening as Record<string, any>).asOf ?? '') || null }
    : null,
});

/** Row → the pure module's input. Decimals flatten; JSON arrays get their shape back. */
const toInput = (row: Record<string, any> | null | undefined): ApplicationInput => ({
  legalName: row?.legalName ?? null,
  tradingName: row?.tradingName ?? null,
  entityType: row?.entityType ?? null,
  country: row?.country ?? null,
  taxId: row?.taxId ?? null,
  registrationNumber: row?.registrationNumber ?? null,
  mcc: row?.mcc ?? null,
  vertical: row?.vertical ?? null,
  description: row?.description ?? null,
  websiteUrl: row?.websiteUrl ?? null,
  estimatedMonthlyVolume: money(row?.estimatedMonthlyVolume),
  averageTicket: money(row?.averageTicket),
  ticketMax: money(row?.ticketMax),
  onlineSharePercent: Number(row?.onlineSharePercent) || 0,
  cardNotPresentPercent: Number(row?.cardNotPresentPercent) || 0,
  establishedMonths: Number(row?.establishedMonths) || 0,
  beneficialOwners: ownersOf(row),
  principals: Array.isArray(row?.principals) ? row.principals : [],
  bankAccount: row?.bankAccount ?? null,
  processingHistory: row?.processingHistory && typeof row.processingHistory === 'object' ? (row.processingHistory as ApplicationInput['processingHistory']) : null,
  screening: row?.screening && typeof row.screening === 'object' ? (row.screening as ApplicationInput['screening']) : null,
  docs: Array.isArray(row?.documents) ? (row.documents as string[]) : [],
});

const shapeApplication = (row: Record<string, any>) => ({
  ...row,
  estimatedMonthlyVolume: money(row.estimatedMonthlyVolume),
  averageTicket: money(row.averageTicket),
  ticketMax: money(row.ticketMax),
});

/** A new application needs a reference a human can quote on the phone. */
function newReference(): string {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const noise = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `KYB-${stamp}-${noise}`;
}

// ─── REFERENCE DATA ──────────────────────────────────────────────────────────

// GET /api/onboarding/mcc?q=&tier= — the catalogue the picker shows
router.get('/mcc', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const tier = req.query.tier ? String(req.query.tier).toUpperCase() : null;
    const rows = MCC_CATALOGUE.filter((entry) => {
      if (tier && entry.tier !== tier) return false;
      if (!q) return true;
      return entry.code.includes(q) || entry.name.toLowerCase().includes(q) || entry.category.toLowerCase().includes(q);
    });
    res.json({
      success: true,
      data: {
        entries: rows.slice(0, Number(req.query.limit) || 200),
        total: MCC_CATALOGUE.length,
        tiers: RISK_TIERS,
        recheckMonths: RECHECK_MONTHS,
        prohibited: PROHIBITED_INDUSTRIES.map((p) => ({ label: p.label, why: p.why })),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/onboarding/mcc/:code
router.get('/mcc/:code', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const entry = mccLookup(req.params.code);
    if (!entry) return res.status(404).json({ success: false, message: `MCC ${req.params.code} is not in the catalogue; confirm the code with the acquirer.` });
    res.json({ success: true, data: { ...entry, tier: mccTier(entry.code), recheckMonths: RECHECK_MONTHS[entry.tier] } });
  } catch (error) {
    handleError(error, res);
  }
});

const descriptorSchema = z.object({
  descriptor: z.string().max(60),
  legalName: z.string().max(120).nullable().optional(),
  tradingName: z.string().max(120).nullable().optional(),
  city: z.string().max(60).nullable().optional(),
});

// POST /api/onboarding/descriptor — check a statement descriptor before it ships
router.post('/descriptor', authMiddleware, validateRequest(descriptorSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof descriptorSchema>;
    res.json({ success: true, data: validateDescriptor(body.descriptor, { legalName: body.legalName, tradingName: body.tradingName, city: body.city }) });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── PIPELINE ────────────────────────────────────────────────────────────────

// GET /api/onboarding/summary
router.get('/summary', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const rows = await prisma.merchantApplication.findMany({ where: { organizationId }, take: 1000 });
    const now = new Date();
    res.json({
      success: true,
      data: {
        pipeline: underwritingSummary(rows, now),
        recheck: recheckQueue(rows.map(toRecheckRow), now),
        gate: gatePolicy(),
        statuses: APPLICATION_STATUSES,
        entityTypes: ENTITY_TYPES,
        uboThresholdPercent: UBO_OWNERSHIP_THRESHOLD,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/onboarding/recheck — periodic KYB refresh that is due or overdue
router.get('/recheck', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const rows = await prisma.merchantApplication.findMany({ where: { organizationId, status: 'APPROVED' } });
    const due = recheckQueue(rows.map(toRecheckRow), new Date());
    res.json({ success: true, data: { due, total: rows.length, cadenceMonths: RECHECK_MONTHS } });
  } catch (error) {
    handleError(error, res);
  }
});

const applicationSchema = z.object({
  legalName: z.string().min(2).max(140),
  tradingName: z.string().max(140).nullable().optional(),
  entityType: z.enum(ENTITY_TYPES as [string, ...string[]]).optional(),
  country: z.string().length(2),
  taxId: z.string().min(4).max(40),
  registrationNumber: z.string().max(60).nullable().optional(),
  mcc: z.string().regex(/^\d{4}$/, 'MCC is a four-digit code'),
  vertical: z.string().max(60).nullable().optional(),
  description: z.string().max(1000).nullable().optional(),
  websiteUrl: z.string().max(200).nullable().optional(),
  estimatedMonthlyVolume: z.number().min(0).max(1e11).optional(),
  averageTicket: z.number().min(0).max(1e7).optional(),
  ticketMax: z.number().min(0).max(1e7).optional(),
  onlineSharePercent: z.number().min(0).max(100).optional(),
  cardNotPresentPercent: z.number().min(0).max(100).optional(),
  establishedMonths: z.number().int().min(0).max(1440).optional(),
  bankAccount: z.string().max(64).nullable().optional(),
  processingHistory: z.object({
    months: z.number().int().min(0).max(1200).optional(),
    chargebackRate: z.number().min(0).max(100).optional(),
    volume: z.number().min(0).max(1e11).optional(),
    priorDecline: z.boolean().optional(),
  }).nullable().optional(),
  documents: z.array(z.string().max(60)).max(60).optional(),
});

const ownersSchema = z.object({
  owners: z.array(z.object({
    name: z.string().min(2).max(140),
    role: z.string().max(60).nullable().optional(),
    ownershipPercent: z.number().min(0).max(100).nullable().optional(),
    dob: z.string().max(24).nullable().optional(),
    country: z.string().max(2).nullable().optional(),
    idType: z.string().max(30).nullable().optional(),
    idNumberMasked: z.string().max(30).nullable().optional(),
    isControlPerson: z.boolean().nullable().optional(),
    verified: z.boolean().nullable().optional(),
    sanctions: z.enum(['CLEAR', 'HIT', 'PENDING', 'NOT_RUN']).nullable().optional(),
    pep: z.boolean().nullable().optional(),
  })).max(40),
});

const scoreSchema = applicationSchema.partial().extend({
  owners: ownersSchema.shape.owners.optional(),
  beneficialOwners: ownersSchema.shape.owners.optional(),
});

// POST /api/onboarding/score — dry run: what would this application score?
router.post('/score', authMiddleware, validateRequest(scoreSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = (req.body || {}) as z.infer<typeof scoreSchema>;
    const input: ApplicationInput = { ...body, beneficialOwners: body.owners ?? body.beneficialOwners ?? [] } as ApplicationInput;
    const scored = scoreApplication(input);
    res.json({
      success: true,
      data: {
        ...scored,
        owners: validateBeneficialOwners(input.beneficialOwners || []),
        terms: termsFor({
          riskTier: scored.riskTier,
          score: scored.score,
          volume: Number(input.estimatedMonthlyVolume) || 0,
          cnpPercent: Number(input.cardNotPresentPercent) || 0,
          establishedMonths: Number(input.establishedMonths) || 0,
        }),
        prohibited: detectProhibitedIndustry(`${input.vertical || ''} ${input.description || ''} ${input.tradingName || ''}`),
        gate: gatePolicy(),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/onboarding?status=&tier=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    if (req.query.tier) where.riskTier = String(req.query.tier).toUpperCase();
    const rows = await prisma.merchantApplication.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(200, Number(req.query.limit) || 50) });
    res.json({ success: true, data: rows.map(shapeApplication) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/onboarding — open an application (starts as DRAFT)
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(applicationSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof applicationSchema>;
    const entry = mccLookup(body.mcc);
    const created = await prisma.merchantApplication.create({
      data: {
        organizationId,
        reference: newReference(),
        legalName: body.legalName,
        tradingName: body.tradingName ?? null,
        entityType: body.entityType ?? 'LLC',
        country: body.country.toUpperCase(),
        taxId: body.taxId,
        registrationNumber: body.registrationNumber ?? null,
        mcc: body.mcc,
        mccName: entry?.name ?? null,
        vertical: body.vertical ?? null,
        description: body.description ?? null,
        websiteUrl: body.websiteUrl ?? null,
        processingHistory: (body.processingHistory ?? null) as Prisma.InputJsonValue,
        documents: (body.documents ?? []) as Prisma.InputJsonValue,
        estimatedMonthlyVolume: body.estimatedMonthlyVolume ?? 0,
        averageTicket: body.averageTicket ?? 0,
        ticketMax: body.ticketMax ?? 0,
        onlineSharePercent: body.onlineSharePercent ?? 0,
        cardNotPresentPercent: body.cardNotPresentPercent ?? 0,
        establishedMonths: body.establishedMonths ?? 0,
        bankAccount: body.bankAccount ?? null,
        status: 'DRAFT',
        riskTier: entry ? entry.tier : 'LOW',
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_APPLICATION_CREATED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: created.id,
      newValue: { reference: created.reference, mcc: created.mcc, entityType: created.entityType, country: created.country },
    });
    const checklist = documentChecklist(toInput(created));
    res.status(201).json({ success: true, data: shapeApplication(created), requiredDocuments: checklist });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/onboarding/:id — the file, the score and what is still missing
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Application not found' });
    const input = toInput(row);
    const scored = scoreApplication(input);
    const owners = validateBeneficialOwners(input.beneficialOwners || []);
    res.json({
      success: true,
      data: {
        ...shapeApplication(row),
        score: scored,
        owners,
        terms: termsFor({
          riskTier: scored.riskTier,
          score: scored.score,
          volume: Number(input.estimatedMonthlyVolume) || 0,
          cnpPercent: Number(input.cardNotPresentPercent) || 0,
          establishedMonths: Number(input.establishedMonths) || 0,
        }),
        nextStatuses: STATUS_FLOW[String(row.status).toUpperCase()] || [],
        gate: gatePolicy(),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/onboarding/:id — edit the file. A decided application is immutable.
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(applicationSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    if (['APPROVED', 'DECLINED'].includes(String(existing.status).toUpperCase())) {
      throw new HttpError(422, `A ${existing.status} application cannot be edited — open a new one or request a re-underwrite.`);
    }
    const body = req.body as Partial<z.infer<typeof applicationSchema>>;
    const entry = body.mcc ? mccLookup(body.mcc) : null;
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: {
        ...body,
        ...(entry ? { mccName: entry.name, riskTier: entry.tier } : {}),
        processingHistory: body.processingHistory === undefined ? undefined : (body.processingHistory as Prisma.InputJsonValue),
        documents: body.documents === undefined ? undefined : (body.documents as Prisma.InputJsonValue),
      } as Prisma.MerchantApplicationUncheckedUpdateInput,
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_APPLICATION_UPDATED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      previousValue: { mcc: existing.mcc, legalName: existing.legalName, estimatedMonthlyVolume: money(existing.estimatedMonthlyVolume) },
      newValue: { mcc: updated.mcc, legalName: updated.legalName, estimatedMonthlyVolume: money(updated.estimatedMonthlyVolume) },
    });
    res.json({ success: true, data: shapeApplication(updated), missingDocuments: documentChecklist(toInput(updated)) });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/onboarding/:id/owners — the CDD owner table (25% rule + control person)
router.post('/:id/owners', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(ownersSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    const body = req.body as z.infer<typeof ownersSchema>;
    const verdict = validateBeneficialOwners(body.owners);
    if (!verdict.valid) {
      // Refused, not warned: filing an application that fails CDD wastes the
      // acquirer's review slot and flags the merchant.
      throw new HttpError(422, verdict.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.name}: ${f.message} — ${f.fix}`).join(' | '));
    }
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: { beneficialOwners: body.owners as unknown as Prisma.InputJsonValue },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_OWNERS_RECORDED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      // Names and document references stay out of the audit trail; counts do not
      // identify anyone and are enough to show the file changed.
      newValue: { owners: body.owners.length, ownershipTotal: verdict.ownershipTotal, warnings: verdict.findings.filter((f) => f.severity === 'WARN').map((f) => f.code) },
    });
    res.json({ success: true, data: { owners: ownersOf(updated), verdict, score: scoreApplication(toInput(updated)).score } });
  } catch (error) {
    handleError(error, res);
  }
});

const documentsSchema = z.object({
  add: z.array(z.string().max(60)).max(60).optional(),
  remove: z.array(z.string().max(60)).max(60).optional(),
});

// POST /api/onboarding/:id/documents — record what has been uploaded
router.post('/:id/documents', authMiddleware, validateRequest(documentsSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    const body = req.body as z.infer<typeof documentsSchema>;
    const have = new Set<string>(Array.isArray(existing.documents) ? (existing.documents as string[]) : []);
    for (const doc of body.add ?? []) have.add(doc.toUpperCase());
    for (const doc of body.remove ?? []) have.delete(doc.toUpperCase());
    const documents = [...have].sort();
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: { documents: documents as unknown as Prisma.InputJsonValue },
    });
    res.json({ success: true, data: { documents, missing: documentChecklist(toInput(updated)) } });
  } catch (error) {
    handleError(error, res);
  }
});

const screeningSchema = z.object({
  sanctions: z.enum(['CLEAR', 'HIT', 'PENDING', 'NOT_RUN']).optional(),
  pep: z.boolean().nullable().optional(),
  adverseMedia: z.enum(['NONE', 'MINOR', 'SERIOUS']).nullable().optional(),
  source: z.string().max(60).nullable().optional(),
  owners: z.array(z.object({ name: z.string().max(140), sanctions: z.enum(['CLEAR', 'HIT', 'PENDING', 'NOT_RUN']).optional(), pep: z.boolean().optional(), verified: z.boolean().optional() })).max(40).optional(),
});

// POST /api/onboarding/:id/screening — store the sanctions/PEP verdict, not the raw hit
router.post('/:id/screening', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(screeningSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    const body = req.body as z.infer<typeof screeningSchema>;
    const screening = {
      sanctions: body.sanctions ?? ((existing.screening as Record<string, any> | null)?.sanctions ?? 'NOT_RUN'),
      pep: body.pep ?? ((existing.screening as Record<string, any> | null)?.pep ?? null),
      adverseMedia: body.adverseMedia ?? ((existing.screening as Record<string, any> | null)?.adverseMedia ?? null),
      source: body.source ?? ((existing.screening as Record<string, any> | null)?.source ?? null),
      asOf: new Date().toISOString(),
    };
    // Fold the per-owner verdicts into the owner table so a sanctions hit on an
    // owner cannot be lost by editing the entity-level record.
    let owners = ownersOf(existing);
    if (body.owners?.length) {
      owners = owners.map((owner) => {
        const match = body.owners!.find((o) => String(o.name || '').trim().toLowerCase() === String(owner.name || '').trim().toLowerCase());
        return match ? { ...owner, ...(match.sanctions ? { sanctions: match.sanctions } : {}), ...(match.pep != null ? { pep: match.pep } : {}), ...(match.verified != null ? { verified: match.verified } : {}) } : owner;
      });
    }
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: { screening: screening as unknown as Prisma.InputJsonValue, beneficialOwners: owners as unknown as Prisma.InputJsonValue },
    });
    const scored = scoreApplication(toInput(updated));
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_SCREENING_RECORDED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      previousValue: { asOf: (existing.screening as Record<string, any> | null)?.asOf ?? null },
      newValue: { sanctions: screening.sanctions, pep: screening.pep, adverseMedia: screening.adverseMedia, score: scored.score },
    });
    res.json({ success: true, data: { screening, score: scored, blockers: scored.blockers } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/onboarding/:id/submit — hand it to underwriting
router.post('/:id/submit', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    if (!['DRAFT', 'CHANGES_REQUESTED'].includes(String(existing.status).toUpperCase())) {
      throw new HttpError(422, `Only a DRAFT or CHANGES_REQUESTED application can be submitted; this one is ${existing.status}.`);
    }
    const input = toInput(existing);
    const owners = validateBeneficialOwners(input.beneficialOwners || []);
    const scored = scoreApplication(input);
    const missing = scored.missingDocuments;
    if (!owners.valid || missing.length) {
      const reasons = [...owners.findings.filter((f) => f.severity === 'ERROR').map((f) => `${f.name}: ${f.message}`), ...missing.map((doc) => `${doc} outstanding`)];
      const updated = await prisma.merchantApplication.update({
        where: { id: existing.id },
        data: { status: 'CHANGES_REQUESTED', declineReasons: reasons, score: scored.score, riskTier: scored.riskTier },
      });
      res.status(422).json({ success: false, message: reasons[0], data: { reasons, application: shapeApplication(updated), owners, score: scored } });
      return;
    }
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: { status: 'SUBMITTED', submittedAt: new Date(), score: scored.score, riskTier: scored.riskTier, declineReasons: [] },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_APPLICATION_SUBMITTED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      previousValue: { status: existing.status },
      newValue: { status: updated.status, score: updated.score, tier: updated.riskTier },
    });
    await emitEvent({ organizationId, event: 'kyb.submitted', data: { id: updated.id, reference: updated.reference, score: updated.score, riskTier: updated.riskTier } });
    res.json({ success: true, data: shapeApplication(updated), score: scored });
  } catch (error) {
    handleError(error, res);
  }
});

const decisionSchema = z.object({
  status: z.enum(['UNDER_REVIEW', 'APPROVED', 'DECLINED', 'CHANGES_REQUESTED']).optional(),
  note: z.string().max(1000).nullable().optional(),
  acquirerCode: z.string().max(40).nullable().optional(),
  planId: z.string().nullable().optional(),
  overrideTier: z.enum(RISK_TIERS as [string, ...string[]]).nullable().optional(),
  applyTerms: z.boolean().optional(),
});

// POST /api/onboarding/:id/decision — the underwriting call, with its reasons on file
router.post('/:id/decision', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(decisionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    if (String(existing.status).toUpperCase() === 'APPROVED') throw new HttpError(422, 'This application is already approved.');
    const body = req.body as z.infer<typeof decisionSchema>;
    const gate = gatePolicy();
    const input = toInput(existing);
    const recommendation = decideApplication(input, { ...gate, now: new Date() });
    const wanted = body.status ?? (recommendation.status === 'APPROVED' ? 'APPROVED' : 'UNDER_REVIEW');
    if (!STATUS_FLOW[String(existing.status).toUpperCase()]?.includes(wanted)) {
      throw new HttpError(422, `Cannot move a ${existing.status} application to ${wanted}. Allowed: ${(STATUS_FLOW[String(existing.status).toUpperCase()] || []).join(', ') || 'none'}`);
    }
    const riskTier = (body.overrideTier ?? recommendation.riskTier) as RiskTier;
    const terms = wanted === 'APPROVED' || wanted === 'CHANGES_REQUESTED'
      ? termsFor({ riskTier, score: recommendation.score, volume: Number(input.estimatedMonthlyVolume) || 0, cnpPercent: Number(input.cardNotPresentPercent) || 0, establishedMonths: Number(input.establishedMonths) || 0 })
      : recommendation.terms;
    const decision = {
      ...recommendation,
      status: wanted === 'UNDER_REVIEW' ? recommendation.status : wanted === 'APPROVED' ? 'APPROVED' as const : wanted === 'DECLINED' ? 'DECLINED' as const : 'CHANGES_REQUESTED' as const,
      riskTier,
      terms,
    };
    const mid = wanted === 'APPROVED' ? `MID${String(Date.now()).slice(-9)}${Math.floor(Math.random() * 90 + 10)}` : existing.mid;
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: {
        status: wanted,
        riskTier,
        score: recommendation.score,
        decidedAt: wanted === 'UNDER_REVIEW' ? existing.decidedAt : new Date(),
        decidedBy: wanted === 'UNDER_REVIEW' ? existing.decidedBy : req.user!.id,
        decisionNote: body.note ?? decision.reviewerNote,
        declineReasons: wanted === 'APPROVED' ? [] : decision.reasons.slice(0, 40),
        recheckDueAt: wanted === 'APPROVED' ? decision.recheckDueAt : existing.recheckDueAt,
        mid,
        acquirerCode: (body.acquirerCode ?? existing.acquirerCode)?.toUpperCase() ?? null,
        assignedPlanId: body.planId ?? existing.assignedPlanId,
        terms: terms as unknown as Prisma.InputJsonValue,
      },
    });
    // Terms that are only written down are not terms. A reserve and a volume cap
    // that the payout and routing layers will actually honour get persisted here.
    const applied: string[] = [];
    if (wanted === 'APPROVED' && body.applyTerms !== false) {
      if (terms.reservePercent > 0 || terms.reserveDays > 0) {
        await prisma.payoutPolicy.upsert({
          where: { organizationId },
          update: { reservePercent: terms.reservePercent, reserveDays: terms.reserveDays, reserveCap: terms.monthlyVolumeCap },
          create: { organizationId, reservePercent: terms.reservePercent, reserveDays: terms.reserveDays, reserveCap: terms.monthlyVolumeCap },
        });
        applied.push('payout reserve');
      }
      if (updated.acquirerCode && terms.monthlyVolumeCap != null) {
        const route = await prisma.acquirerRoute.findFirst({ where: { organizationId, acquirerCode: updated.acquirerCode } });
        if (route) {
          await prisma.acquirerRoute.update({ where: { id: route.id }, data: { monthlyVolumeCap: terms.monthlyVolumeCap } });
          applied.push(`volume cap on ${updated.acquirerCode}`);
        }
      }
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: `KYB_${wanted}`,
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      previousValue: { status: existing.status, riskTier: existing.riskTier, score: existing.score },
      newValue: { status: wanted, riskTier, score: recommendation.score, mid, termsApplied: applied, reasons: decision.reasons.slice(0, 20) },
    });
    await emitEvent({ organizationId, event: `kyb.${wanted.toLowerCase()}`, data: { id: updated.id, reference: updated.reference, riskTier, score: recommendation.score, reasons: decision.reasons } });
    res.json({
      success: true,
      data: {
        application: shapeApplication(updated),
        recommendation: { status: recommendation.status, score: recommendation.score, riskTier: recommendation.riskTier },
        decision,
        termsApplied: applied,
        gate,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/onboarding/:id/recheck — KYB refresh completed
router.post('/:id/recheck', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({
  note: z.string().max(500).nullable().optional(),
  rescreened: z.boolean().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.merchantApplication.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Application not found' });
    if (String(existing.status).toUpperCase() !== 'APPROVED') throw new HttpError(422, 'Only an approved merchant has a periodic KYB refresh.');
    const tier = String(existing.riskTier || 'LOW').toUpperCase() as RiskTier;
    const cadence = RECHECK_MONTHS[tier] ?? 12;
    const next = cadence > 0 ? new Date(Date.now() + cadence * 30.44 * 86400000) : null;
    const updated = await prisma.merchantApplication.update({
      where: { id: existing.id },
      data: { recheckDueAt: next, decisionNote: req.body.note ?? existing.decisionNote },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'KYB_RECHECK_COMPLETED',
      resourceType: 'MERCHANT_APPLICATION',
      resourceId: existing.id,
      previousValue: { recheckDueAt: existing.recheckDueAt },
      newValue: { recheckDueAt: next, cadenceMonths: cadence, rescreened: req.body.rescreened ?? false },
    });
    res.json({ success: true, data: { id: updated.id, recheckDueAt: updated.recheckDueAt, cadenceMonths: cadence, note: cadence === 0 ? 'This tier is not eligible for periodic refresh.' : null } });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
