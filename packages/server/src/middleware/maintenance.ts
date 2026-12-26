// ─── MAINTENANCE GATE (platform off switch) ──────────────────────────────────
// Returns 503 for tenant API traffic while the platform is in maintenance, so an
// operator can stop business writes during an incident without a redeploy and
// without killing the process. Mounted globally but scoped to /api by the caller.
//
// What stays reachable while the switch is on, and why:
//   • /api/health, /api/ready, /api/metrics — liveness for the load balancer and
//     for the local supervisor. Blocking these turns a maintenance window into a
//     restart loop, because the watchdog reads health as an outage.
//   • /api/platform, /api/slo, /api/security — the consoles an operator needs in
//     order to see what is wrong and to switch the platform back on.
//   • /api/auth/login, /me, /mfa, /logout — the operator must be able to sign in
//     to reach that console. Merchants signing in will get this far and then be
//     blocked on the first business call, which is the intended behaviour.
//   • /api/status — the one thing a blocked client is allowed to ask, so the SPA
//     can show the operator's message and retire it the moment traffic resumes.
// The SPA shell is never blocked, so users see the maintenance message rather
// than a blank page or a raw error.

import { NextFunction, Response } from 'express';
import { getMaintenance } from '../services/platformSettings.js';
import type { AuthRequest } from './auth.js';

const EXEMPT_PREFIXES = [
  '/api/health',
  '/api/ready',
  '/api/metrics',
  '/api/status',
  '/api/platform',
  '/api/slo',
  '/api/security',
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/mfa',
  '/api/auth/logout',
];

function isExempt(url: string): boolean {
  // Each prefix is allowed exactly, as a path segment, or with a query string, so
  // /api/platformer or /api/auth/login-attempt cannot slip through the prefix.
  return EXEMPT_PREFIXES.some((prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`));
}

/** Versioned alias support: /api/v1/… behaves exactly like /api/… */
export function normalizeApiPath(originalUrl: string): string {
  return originalUrl.startsWith('/api/v1') ? `/api${originalUrl.slice('/api/v1'.length)}` : originalUrl;
}

export async function maintenanceGate(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const state = await getMaintenance();
    if (!state.enabled) {
      next();
      return;
    }
    const url = normalizeApiPath(req.originalUrl || req.url || '');
    if (!url.startsWith('/api') || isExempt(url)) {
      next();
      return;
    }
    // A real Retry-After lets well-behaved clients (and the SPA's own retry logic)
    // back off for the advertised window instead of hammering a 503.
    const retryAfter = retryAfterSeconds(state.until);
    // Two signals for two different readers. The header is for a proxy, a support
    // ticket or a curl; the property is for the metrics layer, which has to know
    // that this 503 was a decision rather than a fault - /legal/sla section 4 excludes
    // announced maintenance from the service levels, and an error budget that
    // burns during a window the operator chose would then propose credits the
    // published agreement says are not owed.
    (res as MaintenanceSignalledResponse).maintenanceRejection = true;
    res.status(503)
      .set('Retry-After', String(retryAfter))
      .set('X-Platform-Maintenance', 'active')
      .json({
        success: false,
        code: 'PLATFORM_MAINTENANCE',
        message: state.message || 'The platform is briefly down for maintenance. Please try again shortly.',
        until: state.until,
        retryAfter,
      });
  } catch (error) {
    // A broken state read must not black-hole traffic; getMaintenance already
    // fails open, this is the guard for an unexpected throw in this function.
    console.error('[maintenance] gate evaluation failed, allowing request:', error);
    next();
  }
}

function retryAfterSeconds(until: string | null): number {
  if (!until) return 300;
  const ms = new Date(until).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 300;
  return Math.min(3600, Math.max(30, Math.ceil(ms / 1000)));
}

/** Response carrying the gate's own mark, read by metricsMiddleware at finish. */
export interface MaintenanceSignalledResponse extends Response {
  maintenanceRejection?: boolean;
}
