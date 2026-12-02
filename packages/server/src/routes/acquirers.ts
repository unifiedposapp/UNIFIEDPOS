// ─── MULTI-ACQUIRER ROUTING ──────────────────────────────────────────────────
// The audit finding was blunt: the platform could talk to exactly one processor,
// so "connect the acquirer you already have" (Payment Depot), "a rate that never
// silently rises" (Helcim) and "we move you when pricing changes" (Stax, Merchant
// One) were all impossible. This route owns the catalogue, the tenant's routing
// intent and the health that failover is derived from. The decision maths lives in
// services/acquirerRouting.ts — nothing here calls a gateway.
// Mounted at /api/acquirers and /api/v1/acquirers.

import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import { planInputFrom, type CardBrand, type PlanInput } from '../services/processingPricing.js';
import {
  ACQUIRER_CAPABILITIES,
  CONNECTOR_KINDS,
  COOLDOWN_MINUTES,
  FAILURE_THRESHOLD,
  HEALTH_STATUSES,
  catalogFor,
  compareAcquirers,
  connectorCoverage,
  failoverReport,
  isRoutingFailure,
  recordOutcome,
  seedCatalogue,
  selectAcquirer,
  validateRoute,
  type AcquirerCapability,
  type CatalogEntry,
  type ConnectorKind,
  type RouteLike,
  type RoutingContext,
} from '../services/acquirerRouting.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;
const envNum = (key: string, fallback: number): number => {
  const raw = process.env[key];
  const value = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

/**
 * Acquirer health policy. Thresholds are operator knobs, not per-tenant rows: a
 * route trips for infrastructure reasons that are the same for every merchant on
 * that acquirer.
 */
function routingPolicy() {
  return {
    failureThreshold: Math.max(1, Math.trunc(envNum('ACQUIRER_FAILURE_THRESHOLD', FAILURE_THRESHOLD))),
    cooldownMinutes: Math.max(1, Math.trunc(envNum('ACQUIRER_COOLDOWN_MINUTES', COOLDOWN_MINUTES))),
    degradedApprovalRate: envNum('ACQUIRER_DEGRADED_APPROVAL_RATE', 0.75),
    strategy: (process.env.ACQUIRER_STRATEGY || 'PRIORITY').toUpperCase() as 'PRIORITY' | 'COST' | 'WEIGHTED',
  };
}

/** Catalogue rows are loose strings in the database; the maths wants real enums. */
const toCatalogEntry = (row: Record<string, any>): CatalogEntry => ({
  code: String(row.code),
  name: String(row.name),
  connector: String(row.connector || 'none') as ConnectorKind,
  countries: (row.countries as string[] | null) ?? [],
  cardBrands: ((row.cardBrands as string[] | null) ?? []) as CardBrand[],
  supports: ((row.supports as string[] | null) ?? []) as AcquirerCapability[],
  markupBps: Number(row.markupBps) || 0,
  settledInDays: Number(row.settledInDays) || 2,
  riskTiers: (row.riskTiers as string[] | null) ?? [],
  monthlyMinimum: row.monthlyMinimum == null ? null : money(row.monthlyMinimum),
  status: row.status ? String(row.status) : undefined,
});

const toRouteLike = (row: Record<string, any>): RouteLike => ({
  ...row,
  acquirerCode: String(row.acquirerCode),
  monthlyVolumeCap: row.monthlyVolumeCap == null ? null : money(row.monthlyVolumeCap),
  markupBpsOverride: row.markupBpsOverride == null ? null : Number(row.markupBpsOverride),
});

/** The tenant's own routes, or none at all — never another tenant's. */
async function loadRoutes(organizationId: string) {
  return prisma.acquirerRoute.findMany({ where: { organizationId }, orderBy: [{ priority: 'asc' }, { acquirerCode: 'asc' }] });
}

/**
 * The shipped directory is the fallback so a fresh tenant still gets a decision;
 * once an operator syncs, the database is authoritative and edits (markup, status)
 * survive restarts.
 */
async function loadCatalogue(): Promise<CatalogEntry[]> {
  const rows = await prisma.acquirerCatalog.findMany({ orderBy: { code: 'asc' } });
  return rows.length ? rows.map(toCatalogEntry) : seedCatalogue();
}

/**
 * Volume already processed this month: an acquirer with a negotiated cap must drop
 * out of rotation once the cap is reached rather than quietly overbill.
 */
async function monthVolumeToDate(organizationId: string, now: Date): Promise<number> {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const agg = await prisma.payment.aggregate({
    where: {
      order: { organizationId },
      createdAt: { gte: start },
      status: { in: ['CAPTURED', 'SETTLED', 'COMPLETED', 'RECONCILED', 'PARTIALLY_REFUNDED'] },
    },
    _sum: { amount: true },
  });
  return money(agg._sum.amount);
}

/** Underwriting decides which acquirers will take this merchant at all. */
async function currentRiskTier(organizationId: string): Promise<string | null> {
  const application = await prisma.merchantApplication.findFirst({
    where: { organizationId, status: 'APPROVED' },
    orderBy: { decidedAt: 'desc' },
    select: { riskTier: true },
  });
  return application?.riskTier ?? null;
}

const contextSchema = z.object({
  amount: z.number().min(0).max(1e9),
  currency: z.string().length(3).optional(),
  brand: z.string().max(20).optional(),
  cardType: z.enum(['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL']).optional(),
  entry: z.enum(['CONTACTLESS', 'CHIP', 'SWIPE', 'MANUAL', 'ECOMMERCE', 'TOKEN']).optional(),
  country: z.string().length(2).optional(),
  cardCountry: z.string().length(2).optional(),
  mcc: z.string().max(6).optional(),
  riskTier: z.enum(['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED']).optional(),
  capabilities: z.array(z.enum(ACQUIRER_CAPABILITIES as [AcquirerCapability, ...AcquirerCapability[]])).optional(),
  requiresLevel3: z.boolean().optional(),
  cardOnFile: z.boolean().optional(),
  monthlyVolumeToDate: z.number().min(0).max(1e12).optional(),
  strategy: z.enum(['PRIORITY', 'COST', 'WEIGHTED']).optional(),
  plan: z.record(z.string(), z.any()).optional(),
});

// ─── CATALOGUE ───────────────────────────────────────────────────────────────

// GET /api/acquirers/catalogue — what exists, what we can actually reach
router.get('/catalogue', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const catalogue = await loadCatalogue();
    res.json({
      success: true,
      data: {
        entries: catalogue,
        coverage: connectorCoverage(catalogue),
        capabilities: ACQUIRER_CAPABILITIES,
        connectors: CONNECTOR_KINDS,
        note: 'connector "none" is a directory entry: the route can express intent, but the charge path refuses to send traffic to it.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/acquirers/catalogue/sync — install/refresh the shipped directory
router.post('/catalogue/sync', authMiddleware, requireRole('SUPER_ADMIN'), async (_req: AuthRequest, res: Response) => {
  try {
    const seed = seedCatalogue();
    for (const entry of seed) {
      await prisma.acquirerCatalog.upsert({
        where: { code: entry.code },
        update: {
          name: entry.name,
          connector: entry.connector,
          countries: entry.countries,
          cardBrands: entry.cardBrands,
          supports: entry.supports,
          markupBps: entry.markupBps,
          settledInDays: entry.settledInDays,
          riskTiers: entry.riskTiers,
          monthlyMinimum: entry.monthlyMinimum ?? null,
          status: entry.status ?? 'AVAILABLE',
        },
        create: {
          code: entry.code,
          name: entry.name,
          connector: entry.connector,
          countries: entry.countries,
          cardBrands: entry.cardBrands,
          supports: entry.supports,
          markupBps: entry.markupBps,
          settledInDays: entry.settledInDays,
          riskTiers: entry.riskTiers,
          monthlyMinimum: entry.monthlyMinimum ?? null,
          status: entry.status ?? 'AVAILABLE',
        },
      });
    }
    // Never delete: a tenant route may already point at a code the seed dropped.
    const orphans = await prisma.acquirerCatalog.findMany({ where: { code: { notIn: seed.map((s) => s.code) } }, select: { code: true } });
    res.json({ success: true, data: { synced: seed.length, kept: orphans.map((o) => o.code) } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── ROUTES ──────────────────────────────────────────────────────────────────

// GET /api/acquirers — the tenant's routing table with live health
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = routingPolicy();
    const [rows, catalogue] = await Promise.all([loadRoutes(organizationId), loadCatalogue()]);
    res.json({
      success: true,
      data: {
        rows: rows.map((row) => {
          const entry = catalogFor(row.acquirerCode, catalogue);
          return {
            ...row,
            monthlyVolumeCap: row.monthlyVolumeCap == null ? null : money(row.monthlyVolumeCap),
            acquirerName: entry?.name ?? row.acquirerCode,
            connector: entry?.connector ?? 'none',
            canTakeTraffic: Boolean(entry && entry.connector !== 'none'),
            settledInDays: entry?.settledInDays ?? null,
          };
        }),
        failover: failoverReport(rows.map(toRouteLike), { failureThreshold: policy.failureThreshold }),
        policy,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const routeSchema = z.object({
  acquirerCode: z.string().min(2).max(40),
  priority: z.number().int().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
  weight: z.number().int().min(0).max(1000).optional(),
  mccAllow: z.array(z.string().max(6)).max(200).optional(),
  brandAllow: z.array(z.string().max(20)).max(50).optional(),
  countryAllow: z.array(z.string().length(2)).max(300).optional(),
  monthlyVolumeCap: z.number().min(0).max(1e12).nullable().optional(),
  markupBpsOverride: z.number().min(0).max(10000).nullable().optional(),
});

// POST /api/acquirers — declare an acquirer for this merchant
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(routeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof routeSchema>;
    const [existing, catalogue] = await Promise.all([loadRoutes(organizationId), loadCatalogue()]);
    const check = validateRoute({ ...body, acquirerCode: body.acquirerCode }, { existing: existing.map((r) => r.acquirerCode), catalogue });
    if (!check.valid) throw new HttpError(422, check.errors.join(' '));
    const entry = catalogFor(body.acquirerCode, catalogue)!;
    const created = await prisma.acquirerRoute.create({
      data: {
        organizationId,
        acquirerCode: entry.code,
        priority: body.priority ?? (existing.length ? Math.max(...existing.map((r) => r.priority)) + 1 : 1),
        enabled: body.enabled ?? true,
        weight: body.weight ?? 100,
        mccAllow: body.mccAllow ?? [],
        brandAllow: body.brandAllow ?? [],
        countryAllow: body.countryAllow ?? [],
        monthlyVolumeCap: body.monthlyVolumeCap ?? null,
        markupBpsOverride: body.markupBpsOverride ?? null,
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'ACQUIRER_ROUTE_CREATED',
      resourceType: 'ACQUIRER_ROUTE',
      resourceId: created.id,
      newValue: { acquirerCode: created.acquirerCode, priority: created.priority, connector: entry.connector },
    });
    res.status(201).json({
      success: true,
      // The notice travels inside the payload because the web client unwraps `data`;
      // a directory-only acquirer must still tell the operator it cannot take traffic.
      data: { ...created, connectorNotice: check.warnings[0] ?? null },
      warning: entry.connector === 'none' ? `${entry.name} has no live connector yet: the route is recorded as intent and will be skipped at charge time.` : undefined,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/acquirers/:id — reorder, reweight, cap or disable
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(routeSchema.partial().omit({ acquirerCode: true })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.acquirerRoute.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Acquirer route not found' });
    const body = req.body as Partial<z.infer<typeof routeSchema>>;
    const catalogue = await loadCatalogue();
    const check = validateRoute({ ...toRouteLike(existing), ...body }, { existing: [], catalogue });
    if (!check.valid) throw new HttpError(422, check.errors.join(' '));
    const updated = await prisma.acquirerRoute.update({ where: { id: existing.id }, data: body as Prisma.AcquirerRouteUncheckedUpdateInput });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'ACQUIRER_ROUTE_UPDATED',
      resourceType: 'ACQUIRER_ROUTE',
      resourceId: existing.id,
      previousValue: { priority: existing.priority, enabled: existing.enabled, weight: existing.weight, monthlyVolumeCap: money(existing.monthlyVolumeCap) },
      newValue: { priority: updated.priority, enabled: updated.enabled, weight: updated.weight, monthlyVolumeCap: money(updated.monthlyVolumeCap) },
    });
    res.json({ success: true, data: { ...updated, connectorNotice: check.warnings[0] ?? null } });
  } catch (error) {
    handleError(error, res);
  }
});

// DELETE /api/acquirers/:id
router.delete('/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.acquirerRoute.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Acquirer route not found' });
    const others = await prisma.acquirerRoute.count({ where: { organizationId, enabled: true, id: { not: existing.id } } });
    await prisma.acquirerRoute.delete({ where: { id: existing.id } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'ACQUIRER_ROUTE_DELETED',
      resourceType: 'ACQUIRER_ROUTE',
      resourceId: existing.id,
      previousValue: { acquirerCode: existing.acquirerCode },
    });
    res.json({
      success: true,
      data: { deleted: existing.acquirerCode, enabledRemaining: others },
      warning: others === 0 ? 'No enabled route remains: card charges will fall back to the platform default provider or fail.' : undefined,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── DECISIONS ───────────────────────────────────────────────────────────────

// POST /api/acquirers/select — which acquirer would take this charge, and why
router.post('/select', authMiddleware, validateRequest(contextSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof contextSchema>;
    const policy = routingPolicy();
    const [rows, catalogue] = await Promise.all([loadRoutes(organizationId), loadCatalogue()]);
    const now = new Date();
    const context: RoutingContext = {
      amount: body.amount,
      currency: body.currency ?? null,
      brand: body.brand,
      cardType: body.cardType ?? null,
      entry: body.entry ?? null,
      country: body.country ?? null,
      cardCountry: body.cardCountry ?? null,
      mcc: body.mcc ?? null,
      riskTier: body.riskTier ?? (await currentRiskTier(organizationId)),
      capabilities: body.capabilities ?? null,
      requiresLevel3: body.requiresLevel3 ?? null,
      cardOnFile: body.cardOnFile ?? null,
      monthlyVolumeToDate: body.monthlyVolumeToDate ?? (await monthVolumeToDate(organizationId, now)),
      now,
    };
    const decision = selectAcquirer({
      routes: rows.map(toRouteLike),
      catalogue,
      context,
      strategy: (body.strategy || policy.strategy) as 'PRIORITY' | 'COST' | 'WEIGHTED',
      failureThreshold: policy.failureThreshold,
      cooldownMinutes: policy.cooldownMinutes,
    });
    res.json({ success: true, data: { decision, context, routesConsidered: rows.length } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/acquirers/compare — price the same sale on two or more acquirers
router.post('/compare', authMiddleware, validateRequest(contextSchema.extend({ codes: z.array(z.string().max(40)).min(2).max(10) })), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof contextSchema> & { codes: string[] };
    const [catalogue, plans] = await Promise.all([
      loadCatalogue(),
      prisma.processingPlan.findMany({ where: { organizationId, status: 'ACTIVE' }, orderBy: { effectiveFrom: 'desc' }, take: 1 }),
    ]);
    const plan: PlanInput = planInputFrom(body.plan ?? plans[0] ?? null);
    const markups: Record<string, number> = {};
    for (const route of await loadRoutes(organizationId)) {
      if (route.markupBpsOverride != null) markups[route.acquirerCode] = Number(route.markupBpsOverride);
    }
    const comparison = compareAcquirers({
      codes: body.codes,
      catalogue,
      plan,
      context: { ...body, markups },
    });
    const missing = body.codes.filter((code) => !catalogFor(code, catalogue));
    res.json({
      success: true,
      data: {
        comparison,
        plan: { model: plan.model, markupBps: plan.markupBps },
        unknownCodes: missing,
        note: missing.length ? `Not in the catalogue: ${missing.join(', ')}` : undefined,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const outcomeSchema = z.object({
  acquirerCode: z.string().min(2).max(40),
  success: z.boolean(),
  error: z.string().max(400).nullable().optional(),
  customerDecline: z.boolean().nullable().optional(),
  approvalRate: z.number().min(0).max(1).nullable().optional(),
  commit: z.boolean().optional(),
});

// POST /api/acquirers/outcome — fold a charge result into route health
router.post('/outcome', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(outcomeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof outcomeSchema>;
    const policy = routingPolicy();
    const route = await prisma.acquirerRoute.findFirst({ where: { organizationId, acquirerCode: body.acquirerCode.toUpperCase() } });
    if (!route) throw new HttpError(404, `No route for ${body.acquirerCode} on this business.`);
    const update = recordOutcome({
      route: toRouteLike(route),
      success: body.success,
      error: body.error ?? null,
      customerDecline: body.customerDecline ?? null,
      failureThreshold: policy.failureThreshold,
      approvalRate: body.approvalRate ?? null,
      degradedApprovalRate: policy.degradedApprovalRate,
    });
    // The commit flag exists so a caller can ask "would this trip?" without
    // tripping it: an operator replaying yesterday's outage must not rewrite
    // today's health.
    if (body.commit !== false) {
      await prisma.acquirerRoute.update({
        where: { id: route.id },
        data: {
          healthStatus: update.healthStatus,
          consecutiveFailures: update.consecutiveFailures,
          lastError: update.lastError,
          lastProbedAt: update.lastProbedAt,
          failedOverAt: update.failedOverAt,
        },
      });
      if (update.healthStatus !== route.healthStatus) {
        await createAuditEvent({
          organizationId,
          actorId: req.user!.employeeId,
          action: `ACQUIRER_${update.healthStatus}`,
          resourceType: 'ACQUIRER_ROUTE',
          resourceId: route.id,
          previousValue: { healthStatus: route.healthStatus, consecutiveFailures: route.consecutiveFailures },
          newValue: { healthStatus: update.healthStatus, consecutiveFailures: update.consecutiveFailures, message: update.message },
        });
        await emitEvent({
          organizationId,
          event: update.healthStatus === 'DOWN' ? 'acquirer.route_down' : 'acquirer.route_health',
          data: { acquirerCode: update.acquirerCode, healthStatus: update.healthStatus, message: update.message, lastError: update.lastError },
        });
      }
    }
    const others = (await loadRoutes(organizationId)).filter((r) => r.id !== route.id && r.enabled);
    res.json({
      success: true,
      data: {
        ...update,
        committed: body.commit !== false,
        isRoutingFailure: isRoutingFailure(body.error),
        // A tripped route is only survivable if a healthy alternative exists.
        fallback: update.healthStatus === 'DOWN'
          ? selectAcquirer({ routes: others.map(toRouteLike), context: { amount: 0, now: new Date() }, strategy: policy.strategy, failureThreshold: policy.failureThreshold, cooldownMinutes: policy.cooldownMinutes }).acquirerCode
          : null,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/acquirers/failover — ops view: who tripped, who is at risk
router.get('/failover', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = routingPolicy();
    const rows = await loadRoutes(organizationId);
    const report = failoverReport(rows.map(toRouteLike), { failureThreshold: policy.failureThreshold, windowHours: Number(req.query.windowHours) || 24 });
    const now = new Date();
    res.json({
      success: true,
      data: {
        ...report,
        cooldownMinutes: policy.cooldownMinutes,
        // A DOWN route self-heals after the cooldown: surface when the next real
        // charge is allowed to try it again.
        probeAt: rows
          .filter((r) => r.healthStatus === 'DOWN')
          .map((r) => ({
            acquirerCode: r.acquirerCode,
            eligibleAt: new Date((r.failedOverAt ? new Date(r.failedOverAt).getTime() : 0) + policy.cooldownMinutes * 60000).toISOString(),
            waiting: Math.max(0, Math.round(((r.failedOverAt ? new Date(r.failedOverAt).getTime() : 0) + policy.cooldownMinutes * 60000 - now.getTime()) / 60000)),
          })),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/acquirers/health — readiness probe for the routing layer itself
router.get('/health', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const [rows, catalogue] = await Promise.all([loadRoutes(organizationId), loadCatalogue()]);
    const enabled = rows.filter((r) => r.enabled);
    const reachable = enabled.filter((r) => (catalogFor(r.acquirerCode, catalogue)?.connector ?? 'none') !== 'none' && r.healthStatus !== 'DOWN');
    res.json({
      success: true,
      data: {
        ok: reachable.length > 0,
        statuses: HEALTH_STATUSES,
        enabledRoutes: enabled.length,
        reachableRoutes: reachable.length,
        primary: reachable.sort((a, b) => a.priority - b.priority)[0]?.acquirerCode ?? null,
        reasons: enabled.length === 0
          ? ['No acquirer route configured.']
          : reachable.length === 0
            ? enabled.map((r) => `${r.acquirerCode}: connector ${catalogFor(r.acquirerCode, catalogue)?.connector ?? 'unknown'}, health ${r.healthStatus}`)
            : [],
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/acquirers/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.acquirerRoute.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Acquirer route not found' });
    const catalogue = await loadCatalogue();
    const entry = catalogFor(row.acquirerCode, catalogue);
    const volume = await monthVolumeToDate(organizationId, new Date());
    res.json({
      success: true,
      data: {
        ...row,
        monthlyVolumeCap: row.monthlyVolumeCap == null ? null : money(row.monthlyVolumeCap),
        entry,
        volumeToDate: volume,
        capRemaining: row.monthlyVolumeCap == null ? null : money(Number(row.monthlyVolumeCap)) - volume,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
