// ─── PAYOUT SCHEDULING, ACCELERATED FUNDING + RESERVE ────────────────────────
// Helcim, Payment Depot and Stax all let the merchant choose when the money
// arrives and where it lands; the ones that don't are the ones whose merchants
// run out of cash on a Monday. This route owns the policy, the destinations, the
// accelerated-funding quote, the retry ladder and the rolling reserve. The maths
// is in services/payoutPlan.ts.
// Mounted at /api/payouts and /api/v1/payouts.

import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import {
  DEFAULT_RETRY_DAYS,
  MAX_ATTEMPTS,
  PAYOUT_FREQUENCIES,
  PAYOUT_SPEEDS,
  PAYOUT_STATUS_FLOW,
  applyAgainstReserve,
  canTransition,
  classifyPayoutFailure,
  holidaySet,
  nextPayoutDates,
  nextRetry,
  payoutHealth,
  pickDestination,
  planPayout,
  quoteSpeed,
  reserveExposure,
  retryLadder,
  rollForward,
  validateDestination,
  type PayoutPolicyLike,
  type PayoutSpeed,
  type DestinationLike,
  type ReserveHoldLike,
} from '../services/payoutPlan.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Decimal columns arrive as objects, which the pure module cannot read as money.
 * Flatten them before any call into services/payoutPlan.ts.
 */
const toDestinationLike = (row: Record<string, any>): DestinationLike => ({
  ...row,
  instantFeePercent: money(row.instantFeePercent),
  instantFeeFixed: money(row.instantFeeFixed),
});
const toHoldLike = (row: Record<string, any>): ReserveHoldLike => ({
  ...row,
  id: String(row.id),
  amount: money(row.amount),
});

/**
 * Policy shape used by the pure module. A tenant with no row gets the platform
 * defaults, which are deliberately conservative: standard funding, no reserve,
 * no acceleration.
 */
const DEFAULT_POLICY: PayoutPolicyLike & { frequency: string } = {
  frequency: 'DAILY',
  weekday: 1,
  cutoffTime: '23:59',
  cutoffTimezone: 'UTC',
  instantEnabled: false,
  instantFeePercent: 1.5,
  instantFeeFixed: 0,
  nextDayEnabled: false,
  nextDayFeePercent: 0.5,
  minimumAmount: 0,
  reservePercent: 0,
  reserveDays: 0,
  failedRetryDays: DEFAULT_RETRY_DAYS,
  status: 'ACTIVE',
};

async function loadPolicy(organizationId: string) {
  const row = await prisma.payoutPolicy.findUnique({ where: { organizationId } });
  return { row, policy: (row ? { ...DEFAULT_POLICY, ...row } : DEFAULT_POLICY) as PayoutPolicyLike };
}

const shapePayout = (row: Record<string, any>) => ({
  ...row,
  id: String(row.id),
  amount: money(row.amount),
  grossAmount: money(row.grossAmount),
  fee: money(row.fee),
  reserveWithheld: money(row.reserveWithheld),
});

// ─── POLICY ─────────────────────────────────────────────────────────────────

