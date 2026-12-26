import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole, decodeSessionClaims } from '../middleware/auth.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { createAuditEvent } from '../services/audit.js';
import { getJwtSecret, generateBase32Secret, verifyTotp, otpauthUrl } from '../services/crypto.js';
import { isValidCurrency, normalizeCurrency } from '../data/currencies.js';
import { suggestedTaxRateFor } from '../data/taxProfiles.js';
import { setSessionCookies, clearSessionCookies, issueCsrfToken, hasCurrentAuthVersion, signSessionToken, SESSION_COOKIE } from '../services/session.js';
import { sendPasswordResetEmail, canExposeResetToken } from '../services/email.js';
import { authRateLimiter, loginRateLimiter } from '../middleware/rateLimiter.js';
import { recordLoginFailure, recordLoginSuccess } from '../services/ipTelemetry.js';
import { usesPublishedOperatorPassword } from '../services/platformBootstrap.js';

const router = Router();

const loginSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
});

const createUserSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  name: z.string().min(1, 'Name is required'),
  role: z.enum(['OWNER', 'ADMIN', 'MANAGER', 'CASHIER']),
});

const registerSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters')
    .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Password must include upper-case, lower-case and a number'),
  organizationName: z.string().min(1, 'Business name is required'),
  country: z.string().min(1, 'Country is required'),
  countryCode: z.string().length(2, 'Invalid country code'),
  currency: z.string().min(3).max(3).optional()
    .refine((c) => !c || isValidCurrency(c), 'Currency must be a valid ISO 4217 code (e.g. USD, EUR, NGN)'),
  industry: z.string().optional(),
  phone: z.string().optional(),
});

const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email address'),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  password: z.string().min(8, 'Password must be at least 8 characters')
    .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Password must include upper-case, lower-case and a number'),
});

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

// Issues the session cookies AND returns the token in the body (dual-mode).
// Shared by /login and /mfa/verify so both set cookies identically.
function respondWithSession(
  res: Response,
  user: { id: string; email: string; name: string; role: string; isActive: boolean },
  employee: { id: string; employeeNumber?: string | null } | null,
  token: string
) {
  setSessionCookies(res, token, issueCsrfToken());
  res.json({ success: true, data: { user, employee, token } });
}

