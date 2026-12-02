// ─── §39 Reliability console: SLOs, error budgets, incidents, SLA credits ────
// Platform-scoped. Every value here is measured, not asserted: the numbers come
// from the SliSample ledger and SloSnapshot rollups the scheduler maintains, so
// the "99.9% uptime" the pricing page quotes is either backed by data or the
// dashboard says it has no data yet.
//
// Gated to SUPER_ADMIN (requireSuperAdmin); the underlying tables have no
// organization column, so this must never be reachable by a tenant role.

import { Router, Response } from 'express';
import { z } from 'zod';
import { AuthRequest, requireSuperAdmin, authMiddleware } from '../middleware/auth.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { getMetricsSnapshot } from '../services/observability.js';
import {
  latestSlo,
  sloHistory,
  latencyPercentiles,
  listIncidents,
  createIncident,
  endIncident,
  listCredits,
  proposeCredits,
  setCreditStatus,
  recordProbe,
  probeSummary,
  recentProbes,
} from '../services/sloPipeline.js';
import { sloDefaults, slaCreditLadder, SLI_KINDS, type SliKind } from '../services/slo.js';

const router = Router();

// ─── Outside-in probe ingest ────────────────────────────────────────────────
// Registered BEFORE the operator guard below, because the outside-in runner that
// performs the checks from outside the perimeter has no user session - it
// authenticates with the shared PROBE_TOKEN only. Fail closed: with no token
// configured the endpoint accepts nothing rather than trusting the network.
router.post('/probe', async (req: AuthRequest, res: Response) => {
  try {
    const token = process.env.PROBE_TOKEN;
    if (!token) {
      return res.status(503).json({ success: false, message: 'Probe ingest not configured (PROBE_TOKEN unset)' });
    }
    const presented = (req.headers['x-probe-token'] as string) || String(req.body?.token || '');
    if (presented !== token) {
      return res.status(401).json({ success: false, message: 'Invalid probe token' });
    }
    const schema = z.object({
      region: z.string().max(60).nullable().optional(),
      source: z.string().max(60).optional(),
      ok: z.boolean(),
      latencyMs: z.number().min(0).max(600000),
      httpStatus: z.number().int().nullable().optional(),
      error: z.string().max(500).nullable().optional(),
      certDaysRemaining: z.number().nullable().optional(),
      probedAt: z.string().optional(),
      checks: z.array(z.object({ name: z.string(), ok: z.boolean(), detail: z.string().optional() })).optional(),
    });
    const input = schema.parse(req.body);
    const probe = await recordProbe({ ...input, probedAt: input.probedAt ? new Date(input.probedAt) : undefined });
    res.status(201).json({ success: true, data: { id: probe.id } });
  } catch (error) {
    handleError(error, res);
  }
});

// All other endpoints: authenticated platform operator.
router.use(authMiddleware, requireSuperAdmin);

// GET /api/slo - current objectives + measured results + firing alerts.
router.get('/', async (_req: AuthRequest, res: Response) => {
  try {
    const result = await latestSlo();
    res.json({ success: true, data: { ...result, defaults: sloDefaults(), kinds: SLI_KINDS } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/slo/observability - live process counters (subset of /metrics) for the
// dashboard's real-time panel, straight from this replica's memory.
router.get('/observability', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, data: getMetricsSnapshot() });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/slo/latency?days=7 - merged latency percentiles.
router.get('/latency', async (req: AuthRequest, res: Response) => {
  try {
    const days = Math.min(90, Math.max(1, Number(req.query.days || 7)));
    res.json({ success: true, data: await latencyPercentiles(days) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/slo/history/:sli?days=30 - sample series for a chart.
router.get('/history/:sli', async (req: AuthRequest, res: Response) => {
  try {
    const sli = String(req.params.sli) as SliKind;
    if (!SLI_KINDS.includes(sli)) return res.status(400).json({ success: false, message: 'Unknown SLI' });
    const days = Math.min(90, Math.max(1, Number(req.query.days || 30)));
    res.json({ success: true, data: await sloHistory(sli, days) });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Incidents ───────────────────────────────────────────────────────────────

router.get('/incidents', async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    res.json({ success: true, data: await listIncidents('PLATFORM', limit) });
  } catch (error) {
    handleError(error, res);
  }
});

const incidentSchema = z.object({
  startedAt: z.string().datetime({ offset: true }).or(z.string()),
  endedAt: z.string().datetime({ offset: true }).or(z.string()).nullable().optional(),
  // SEV1..SEV4 is the vocabulary the schema documents; severity never enters
  // the availability math, it only drives the response expectations.
  severity: z.enum(['SEV1', 'SEV2', 'SEV3', 'SEV4']),
  summary: z.string().min(3).max(500),
  cause: z.string().max(1000).optional(),
  customerImpact: z.string().max(1000).optional(),
  slaCreditEligible: z.boolean().optional(),
});

router.post('/incidents', validateRequest(incidentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const incident = await createIncident({
      startedAt: new Date(req.body.startedAt),
      endedAt: req.body.endedAt ? new Date(req.body.endedAt) : null,
      severity: req.body.severity,
      summary: req.body.summary,
      cause: req.body.cause,
      customerImpact: req.body.customerImpact,
      slaCreditEligible: req.body.slaCreditEligible,
      reportedById: req.user!.id,
    });
    res.status(201).json({ success: true, data: incident });
  } catch (error) {
    handleError(error, res);
  }
});

const endIncidentSchema = z.object({ endedAt: z.string().optional() });

router.put('/incidents/:id/end', validateRequest(endIncidentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const endedAt = req.body.endedAt ? new Date(req.body.endedAt) : new Date();
    const incident = await endIncident(String(req.params.id), endedAt);
    if (!incident) return res.status(404).json({ success: false, message: 'Incident not found' });
    res.json({ success: true, data: incident });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Outside-in probes (read side; ingest is registered above the guard) ─────

// GET /api/slo/probe/summary?hours=24
router.get('/probe/summary', async (req: AuthRequest, res: Response) => {
  try {
    const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours || 24)));
    res.json({ success: true, data: await probeSummary('PLATFORM', hours) });
  } catch (error) {
    handleError(error, res);
  }
});

router.get('/probe/recent', async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 50)));
    res.json({ success: true, data: await recentProbes('PLATFORM', limit) });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SLA service credits ─────────────────────────────────────────────────────

router.get('/credits', async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.query.organizationId ? String(req.query.organizationId) : null;
    res.json({ success: true, data: { credits: await listCredits(orgId), ladder: slaCreditLadder() } });
  } catch (error) {
    handleError(error, res);
  }
});

const proposeSchema = z.object({
  periodStart: z.string(),
  periodEnd: z.string(),
});

router.post('/credits/propose', validateRequest(proposeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await proposeCredits({
      periodStart: new Date(req.body.periodStart),
      periodEnd: new Date(req.body.periodEnd),
      actorId: req.user!.id,
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    handleError(error, res);
  }
});

const creditStatusSchema = z.object({ status: z.enum(['APPLIED', 'WAIVED', 'PROPOSED']) });

router.put('/credits/:id/status', validateRequest(creditStatusSchema), async (req: AuthRequest, res: Response) => {
  try {
    const row = await setCreditStatus(String(req.params.id), req.body.status, req.user!.id);
    if (!row) return res.status(404).json({ success: false, message: 'Credit not found' });
    res.json({ success: true, data: row });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
