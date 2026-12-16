import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { getJwtSecret } from '../services/crypto.js';
import { prisma } from '../db/client.js';
import { hasCurrentAuthVersion, SESSION_COOKIE } from '../services/session.js';

// Completed sessions have an expiry and no purpose-specific scope. authVersion is
// carried so a token minted before a deactivation can be refused after it.
const claim = z.string().regex(/\S/);
const sessionClaims = z.object({
  id: claim,
  email: claim,
  role: claim,
  organizationId: claim.optional(),
  employeeId: claim.optional(),
  authVersion: z.number().int().nonnegative().optional(),
  exp: z.number(),
  scope: z.never().optional(),
});

export interface AuthRequest extends Request {
  user?: Omit<z.infer<typeof sessionClaims>, 'exp' | 'scope'>;
}

export type SessionClaims = z.infer<typeof sessionClaims>;

/**
 * Verifies the signature and the completed-session claim shape only. Safe for
 * pre-auth middlewares (idempotency scoping) that must reject purpose-scoped
 * tokens without paying for an account read. Never use this to authenticate.
 */
export function decodeSessionClaims(token: string): SessionClaims | null {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, getJwtSecret());
  } catch {
    return null;
  }
  try {
    return sessionClaims.parse(decoded);
  } catch {
    return null;
  }
}

/**
 * The single definition of "a live staff session". A token qualifies only when it
 * (a) verifies against the signing secret, (b) has the completed-session claim
 * shape with NO purpose scope — MFA challenges, device and portal tokens all set
 * `scope` and must never be replayable as a session, and (c) still maps to an
 * active account whose authVersion has not been bumped (or deleted outright) since
 * the token was signed. Steps (b) and (c) close the cross-tenant and
 * deactivated-account findings at the one choke point every route already uses.
 */
export async function verifySessionToken(token: string): Promise<NonNullable<AuthRequest['user']> | null> {
  const claims = decodeSessionClaims(token);
  if (!claims) return null;

  const account = await prisma.user.findUnique({
    where: { id: claims.id },
    select: { isActive: true, authVersion: true },
  });
  if (!hasCurrentAuthVersion(account, claims.authVersion)) return null;

  const { exp: _exp, scope: _scope, ...session } = claims;
  return session;
}

export async function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  // Dual-mode: accept an Authorization: Bearer header OR the httpOnly session
  // cookie. The header takes precedence when both are present.
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : undefined;
  const cookieToken = (req as any).cookies?.[SESSION_COOKIE] as string | undefined;
  const token = bearer || cookieToken;

  if (!token) {
    res.status(401).json({ success: false, error: 'No authentication token provided' });
    return;
  }

  try {
    const session = await verifySessionToken(token);
    if (!session) {
      res.status(401).json({ success: false, error: 'Invalid or expired token' });
      return;
    }
    req.user = session;

    // Tenant handlers rely on this claim for every role, including operators.
    if (!req.user.organizationId && !isOrgLessAllowed(req)) {
      res.status(403).json({
        success: false,
        code: 'ORG_CONTEXT_REQUIRED',
        error: 'An organization context is required for this endpoint.',
      });
      return;
    }

    next();
  } catch (error) {
    next(error);
  }
}

// Path prefixes a session without an organization is allowed to reach. Both the
// raw (/api) and versioned (/api/v1) mounts are covered, for the exact segment,
// a nested path, or a query string. /api/slo and /api/security are platform
// reliability + network-defense consoles (see routes/slo.ts, routes/security.ts)
// whose data is scoped to PLATFORM, not to any one tenant. The auth surface is
// listed per endpoint rather than by prefix because /api/auth/users is tenant
// staff administration: an organization-less operator must not reach it.
const ORG_LESS_ALLOWED_PREFIXES = [
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/mfa',
  '/api/platform',
  '/api/slo',
  '/api/security',
  '/api/v1/auth/me',
  '/api/v1/auth/logout',
  '/api/v1/auth/mfa',
  '/api/v1/platform',
  '/api/v1/slo',
  '/api/v1/security',
];
function isOrgLessAllowed(req: AuthRequest): boolean {
  const url = req.originalUrl || req.url || '';
  return ORG_LESS_ALLOWED_PREFIXES.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));
}

export function requireRole(...roles: string[]) {
  const guard = (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    if (!roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: 'Insufficient permissions' });
      return;
    }

    next();
  };
  // Marker so structural route tests can recognise a role guard in the compiled
  // Express stack even though bundler transforms drop the closure's function
  // name. Purely introspective; it changes no request behaviour.
  (guard as { roleGuard?: string[] }).roleGuard = roles;
  return guard;
}

/**
 * Gates the cross-tenant platform console. Unlike requireRole (which stays
 * within a caller's own organization), SUPER_ADMIN is a platform-operator
 * privilege that intentionally sees across every tenant, so it is a single
 * dedicated role rather than one that any organization can grant itself. The
 * role never comes from self-service register/create (both enum their roles to
 * the four tenant values); it exists only on a seeded/bootstrapped account.
 */
export function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }
  if (req.user.role !== 'SUPER_ADMIN') {
    res.status(403).json({ success: false, error: 'Platform administrator access required' });
    return;
  }
  next();
}
