// ─── PLATFORM ADMIN CONSOLE ──────────────────────────────────────────────────
// The SaaS-operator surface: monitor every tenant and user across all
// organizations, manage the platform plans tenants buy, record and refund tenant
// payments, drive the account lifecycle (suspend / restore / cancel / archive /
// purge), read the platform-wide error feed with the caller attached, inspect a
// single tenant read-only, and flip the global maintenance switch without a
// restart. Every route here is cross-tenant and therefore guarded by
// requireSuperAdmin — regular store users never reach it. Mounted at
// /api/platform and /api/v1/platform.

import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireSuperAdmin } from '../middleware/auth.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { normalizeCurrency } from '../data/currencies.js';
import { getMaintenance, setMaintenance, getMaintenanceLog } from '../services/platformSettings.js';
import { errorEventWriteStats, pruneErrorEvents } from '../services/errorEvents.js';
import {
  computeAccountStatus,
  normalizeMonthly,
  type AccountStatus,
} from '../services/platformBilling.js';

const router = Router();

// The whole console is platform-operator only.
router.use(authMiddleware, requireSuperAdmin);

// Lifecycle actions we surface in the History feed.
const LIFECYCLE_ACTIONS = [
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_RESTORED',
  'ACCOUNT_CANCELLED',
  'ACCOUNT_ARCHIVED',
  'ACCOUNT_REINSTATED',
  'ACCOUNT_PURGED',
  'ACCOUNT_PAYMENT_RECORDED',
  'ACCOUNT_PLAN_ASSIGNED',
  'USER_DEACTIVATED',
  'USER_REACTIVATED',
  'USER_CREATED',
  // Operator actions added with the console build-out. Without these the "log of
  // everything changed" feed would silently omit the newest capabilities.
  'USER_PASSWORD_RESET_BY_OPERATOR',
  'PLATFORM_PAYMENT_REFUNDED',
  'PLATFORM_TENANT_INSPECTED',
];

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

/** Decimal-safe row mapper for the numeric platform fields. */
const num = (v: unknown): number => (v == null ? 0 : Number(v));

/** Clamp a query integer into a safe range; absent or garbage falls back. */
const int = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

const USER_ROLES = ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'MANAGER', 'CASHIER'];

/** Operator actions are audited under the tenant they affected. A platform-level
 * action has no tenant, and audit_events requires an organizationId — so rather
 * than fabricate one, those land in the server log the way purges already do. */
async function auditOperatorAction(input: {
  organizationId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  actorEmail: string;
}): Promise<void> {
  if (!input.organizationId) {
    console.warn(`[platform] ${input.actorEmail} ${input.action} ${input.resourceType} ${input.resourceId ?? '-'}`);
    return;
  }
  await createAuditEvent({
    organizationId: input.organizationId,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? undefined,
    previousValue: input.previousValue,
    newValue: input.newValue,
    metadata: { by: input.actorEmail, plane: 'PLATFORM' },
  });
}

/** Same policy the public register/reset paths enforce, so an operator cannot
 * mint a weaker credential for a tenant than the tenant could pick for itself. */
const operatorPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Password must include upper-case, lower-case and a number');

/** Unambiguous alphabet (no I/O/0/1) with a guaranteed class mix, for the
 * "generate one for me" path. crypto.randomInt, not Math.random. */
function generateTempPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digit = '23456789';
  const all = upper + lower + digit;
  const chars = [upper, lower, digit].map((set) => set[crypto.randomInt(set.length)]);
  while (chars.length < 16) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** Resolve organization names in one extra query instead of a required Prisma
 * relation: a row whose tenant was purged must degrade to a null name, because a
 * required relation turns the orphan into "Inconsistent query result" and takes
 * the whole feed down with it. */
