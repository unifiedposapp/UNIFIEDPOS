// ─── Real-time SSE stream ────────────────────────────────────────────────────
// GET /api/realtime/stream opens a Server-Sent Events channel scoped to the
// caller's organization. The browser's EventSource cannot set an Authorization
// header, so we accept the JWT from (in order) the ?token= query param, a
// Bearer header, or the httpOnly session cookie. Every §27 business event for the
// org is streamed to the client (see services/realtime.ts + eventBus bridge).

import { Router, Response } from 'express';
import { SESSION_COOKIE } from '../services/session.js';
import { AuthRequest, resolveActiveSession } from '../middleware/auth.js';
import { addClient, realtimeClientCount, realtimeChannelStats } from '../services/realtime.js';

const router = Router();

/** Resolve the active account from a query token, bearer header, or session cookie. */
async function resolveUser(req: AuthRequest): Promise<AuthRequest['user']> {
  const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
  const cookieToken = (req as any).cookies?.[SESSION_COOKIE] as string | undefined;
  const token = queryToken || bearer || cookieToken;
  return token ? resolveActiveSession(token) : undefined;
}

// GET /api/realtime/stream?token=... — open the SSE channel
router.get('/stream', async (req: AuthRequest, res: Response, next) => {
  try {
    const user = await resolveUser(req);
    if (!user || !user.organizationId) {
      res.status(401).json({ success: false, error: 'Authentication required for the real-time stream' });
      return;
    }
    if (res.destroyed) return;

    const { dispose } = addClient(user.organizationId, res, { userId: user.id });
    res.on('close', dispose);
    res.on('error', dispose);
  } catch (error) {
    next(error);
  }
});

// GET /api/realtime/status — small introspection endpoint (subscriber counts)
router.get('/status', async (req: AuthRequest, res: Response, next) => {
  try {
    const user = await resolveUser(req);
    if (!user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    res.json({
      success: true,
      data: {
        totalClients: realtimeClientCount(),
        channels: realtimeChannelStats(),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
