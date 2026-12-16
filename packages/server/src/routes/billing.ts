// ─── ACCOUNT BILLING (tenant self-serve plan checkout) ───────────────────────
// The store owner's "Subscribe" action for Unified POS's OWN SaaS tiers. Scoped
// to the caller's organization (authMiddleware + role gate). Distinct from the
// /platform console (SUPER_ADMIN, cross-tenant) and /subscriptions (a merchant
// billing ITS customers). Mounted at /api/billing and /api/v1/billing.

import { Router, Response } from 'express';
import { z } from 'zod';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError } from '../middleware/error.js';
import { createPlatformCheckout } from '../services/platformSubscription.js';

const router = Router();

const checkoutSchema = z.object({
  planCode: z.string().min(1),
  interval: z.enum(['MONTH', 'YEAR']).optional(),
  startTrial: z.boolean().optional(),
});

// POST /api/billing/checkout { planCode, interval?, startTrial? } → { url, mode }
// mode === 'session' means a live Stripe Checkout Session (STRIPE_SECRET_KEY set);
// 'payment_link' is the keyless hosted fallback. The client just navigates to url.
router.post(
  '/checkout',
  authMiddleware,
  requireRole('OWNER', 'ADMIN', 'MANAGER'),
  validateRequest(checkoutSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const organizationId = req.user!.organizationId;
      if (!organizationId) {
        return res.status(403).json({ success: false, code: 'ORG_CONTEXT_REQUIRED', error: 'An organization context is required to subscribe.' });
      }
      const body = req.body as z.infer<typeof checkoutSchema>;
      const result = await createPlatformCheckout(organizationId, body.planCode, {
        interval: body.interval,
        startTrial: body.startTrial,
        actorId: req.user!.employeeId ?? null,
      });
      res.json({ success: true, data: { url: result.url, mode: result.mode, sessionId: result.sessionId ?? null } });
    } catch (error) {
      handleError(error, res);
    }
  },
);

export default router;
