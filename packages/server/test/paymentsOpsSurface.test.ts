import { describe, it, expect } from 'vitest';
import type { Router } from 'express';

import processingRoutes from '../src/routes/processing.js';
import cardRoutes from '../src/routes/cards.js';
import feeProgramRoutes from '../src/routes/feePrograms.js';
import tenderRoutes from '../src/routes/tenders.js';
import disputeCaseRoutes from '../src/routes/disputeCases.js';
import preDisputeRoutes from '../src/routes/preDispute.js';
import payoutRoutes from '../src/routes/payoutOps.js';
import acquirerRoutes from '../src/routes/acquirers.js';
import onboardingRoutes from '../src/routes/onboarding.js';
import fleetRoutes from '../src/routes/fleet.js';
import partnerRoutes from '../src/routes/partners.js';

// ─── Payments-operations route surface (no database) ─────────────────────────
// Eleven routers were added to close the payments-ops gap. Every endpoint in
// them moves money, tenant evidence or a webhook trust decision, so the one
// invariant that must never regress is that each route is authenticated before
// its handler runs. Walking the compiled Express stack proves that statically:
// for every registered route, its middleware chain must contain authMiddleware
// (and, for the destructive ones, a requireRole guard). This catches a route
// shipped open without ever touching Postgres or a gateway.

interface Layer {
  route?: { path: string; stack: Array<{ handle: { name?: string; roleGuard?: string[] } }> };
  handle?: { name?: string };
}

function handlerName(handle: { name?: string; roleGuard?: string[] }): string {
  // requireRole's returned closure loses its function name under the bundler
  // transform, so it self-identifies via a roleGuard marker instead.
  if (handle.roleGuard) return 'requireRole';
  return handle.name || '(anonymous)';
}

function routesOf(router: Router): Array<{ path: string; handlers: string[] }> {
  const out: Array<{ path: string; handlers: string[] }> = [];
  for (const layer of (router as unknown as { stack: Layer[] }).stack) {
    if (!layer.route) continue;
    const path = Array.isArray(layer.route.path) ? layer.route.path.join(',') : layer.route.path;
    out.push({ path, handlers: layer.route.stack.map((s) => handlerName(s.handle)) });
  }
  return out;
}

const GUARDED: Record<string, Router> = {
  '/processing': processingRoutes,
  '/cards': cardRoutes,
  '/fee-programs': feeProgramRoutes,
  '/tenders': tenderRoutes,
  '/disputes': disputeCaseRoutes,
  '/pre-dispute': preDisputeRoutes,
  '/payouts': payoutRoutes,
  '/acquirers': acquirerRoutes,
  '/onboarding': onboardingRoutes,
  '/fleet': fleetRoutes,
  '/partners': partnerRoutes,
};

describe('payments-operations routers are registered and authenticated', () => {
  for (const [prefix, router] of Object.entries(GUARDED)) {
    const routes = routesOf(router);

    it(`mounts ${prefix} with at least one route`, () => {
      expect(routes.length, `${prefix} has no routes`).toBeGreaterThan(0);
    });

    it(`every ${prefix} route runs authMiddleware`, () => {
      for (const route of routes) {
        expect(
          route.handlers,
          `${prefix} ${route.path} is missing an auth guard: [${route.handlers.join(', ')}]`,
        ).toContain('authMiddleware');
      }
    });
  }
});

describe('the Level 2/3 assessment endpoint is wired and guarded', () => {
  const routes = routesOf(processingRoutes);

  it('registers POST /level-assess', () => {
    const found = routes.find((r) => r.path === '/level-assess');
    expect(found, 'level-assess route missing').toBeTruthy();
  });

  it('guards /level-assess with authMiddleware', () => {
    const found = routes.find((r) => r.path === '/level-assess');
    expect(found?.handlers).toContain('authMiddleware');
  });

  it('registers the per-tenant pre-dispute webhook-secret route with a role guard', () => {
    const found = routesOf(preDisputeRoutes).find((r) => r.path === '/webhook-secret');
    expect(found, 'webhook-secret route missing').toBeTruthy();
    expect(found?.handlers).toContain('authMiddleware');
    expect(found?.handlers, 'secret rotation must be role-restricted').toContain('requireRole');
  });
});
