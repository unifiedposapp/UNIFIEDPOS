// ─── DISPUTE / CHARGEBACK REPRESENTMENT CASES ──────────────────────────────
// A chargeback is not a refund request, it is a deadline with a form attached.
// Every competitor on the benchmark list (Square, Stax, Clover, Helcim) ships a
// dispute inbox that tells the merchant what to send, by when, and whether it is
// worth sending at all. The rules live in services/disputeOps.ts; this route
// stores cases, harvests the evidence the platform already holds, and files.
// Mounted at /api/disputes and /api/v1/disputes.

import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import { applyAgainstReserve } from '../services/payoutPlan.js';
import {
  DISPUTE_NETWORKS,
  EVIDENCE_KINDS,
  buildRepresentmentPacket,
  chargebackCost,
  deadlinesFor,
  decideAction,
  normalizeNetwork,
  preArbitrationEligible,
  resolveReason,
  responseWindowDays,
  scoreEvidencePacket,
  summarizeQueue,
  triageQueue,
  winRateFromHistory,
  type ReasonCategory,
  type EvidenceLike,
  type TriageCase,
  type TriagePolicy,
} from '../services/disputeOps.js';

const router = Router();

const OPEN_STAGES = ['OPEN', 'EVIDENCE_DRAFT', 'SUBMITTED', 'RESUBMITTED'];
const STAGE_FLOW: Record<string, string[]> = {
  OPEN: ['EVIDENCE_DRAFT', 'SUBMITTED', 'ACCEPTED', 'EXPIRED'],
  EVIDENCE_DRAFT: ['SUBMITTED', 'ACCEPTED', 'EXPIRED'],
  SUBMITTED: ['RESUBMITTED', 'WON', 'LOST', 'ACCEPTED'],
  RESUBMITTED: ['WON', 'LOST', 'ACCEPTED'],
  WON: [],
  LOST: ['ACCEPTED'],
  ACCEPTED: [],
  EXPIRED: ['SUBMITTED'],
};

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/**
 * Merchant/platform tuning for the triage maths. Deliberately env-driven rather
 * than per-tenant rows: these are cost assumptions (staff minutes per filing),
 * and an operator changes them with the payroll, not through a UI.
 */
function triagePolicy(): TriagePolicy {
  const overrides: Record<string, number> = {};
  for (const network of DISPUTE_NETWORKS) {
    const raw = process.env[`DISPUTE_RESPONSE_DAYS_${network}`];
    const value = raw == null || raw === '' ? NaN : Number(raw);
    if (Number.isFinite(value) && value > 0) overrides[network] = value;
  }
  return {
    autoAcceptBelow: envNum('DISPUTE_AUTO_ACCEPT_BELOW', 25),
    representCost: envNum('DISPUTE_REPRESENT_COST', 15),
    minWinProbability: envNum('DISPUTE_MIN_WIN_PROBABILITY', 0.45),
    escalateAbove: envNum('DISPUTE_ESCALATE_ABOVE', 1000),
    urgentDays: envNum('DISPUTE_URGENT_DAYS', 5),
    responseOverrides: Object.keys(overrides).length ? overrides : undefined,
  };
}

const shapeCase = (row: Record<string, any>, evidence?: EvidenceLike[]) => ({
  ...row,
  amount: money(row.amount),
  fee: money(row.fee),
  ...(evidence ? { evidence } : {}),
});

/** Cases plus their evidence rows in two queries — no relation exists by design. */
async function loadCases(where: Record<string, unknown>, take: number): Promise<Array<Record<string, any>>> {
  const cases = await prisma.disputeCase.findMany({ where, orderBy: { openedAt: 'desc' }, take });
  if (!cases.length) return [] as Array<Record<string, any>>;
  const evidence = await prisma.disputeEvidence.findMany({
    where: { caseId: { in: cases.map((c) => c.id) }, included: true },
    orderBy: { createdAt: 'asc' },
  });
  return cases.map((row) => shapeCase(row as Record<string, any>, evidence.filter((e) => e.caseId === row.id)));
}

