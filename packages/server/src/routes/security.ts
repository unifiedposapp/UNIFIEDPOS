// ─── §37 Network-defense console: IP verdicts, anomaly alerts, blocklist ─────
// Platform-scoped counterpart to /api/fraud (which is the money path). This is
// the operator queue for the network tier: who is throttled or blocked, what the
// detectors found, and the edge blocklist export for AWS WAF / CloudFront.
//
// Gated to SUPER_ADMIN. All actions are auditable and reversible; a human
// decision (manual ban) always outranks an automated verdict (see adaptiveRate).

import { Router, Response } from 'express';
import { z } from 'zod';
import { AuthRequest, authMiddleware, requireSuperAdmin } from '../middleware/auth.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import {
  securityOverview,
  listVerdicts,
  listAnomalies,
  resolveAnomaly,
  manualVerdict,
  clearVerdict,
  blocklistCidrText,
  detectAndEscalate,
  flushBuffers,
  refreshVerdicts,
} from '../services/ipTelemetry.js';
import { anomalyConfig } from '../services/ipAnomaly.js';
import { escalationConfig, adaptiveConfig, LEVEL_CEILING } from '../services/adaptiveRate.js';

const router = Router();
router.use(authMiddleware, requireSuperAdmin);

async function audit(req: AuthRequest, action: string, resourceId: string, newValue: any): Promise<void> {
  const organizationId = req.user!.organizationId;
  if (organizationId) {
    await createAuditEvent({ organizationId, actorId: req.user!.employeeId || req.user!.id, action, resourceType: 'IP_VERDICT', resourceId, newValue });
  } else {
    // Organization-less platform operator: still leave a trace in the log.
    console.log(`[security] ${action} ${resourceId} by ${req.user!.role} ${req.user!.id}`);
  }
}

// GET /api/security/overview?hours=6 - traffic + verdict + alert roll-up.
router.get('/overview', async (req: AuthRequest, res: Response) => {
  try {
    const hours = Math.min(72, Math.max(1, Number(req.query.hours || 6)));
    res.json({ success: true, data: await securityOverview(hours) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/security/config - the live thresholds, so the UI can show the policy.
router.get('/config', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({
      success: true,
      data: {
        anomaly: anomalyConfig(),
        escalation: escalationConfig(),
        adaptive: adaptiveConfig(),
        levelCeiling: LEVEL_CEILING,
        // Bands as data, not as the helper function: a function would silently
        // disappear from the JSON body and leave the UI with an undefined policy.
        severityBands: { CRITICAL: 90, HIGH: 60, MEDIUM: 30, LOW: 0 },
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/security/verdicts?level=&limit= - standing IP verdicts.
router.get('/verdicts', async (req: AuthRequest, res: Response) => {
  try {
    const level = req.query.level ? String(req.query.level) : undefined;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    res.json({ success: true, data: await listVerdicts({ level, limit }) });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/security/anomalies?status=&limit= - detector output queue.
router.get('/anomalies', async (req: AuthRequest, res: Response) => {
  try {
    const status = req.query.status ? String(req.query.status) : 'OPEN';
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    res.json({ success: true, data: await listAnomalies({ status, limit }) });
  } catch (error) {
    handleError(error, res);
  }
});

const banSchema = z.object({
  level: z.enum(['LOW', 'SUSPECT', 'THROTTLE', 'BLOCKED']),
  note: z.string().max(500).optional(),
  untilMs: z.number().int().positive().max(1000 * 60 * 60 * 24 * 365).optional(),
});

// POST /api/security/verdicts/:ip/ban - manual verdict (outranks automation).
router.post('/verdicts/:ip/ban', validateRequest(banSchema), async (req: AuthRequest, res: Response) => {
  try {
    const ip = String(req.params.ip);
    await manualVerdict(ip, { level: req.body.level, note: req.body.note, untilMs: req.body.untilMs, actorId: req.user!.id });
    await audit(req, 'IP_MANUAL_VERDICT', ip, { level: req.body.level, note: req.body.note });
    res.json({ success: true, data: { ip, level: req.body.level } });
  } catch (error) {
    handleError(error, res);
  }
});

// DELETE /api/security/verdicts/:ip - lift a verdict.
router.delete('/verdicts/:ip', async (req: AuthRequest, res: Response) => {
  try {
    const ip = String(req.params.ip);
    await clearVerdict(ip, req.user!.id);
    await audit(req, 'IP_VERDICT_CLEARED', ip, { level: 'LOW' });
    res.json({ success: true, data: { ip, level: 'LOW' } });
  } catch (error) {
    handleError(error, res);
  }
});

// PUT /api/security/anomalies/:id/resolve
router.put('/anomalies/:id/resolve', async (req: AuthRequest, res: Response) => {
  try {
    await resolveAnomaly(String(req.params.id), req.user!.id);
    res.json({ success: true, data: { id: req.params.id, status: 'RESOLVED' } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/security/blocklist.txt - plain CIDR list for the edge (WAF IP set).
router.get('/blocklist.txt', async (req: AuthRequest, res: Response) => {
  try {
    const cap = Math.min(1000, Math.max(1, Number(req.query.cap || 1000)));
    const { text, count, truncated } = await blocklistCidrText(cap);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Blocklist-Count', String(count));
    if (truncated) res.setHeader('X-Blocklist-Truncated', 'true');
    res.send(text + (text ? '\n' : ''));
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/security/blocklist - same list as JSON (for the sync script / UI).
router.get('/blocklist', async (req: AuthRequest, res: Response) => {
  try {
    const cap = Math.min(1000, Math.max(1, Number(req.query.cap || 1000)));
    const { text, count, truncated } = await blocklistCidrText(cap);
    res.json({ success: true, data: { cidrs: text ? text.split('\n') : [], count, truncated, cap } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Manual operator triggers (also driven by the scheduler) ──────────────────

// POST /api/security/run-detect - flush, escalate, refresh cache on demand.
router.post('/run-detect', async (_req: AuthRequest, res: Response) => {
  try {
    const flushed = await flushBuffers();
    const detected = await detectAndEscalate();
    await refreshVerdicts();
    res.json({ success: true, data: { flushed, detected } });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