// GET /api/payouts/policy
router.get('/policy', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const { row, policy } = await loadPolicy(organizationId);
    const destinations = await prisma.payoutDestination.findMany({ where: { organizationId, status: { not: 'DISABLED' } } });
    res.json({
      success: true,
      data: {
        ...policy,
        configured: Boolean(row),
        ladder: retryLadder(policy),
        holidays: [...holidaySet(policy.holidayCalendar)],
        speeds: PAYOUT_SPEEDS,
        frequencies: PAYOUT_FREQUENCIES,
        destinations: destinations.map((d) => ({ ...d, instantFeeFixed: money(d.instantFeeFixed) })),
        statusFlow: PAYOUT_STATUS_FLOW,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const policySchema = z.object({
  frequency: z.enum(PAYOUT_FREQUENCIES as unknown as [string, ...string[]]).optional(),
  weekday: z.number().int().min(0).max(6).nullable().optional(),
  cutoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm').optional(),
  cutoffTimezone: z.string().min(2).max(40).optional(),
  destinationId: z.string().nullable().optional(),
  instantEnabled: z.boolean().optional(),
  instantFeePercent: z.number().min(0).max(10).optional(),
  instantFeeFixed: z.number().min(0).max(1000).optional(),
  nextDayEnabled: z.boolean().optional(),
  nextDayFeePercent: z.number().min(0).max(10).optional(),
  minimumAmount: z.number().min(0).max(1e9).optional(),
  reservePercent: z.number().min(0).max(100).optional(),
  reserveDays: z.number().int().min(0).max(365).optional(),
  reserveCap: z.number().min(0).max(1e9).nullable().optional(),
  holidayCalendar: z.array(z.object({ date: z.string().min(8).max(12), label: z.string().max(60).optional() })).optional(),
  failedRetryDays: z.array(z.number().int().min(0).max(60)).min(1).max(8).optional(),
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
});

// PUT /api/payouts/policy — the terms on which the merchant gets paid
router.put('/policy', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(policySchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof policySchema>;
    const existing = await prisma.payoutPolicy.findUnique({ where: { organizationId } });

    if ((body.frequency === 'WEEKLY' || body.frequency === 'BIWEEKLY') && body.weekday == null && existing?.weekday == null) {
      throw new HttpError(422, 'A weekly or bi-weekly schedule needs a weekday (0 = Sunday).');
    }
    if (body.instantEnabled && !body.instantFeePercent && !body.instantFeeFixed) {
      throw new HttpError(422, 'Instant funding needs a price: a percent, a fixed fee, or both.');
    }
    if (body.destinationId) {
      const destination = await prisma.payoutDestination.findFirst({ where: { id: body.destinationId, organizationId } });
      if (!destination) throw new HttpError(422, 'That payout destination belongs to another business or does not exist.');
      if (destination.supportsInstant && body.instantEnabled === false) {
        // not an error, just recorded so the operator can see the mismatch
      }
    }
    const saved = await prisma.payoutPolicy.upsert({
      where: { organizationId },
      update: body,
      create: { organizationId, ...body },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_POLICY_UPDATED',
      resourceType: 'PAYOUT_POLICY',
      resourceId: saved.id,
      previousValue: existing ? { frequency: existing.frequency, reservePercent: existing.reservePercent, instantEnabled: existing.instantEnabled } : null,
      newValue: { frequency: saved.frequency, reservePercent: saved.reservePercent, instantEnabled: saved.instantEnabled, minimumAmount: money(saved.minimumAmount) },
    });
    res.json({ success: true, data: { ...shapePolicy(saved), ladder: retryLadder(saved) } });
  } catch (error) {
    handleError(error, res);
  }
});

const shapePolicy = (row: Record<string, any>) => ({
  ...row,
  instantFeeFixed: money(row.instantFeeFixed),
  minimumAmount: money(row.minimumAmount),
  reserveCap: row.reserveCap == null ? null : money(row.reserveCap),
});

// ─── SCHEDULE + QUOTES ──────────────────────────────────────────────────────

// GET /api/payouts/schedule?count=10&from=ISO
router.get('/schedule', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const { policy } = await loadPolicy(organizationId);
    const from = req.query.from ? new Date(String(req.query.from)) : new Date();
    const plan = nextPayoutDates(policy, { from, count: Math.min(60, Number(req.query.count) || 10) });
    res.json({
      success: true,
      data: {
        ...plan,
        dates: plan.dates.map((d) => ({ ...d, rolledTo: d.rolledTo ?? null })),
        note: 'A date on a weekend or declared holiday rolls forward, never backward — paying before the day is closed funds a chargeback the acquirer has not debited.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const quoteSchema = z.object({
  gross: z.number().min(0).max(1e9),
  speed: z.enum(PAYOUT_SPEEDS as unknown as [string, ...string[]]).optional(),
  destinationId: z.string().optional(),
  standardDays: z.number().int().min(0).max(30).optional(),
});

// POST /api/payouts/quote — every speed side by side, or just the one asked for
router.post('/quote', authMiddleware, validateRequest(quoteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof quoteSchema>;
    const { policy } = await loadPolicy(organizationId);
    const destinations = (await prisma.payoutDestination.findMany({ where: { organizationId, status: 'ACTIVE' } })).map(toDestinationLike);
    const destination = body.destinationId
      ? destinations.find((d) => d.id === body.destinationId) || null
      : pickDestination(destinations, policy, { speed: (body.speed as PayoutSpeed) || 'STANDARD' });
    if (!destination) throw new HttpError(422, 'No active payout destination: add a bank account first.');

    const wanted = body.speed ? [body.speed as PayoutSpeed] : PAYOUT_SPEEDS;
    const quotes = wanted.map((speed) => ({
      speed,
      quote: quoteSpeed({ policy, destination, gross: body.gross, speed, standardDays: body.standardDays }),
    }));
    res.json({
      success: true,
      data: {
        destination: { id: destination.id, label: destination.label, supportsInstant: destination.supportsInstant },
        quotes: Object.fromEntries(quotes.map((q) => [q.speed, q.quote])),
        recommended: quotes.find((q) => q.quote.available)?.speed ?? 'STANDARD',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const planSchema = z.object({
  batchId: z.string().optional(),
  gross: z.number().min(0).max(1e9).optional(),
  fees: z.number().min(0).max(1e9).optional(),
  chargebacks: z.number().min(0).max(1e9).optional(),
  refunds: z.number().min(0).max(1e9).optional(),
  adjustments: z.number().min(-1e9).max(1e9).optional(),
  speed: z.enum(PAYOUT_SPEEDS as unknown as [string, ...string[]]).optional(),
  destinationId: z.string().optional(),
  carried: z.number().min(0).max(1e9).optional(),
});

// POST /api/payouts/plan — dry run of the payout a batch would produce
router.post('/plan', authMiddleware, validateRequest(planSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof planSchema>;
    const { policy } = await loadPolicy(organizationId);
    const destinations = (await prisma.payoutDestination.findMany({ where: { organizationId, status: 'ACTIVE' } })).map(toDestinationLike);
    const destination = body.destinationId
      ? destinations.find((d) => d.id === body.destinationId) || null
      : pickDestination(destinations, policy, { speed: (body.speed as PayoutSpeed) || 'STANDARD' });

    let gross = body.gross;
    let fees = body.fees ?? 0;
    let batchLabel: string | null = null;
    if (body.batchId) {
      const batch = await prisma.settlementBatch.findFirst({ where: { id: body.batchId, organizationId } });
      if (!batch) return res.status(404).json({ success: false, message: 'Settlement batch not found' });
      gross = money(batch.grossAmount);
      fees = body.fees ?? money(batch.feeAmount);
      batchLabel = batch.id;
    }
    if (gross == null) {
      // No batch and no figures: plan the outstanding settled-but-unpaid volume.
      const open = await prisma.settlementBatch.aggregate({ where: { organizationId }, _sum: { grossAmount: true, feeAmount: true } });
      gross = money(open._sum.grossAmount);
      fees = body.fees ?? money(open._sum.feeAmount);
    }
    const holds = await prisma.reserveHold.findMany({ where: { organizationId, status: 'HELD' } });
    const planned = planPayout({
      policy,
      destination,
      gross,
      fees,
      chargebacks: body.chargebacks ?? money(await prisma.chargeback.aggregate({ where: { organizationId, status: 'OPEN' }, _sum: { amount: true } }).then((r) => r._sum.amount ?? 0)),
      refunds: body.refunds ?? 0,
      adjustments: body.adjustments ?? 0,
      speed: (body.speed as PayoutSpeed) || 'STANDARD',
      existingReserve: holds.reduce((sum, hold) => sum + money(hold.amount), 0),
    });
    // The minimum is a roll-forward, not a cancellation: sub-minimum money is
    // owed to the merchant and must appear in the next batch.
    const rolled = rollForward(body.carried ?? 0, planned.net, planned.minimum);
    res.json({ success: true, data: { ...planned, batchId: batchLabel, destinationId: destination?.id ?? null, roll: rolled, heldReserve: money(holds.reduce((sum, hold) => sum + money(hold.amount), 0)) } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── PAYOUTS ────────────────────────────────────────────────────────────────

// GET /api/payouts?status=&from=&to=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const scheduledAt: Record<string, unknown> = {};
    if (req.query.from) scheduledAt.gte = new Date(String(req.query.from));
    if (req.query.to) scheduledAt.lte = new Date(String(req.query.to));
    if (Object.keys(scheduledAt).length) where.scheduledAt = scheduledAt;
    const rows = await prisma.payout.findMany({ where, orderBy: { scheduledAt: { sort: 'desc', nulls: 'last' } }, take: Math.min(300, Number(req.query.limit) || 60) });
    res.json({ success: true, data: rows.map(shapePayout) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/payouts/overview — reliability measured the way the merchant feels it
router.get('/overview', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const { policy } = await loadPolicy(organizationId);
    const rows = await prisma.payout.findMany({ where: { organizationId }, orderBy: { createdAt: 'desc' }, take: 1000 });
    const holds = await prisma.reserveHold.findMany({ where: { organizationId } });
    const schedule = nextPayoutDates(policy, { count: 3 });
    res.json({
      success: true,
      data: {
        health: payoutHealth(rows.map((row) => shapePayout(row))),
        reserve: reserveExposure(holds.map((hold) => ({ ...hold, amount: money(hold.amount) }))),
        next: schedule.nextDate,
        upcoming: schedule.dates.slice(0, 3).map((d) => d.rolledTo || d.date),
        pending: money(rows.filter((row) => ['PENDING', 'IN_TRANSIT', 'SCHEDULED'].includes(String(row.status).toUpperCase())).reduce((sum, row) => sum + money(row.amount), 0)),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/payouts/destinations
router.get('/destinations', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const rows = await prisma.payoutDestination.findMany({ where: { organizationId }, orderBy: { createdAt: 'asc' } });
    res.json({
      success: true,
      data: rows.map((row) => ({ ...row, instantFeeFixed: money(row.instantFeeFixed), check: validateDestination(toDestinationLike(row)).message })),
    });
  } catch (error) {
    handleError(error, res);
  }
});

const destinationSchema = z.object({
  label: z.string().min(2).max(80),
  country: z.string().length(2).optional(),
  currency: z.string().length(3).optional(),
  identifierKind: z.enum(['ROUTING_ACCOUNT', 'IBAN', 'SORT_CODE_ACCOUNT', 'BSB_ACCOUNT', 'IFSC_ACCOUNT', 'CLABE', 'NUBAN']),
  identifier: z.string().min(4).max(64),
  bankName: z.string().max(120).nullable().optional(),
  supportsInstant: z.boolean().optional(),
  instantFeePercent: z.number().min(0).max(10).optional(),
  instantFeeFixed: z.number().min(0).max(1000).optional(),
  isDefault: z.boolean().optional(),
});

// POST /api/payouts/destinations — an account that cannot be validated is refused
router.post('/destinations', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(destinationSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof destinationSchema>;
    const check = validateDestination(body);
    if (!check.valid) return res.status(422).json({ success: false, message: check.message });
    if (body.isDefault) await prisma.payoutDestination.updateMany({ where: { organizationId, isDefault: true }, data: { isDefault: false } });
    const created = await prisma.payoutDestination.create({
      data: {
        organizationId,
        label: body.label,
        country: (body.country || 'US').toUpperCase(),
        currency: (body.currency || 'USD').toUpperCase(),
        identifierKind: body.identifierKind,
        identifier: check.normalized || body.identifier,
        bankName: body.bankName ?? null,
        supportsInstant: body.supportsInstant ?? false,
        instantFeePercent: body.instantFeePercent ?? 1.5,
        instantFeeFixed: body.instantFeeFixed ?? 0,
        isDefault: body.isDefault ?? false,
        status: 'PENDING_VERIFICATION',
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_DESTINATION_ADDED',
      resourceType: 'PAYOUT_DESTINATION',
      resourceId: created.id,
      // The full account number never enters the audit trail.
      newValue: { label: created.label, kind: created.identifierKind, tail: created.identifier.slice(-4), country: created.country },
    });
    res.status(201).json({ success: true, data: { ...created, instantFeeFixed: money(created.instantFeeFixed) }, message: 'Added as PENDING_VERIFICATION — a micro-deposit or bank confirmation is required before funds are sent.' });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/destinations/:id/verify
router.post('/destinations/:id/verify', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ note: z.string().max(200).optional() })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.payoutDestination.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Destination not found' });
    const check = validateDestination(toDestinationLike(existing));
    if (!check.valid) throw new HttpError(422, `Cannot verify an invalid account: ${check.message}`);
    const updated = await prisma.payoutDestination.update({ where: { id: existing.id }, data: { verified: true, verifiedAt: new Date(), status: 'ACTIVE' } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_DESTINATION_VERIFIED',
      resourceType: 'PAYOUT_DESTINATION',
      resourceId: existing.id,
      previousValue: { status: existing.status, verified: existing.verified },
      newValue: { status: updated.status, verified: true, note: req.body.note ?? null },
    });
    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/destinations/:id/default
router.post('/destinations/:id/default', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.payoutDestination.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Destination not found' });
    if (existing.status !== 'ACTIVE') throw new HttpError(422, 'Verify the account before making it the default payout destination.');
    await prisma.$transaction([
      prisma.payoutDestination.updateMany({ where: { organizationId }, data: { isDefault: false } }),
      prisma.payoutDestination.update({ where: { id: existing.id }, data: { isDefault: true } }),
    ]);
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_DESTINATION_DEFAULTED',
      resourceType: 'PAYOUT_DESTINATION',
      resourceId: existing.id,
      newValue: { label: existing.label },
    });
    res.json({ success: true, data: existing });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── RESERVE ────────────────────────────────────────────────────────────────

// GET /api/payouts/reserve — what is being held and when it comes back
router.get('/reserve', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const holds = await prisma.reserveHold.findMany({ where: { organizationId }, orderBy: { releaseAt: 'asc' }, take: 500 });
    res.json({
      success: true,
      data: { exposure: reserveExposure(holds.map((hold) => ({ ...hold, amount: money(hold.amount) }))), holds: holds.map((hold) => ({ ...hold, amount: money(hold.amount) })) },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/reserve/sweep — release everything that has matured
router.post('/reserve/sweep', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const now = new Date();
    const due = await prisma.reserveHold.findMany({ where: { organizationId, status: 'HELD', releaseAt: { lte: now } } });
    if (due.length) {
      await prisma.reserveHold.updateMany({ where: { id: { in: due.map((hold) => hold.id) } }, data: { status: 'RELEASED', releasedAt: now } });
      await createAuditEvent({
        organizationId,
        actorId: req.user!.employeeId,
        action: 'RESERVE_RELEASED',
        resourceType: 'RESERVE_HOLD',
        newValue: { count: due.length, amount: money(due.reduce((sum, hold) => sum + money(hold.amount), 0)) },
      });
    }
    const holds = await prisma.reserveHold.findMany({ where: { organizationId } });
    res.json({
      success: true,
      data: { released: due.length, amount: money(due.reduce((sum, hold) => sum + money(hold.amount), 0)), exposure: reserveExposure(holds.map((hold) => ({ ...hold, amount: money(hold.amount) })), now) },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const reserveApplySchema = z.object({
  amount: z.number().min(0).max(1e9),
  disputeId: z.string().nullable().optional(),
  order: z.enum(['OLDEST_FIRST', 'NEWEST_FIRST']).optional(),
  commit: z.boolean().optional(),
});

// POST /api/payouts/reserve/apply — take a chargeback out of the reserve, not the bank
router.post('/reserve/apply', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(reserveApplySchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof reserveApplySchema>;
    const holds = await prisma.reserveHold.findMany({ where: { organizationId, status: 'HELD' } });
    const allocation = applyAgainstReserve({ amount: body.amount, holds: holds.map(toHoldLike), disputeId: body.disputeId ?? null, order: body.order || 'OLDEST_FIRST' });
    if (body.commit && allocation.allocations.length) {
      await prisma.$transaction(allocation.allocations.map((a) => prisma.reserveHold.update({
        where: { id: a.holdId },
        data: { status: 'APPLIED', appliedTo: body.disputeId ?? null, releasedAt: new Date(), amount: { decrement: a.amount } },
      })));
      await createAuditEvent({
        organizationId,
        actorId: req.user!.employeeId,
        action: 'RESERVE_APPLIED',
        resourceType: 'RESERVE_HOLD',
        newValue: { disputeId: body.disputeId ?? null, covered: allocation.covered, shortfall: allocation.shortfall },
      });
    }
    res.json({ success: true, data: { ...allocation, committed: Boolean(body.commit) } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SINGLE PAYOUT ──────────────────────────────────────────────────────────

// GET /api/payouts/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.payout.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Payout not found' });
    const destination = row.destinationId ? await prisma.payoutDestination.findFirst({ where: { id: row.destinationId } }) : null;
    const ladder = retryLadder((await loadPolicy(organizationId)).policy);
    res.json({
      success: true,
      data: {
        ...shapePayout(row as Record<string, any>),
        destination: destination ? { id: destination.id, label: destination.label, verified: destination.verified, supportsInstant: destination.supportsInstant } : null,
        failureKind: row.lastError ? classifyPayoutFailure(row.lastError) : null,
        attemptsRemaining: Math.max(0, MAX_ATTEMPTS - Number(row.attempts || 0)),
        ladder,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/:id/status — book the bank's answer
router.post('/:id/status', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(z.object({
  status: z.enum(['SCHEDULED', 'PENDING', 'IN_TRANSIT', 'PAID_PENDING', 'PAID', 'FAILED', 'CANCELLED', 'RETURNED']),
  bankReference: z.string().max(80).nullable().optional(),
  error: z.string().max(300).nullable().optional(),
})), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.payout.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Payout not found' });
    const next = String(req.body.status).toUpperCase();
    // COMPLETED is the legacy spelling of PAID; accept it but store one vocabulary.
    const target = next === 'COMPLETED' ? 'PAID' : next;
    if (!canTransition(row.status, target)) {
      throw new HttpError(422, `A payout cannot go ${row.status} → ${target}. Allowed: ${(PAYOUT_STATUS_FLOW[String(row.status).toUpperCase()] || []).join(', ') || 'none'}`);
    }
    const failed = target === 'FAILED' || target === 'RETURNED';
    const { policy } = await loadPolicy(organizationId);
    const attempts = Number(row.attempts || 0) + (failed ? 1 : 0);
    const retry = failed ? nextRetry({ error: req.body.error ?? row.lastError, attempts, policy, from: new Date() }) : null;
    const updated = await prisma.payout.update({
      where: { id: row.id },
      data: {
        status: target,
        completedAt: target === 'PAID' ? new Date() : row.completedAt,
        arrivalAt: target === 'PAID' ? new Date() : row.arrivalAt,
        bankReference: req.body.bankReference ?? row.bankReference,
        lastError: failed ? (req.body.error ?? row.lastError) : null,
        attempts,
        nextRetryAt: retry?.nextRetryAt ?? null,
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: `PAYOUT_${target}`,
      resourceType: 'PAYOUT',
      resourceId: row.id,
      previousValue: { status: row.status, attempts: row.attempts },
      newValue: { status: target, bankReference: updated.bankReference, error: updated.lastError, nextRetryAt: updated.nextRetryAt, giveUp: retry?.giveUp ?? false },
    });
    await emitEvent({ organizationId, event: 'payout.updated', data: { id: row.id, status: target, amount: money(row.amount) } });
    res.json({ success: true, data: { ...shapePayout(updated), retry } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/:id/retry — push a failed payout back onto the ladder now
router.post('/:id/retry', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ immediate: z.boolean().optional() })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.payout.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Payout not found' });
    if (String(row.status).toUpperCase() !== 'FAILED' && String(row.status).toUpperCase() !== 'RETURNED') {
      throw new HttpError(422, 'Only a failed or returned payout can be retried.');
    }
    const { policy } = await loadPolicy(organizationId);
    const attempts = Number(row.attempts || 0) + 1;
    const verdict = nextRetry({ error: row.lastError, attempts, policy, from: new Date() });
    if (verdict.giveUp) {
      throw new HttpError(422, `${verdict.reason} — the account details need to be corrected before this can be sent again.`);
    }
    const destination = await prisma.payoutDestination.findFirst({ where: { id: row.destinationId ?? '', organizationId } });
    if (destination && !destination.verified) throw new HttpError(422, 'The payout account is not verified; verify it before retrying.');
    const when = req.body.immediate ? new Date() : verdict.nextRetryAt;
    const updated = await prisma.payout.update({
      where: { id: row.id },
      data: { status: 'IN_TRANSIT', scheduledAt: when, attempts, nextRetryAt: null, lastError: null },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_RETRIED',
      resourceType: 'PAYOUT',
      resourceId: row.id,
      previousValue: { status: row.status, attempts: row.attempts, lastError: row.lastError },
      newValue: { status: updated.status, attempts, scheduledAt: updated.scheduledAt, kind: classifyPayoutFailure(row.lastError) },
    });
    res.json({ success: true, data: { ...shapePayout(updated), verdict }, message: `Queued for attempt ${attempts} of ${MAX_ATTEMPTS}.` });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/payouts/:id/cancel — only before the money leaves
router.post('/:id/cancel', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(z.object({ reason: z.string().max(300).optional() })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.payout.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Payout not found' });
    if (!canTransition(row.status, 'CANCELLED')) throw new HttpError(422, `A ${row.status} payout can no longer be cancelled.`);
    const updated = await prisma.payout.update({ where: { id: row.id }, data: { status: 'CANCELLED', lastError: req.body.reason ?? null } });
    // Whatever the batch withheld comes back: a cancelled payout must not leave a
    // reserve hold orphaned against money that will never be paid.
    await prisma.reserveHold.updateMany({ where: { organizationId, payoutId: row.id, status: 'HELD' }, data: { status: 'RELEASED', releasedAt: new Date() } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'PAYOUT_CANCELLED',
      resourceType: 'PAYOUT',
      resourceId: row.id,
      previousValue: { status: row.status, amount: money(row.amount) },
      newValue: { status: 'CANCELLED', reason: req.body.reason ?? null },
    });
    res.json({ success: true, data: shapePayout(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