const asTriageCase = (row: Record<string, any>): TriageCase => ({
  id: row.id,
  amount: money(row.amount),
  currency: row.currency,
  fee: money(row.fee),
  stage: row.stage,
  network: row.network,
  reasonCode: row.reasonCode,
  reasonLabel: row.reasonLabel,
  openedAt: row.openedAt,
  respondBy: row.respondBy,
  submittedAt: row.submittedAt,
  evidence: (row.evidence as EvidenceLike[] | undefined) || [],
  liabilityShifted: row.liabilityShifted,
  threeDSResult: row.threeDSResult ?? null,
  autoResolved: row.autoResolved,
});

/** Write the derived columns back so list screens do not need to re-score. */
async function syncDerived(caseId: string, evidence: EvidenceLike[]) {
  const row = await prisma.disputeCase.findUnique({ where: { id: caseId } });
  if (!row) return null;
  const score = scoreEvidencePacket({
    network: row.network,
    reasonCode: row.reasonCode,
    reasonLabel: row.reasonLabel,
    evidence,
    liabilityShifted: row.liabilityShifted,
  });
  return prisma.disputeCase.update({
    where: { id: caseId },
    data: { evidenceCount: evidence.length, coveragePercent: score.coveragePercent },
  });
}

// ─── QUEUE + OVERVIEW (literal paths must precede /:id) ─────────────────────

