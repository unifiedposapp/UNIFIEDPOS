// ─── Real-time SSE stream ────────────────────────────────────────────────────
// GET /api/realtime/stream opens a Server-Sent Events channel scoped to the
// caller's organization. The browser's EventSource cannot set an Authorization
// header, so we accept the JWT from (in order) the ?token= query param, the
// httpOnly session cookie, or a Bearer header. Every §27 business event for the
// org is streamed to the client (see services/realtime.ts + eventBus bridge).

import { Router, Response, NextFunction } from 'express';
import { isCurrentSession, verifySessionToken } from '../services/sessionTokens.js';
import { SESSION_COOKIE } from '../services/session.js';
import { AuthRequest } from '../middleware/auth.js';
import { addClient, realtimeClientCount, realtimeChannelStats } from '../services/realtime.js';

const router = Router();

// Resolve a current session from the transports supported by EventSource.
async function resolveUser(req: AuthRequest) {
  const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
  const cookieToken = (req as any).cookies?.[SESSION_COOKIE] as string | undefined;
  const token = queryToken || bearer || cookieToken;
  const claims = token ? verifySessionToken(token) : null;
  return claims && await isCurrentSession(claims) ? claims : null;
}

// GET /api/realtime/stream?token=... — open the SSE channel
router.get('/stream', async (req: AuthRequest, res: Response, next: NextFunction) => {
  const user = await resolveUser(req).catch(next);
  if (user === undefined || res.destroyed) return;
  if (!user || !user.organizationId) {
    res.status(401).json({ success: false, error: 'Authentication required for the real-time stream' });
    return;
  }

  const { dispose } = addClient(user.organizationId, res, { userId: user.id });

  // Clean up when the browser closes the stream or the socket drops.
  res.on('close', dispose);
  res.on('error', dispose);
});

// GET /api/realtime/status — small introspection endpoint (subscriber counts)
router.get('/status', async (req: AuthRequest, res: Response, next: NextFunction) => {
  const user = await resolveUser(req).catch(next);
  if (user === undefined) return;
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
});

export default router;