async function orgNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((v): v is string => Boolean(v)))];
  if (!unique.length) return new Map();
  const rows = await prisma.organization.findMany({
    where: { id: { in: unique } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ─── Overview ────────────────────────────────────────────────────────────────

// GET /api/platform/overview — headline platform metrics.
router.get('/overview', async (_req: AuthRequest, res: Response) => {
  try {
    const now = new Date();
    const [orgs, userCount, revenueAgg, planCount, errors24h, maintenance] = await Promise.all([
      prisma.organization.findMany({
        select: {
          status: true,
          isActive: true,
          trialEnd: true,
          currentPeriodEnd: true,
          platformPlan: { select: { priceMonthly: true, interval: true } },
        },
      }),
      prisma.user.count(),
      prisma.platformPayment.aggregate({ _sum: { amount: true, refundedAmount: true } }),
      prisma.platformPlan.count({ where: { active: true } }),
      prisma.errorEvent.count({ where: { createdAt: { gte: addDays(now, -1) } } }),
      getMaintenance(),
    ]);

    const byStatus: Record<AccountStatus, number> = {
      ACTIVE: 0, TRIALING: 0, PAST_DUE: 0, SUSPENDED: 0, CANCELLED: 0, ARCHIVED: 0,
    };
    let mrr = 0;
    for (const o of orgs) {
      const st = computeAccountStatus(o, now);
      byStatus[st] += 1;
      // MRR counts paying tenants only (active), not trials/archived/cancelled.
      if (st === 'ACTIVE' && o.platformPlan) {
        mrr += normalizeMonthly(Number(o.platformPlan.priceMonthly), o.platformPlan.interval);
      }
    }

    // Refunds are netted off here rather than booked as negative rows, so a
    // refunded payment can never be counted twice.
    const lifetimeRevenue = num(revenueAgg._sum.amount) - num(revenueAgg._sum.refundedAmount);

    res.json({
      success: true,
      data: {
        tenants: orgs.length,
        users: userCount,
        activePlans: planCount,
        byStatus,
        mrr: Number(mrr.toFixed(2)),
        lifetimeRevenue: Number(lifetimeRevenue.toFixed(2)),
        refundedLifetime: num(revenueAgg._sum.refundedAmount),
        errors24h,
        maintenance: { enabled: maintenance.enabled, until: maintenance.until },
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Organizations (tenant accounts) ─────────────────────────────────────────

// GET /api/platform/organizations?status=&q= — every tenant with derived state.
router.get('/organizations', async (req: AuthRequest, res: Response) => {
  try {
    const now = new Date();
    const q = String(req.query.q || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim().toUpperCase();

    const orgs = await prisma.organization.findMany({
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: {
        id: true,
        name: true,
        email: true,
        country: true,
        currency: true,
        industry: true,
        status: true,
        isActive: true,
        trialEnd: true,
        currentPeriodEnd: true,
        createdAt: true,
        platformPlan: { select: { id: true, name: true, priceMonthly: true, interval: true } },
        employees: {
          where: { user: { role: 'OWNER' } },
          take: 1,
          select: { user: { select: { name: true, email: true } } },
        },
        _count: { select: { employees: true } },
      },
    });

    let rows = orgs.map((o) => ({
      id: o.id,
      name: o.name,
      email: o.email,
      country: o.country,
      currency: o.currency,
      industry: o.industry,
      status: computeAccountStatus(o, now),
      storedStatus: o.status,
      isActive: o.isActive,
      trialEnd: o.trialEnd,
      currentPeriodEnd: o.currentPeriodEnd,
      createdAt: o.createdAt,
      users: o._count.employees,
      owner: o.employees[0]?.user ?? null,
      plan: o.platformPlan
        ? {
            id: o.platformPlan.id,
            name: o.platformPlan.name,
            priceMonthly: num(o.platformPlan.priceMonthly),
            interval: o.platformPlan.interval,
          }
        : null,
    }));

    if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);
    if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q) || (r.email || '').toLowerCase().includes(q));

    res.json({ success: true, data: rows });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/organizations/:id/plan — assign (or clear) a tenant's plan
// and start its trial / coverage window.
const assignPlanSchema = z.object({
  platformPlanId: z.string().nullable().optional(),
  startTrial: z.boolean().optional(),
});
router.post('/organizations/:id/plan', validateRequest(assignPlanSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = String(req.params.id);
    const org = await prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) {
      res.status(404).json({ success: false, error: 'Organization not found' });
      return;
    }
    const { platformPlanId, startTrial } = req.body;

    const plan = platformPlanId ? await prisma.platformPlan.findUnique({ where: { id: platformPlanId } }) : null;
    const now = new Date();
    const data: Record<string, unknown> = { platformPlanId: platformPlanId ?? null };
    if (plan && startTrial && plan.trialDays > 0) {
      data.trialEnd = addDays(now, plan.trialDays);
      data.currentPeriodEnd = null;
      data.status = 'TRIALING';
    } else if (plan) {
      const months = plan.interval === 'YEAR' ? 12 : 1;
      data.currentPeriodEnd = addDays(now, months * 30);
      data.trialEnd = null;
      data.status = 'ACTIVE';
    }
    data.isActive = true;

    const updated = await prisma.organization.update({ where: { id: organizationId }, data });
    await createAuditEvent({
      organizationId,
      action: 'ACCOUNT_PLAN_ASSIGNED',
      resourceType: 'ORGANIZATION',
      resourceId: organizationId,
      newValue: { platformPlanId: platformPlanId ?? null, status: data.status },
      metadata: { by: req.user!.email },
    });
    res.json({ success: true, data: { ...updated, status: computeAccountStatus(updated) } });
  } catch (error) {
    handleError(error, res);
  }
});

// Lifecycle transitions. Each sets the operator-owned status + timestamp and
// writes an audit event under that tenant.
async function transition(
  req: AuthRequest,
  res: Response,
  patch: Record<string, unknown>,
  action: string,
): Promise<void> {
  const organizationId = String(req.params.id);
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) {
    res.status(404).json({ success: false, error: 'Organization not found' });
    return;
  }
  const updated = await prisma.organization.update({ where: { id: organizationId }, data: patch });
  await createAuditEvent({
    organizationId,
    action,
    resourceType: 'ORGANIZATION',
    resourceId: organizationId,
    previousValue: { status: org.status, isActive: org.isActive },
    newValue: { status: patch.status, isActive: patch.isActive },
    metadata: { by: req.user!.email },
  });
  res.json({ success: true, data: { ...updated, status: computeAccountStatus(updated) } });
}

// POST /api/platform/organizations/:id/suspend
router.post('/organizations/:id/suspend', (req, res) =>
  transition(req, res, { status: 'SUSPENDED', isActive: false, suspendedAt: new Date() }, 'ACCOUNT_SUSPENDED'));

// POST /api/platform/organizations/:id/restore — back to active, coverage intact.
router.post('/organizations/:id/restore', (req, res) =>
  transition(req, res, { status: 'ACTIVE', isActive: true, suspendedAt: null, canceledAt: null }, 'ACCOUNT_RESTORED'));

// POST /api/platform/organizations/:id/cancel — stops billing, keeps data.
router.post('/organizations/:id/cancel', (req, res) =>
  transition(req, res, { status: 'CANCELLED', isActive: false, canceledAt: new Date() }, 'ACCOUNT_CANCELLED'));

// POST /api/platform/organizations/:id/archive — recoverable soft-delete.
router.post('/organizations/:id/archive', (req, res) =>
  transition(req, res, { status: 'ARCHIVED', isActive: false, archivedAt: new Date() }, 'ACCOUNT_ARCHIVED'));

// POST /api/platform/organizations/:id/reinstate — recover an archived/cancelled tenant.
router.post('/organizations/:id/reinstate', (req, res) =>
  transition(req, res, { status: 'ACTIVE', isActive: true, canceledAt: null, archivedAt: null }, 'ACCOUNT_REINSTATED'));

// POST /api/platform/organizations/:id/purge — PERMANENT, irreversible.
// Requires the exact organization name as `confirm`. Cascades away all of the
// tenant's business data (orders, payments, audit) and cannot be undone.
const purgeSchema = z.object({ confirm: z.string().min(1) });
router.post('/organizations/:id/purge', validateRequest(purgeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = String(req.params.id);
    const org = await prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) {
      res.status(404).json({ success: false, error: 'Organization not found' });
      return;
    }
    if (req.body.confirm !== org.name) {
      res.status(400).json({ success: false, error: 'Confirmation text does not match the organization name' });
      return;
    }
    // Purging deletes the tenant's audit rows too, so the deletion record is
    // emitted to the server log rather than the (about-to-vanish) database.
    console.warn(`[platform] ${req.user!.email} permanently purged organization ${org.id} (${org.name})`);
    await prisma.organization.delete({ where: { id: organizationId } });
    res.json({ success: true, data: { id: organizationId, purged: true } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/organizations/:id/payments — record a tenant payment.
// Extends the paid-through date and restores the tenant to ACTIVE.
const paymentSchema = z.object({
  // Bounded deliberately: the column is Decimal(14,2), and an unbounded number turns a
  // typo into a database overflow (a 500) instead of a 400 the operator can read.
  amount: z.number().min(0).max(1_000_000_000, 'Amount is implausibly large'),
  months: z.number().int().min(1).max(120).default(1),
  method: z.string().max(24).optional(),
  reference: z.string().max(120).optional(),
  currency: z.string().length(3).optional(),
});
router.post('/organizations/:id/payments', validateRequest(paymentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = String(req.params.id);
    const org = await prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) {
      res.status(404).json({ success: false, error: 'Organization not found' });
      return;
    }
    const { amount, months, method, reference, currency } = req.body;
    const now = new Date();
    // Extend from whichever is later: existing paid-through date or today.
    const base = org.currentPeriodEnd && org.currentPeriodEnd > now ? org.currentPeriodEnd : now;
    const periodCoveredUntil = addDays(base, months * 30);

    const payment = await prisma.platformPayment.create({
      data: {
        organizationId,
        amount,
        currency: normalizeCurrency(currency || 'USD') || 'USD',
        method: method || 'OTHER',
        reference: reference || null,
        periodCoveredUntil,
        recordedById: req.user!.id,
      },
    });
    const updated = await prisma.organization.update({
      where: { id: organizationId },
      data: { currentPeriodEnd: periodCoveredUntil, trialEnd: null, status: 'ACTIVE', isActive: true, suspendedAt: null },
    });
    await createAuditEvent({
      organizationId,
      action: 'ACCOUNT_PAYMENT_RECORDED',
      resourceType: 'ORGANIZATION',
      resourceId: organizationId,
      newValue: { amount, months, periodCoveredUntil },
      metadata: { by: req.user!.email },
    });
    res.status(201).json({ success: true, data: { payment, organization: updated } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Users (cross-tenant) ────────────────────────────────────────────────────

// GET /api/platform/users?q=&role=&status=&organizationId=&limit=&cursor=
// One search box that finds anyone on the platform. Filtering and counting happen
// in the database rather than in JS after a fixed 500-row fetch, so "search finds
// everyone" is true instead of "finds everyone in the first 500 signups".
router.get('/users', async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    const role = String(req.query.role || '').trim().toUpperCase();
    const status = String(req.query.status || '').trim().toLowerCase();
    const organizationId = String(req.query.organizationId || '').trim();
    const limit = int(req.query.limit, 1, 500, 200);
    const cursor = String(req.query.cursor || '').trim();

    const and: Prisma.UserWhereInput['AND'] = [];
    if (USER_ROLES.includes(role)) and.push({ role });
    if (status === 'active' || status === 'inactive') and.push({ isActive: status === 'active' });
    if (organizationId) and.push({ employee: { organizationId } });
    if (q) {
      const contains = { contains: q, mode: Prisma.QueryMode.insensitive };
      and.push({
        OR: [
          { email: contains },
          { name: contains },
          // Searching the tenant name too means "find anyone" covers "show me
          // everyone at Acme" as well as a person's own name or address.
          { employee: { organization: { name: contains } } },
        ],
      });
    }
    const where: Prisma.UserWhereInput = and.length ? { AND: and as Prisma.UserWhereInput[] } : {};

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        // createdAt alone is not unique, so a second key keeps cursor paging from
        // skipping or repeating rows when accounts share a signup timestamp.
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          isActive: true,
          mfaEnabled: true,
          createdAt: true,
          lastLoginAt: true,
          lastLoginIp: true,
          employee: {
            select: {
              organization: {
                select: {
                  id: true,
                  name: true,
                  status: true,
                  isActive: true,
                  trialEnd: true,
                  currentPeriodEnd: true,
                  platformPlan: { select: { name: true } },
                },
              },
            },
          },
        },
      }),
      prisma.user.count({ where }),
    ]);

    const page = users.slice(0, limit);
    const now = new Date();
    res.json({
      success: true,
      data: page.map((u) => {
        const org = u.employee?.organization;
        return {
          id: u.id,
          email: u.email,
          name: u.name,
          role: u.role,
          isActive: u.isActive,
          mfaEnabled: u.mfaEnabled,
          createdAt: u.createdAt,
          lastLoginAt: u.lastLoginAt,
          lastLoginIp: u.lastLoginIp,
          // Flattened deliberately: the console shows "what plan is this person on"
          // next to each account, and a derived status beats the stored flag.
          organization: org
            ? {
                id: org.id,
                name: org.name,
                status: computeAccountStatus(org, now),
                plan: org.platformPlan?.name ?? null,
              }
            : null,
        };
      }),
      meta: {
        total,
        limit,
        returned: page.length,
        nextCursor: users.length > limit && page.length ? page[page.length - 1].id : null,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/users — create a user into a chosen organization.
const platformUserSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  role: z.enum(['OWNER', 'ADMIN', 'MANAGER', 'CASHIER']),
  organizationId: z.string().min(1, 'Organization is required'),
});
router.post('/users', validateRequest(platformUserSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { name, email, password, role, organizationId } = req.body;
    const [existing, org] = await Promise.all([
      prisma.user.findUnique({ where: { email } }),
      prisma.organization.findUnique({ where: { id: organizationId } }),
    ]);
    if (existing) {
      res.status(409).json({ success: false, error: 'Email already in use' });
      return;
    }
    if (!org) {
      res.status(404).json({ success: false, error: 'Organization not found' });
      return;
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: { name, email, password: hashedPassword, role, isActive: true },
        select: { id: true, email: true, name: true, role: true, isActive: true, createdAt: true },
      });
      await tx.employee.create({ data: { organizationId, userId: created.id, position: role } });
      return created;
    });
    await createAuditEvent({
      organizationId,
      action: 'USER_CREATED',
      resourceType: 'USER',
      resourceId: user.id,
      newValue: { email, role },
      metadata: { by: req.user!.email },
    });
    res.status(201).json({ success: true, data: user });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/users/:id/deactivate | /reactivate — toggle a user account.
async function setUserActive(req: AuthRequest, res: Response, isActive: boolean, action: string): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        employee: { select: { organizationId: true } },
      },
    });
    if (!user) {
      res.status(404).json({ success: false, error: 'User not found' });
      return;
    }
    // Locking out a platform operator is a self-inflicted total outage: the console
    // behind this route is the only way back in, and there is no higher support tier
    // to recover it. Operator accounts are therefore not switchable here at all.
    if (user.role === 'SUPER_ADMIN') {
      res.status(403).json({
        success: false,
        code: 'OPERATOR_ACCOUNT_PROTECTED',
        error: 'Platform operator accounts cannot be deactivated from the console. Rotate the credential on the server instead.',
      });
      return;
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: isActive ? { isActive } : { isActive, authVersion: { increment: 1 } },
      select: { id: true, email: true, name: true, role: true, isActive: true },
    });
    if (user.employee?.organizationId) {
      await createAuditEvent({
        organizationId: user.employee.organizationId,
        action,
        resourceType: 'USER',
        resourceId: user.id,
        previousValue: { isActive: user.isActive },
        newValue: { isActive },
        metadata: { by: req.user!.email },
      });
    }
    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(error, res);
  }
}
router.post('/users/:id/deactivate', (req, res) => setUserActive(req, res, false, 'USER_DEACTIVATED'));
router.post('/users/:id/reactivate', (req, res) => setUserActive(req, res, true, 'USER_REACTIVATED'));

// POST /api/platform/users/:id/reset-password — operator-set credential for a
// tenant account whose user is locked out and cannot complete the email-verified
// self-service reset. The generated password is returned exactly once; the
// target's sessions are revoked and its lockout cleared in the same write.
//
// Deliberately refused for the caller's own account: this endpoint hands the
// credential back in the response body, which would let a left-unlocked console
// bypass the current-password check that /auth/change-password enforces.
const operatorResetSchema = z.object({
  password: operatorPassword.optional(),
  confirm: z.string().max(120).optional(),
});
router.post('/users/:id/reset-password', validateRequest(operatorResetSchema), async (req: AuthRequest, res: Response) => {
  try {
    const target = await prisma.user.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        employee: { select: { organizationId: true } },
      },
    });
    if (!target) {
      res.status(404).json({ success: false, error: 'User not found' });
      return;
    }
    if (target.id === req.user!.id) {
      res.status(403).json({
        success: false,
        code: 'SELF_RESET_NOT_ALLOWED',
        error: 'Reset your own password from the account settings page, where the current password is verified.',
      });
      return;
    }
    if (target.role === 'SUPER_ADMIN' && req.body.confirm !== target.email) {
      res.status(400).json({
        success: false,
        code: 'CONFIRMATION_REQUIRED',
        error: 'Resetting another operator account requires confirm set to that account email.',
      });
      return;
    }

    const generated = req.body.password ? null : generateTempPassword();
    const password = req.body.password || generated!;
    await prisma.user.update({
      where: { id: target.id },
      data: {
        password: await bcrypt.hash(password, 10),
        // Revokes every session the old credential minted (the same invariant
        // deactivation uses) and clears a lockout set during the lockout hunt.
        authVersion: { increment: 1 },
        failedLoginAttempts: 0,
        lockedUntil: null,
        isActive: true,
      },
    });
    await auditOperatorAction({
      organizationId: target.employee?.organizationId ?? null,
      action: 'USER_PASSWORD_RESET_BY_OPERATOR',
      resourceType: 'USER',
      resourceId: target.id,
      newValue: { email: target.email, generated: Boolean(generated) },
      actorEmail: req.user!.email,
    });
    console.warn(`[platform] ${req.user!.email} reset the password for ${target.email} (${target.role})`);
    res.json({
      success: true,
      data: {
        id: target.id,
        email: target.email,
        name: target.name,
        role: target.role,
        sessionsRevoked: true,
        temporaryPassword: generated,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Platform plans (SaaS tiers) ─────────────────────────────────────────────

// GET /api/platform/plans
router.get('/plans', async (_req: AuthRequest, res: Response) => {
  try {
    const plans = await prisma.platformPlan.findMany({ orderBy: { priceMonthly: 'asc' } });
    res.json({ success: true, data: plans.map((p) => ({ ...p, priceMonthly: num(p.priceMonthly) })) });
  } catch (error) {
    handleError(error, res);
  }
});

const planSchema = z.object({
  name: z.string().min(1).max(80),
  code: z.string().max(40).optional(),
  priceMonthly: z.number().min(0).max(1_000_000_000),
  interval: z.enum(['MONTH', 'YEAR']).optional(),
  trialDays: z.number().int().min(0).max(365).optional(),
  features: z.array(z.string()).optional(),
  active: z.boolean().optional(),
});

// POST /api/platform/plans
router.post('/plans', validateRequest(planSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { name, code, priceMonthly, interval, trialDays, features, active } = req.body;
    const slug = (code || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const plan = await prisma.platformPlan.create({
      data: {
        name,
        code: slug,
        priceMonthly,
        interval: interval || 'MONTH',
        trialDays: trialDays ?? 0,
        features: features ? JSON.stringify(features) : undefined,
        active: active ?? true,
      },
    });
    res.status(201).json({ success: true, data: { ...plan, priceMonthly: num(plan.priceMonthly) } });
  } catch (error) {
    handleError(error, res);
  }
});

// PATCH /api/platform/plans/:id
const planPatchSchema = planSchema.partial();
router.patch('/plans/:id', validateRequest(planPatchSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = { ...req.body } as Record<string, unknown>;
    if (Array.isArray(req.body.features)) data.features = JSON.stringify(req.body.features);
    const plan = await prisma.platformPlan.update({ where: { id: String(req.params.id) }, data });
    res.json({ success: true, data: { ...plan, priceMonthly: num(plan.priceMonthly) } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Payments ledger + revenue ───────────────────────────────────────────────

// GET /api/platform/payments?organizationId=&status=&limit= — cross-tenant ledger.
router.get('/payments', async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = String(req.query.organizationId || '').trim();
    const state = String(req.query.status || '').trim().toLowerCase();
    const limit = int(req.query.limit, 1, 500, 200);

    const where: Prisma.PlatformPaymentWhereInput = {};
    if (organizationId) where.organizationId = organizationId;
    if (state === 'refunded') where.refundedAmount = { gt: 0 };
    if (state === 'open') where.refundedAmount = { equals: 0 };

    const [rows, total] = await Promise.all([
      prisma.platformPayment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          organizationId: true,
          amount: true,
          currency: true,
          method: true,
          reference: true,
          periodCoveredUntil: true,
          recordedById: true,
          refundedAmount: true,
          refundedAt: true,
          refundReason: true,
          createdAt: true,
        },
      }),
      prisma.platformPayment.count({ where }),
    ]);

    const names = await orgNames(rows.map((r) => r.organizationId));
    res.json({
      success: true,
      data: rows.map((p) => {
        const gross = num(p.amount);
        const refunded = num(p.refundedAmount);
        return {
          ...p,
          amount: gross,
          refundedAmount: refunded,
          net: Number((gross - refunded).toFixed(2)),
          // Null name means the tenant was purged: the ledger row stays readable
          // instead of throwing (which is what previously killed this endpoint).
          organizationName: names.get(p.organizationId) ?? null,
        };
      }),
      meta: { total, limit, returned: rows.length },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/payments/:id/refund — give a tenant's platform fee back, in
// whole or in part. This is the operator's own money movement; it is not a merchant
// refunding its customer (that stays on the tenant routes behind register access).
//
// A refund does NOT shorten the tenant's paid-through date. Reversing coverage
// implicitly would surprise-lock a live store from a finance action; the operator
// who wants to cut access uses suspend/cancel deliberately, and the ledger records
// both separately.
const platformRefundSchema = z.object({
  amount: z.number().positive().max(1_000_000_000).optional(),
  reason: z.string().trim().min(3, 'A refund reason is required').max(300),
});
router.post('/payments/:id/refund', validateRequest(platformRefundSchema), async (req: AuthRequest, res: Response) => {
  try {
    const payment = await prisma.platformPayment.findUnique({
      where: { id: String(req.params.id) },
      select: { id: true, organizationId: true, amount: true, currency: true, refundedAmount: true },
    });
    if (!payment) {
      res.status(404).json({ success: false, error: 'Payment not found' });
      return;
    }
    const remaining = Number((num(payment.amount) - num(payment.refundedAmount)).toFixed(2));
    if (remaining <= 0) {
      res.status(400).json({ success: false, code: 'ALREADY_REFUNDED', error: 'This payment has already been refunded in full' });
      return;
    }
    const amount = req.body.amount == null ? remaining : Number(req.body.amount);
    if (amount > remaining) {
      res.status(400).json({
        success: false,
        code: 'REFUND_EXCEEDS_PAYMENT',
        error: `Refund cannot exceed the ${remaining} still refundable on this payment`,
        remaining,
      });
      return;
    }

    // increment rather than a computed absolute value, so two operators refunding at
    // the same moment cannot lose one another's amount.
    const updated = await prisma.platformPayment.update({
      where: { id: payment.id },
      data: {
        refundedAmount: { increment: amount },
        refundedAt: new Date(),
        refundedById: req.user!.id,
        refundReason: req.body.reason,
      },
      select: {
        id: true, amount: true, refundedAmount: true, currency: true,
        refundedAt: true, refundReason: true, organizationId: true,
      },
    });
    await auditOperatorAction({
      organizationId: payment.organizationId,
      action: 'PLATFORM_PAYMENT_REFUNDED',
      resourceType: 'PLATFORM_PAYMENT',
      resourceId: payment.id,
      previousValue: { refundedAmount: num(payment.refundedAmount) },
      newValue: { amount, refundedAmount: num(updated.refundedAmount), reason: req.body.reason },
      actorEmail: req.user!.email,
    });
    const gross = num(updated.amount);
    const refunded = num(updated.refundedAmount);
    res.json({
      success: true,
      data: {
        id: updated.id,
        amount: gross,
        refundedAmount: refunded,
        net: Number((gross - refunded).toFixed(2)),
        currency: updated.currency,
        organizationId: updated.organizationId,
        refundedAt: updated.refundedAt,
        refundReason: updated.refundReason,
        fullyRefunded: Number((gross - refunded).toFixed(2)) <= 0,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/platform/revenue?months=12 — monthly revenue series, net of refunds.
router.get('/revenue', async (req: AuthRequest, res: Response) => {
  try {
    const months = int(req.query.months, 1, 36, 12);
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);
    const payments = await prisma.platformPayment.findMany({
      where: { createdAt: { gte: start } },
      select: { amount: true, refundedAmount: true, createdAt: true },
    });
    const series: { month: string; total: number; gross: number; refunded: number }[] = [];
    for (let i = 0; i < months; i += 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - (months - 1) + i, 1);
      series.push({ month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, total: 0, gross: 0, refunded: 0 });
    }
    const index = new Map(series.map((s) => [s.month, s]));
    for (const p of payments) {
      const key = `${p.createdAt.getFullYear()}-${String(p.createdAt.getMonth() + 1).padStart(2, '0')}`;
      const bucket = index.get(key);
      if (bucket) {
        bucket.gross += num(p.amount);
        bucket.refunded += num(p.refundedAmount);
      }
    }
    // `total` stays the net figure so existing consumers keep showing money the
    // platform actually kept, while gross/refunded expose what was given back.
    for (const s of series) {
      s.gross = Number(s.gross.toFixed(2));
      s.refunded = Number(s.refunded.toFixed(2));
      s.total = Number((s.gross - s.refunded).toFixed(2));
    }
    res.json({
      success: true,
      data: {
        months,
        series,
        lifetimeRevenue: Number(series.reduce((a, s) => a + s.total, 0).toFixed(2)),
        gross: Number(series.reduce((a, s) => a + s.gross, 0).toFixed(2)),
        refunded: Number(series.reduce((a, s) => a + s.refunded, 0).toFixed(2)),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── History ─────────────────────────────────────────────────────────────────

// GET /api/platform/history?limit=&organizationId=&action=&scope=&days=
// Cross-org change feed. Defaults to the lifecycle actions; `scope=all` widens it
// to every recorded change on the platform, and `organizationId` narrows it to one
// tenant's complete log — which the tenant-scoped /api/audit surface can never give
// an operator because it filters by the caller's own organization.
router.get('/history', async (req: AuthRequest, res: Response) => {
  try {
    const limit = int(req.query.limit, 1, 300, 100);
    const organizationId = String(req.query.organizationId || '').trim();
    const action = String(req.query.action || '').trim().toUpperCase();
    const scope = String(req.query.scope || '').trim().toLowerCase();
    const days = int(req.query.days, 1, 3650, 0);

    const where: Prisma.AuditEventWhereInput = {};
    if (action) where.action = action;
    else if (scope !== 'all') where.action = { in: LIFECYCLE_ACTIONS };
    if (organizationId) where.organizationId = organizationId;
    if (days) where.createdAt = { gte: addDays(new Date(), -days) };

    const events = await prisma.auditEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        action: true,
        resourceType: true,
        resourceId: true,
        previousValue: true,
        newValue: true,
        metadata: true,
        createdAt: true,
        organizationId: true,
      },
    });

    const names = await orgNames(events.map((e) => e.organizationId));
    const rows = events.map((e) => ({
      ...e,
      organizationName: (e.organizationId ? names.get(e.organizationId) : null) ?? null,
      // Kept for the console's existing renderers. Resolved by hand rather than as a
      // required relation: one audit row whose tenant was purged used to throw
      // "Field organization is required to return data" and blank the whole feed. A null
      // tenant is honest here - the action was the platform's own, not a merchant's.
      organization: e.organizationId
        ? { id: e.organizationId, name: names.get(e.organizationId) ?? null }
        : null,
    }));

    // Platform-wide switches are not tenant audit rows, so the off-switch history is
    // merged in here rather than lost. It belongs in every view that is not narrowed to
    // one tenant or to some other action - including scope=all, where it used to be
    // dropped, which had the widest view of everything hiding the widest action.
    const flips =
      !organizationId && (!action || action === 'PLATFORM_MAINTENANCE_UPDATED')
        ? (await getMaintenanceLog())
            .filter((c) => !days || new Date(c.at) >= addDays(new Date(), -days))
            .map((c, i) => ({
              id: `maintenance:${c.at}:${i}`,
              action: 'PLATFORM_MAINTENANCE_UPDATED',
              resourceType: 'PLATFORM',
              resourceId: null as string | null,
              previousValue: null,
              newValue: { enabled: c.enabled, message: c.message, until: c.until },
              metadata: { by: c.by },
              createdAt: new Date(c.at),
              organizationId: null as string | null,
              organizationName: null as string | null,
              organization: null as { id: string; name: string | null } | null,
            }))
        : [];
    const merged = [...rows, ...flips]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);

    res.json({ success: true, data: merged, meta: { limit, scope: action ? 'action' : scope === 'all' ? 'all' : 'lifecycle' } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Errors ──────────────────────────────────────────────────────────────────

const ERROR_SELECT = {
  id: true,
  createdAt: true,
  method: true,
  path: true,
  statusCode: true,
  message: true,
  requestId: true,
  ip: true,
  userId: true,
  userEmail: true,
  userRole: true,
  organizationId: true,
  organizationName: true,
  ackedAt: true,
  ackedById: true,
} as const;

// GET /api/platform/errors?limit=&unacked=&statusCode=&organizationId=&userId=&path=
// Every server fault with the caller who hit it, newest first. The stack is left out
// of the list (it is capped at 4 KB per row) and served by /errors/:id instead.
router.get('/errors', async (req: AuthRequest, res: Response) => {
  try {
    const limit = int(req.query.limit, 1, 300, 100);
    const statusCode = String(req.query.statusCode || '').trim();
    const organizationId = String(req.query.organizationId || '').trim();
    const userId = String(req.query.userId || '').trim();
    const path = String(req.query.path || '').trim();

    const where: Prisma.ErrorEventWhereInput = {};
    if (['1', 'true'].includes(String(req.query.unacked || ''))) where.ackedAt = null;
    if (statusCode) where.statusCode = int(statusCode, 100, 600, 500);
    if (organizationId) where.organizationId = organizationId;
    if (userId) where.userId = userId;
    if (path) where.path = { contains: path };

    const [rows, unacked, total] = await Promise.all([
      prisma.errorEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit, select: ERROR_SELECT }),
      prisma.errorEvent.count({ where: { ackedAt: null } }),
      prisma.errorEvent.count({ where }),
    ]);
    const names = await orgNames(rows.map((r) => r.organizationId));

    let top: { path: string; statusCode: number; count: number }[] = [];
    try {
      const grouped = await prisma.errorEvent.groupBy({
        by: ['path', 'statusCode'],
        where: { createdAt: { gte: addDays(new Date(), -7) } },
        _count: { _all: true },
        orderBy: { _count: { path: 'desc' } },
        take: 10,
      });
      top = grouped.map((g) => ({ path: g.path, statusCode: g.statusCode, count: g._count._all }));
    } catch (error) {
      // Aggregation is a convenience on top of the list; never fail the feed for it.
      console.error('[platform] error grouping unavailable:', (error as Error)?.message);
    }

    res.json({
      success: true,
      // Names are resolved at read time: the row keeps the plain organizationId it
      // saw (often absent on a fault raised before auth), and a purged tenant
      // degrades to null instead of breaking the feed.
      data: rows.map((r) => ({
        ...r,
        organizationName: (r.organizationId ? names.get(r.organizationId) : null) ?? r.organizationName ?? null,
      })),
      meta: {
        limit,
        total,
        unacked,
        top,
        // Rows the throttle discarded: the feed must admit when it under-reports.
        droppedWrites: errorEventWriteStats().dropped,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/platform/errors/:id — one fault with its stack and user agent.
router.get('/errors/:id', async (req: AuthRequest, res: Response) => {
  try {
    const row = await prisma.errorEvent.findUnique({
      where: { id: String(req.params.id) },
      select: { ...ERROR_SELECT, stack: true, userAgent: true },
    });
    if (!row) {
      res.status(404).json({ success: false, error: 'Error event not found' });
      return;
    }
    res.json({ success: true, data: row });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/errors/:id/ack — mark a fault as seen.
router.post('/errors/:id/ack', async (req: AuthRequest, res: Response) => {
  try {
    const existing = await prisma.errorEvent.findUnique({
      where: { id: String(req.params.id) },
      select: { id: true, ackedAt: true },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Error event not found' });
      return;
    }
    const row = await prisma.errorEvent.update({
      where: { id: existing.id },
      data: { ackedAt: new Date(), ackedById: req.user!.id },
      select: { ...ERROR_SELECT },
    });
    res.json({ success: true, data: row });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/errors/prune — trim stored faults to a retention window. Rows
// are telemetry, not business records, so the table must not grow without bound.
const pruneSchema = z.object({ days: z.number().int().min(1).max(365).default(14) });
router.post('/errors/prune', validateRequest(pruneSchema), async (req: AuthRequest, res: Response) => {
  try {
    const removed = await pruneErrorEvents(req.body.days);
    console.warn(`[platform] ${req.user!.email} pruned ${removed} error events older than ${req.body.days} days`);
    res.json({ success: true, data: { removed, days: req.body.days } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Maintenance (global off switch) ─────────────────────────────────

// GET /api/platform/maintenance — current state plus the recent flips.
router.get('/maintenance', async (_req: AuthRequest, res: Response) => {
  try {
    const [state, log] = await Promise.all([getMaintenance(), getMaintenanceLog()]);
    res.json({ success: true, data: { ...state, log } });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/platform/maintenance — switch tenant traffic off (503) and back on,
// without a restart or a redeploy. Health/readiness and the platform, SLO and
// security consoles stay reachable on purpose, so the watchdog never reads a
// maintenance window as an outage and the operator is never locked out of the
// switch that turns traffic back on.
const maintenanceSchema = z.object({
  enabled: z.boolean(),
  message: z.string().trim().max(500).optional(),
  until: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).nullable().optional(),
  confirm: z.string().max(40).optional(),
});
router.post('/maintenance', validateRequest(maintenanceSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { enabled, message, until, confirm } = req.body;
    let untilIso: string | null = null;
    if (until) {
      const at = new Date(until).getTime();
      if (!Number.isFinite(at)) {
        res.status(400).json({ success: false, error: 'until must be an ISO-8601 date or timestamp' });
        return;
      }
      // A switch left on forever is an outage with extra steps: cap the advertised
      // window at 72h and let the state self-expire (see platformSettings).
      const horizon = Date.now() + 72 * 60 * 60 * 1000;
      untilIso = new Date(Math.min(at, horizon)).toISOString();
    }
    if (enabled) {
      if (confirm !== 'MAINTENANCE') {
        res.status(400).json({
          success: false,
          code: 'CONFIRMATION_REQUIRED',
          error: 'Stopping tenant traffic requires confirm set to "MAINTENANCE".',
        });
        return;
      }
      if (!message || message.length < 3) {
        res.status(400).json({
          success: false,
          code: 'MESSAGE_REQUIRED',
          error: 'A maintenance message is required — it is what every blocked user will read.',
        });
        return;
      }
    }
    const state = await setMaintenance({ enabled, message, until: untilIso }, req.user!.email);
    console.warn(`[platform] ${req.user!.email} turned maintenance ${enabled ? 'ON' : 'OFF'}${untilIso ? ` until ${untilIso}` : ''}`);
    res.json({ success: true, data: state });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── Tenant drill-down (read-only) ───────────────────────────────────

// GET /api/platform/organizations/:id/insight — what a tenant's users actually see:
// their store identity and policy, plan and coverage, live counts, newest orders and
// their COMPLETE change log. Read-only by construction — this route issues no write
// except the inspection record itself — and it is the answer to "the operator cannot
// see what a customer is looking at", which /api/audit could never satisfy because
// it scopes every query to the caller's own organization.
router.get('/organizations/:id/insight', async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = String(req.params.id);
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true, name: true, email: true, country: true, countryCode: true, currency: true,
        industry: true, status: true, isActive: true, trialEnd: true, currentPeriodEnd: true,
        taxRate: true, createdAt: true,
        platformPlan: { select: { id: true, name: true, priceMonthly: true, interval: true } },
      },
    });
    if (!org) {
      res.status(404).json({ success: false, error: 'Organization not found' });
      return;
    }

    const [settings, users, products, orders, customers, devices, employees, revenueAgg, recentOrders, recentUsers, recentChanges] = await Promise.all([
      // Bounded field list: logo/cover/media hold base64 blobs that would dwarf the
      // rest of the payload.
      prisma.storeSettings.findUnique({
        where: { organizationId },
        select: {
          storeName: true, address: true, phone: true, email: true, website: true, receiptFooter: true,
          timezone: true, currency: true, taxId: true, brandPrimaryColor: true,
          lowStockAlertEnabled: true, autoAvailabilitySync: true, registerIdleLockMinutes: true,
          ageVerificationEnabled: true, ageVerificationMinAge: true, dataRetentionDays: true, legalHold: true,
        },
      }),
      prisma.user.count({ where: { employee: { organizationId } } }),
      prisma.product.count({ where: { organizationId } }),
      prisma.order.count({ where: { organizationId } }),
      prisma.customer.count({ where: { organizationId } }),
      prisma.device.count({ where: { organizationId } }),
      prisma.employee.count({ where: { organizationId, isActive: true } }),
      prisma.platformPayment.aggregate({ where: { organizationId }, _sum: { amount: true, refundedAmount: true } }),
      prisma.order.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, orderNumber: true, status: true, channel: true, totalAmount: true, currency: true, createdAt: true },
      }),
      prisma.user.findMany({
        where: { employee: { organizationId } },
        orderBy: { lastLoginAt: { sort: 'desc', nulls: 'last' } },
        take: 10,
        select: { id: true, name: true, email: true, role: true, isActive: true, lastLoginAt: true, createdAt: true },
      }),
      prisma.auditEvent.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: {
          id: true, action: true, resourceType: true, resourceId: true, newValue: true, metadata: true, createdAt: true,
          // Employee has no name column; the person sits behind its user.
          actor: { select: { id: true, position: true, user: { select: { name: true } } } },
        },
      }),
    ]);

    await auditOperatorAction({
      organizationId,
      action: 'PLATFORM_TENANT_INSPECTED',
      resourceType: 'ORGANIZATION',
      resourceId: organizationId,
      newValue: { viewer: req.user!.email },
      actorEmail: req.user!.email,
    });

    const gross = num(revenueAgg._sum.amount);
    const refunded = num(revenueAgg._sum.refundedAmount);
    res.json({
      success: true,
      data: {
        organization: {
          ...org,
          accountStatus: computeAccountStatus(org),
          plan: org.platformPlan
            ? { ...org.platformPlan, priceMonthly: num(org.platformPlan.priceMonthly) }
            : null,
        },
        settings,
        counts: { users, products, orders, customers, devices, activeEmployees: employees },
        revenue: { gross, refunded, net: Number((gross - refunded).toFixed(2)) },
        recentOrders: recentOrders.map((o) => ({ ...o, totalAmount: num(o.totalAmount) })),
        recentUsers,
        recentChanges,
        readOnly: true,
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