// GET /api/disputes/queue?stage=&network=&overdue=1&limit=
router.get('/queue', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.stage) where.stage = String(req.query.stage).toUpperCase();
    else if (String(req.query.open) !== '0') where.stage = { in: OPEN_STAGES };
    if (req.query.network) where.network = normalizeNetwork(req.query.network);
    const take = Math.min(200, Number(req.query.limit) || 60);
    const rows = await loadCases(where, take);
    const policy = triagePolicy();
    const queue = triageQueue(rows.map(asTriageCase), policy);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const enriched = queue.map((item) => ({ ...(byId.get(item.id) || {}), ...item }));
    const filtered = String(req.query.overdue) === '1' ? enriched.filter((item) => item.deadline?.overdue) : enriched;
    res.json({
      success: true,
      data: { rows: filtered, summary: summarizeQueue(String(req.query.overdue) === '1' ? queue.filter((q) => q.deadline.overdue) : queue), policy },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/disputes/deadlines?days=14 — the clock, sorted, nothing else
router.get('/deadlines', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const horizon = Math.min(120, Number(req.query.days) || 14);
    const policy = triagePolicy();
    const rows = await loadCases({ organizationId, stage: { in: OPEN_STAGES } }, 300);
    const views = rows
      .map((row) => deadlinesFor({ ...asTriageCase(row), now: new Date(), overrides: policy.responseOverrides, urgentDays: policy.urgentDays }))
      // A case with no recorded deadline belongs at the end of the list, not at the
      // top: it needs a date pulled from the acquirer export, not an urgent flag.
      .filter((view) => view.overdue || view.daysRemaining === null || view.daysRemaining <= horizon)
      .sort((a, b) => (a.daysRemaining ?? Infinity) - (b.daysRemaining ?? Infinity));
    res.json({ success: true, data: { horizonDays: horizon, windows: responseWindowDays(policy.responseOverrides), rows: views } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/disputes/overview — win rate, exposure and what the fees have cost
router.get('/overview', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const all = await prisma.disputeCase.findMany({ where: { organizationId }, orderBy: { openedAt: 'desc' }, take: 1000 });
    const history = winRateFromHistory(all.map((row) => ({ ...row, amount: money(row.amount), respondedAt: row.submittedAt })));
    const open = all.filter((row) => OPEN_STAGES.includes(String(row.stage).toUpperCase()));
    const openValue = money(open.reduce((sum, row) => sum + money(row.amount), 0));
    const feeValue = money(all.reduce((sum, row) => sum + money(row.fee), 0));
    const policy = triagePolicy();
    const costOfOpen = open.reduce((sum, row) => sum + chargebackCost({ amount: money(row.amount), fee: money(row.fee), representFee: policy.representCost }).net, 0);
    res.json({
      success: true,
      data: {
        history,
        open: open.length,
        openValue: money(openValue),
        feesPaid: money(feeValue),
        atRiskNet: money(costOfOpen),
        autoResolved: all.filter((row) => row.autoResolved).length,
        representments: all.reduce((sum, row) => sum + Number(row.representments || 0), 0),
        policy,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/disputes/windows — the response windows the engine applies
router.get('/windows', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const policy = triagePolicy();
    res.json({
      success: true,
      data: {
        responseDays: responseWindowDays(policy.responseOverrides),
        evidenceKinds: EVIDENCE_KINDS,
        policy,
        note: 'Deadlines come from the acquirer export when present; these windows are the fallback derived from the opened date.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── CASE CRUD ──────────────────────────────────────────────────────────────

const createSchema = z.object({
  paymentId: z.string().min(1),
  caseNumber: z.string().max(60).optional(),
  network: z.string().max(20).optional(),
  reasonCode: z.string().max(20).optional(),
  reasonLabel: z.string().max(160).optional(),
  amount: z.number().min(0).max(1e9).optional(),
  currency: z.string().length(3).optional(),
  fee: z.number().min(0).max(1e5).optional(),
  openedAt: z.coerce.date().optional(),
  respondBy: z.coerce.date().nullable().optional(),
  stage: z.enum(Object.keys(STAGE_FLOW) as [string, ...string[]]).optional(),
  autoResolved: z.boolean().optional(),
  disputeId: z.string().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
});

// POST /api/disputes — open a case from a payment (or import one by hand)
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(createSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof createSchema>;
    const payment = await prisma.payment.findFirst({ where: { id: body.paymentId }, include: { order: { select: { organizationId: true } } } });
    if (!payment || payment.order?.organizationId !== organizationId) throw new HttpError(404, 'Payment not found for this business');
    if (body.caseNumber) {
      const dupe = await prisma.disputeCase.findFirst({ where: { organizationId, caseNumber: body.caseNumber } });
      if (dupe) return res.status(409).json({ success: false, message: 'A case with that acquirer case number already exists.', data: { id: dupe.id } });
    }
    const reason = resolveReason({ network: body.network || payment.provider, reasonCode: body.reasonCode, reasonLabel: body.reasonLabel });
    const amount = money(body.amount ?? payment.amount);
    const created = await prisma.disputeCase.create({
      data: {
        organizationId,
        paymentId: payment.id,
        disputeId: body.disputeId ?? null,
        caseNumber: body.caseNumber ?? null,
        network: reason.network,
        reasonCode: reason.code ?? body.reasonCode ?? null,
        reasonLabel: reason.label,
        category: reason.category,
        amount,
        currency: (body.currency || payment.currency || 'USD').toUpperCase(),
        fee: money(body.fee ?? 15),
        stage: body.stage || 'OPEN',
        openedAt: body.openedAt || new Date(),
        respondBy: body.respondBy ?? null,
        autoResolved: body.autoResolved ?? false,
        metadata: (body.metadata as Prisma.InputJsonValue | undefined) ?? undefined,
      },
    });
    if (body.disputeId) await prisma.dispute.update({ where: { id: body.disputeId }, data: { caseId: created.id } }).catch(() => null);
    await syncDerived(created.id, []);
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'DISPUTE_CASE_OPENED',
      resourceType: 'DISPUTE_CASE',
      resourceId: created.id,
      newValue: { paymentId: payment.id, amount, network: reason.network, reasonCode: reason.code, respondBy: created.respondBy },
    });
    await emitEvent({ organizationId, event: 'dispute.created', data: { id: created.id, paymentId: payment.id, amount, caseNumber: created.caseNumber } });
    res.status(201).json({ success: true, data: shapeCase(created, []) });
  } catch (error) {
    handleError(error, res);
  }
});

const importRowSchema = createSchema.omit({ metadata: true }).extend({
  acquirerCaseId: z.string().max(60).optional(),
});

// POST /api/disputes/import — an acquirer dispute export, case by case
router.post('/import', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ rows: z.array(importRowSchema).min(1).max(200) })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as { rows: Array<z.infer<typeof importRowSchema>> };
    const created: Record<string, any>[] = [];
    const skipped: { caseNumber: string | null; reason: string }[] = [];
    for (const row of body.rows) {
      const caseNumber = row.caseNumber || row.acquirerCaseId || null;
      if (caseNumber) {
        const existing = await prisma.disputeCase.findFirst({ where: { organizationId, caseNumber } });
        if (existing) {
          skipped.push({ caseNumber, reason: 'already imported' });
          continue;
        }
      }
      const payment = await prisma.payment.findFirst({ where: { id: row.paymentId }, include: { order: { select: { organizationId: true } } } });
      if (!payment || payment.order?.organizationId !== organizationId) {
        skipped.push({ caseNumber, reason: 'payment not found for this business' });
        continue;
      }
      const reason = resolveReason({ network: row.network || payment.provider, reasonCode: row.reasonCode, reasonLabel: row.reasonLabel });
      created.push(await prisma.disputeCase.create({
        data: {
          organizationId,
          paymentId: payment.id,
          caseNumber,
          network: reason.network,
          reasonCode: reason.code ?? row.reasonCode ?? null,
          reasonLabel: reason.label,
          category: reason.category,
          amount: money(row.amount ?? payment.amount),
          currency: (row.currency || payment.currency || 'USD').toUpperCase(),
          fee: money(row.fee ?? 15),
          stage: row.stage || 'OPEN',
          openedAt: row.openedAt || new Date(),
          respondBy: row.respondBy ?? null,
          autoResolved: row.autoResolved ?? false,
        },
      }));
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'DISPUTE_CASES_IMPORTED',
      resourceType: 'DISPUTE_CASE',
      newValue: { created: created.length, skipped: skipped.length },
    });
    res.json({ success: true, data: { created: created.map((row) => shapeCase(row, [])), skipped } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SINGLE CASE ────────────────────────────────────────────────────────────

// GET /api/disputes/:id — the case, its packet score and the recommended action
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const evidence = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true }, orderBy: { createdAt: 'asc' } });
    const triageCase = asTriageCase({ ...row, evidence });
    const policy = triagePolicy();
    const decision = decideAction({ case: triageCase, policy });
    const detail = await prisma.cardChargeDetail.findUnique({ where: { paymentId: row.paymentId } });
    res.json({
      success: true,
      data: {
        ...shapeCase(row, evidence),
        threeDSResult: detail?.threeDSResult ?? null,
        decision,
        preArbitration: preArbitrationEligible({ network: row.network, reasonCode: row.reasonCode, category: row.category as ReasonCategory | null, amount: money(row.amount) }),
        cost: chargebackCost({ amount: money(row.amount), fee: money(row.fee), representFee: policy.representCost, recovered: row.stage === 'WON' }),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const updateSchema = z.object({
  stage: z.enum(Object.keys(STAGE_FLOW) as [string, ...string[]]).optional(),
  reasonCode: z.string().max(20).nullable().optional(),
  reasonLabel: z.string().max(160).nullable().optional(),
  respondBy: z.coerce.date().nullable().optional(),
  outcomeNote: z.string().max(1000).nullable().optional(),
  liabilityShifted: z.boolean().optional(),
  autoResolved: z.boolean().optional(),
  fee: z.number().min(0).max(1e5).optional(),
});

// PUT /api/disputes/:id — status board edits only; evidence has its own routes
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(updateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const body = req.body as z.infer<typeof updateSchema>;
    if (body.stage && body.stage !== existing.stage && !(STAGE_FLOW[existing.stage] || []).includes(body.stage)) {
      throw new HttpError(422, `Cannot move a ${existing.stage} case to ${body.stage}. Allowed: ${(STAGE_FLOW[existing.stage] || []).join(', ') || 'none (closed)'}`);
    }
    const updated = await prisma.disputeCase.update({
      where: { id: existing.id },
      data: {
        ...(body.stage ? { stage: body.stage, resolvedAt: ['WON', 'LOST', 'ACCEPTED'].includes(body.stage) ? new Date() : existing.resolvedAt } : {}),
        ...(body.reasonCode !== undefined ? { reasonCode: body.reasonCode } : {}),
        ...(body.reasonLabel !== undefined ? { reasonLabel: body.reasonLabel } : {}),
        ...(body.respondBy !== undefined ? { respondBy: body.respondBy } : {}),
        ...(body.outcomeNote !== undefined ? { outcomeNote: body.outcomeNote } : {}),
        ...(body.liabilityShifted !== undefined ? { liabilityShifted: body.liabilityShifted } : {}),
        ...(body.autoResolved !== undefined ? { autoResolved: body.autoResolved } : {}),
        ...(body.fee !== undefined ? { fee: body.fee } : {}),
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'DISPUTE_CASE_UPDATED',
      resourceType: 'DISPUTE_CASE',
      resourceId: existing.id,
      previousValue: { stage: existing.stage, respondBy: existing.respondBy, outcomeNote: existing.outcomeNote },
      newValue: { stage: updated.stage, respondBy: updated.respondBy, outcomeNote: updated.outcomeNote },
    });
    res.json({ success: true, data: shapeCase(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── EVIDENCE ───────────────────────────────────────────────────────────────

const evidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS as [string, ...string[]]),
  title: z.string().min(2).max(160),
  detail: z.string().max(4000).nullable().optional(),
  payload: z.record(z.string(), z.any()).nullable().optional(),
  fileRef: z.string().max(500).nullable().optional(),
  included: z.boolean().optional(),
});

// POST /api/disputes/:id/evidence
router.post('/:id/evidence', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(evidenceSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const body = req.body as z.infer<typeof evidenceSchema>;
    const created = await prisma.disputeEvidence.create({
      data: {
        organizationId,
        caseId: row.id,
        kind: body.kind,
        title: body.title,
        detail: body.detail ?? null,
        payload: (body.payload as Prisma.InputJsonValue | undefined) ?? undefined,
        fileRef: body.fileRef ?? null,
        included: body.included ?? true,
      },
    });
    const all = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true } });
    await syncDerived(row.id, all);
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'DISPUTE_EVIDENCE_ADDED',
      resourceType: 'DISPUTE_EVIDENCE',
      resourceId: created.id,
      newValue: { caseId: row.id, kind: created.kind, title: created.title },
    });
    res.status(201).json({ success: true, data: created });
  } catch (error) {
    handleError(error, res);
  }
});

// DELETE /api/disputes/:id/evidence/:evidenceId
router.delete('/:id/evidence/:evidenceId', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const evidence = await prisma.disputeEvidence.findFirst({ where: { id: String(req.params.evidenceId), caseId: row.id } });
    if (!evidence) return res.status(404).json({ success: false, message: 'Evidence not found on this case' });
    await prisma.disputeEvidence.delete({ where: { id: evidence.id } });
    const all = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true } });
    await syncDerived(row.id, all);
    res.json({ success: true, data: { removed: evidence.id } });
  } catch (error) {
    handleError(error, res);
  }
});