// POST /api/auth/register — public self-service account creation (any country)
router.post('/register', loginRateLimiter, validateRequest(registerSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { name, email, password, organizationName, country, countryCode, currency, industry, phone } = req.body;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      res.status(409).json({ success: false, error: 'An account with this email already exists' });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await prisma.$transaction(async (tx) => {
      const organization = await tx.organization.create({
        data: {
          name: organizationName,
          industry: industry || 'RETAIL',
          currency: normalizeCurrency(currency) || 'USD',
          country,
          countryCode: countryCode.toUpperCase(),
          // Pre-fill the local standard consumption-tax rate so a brand-new
          // tenant's first receipt is taxed sensibly out of the box. Unknown or
          // tax-free markets yield 0 (never a wrong non-zero guess).
          taxRate: suggestedTaxRateFor(countryCode),
          phone,
          email,
        },
      });

      const user = await tx.user.create({
        data: { email, password: hashedPassword, name, role: 'OWNER', isActive: true },
        select: { id: true, email: true, name: true, role: true, isActive: true, authVersion: true },
      });

      const location = await tx.location.create({
        data: { organizationId: organization.id, name: 'Main Location', address: country, isActive: true },
      });

      const employee = await tx.employee.create({
        data: {
          organizationId: organization.id,
          userId: user.id,
          employeeNumber: 'EMP-001',
          department: 'Management',
          position: 'OWNER',
          isActive: true,
        },
      });

      await tx.employeeLocation.create({ data: { employeeId: employee.id, locationId: location.id } });

      return { user, organization, employee };
    });

    const token = signSessionToken(result.user, result.organization.id, result.employee.id);
    const { authVersion: _authVersion, ...publicUser } = result.user;

    // Set httpOnly session + CSRF cookies (dual-mode with the returned token).
    setSessionCookies(res, token, issueCsrfToken());

    res.status(201).json({
      success: true,
      data: {
        user: publicUser,
        employee: { id: result.employee.id, employeeNumber: result.employee.employeeNumber },
        organization: result.organization,
        token,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/forgot-password — issue a single-use reset token (15 min) and
// email a reset link. The response is UNIFORM so it never reveals whether an
// account exists. SECURITY: in production the raw token is NEVER returned to the
// caller — it is only ever emailed. In local dev with no mail provider the token
// is surfaced inline so the flow is testable, gated by canExposeResetToken().
router.post('/forgot-password', authRateLimiter, validateRequest(forgotPasswordSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });

    // Always respond the same to avoid leaking which emails are registered.
    const uniformMessage = 'If that account exists, a password reset link has been sent. Check your inbox.';
    if (!user || !user.isActive) {
      res.json({ success: true, message: uniformMessage });
      return;
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    await prisma.user.update({
      where: { id: user.id },
      data: { resetToken: hashToken(rawToken), resetTokenExpires: new Date(Date.now() + 15 * 60 * 1000) },
    });

    // Email the reset link. sendPasswordResetEmail never throws and returns only
    // delivery metadata — never the token — so it cannot leak secret material.
    const delivery = await sendPasswordResetEmail(user.email, rawToken, { expiresMinutes: 15 });

    // Fail-closed exposure: ONLY a non-production request whose email did not
    // actually deliver may see the raw token (local dev convenience).
    if (canExposeResetToken(process.env.NODE_ENV, delivery.delivered)) {
      res.json({
        success: true,
        message:
          'Dev mode: no email provider configured, so the reset token is returned inline. Set RESEND_API_KEY / SENDGRID_API_KEY / SMTP_HOST (or NODE_ENV=production) to email it instead.',
        data: { resetToken: rawToken, expiresInMinutes: 15, delivery: 'dev-inline' },
      });
      return;
    }

    if (!delivery.delivered) {
      // Provider configured (or production) but delivery failed: do NOT leak the
      // token. Log server-side for ops; the client still sees the uniform message.
      console.error(`[auth] password-reset email not delivered to ${user.email}: ${delivery.reason || 'unknown'}`);
    }

    res.json({ success: true, message: uniformMessage });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/reset-password — consume a valid reset token and set a new password
router.post('/reset-password', authRateLimiter, validateRequest(resetPasswordSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { token, password } = req.body;
    const user = await prisma.user.findFirst({ where: { resetToken: hashToken(token) } });

    if (!user || !user.resetTokenExpires || user.resetTokenExpires < new Date()) {
      res.status(400).json({ success: false, error: 'Invalid or expired reset token' });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    // Taking over an account is not the same as owning it: every session issued
    // before this password was known must stop working the moment it changes.
    // Bumping authVersion is what makes the reset revoke, because
    // verifySessionToken refuses any token carrying an older version.
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword, resetToken: null, resetTokenExpires: null, authVersion: { increment: 1 } },
    });
    await auditTrail({
      userId: user.id,
      action: 'PASSWORD_RESET',
      newValue: { email: user.email },
      actorEmail: user.email,
      metadata: { via: 'self-serve token', sessionsRevoked: true },
    });

    res.json({ success: true, message: 'Password has been reset. You can now sign in.' });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/login
router.post('/login', loginRateLimiter, validateRequest(loginSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { email, password } = req.body;

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive) {
      recordLoginFailure(req, { account: email });
      res.status(401).json({ success: false, error: 'Invalid credentials' });
      return;
    }

    // §37 account lockout — refuse sign-in while a temporary lock is active.
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      recordLoginFailure(req, { account: email, userId: user.id });
      res.status(423).json({ success: false, error: 'Account temporarily locked after too many failed attempts. Try again later.' });
      return;
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      const attempts = user.failedLoginAttempts + 1;
      const lock = attempts >= 5;
      await prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: attempts, lockedUntil: lock ? new Date(Date.now() + 15 * 60 * 1000) : user.lockedUntil },
      });
      recordLoginFailure(req, { account: email, userId: user.id });
      await auditTrail({
        userId: user.id,
        action: 'USER_LOGIN_FAILED',
        newValue: { email, attempts: user.failedLoginAttempts + 1 },
        actorEmail: email,
        metadata: { ip: req.ip, locked: attempts >= 5 },
      });
      res.status(401).json({ success: false, error: lock ? 'Too many failed attempts. Account locked for 15 minutes.' : 'Invalid credentials' });
      return;
    }

    // The repository (and every deployment archive built from it) publishes the
    // development fallback operator password, so a SUPER_ADMIN still on that
    // credential holds no secret at all. The password check above succeeded,
    // which means only a real credential holder reaches this refusal.
    if (user.role === 'SUPER_ADMIN' && process.env.NODE_ENV === 'production' && (await usesPublishedOperatorPassword(user.password))) {
      console.error(`[security] refused SUPER_ADMIN sign-in for ${user.email}: the account still uses the password published in the repository`);
      res.status(403).json({
        success: false,
        code: 'OPERATOR_DEFAULT_PASSWORD',
        error: 'This operator account must rotate its password before it can sign in. Set PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD on the server, then restart.',
      });
      return;
    }

    // Successful password check — clear the lockout counter.
    if (user.failedLoginAttempts !== 0 || user.lockedUntil) {
      await prisma.user.update({ where: { id: user.id }, data: { failedLoginAttempts: 0, lockedUntil: null } });
    }

    // §37 MFA — when enabled, require a second factor before issuing a session.
    if (user.mfaEnabled) {
      const mfaToken = jwt.sign({ id: user.id, scope: 'mfa', authVersion: user.authVersion }, getJwtSecret(), { expiresIn: '5m' } as any);
      res.json({ success: true, data: { mfaRequired: true, mfaToken } });
      return;
    }

    // Get employee record if exists
    const employee = await prisma.employee.findUnique({ where: { userId: user.id } });

    recordLoginSuccess(req, { account: email, userId: user.id, organizationId: employee?.organizationId });
    const token = signSessionToken(user, employee?.organizationId, employee?.id);
    await noteSignIn(req, user, employee);

    respondWithSession(
      res,
      { id: user.id, email: user.email, name: user.name, role: user.role, isActive: user.isActive },
      employee ? { id: employee.id, employeeNumber: employee.employeeNumber } : null,
      token
    );
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/auth/me
router.get('/me', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      include: { employee: { include: { organization: true } } },
    });

    if (!user) {
      res.status(404).json({ success: false, error: 'User not found' });
      return;
    }

    // Never serialize a credential: the reset hash would let a holder take over the
    // account, the TOTP secret defeats MFA, and the register PIN authorizes till
    // actions without a password. Nothing in the SPA reads them from here (the
    // register surface reports `pinConfigured` only).
    const { password, mfaSecret, resetToken, resetTokenExpires, employee, ...publicUser } = user;
    const safeEmployee = employee
      ? (({ registerPin, ...rest }) => rest)(employee)
      : employee;

    res.json({
      success: true,
      data: {
        ...publicUser,
        employee: safeEmployee,
        organization: employee?.organization,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/auth/users — this tenant's users only. Scoped through the Employee
// join so a store admin can never enumerate accounts belonging to another
// organization. Cross-tenant listing lives behind the SUPER_ADMIN console.
router.get('/users', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId;
    const users = await prisma.user.findMany({
      where: { employee: { organizationId } },
      select: { id: true, email: true, name: true, role: true, isActive: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: users });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/users
router.post('/users', authMiddleware, requireRole('OWNER', 'ADMIN'), validateRequest(createUserSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { email, password, name, role } = req.body;
    const orgId = req.user!.organizationId;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      res.status(409).json({ success: false, error: 'Email already in use' });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: { email, password: hashedPassword, name, role },
        select: { id: true, email: true, name: true, role: true, isActive: true },
      });

      if (orgId) {
        await tx.employee.create({
          data: { organizationId: orgId, userId: newUser.id, position: role },
        });
      }

      return newUser;
    });

    if (orgId) {
      await createAuditEvent({ organizationId: orgId, actorId: req.user!.employeeId, action: 'EMPLOYEE_CREATED', resourceType: 'EMPLOYEE', newValue: { userId: user.id, role } });
    }

    res.status(201).json({ success: true, data: user });
  } catch (error) {
    handleError(error, res);
  }
});

// ── MFA / TOTP (§37 Security Architecture) ──────────────────────────────────
const mfaCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') });
const mfaVerifySchema = z.object({
  mfaToken: z.string().min(1),
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
});

// GET /api/auth/mfa/status — whether MFA is enabled for the current user.
router.get('/mfa/status', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { mfaEnabled: true } });
    res.json({ success: true, data: { mfaEnabled: !!user?.mfaEnabled } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/mfa/setup — provision a TOTP secret (not yet enabled).
router.post('/mfa/setup', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const secret = generateBase32Secret();
    const { count } = await prisma.user.updateMany({
      where: { id: req.user!.id, mfaEnabled: false },
      data: { mfaSecret: secret },
    });
    if (count === 0) {
      res.status(409).json({ success: false, error: 'Disable MFA with your current code before setting it up again' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { secret, otpauthUrl: otpauthUrl(secret, req.user!.email) } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/mfa/enable — confirm a code to activate MFA.
router.post('/mfa/enable', loginRateLimiter, authMiddleware, validateRequest(mfaCodeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.mfaSecret) {
      res.status(400).json({ success: false, error: 'Run MFA setup first' });
      return;
    }
    if (!verifyTotp(user.mfaSecret, req.body.code)) {
      res.status(400).json({ success: false, error: 'Invalid code' });
      return;
    }
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, mfaEnabled: false, mfaSecret: user.mfaSecret },
      data: { mfaEnabled: true },
    });
    if (count === 0 && !user.mfaEnabled) {
      res.status(409).json({ success: false, error: 'MFA setup changed; verify the current setup code' });
      return;
    }
    res.json({ success: true, data: { mfaEnabled: true } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/mfa/disable — turn MFA off (requires a valid code).
router.post('/mfa/disable', loginRateLimiter, authMiddleware, validateRequest(mfaCodeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user?.mfaEnabled || !user.mfaSecret) {
      res.status(400).json({ success: false, error: 'MFA is not enabled' });
      return;
    }
    if (!verifyTotp(user.mfaSecret, req.body.code)) {
      res.status(400).json({ success: false, error: 'Invalid code' });
      return;
    }
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, mfaEnabled: true, mfaSecret: user.mfaSecret },
      data: { mfaEnabled: false, mfaSecret: null },
    });
    if (count === 0) {
      res.status(409).json({ success: false, error: 'MFA enrollment changed; try again with the current code' });
      return;
    }
    res.json({ success: true, data: { mfaEnabled: false } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/mfa/verify — exchange an MFA challenge token for a session.
router.post('/mfa/verify', loginRateLimiter, validateRequest(mfaVerifySchema), async (req: AuthRequest, res: Response) => {
  try {
    let payload: string | jwt.JwtPayload;
    try {
      payload = jwt.verify(req.body.mfaToken, getJwtSecret());
    } catch {
      res.status(401).json({ success: false, error: 'Invalid or expired MFA challenge' });
      return;
    }
    if (
      typeof payload !== 'object' || payload === null || payload.scope !== 'mfa' ||
      typeof payload.id !== 'string' || !payload.id.trim() || !Number.isFinite(payload.exp)
    ) {
      res.status(401).json({ success: false, error: 'Invalid MFA challenge' });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: payload.id } });
    if (!user || !hasCurrentAuthVersion(user, payload.authVersion)) {
      res.status(401).json({ success: false, error: 'Invalid or expired MFA challenge' });
      return;
    }
    if (!user.mfaEnabled || !user.mfaSecret) {
      res.status(401).json({ success: false, error: 'MFA not configured' });
      return;
    }
    if (!verifyTotp(user.mfaSecret, req.body.code)) {
      res.status(401).json({ success: false, error: 'Invalid code' });
      return;
    }
    const employee = await prisma.employee.findUnique({ where: { userId: user.id } });
    const token = signSessionToken(user, employee?.organizationId, employee?.id);
    await noteSignIn(req, user, employee);
    respondWithSession(
      res,
      { id: user.id, email: user.email, name: user.name, role: user.role, isActive: user.isActive },
      employee ? { id: employee.id, employeeNumber: employee.employeeNumber } : null,
      token
    );
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/auth/logout — end the session for real. Clearing the cookies only
// hides the token from this browser; a bearer token handed out at login (and any
// session on another device) would otherwise keep verifying until its expiry.
// Bumping authVersion revokes all of them through the one choke point every
// protected route already passes through.
router.post('/logout', async (req: AuthRequest, res: Response) => {
  const claims = readSessionClaims(req);
  if (claims?.id) {
    let revoked = false;
    try {
      await prisma.user.update({ where: { id: claims.id }, data: { authVersion: { increment: 1 } } });
      revoked = true;
    } catch (error) {
      // Revocation is best-effort: a database fault must never trap someone in a
      // signed-in UI. The cookies still clear, and the account's own next write
      // or a deactivation will still bump the version.
      console.error('[auth] logout revocation failed:', error);
    }
    await auditTrail({
      userId: claims.id,
      action: 'USER_LOGOUT',
      organizationId: claims.organizationId ?? null,
      actorId: claims.employeeId ?? null,
      newValue: { email: claims.email ?? null },
      actorEmail: claims.email ?? null,
      metadata: { sessionsRevoked: revoked },
    });
  }
  clearSessionCookies(res);
  res.json({ success: true, data: { loggedOut: true } });
});

/**
 * Which session is being ended, from the same dual-mode token the auth
 * middleware accepts. decodeSessionClaims only parses the completed-session
 * claim shape, so an expired token, a forged one and a purpose-scoped one (MFA
 * challenge, device, portal) all resolve to null and cost no revocation.
 */
function readSessionClaims(req: AuthRequest) {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : undefined;
  const token = bearer || (req as any).cookies?.[SESSION_COOKIE];
  if (!token) return null;
  return decodeSessionClaims(token);
}

/**
 * Records that a session was actually issued: the stamp the platform console
 * reports as "last login", plus an audit row inside the tenant being entered.
 * The stamp is contained on purpose — a database fault here must never turn a
 * correct password into a failed sign-in.
 */
async function noteSignIn(
  req: AuthRequest,
  user: { id: string; email: string; role: string },
  employee: { id: string; organizationId: string } | null,
): Promise<void> {
  const ip = req.ip ? String(req.ip) : null;
  try {
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), lastLoginIp: ip } });
  } catch (error) {
    console.error('[auth] last-login stamp failed:', error);
  }
  await auditTrail({
    userId: user.id,
    action: 'USER_LOGIN',
    organizationId: employee?.organizationId ?? null,
    actorId: employee?.id ?? null,
    newValue: { email: user.email, role: user.role },
    actorEmail: user.email,
    metadata: { ip },
  });
}

/**
 * Best-effort audit write for the sign-in surface. createAuditEvent here is the
 * strict variant (it propagates constraint violations), and no audit failure may
 * convert a working authentication into a 500, so every write is contained.
 *
 * An account with no employee record - the platform operator - is written with a null
 * tenant, which is what "this action belonged to the platform" means in this table. It
 * used to be skipped, which left the only account able to stop the whole platform with no
 * sign-in trail at all; a null row cannot leak into a tenant's own audit log, because
 * every tenant-facing audit query filters on its organizationId.
 */
async function auditTrail(input: {
  userId: string;
  action: string;
  newValue?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  organizationId?: string | null;
  actorId?: string | null;
  /** Named in the log as the account the action concerns, so "By" is not just "system". */
  actorEmail?: string | null;
}): Promise<void> {
  try {
    let organizationId = input.organizationId ?? null;
    let actorId = input.actorId ?? null;
    if (!organizationId || !actorId) {
      const employee = await prisma.employee.findUnique({
        where: { userId: input.userId },
        select: { id: true, organizationId: true },
      });
      organizationId = organizationId ?? employee?.organizationId ?? null;
      actorId = actorId ?? employee?.id ?? null;
    }
    await createAuditEvent({
      organizationId,
      ...(actorId ? { actorId } : {}),
      action: input.action,
      resourceType: 'USER',
      resourceId: input.userId,
      newValue: input.newValue,
      metadata: input.actorEmail ? { ...input.metadata, by: input.actorEmail } : input.metadata,
    });
  } catch (error) {
    console.error(`[auth] audit write failed for ${input.action}:`, error);
  }
}

export default router;