/**
 * Pull the evidence the platform already holds: verification results, delivery
 * records, terms the customer accepted, refund history and repeat-customer proof.
 * This is what a merchant pays a dispute service for; we already have the rows.
 */
// POST /api/disputes/:id/harvest
router.post('/:id/harvest', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });

    const payment = await prisma.payment.findFirst({ where: { id: row.paymentId }, include: { order: { include: { customer: true, fulfillments: true } }, refunds: true } });
    if (!payment) throw new HttpError(422, 'The linked payment no longer exists; attach evidence manually.');
    const detail = await prisma.cardChargeDetail.findUnique({ where: { paymentId: payment.id } });
    const priorOrders = payment.order?.customerId
      ? await prisma.order.count({ where: { customerId: payment.order.customerId, organizationId, status: { in: ['COMPLETED', 'FULFILLED', 'PAID'] } } })
      : 0;
    const delivered = (payment.order?.fulfillments || []).find((f) => ['DELIVERED', 'COMPLETED', 'SHIPPED'].includes(String(f.status).toUpperCase()));

    const priorEvidence = await prisma.disputeEvidence.findMany({ where: { caseId: row.id } });
    const candidates: Array<z.infer<typeof evidenceSchema>> = [];
    if (detail) {
      candidates.push({
        kind: 'AVS_CVV',
        title: `Verification results — AVS ${detail.avsResult || 'n/a'}, CVV ${detail.cvvResult || 'n/a'}`,
        detail: [
          detail.authCode ? `Issuer approval code: ${detail.authCode}` : null,
          detail.acquirerRef ? `ARN: ${detail.acquirerRef}` : null,
          detail.entryMode ? `Entry mode: ${detail.entryMode}` : null,
          detail.threeDSResult ? `3-D Secure: ${detail.threeDSResult}${detail.liabilityShift ? ' (liability shifted to issuer)' : ''}` : null,
          detail.aid ? `EMV AID: ${detail.aid}` : null,
          detail.terminalId ? `Terminal: ${detail.terminalId}` : null,
        ].filter(Boolean).join('\n'),
        payload: { avsResult: detail.avsResult, cvvResult: detail.cvvResult, threeDSResult: detail.threeDSResult, liabilityShift: detail.liabilityShift, arn: detail.acquirerRef },
      });
    }
    if (delivered) {
      candidates.push({
        kind: 'DELIVERY_PROOF',
        title: `Delivered ${delivered.deliveredAt ? delivered.deliveredAt.toISOString().slice(0, 10) : ''} by ${delivered.carrier || delivered.courier || 'our own delivery'}`.trim(),
        detail: [delivered.trackingNumber ? `Tracking: ${delivered.trackingNumber}` : null, delivered.recipientName ? `Received by: ${delivered.recipientName}` : null, delivered.addressLine1 ? `To: ${delivered.addressLine1}, ${delivered.city || ''}` : null].filter(Boolean).join('\n'),
        payload: { fulfillmentId: delivered.id, trackingNumber: delivered.trackingNumber, deliveredAt: delivered.deliveredAt },
      });
    }
    if (payment.order?.customerId && priorOrders > 1) {
      candidates.push({
        kind: 'CUSTOMER_HISTORY',
        title: `Repeat cardholder — ${priorOrders} completed orders on file`,
        detail: `Customer ${payment.order.customer?.name || ''} has ${priorOrders} historic completed orders totalling ${money(payment.order.customer?.totalSpent || 0)}. No prior chargebacks are recorded against this customer.`,
        payload: { customerId: payment.order.customerId, priorOrders },
      });
    }
    const refund = payment.refunds[0];
    if (refund) {
      candidates.push({
        kind: 'REFUND_PROOF',
        title: `Refund already issued (${money(refund.amount)})`,
        detail: `Refund ${refund.id} processed ${refund.processedAt ? refund.processedAt.toISOString() : 'on ' + refund.createdAt.toISOString()} for ${money(refund.amount)} — the cardholder has been made whole.`,
        payload: { refundId: refund.id },
      });
    }
    if (payment.order?.channel && payment.order.channel !== 'IN_STORE') {
      candidates.push({
        kind: 'IP_DEVICE',
        title: `Online order placed via ${payment.order.channel}`,
        detail: `Order ${payment.order.orderNumber} was placed remotely; the AVS match${detail?.avsResult && /Y|M/i.test(detail.avsResult) ? ' confirmed the billing address' : ' was not confirmed'}.`,
        payload: { channel: payment.order.channel, orderId: payment.order.id },
      });
    }
    candidates.push({
      kind: 'RECEIPT',
      title: `Transaction receipt ${payment.reference || payment.id}`,
      detail: `${money(payment.amount)} ${payment.currency} on ${payment.createdAt.toISOString()} (${payment.method}${detail?.cardLast4 ? ` •••• ${detail.cardLast4}` : ''})`,
      payload: { paymentId: payment.id, reference: payment.reference },
    });

    const seen = new Set(priorEvidence.map((e) => `${e.kind}:${e.title}`));
    const added: string[] = [];
    const skipped: string[] = [];
    for (const candidate of candidates) {
      if (!candidate.detail || seen.has(`${candidate.kind}:${candidate.title}`)) {
        skipped.push(candidate.title);
        continue;
      }
      await prisma.disputeEvidence.create({
        data: {
          organizationId,
          caseId: row.id,
          kind: candidate.kind,
          title: candidate.title,
          detail: candidate.detail,
          payload: (candidate.payload as Prisma.InputJsonValue | undefined) ?? undefined,
          fileRef: candidate.fileRef ?? null,
          included: true,
        },
      });
      added.push(candidate.title);
    }
    const all = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true } });
    const updated = await syncDerived(row.id, all);
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'DISPUTE_EVIDENCE_HARVESTED',
      resourceType: 'DISPUTE_CASE',
      resourceId: row.id,
      newValue: { added: added.length, skipped: skipped.length },
    });
    res.json({
      success: true,
      data: {
        added,
        skipped,
        evidenceCount: all.length,
        score: scoreEvidencePacket({ network: row.network, reasonCode: row.reasonCode, reasonLabel: row.reasonLabel, evidence: all, liabilityShifted: row.liabilityShifted, threeDSResult: detail?.threeDSResult ?? null }),
        stage: updated?.stage ?? row.stage,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── FILING ─────────────────────────────────────────────────────────────────

// POST /api/disputes/:id/packet — the representment letter, section by section
router.post('/:id/packet', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const evidence = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true }, orderBy: { createdAt: 'asc' } });
    const payment = await prisma.payment.findFirst({ where: { id: row.paymentId }, include: { order: { include: { customer: true, fulfillments: true } } } });
    const detail = await prisma.cardChargeDetail.findUnique({ where: { paymentId: row.paymentId } });
    const fulfillment = payment?.order?.fulfillments?.[0] || null;
    const packet = buildRepresentmentPacket({
      case: {
        ...asTriageCase({ ...row, evidence, threeDSResult: detail?.threeDSResult ?? null }),
        orderId: payment?.order?.orderNumber ?? null,
        customerName: payment?.order?.customer?.name ?? null,
        statementDescriptor: detail?.statementDescriptor ?? null,
      },
      evidence,
      transaction: {
        amount: money(row.amount),
        currency: row.currency,
        capturedAt: payment?.createdAt ?? null,
        entryMode: detail?.entryMode ?? null,
        authCode: detail?.authCode ?? null,
        last4: detail?.cardLast4 ?? null,
        cardBrand: detail?.cardBrand ?? null,
        deliveryStatus: fulfillment?.status ?? null,
        deliveredAt: fulfillment?.deliveredAt ?? null,
        avsResult: detail?.avsResult ?? null,
        cvvResult: detail?.cvvResult ?? null,
        threeDSResult: detail?.threeDSResult ?? null,
        statementDescriptor: detail?.statementDescriptor ?? null,
      },
      refundIssued: (payment ? await prisma.refund.count({ where: { paymentId: payment.id } }) : 0) > 0,
    });
    res.json({ success: true, data: packet });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/disputes/:id/submit — file it; the acquirer upload is a human step
router.post('/:id/submit', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(z.object({
  note: z.string().max(500).optional(),
  attachments: z.array(z.object({ kind: z.string().max(40), title: z.string().max(160) })).max(40).optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const evidence = await prisma.disputeEvidence.findMany({ where: { caseId: row.id, included: true } });
    const score = scoreEvidencePacket({ network: row.network, reasonCode: row.reasonCode, reasonLabel: row.reasonLabel, evidence, liabilityShifted: row.liabilityShifted });
    // A packet with nothing in it only burns the presentment right: networks count
    // a failed representment against the merchant's dispute ratio.
    if (score.grade === 'EMPTY') throw new HttpError(422, 'There is no usable evidence attached. Add at least the receipt or a verification result before filing.');
    const nextStage = row.stage === 'RESUBMITTED' || row.stage === 'SUBMITTED' ? 'RESUBMITTED' : 'SUBMITTED';
    const updated = await prisma.disputeCase.update({
      where: { id: row.id },
      data: { stage: nextStage, submittedAt: new Date(), representments: { increment: 1 }, coveragePercent: score.coveragePercent, evidenceCount: evidence.length },
    });
    await prisma.disputeEvidence.updateMany({ where: { caseId: row.id, submittedAt: null }, data: { submittedAt: new Date() } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: nextStage === 'RESUBMITTED' ? 'DISPUTE_REPRESENTED' : 'DISPUTE_SUBMITTED',
      resourceType: 'DISPUTE_CASE',
      resourceId: row.id,
      newValue: { stage: nextStage, coveragePercent: score.coveragePercent, evidenceCount: evidence.length, note: req.body.note ?? null },
    });
    await emitEvent({ organizationId, event: 'dispute.submitted', data: { id: row.id, stage: nextStage, coverage: score.coveragePercent } });
    res.json({ success: true, data: { ...shapeCase(updated), score }, message: 'Recorded as filed. Upload the packet in the acquirer portal before the respond-by date.' });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/disputes/:id/outcome { stage: WON|LOST|ACCEPTED, note }
router.post('/:id/outcome', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(z.object({
  stage: z.enum(['WON', 'LOST', 'ACCEPTED', 'EXPIRED']),
  note: z.string().max(1000).optional(),
  recoveredAmount: z.number().min(0).max(1e9).optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.disputeCase.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Dispute case not found' });
    const stage = String(req.body.stage).toUpperCase();
    if (!(STAGE_FLOW[row.stage] || []).includes(stage)) {
      throw new HttpError(422, `A ${row.stage} case cannot close as ${stage}.`);
    }
    const policy = triagePolicy();
    const cost = chargebackCost({
      amount: money(row.amount),
      fee: money(row.fee),
      representFee: policy.representCost,
      recovered: stage === 'WON' || req.body.recoveredAmount != null,
    });
    const updated = await prisma.disputeCase.update({
      where: { id: row.id },
      data: { stage, resolvedAt: new Date(), outcomeNote: req.body.note ?? row.outcomeNote },
    });
    // Keep the lightweight legacy record in step, or the payments screen keeps
    // showing an open dispute after the case has been won.
    const legacy = await prisma.dispute.findFirst({ where: { organizationId, paymentId: row.paymentId } });
    if (legacy) {
      await prisma.dispute.update({
        where: { id: legacy.id },
        data: { status: stage === 'WON' ? 'WON' : 'LOST', resolvedAt: new Date(), caseId: row.id },
      });
    }
    // A lost dispute is money the acquirer takes now. Taking it from the rolling
    // reserve before the payout is clawed back is how a merchant keeps cash flow.
    let reserve = null as null | { covered: number; shortfall: number; allocations: { holdId: string; amount: number }[] };
    if (stage === 'LOST' || stage === 'ACCEPTED') {
      const holds = await prisma.reserveHold.findMany({ where: { organizationId, status: 'HELD' } });
      if (holds.length) {
        const allocation = applyAgainstReserve({ amount: money(req.body.recoveredAmount ?? row.amount), holds: holds.map((hold) => ({ ...hold, amount: money(hold.amount) })), disputeId: row.id });
        if (allocation.allocations.length) {
          await prisma.$transaction(allocation.allocations.map((a) => prisma.reserveHold.update({
            where: { id: a.holdId },
            data: { status: 'APPLIED', appliedTo: row.id, releasedAt: new Date(), amount: { decrement: a.amount } },
          })));
          reserve = { covered: allocation.covered, shortfall: allocation.shortfall, allocations: allocation.allocations };
        }
      }
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: `DISPUTE_${stage}`,
      resourceType: 'DISPUTE_CASE',
      resourceId: row.id,
      previousValue: { stage: row.stage },
      newValue: { stage, cost, reserveApplied: reserve },
    });
    await emitEvent({ organizationId, event: 'dispute.resolved', data: { id: row.id, stage, amount: money(row.amount) } });
    res.json({ success: true, data: { ...shapeCase(updated), cost, reserve } });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
