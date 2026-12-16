import { describe, it, expect } from 'vitest';
import type { Router } from 'express';

// ─── Repo-wide business-logic authorization (BLA) surface guard ──────────────
// Every router mounted by `routeTable` in src/index.ts is walked statically (no
// database, no HTTP). The invariant that must never regress: a route is either
// authenticated (its middleware chain contains `authMiddleware`, or the router
// applies it via `router.use(authMiddleware)`), or its full mount path is on the
// explicit PUBLIC_ALLOWLIST below. Anything else is a route shipped open — an
// IDOR / broken-access-control defect — and fails CI. Adding a new public route
// therefore requires a deliberate, reviewed allowlist entry rather than slipping
// through unnoticed.

import authRoutes from '../src/routes/auth.js';
import inventoryRoutes from '../src/routes/inventory.js';
import productRoutes from '../src/routes/products.js';
import orderRoutes from '../src/routes/orders.js';
import reportRoutes from '../src/routes/reports.js';
import settingsRoutes from '../src/routes/settings.js';
import locationRoutes from '../src/routes/locations.js';
import registerRoutes from '../src/routes/registers.js';
import customerRoutes from '../src/routes/customers.js';
import auditRoutes from '../src/routes/audit.js';
import receiptRoutes from '../src/routes/receipts.js';
import webhookRoutes from '../src/routes/webhooks.js';
import loyaltyRoutes from '../src/routes/loyalty.js';
import restaurantRoutes from '../src/routes/restaurant.js';
import accountingRoutes from '../src/routes/accounting.js';
import employeeRoutes from '../src/routes/employees.js';
import supplierRoutes from '../src/routes/suppliers.js';
import purchasingRoutes from '../src/routes/purchasing.js';
import aiRoutes from '../src/routes/ai.js';
import developerRoutes from '../src/routes/developer.js';
import systemRoutes from '../src/routes/system.js';
import paymentRoutes from '../src/routes/payments.js';
import inventoryOpsRoutes from '../src/routes/inventory-ops.js';
import marketingRoutes from '../src/routes/marketing.js';
import copilotRoutes from '../src/routes/copilot.js';
import enterpriseRoutes from '../src/routes/enterprise.js';
import retailRoutes from '../src/routes/retail.js';
import permissionsRoutes from '../src/routes/permissions.js';
import devicesRoutes from '../src/routes/devices.js';
import commerceRoutes from '../src/routes/commerce.js';
import catalogRoutes from '../src/routes/catalog.js';
import syncRoutes from '../src/routes/sync.js';
import notificationRoutes from '../src/routes/notifications.js';
import complianceRoutes from '../src/routes/compliance.js';
import fraudRoutes from '../src/routes/fraud.js';
import paymentLinkRoutes from '../src/routes/paymentLinks.js';
import restaurantExtRoutes from '../src/routes/restaurantExt.js';
import publicOrderingRoutes from '../src/routes/publicOrdering.js';
import storefrontRoutes from '../src/routes/storefront.js';
import deliveryRoutes from '../src/routes/delivery.js';
import regionalRoutes from '../src/routes/regionalPayments.js';
import realtimeRoutes from '../src/routes/realtime.js';
import pushRoutes from '../src/routes/push.js';
import aiAnalyticsRoutes from '../src/routes/aiAnalytics.js';
import mediaRoutes from '../src/routes/media.js';
import fiscalRoutes from '../src/routes/fiscal.js';
import railsRoutes from '../src/routes/rails.js';
import agentOpsRoutes from '../src/routes/agentOps.js';
import verticalsRoutes from '../src/routes/verticals.js';
import financeRoutes from '../src/routes/finance.js';
import agentsRoutes from '../src/routes/agents.js';
import meshRoutes from '../src/routes/mesh.js';
import franchiseRoutes from '../src/routes/franchise.js';
import appsRoutes from '../src/routes/apps.js';
import benchmarkRoutes from '../src/routes/benchmark.js';
import fxRoutes from '../src/routes/fx.js';
import subscriptionRoutes from '../src/routes/subscriptions.js';
import billingRoutes from '../src/routes/billing.js';
import platformRoutes from '../src/routes/platform.js';
import ssoRoutes from '../src/routes/sso.js';
import recipeRoutes from '../src/routes/recipes.js';
import laborRoutes from '../src/routes/labor.js';
import tipRoutes from '../src/routes/tips.js';
import terminalRoutes from '../src/routes/terminal.js';
import channelRoutes from '../src/routes/channels.js';
import quoteRoutes from '../src/routes/quotes.js';
import serviceOrderRoutes from '../src/routes/serviceOrders.js';
import kitchenOpsRoutes from '../src/routes/kitchenOps.js';
import kioskRoutes from '../src/routes/kiosk.js';
import customReportRoutes from '../src/routes/customReports.js';
import promotionEngineRoutes from '../src/routes/promotionEngine.js';
import loyaltyTierRoutes from '../src/routes/loyaltyTiers.js';
import backorderRoutes from '../src/routes/backorders.js';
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
import ageVerificationRoutes from '../src/routes/ageVerifications.js';
import sloRoutes from '../src/routes/slo.js';
import securityRoutes from '../src/routes/security.js';

interface Layer {
  route?: { path: string; stack: Array<{ handle: { name?: string; roleGuard?: string[] } }> };
  handle?: { name?: string; roleGuard?: string[] };
  regexp?: { test?: (p: string) => boolean };
}

function handlerName(handle: { name?: string; roleGuard?: string[] }): string {
  if (handle?.roleGuard) return 'requireRole';
  return handle?.name || '(anonymous)';
}

// Mirror of src/index.ts `routeTable` (base prefixes only; the /api/v1 alias
// mounts the very same router instances, so walking once is sufficient).
const TABLE: Array<{ prefix: string; router: Router }> = [
  { prefix: '/auth', router: authRoutes },
  { prefix: '/inventory', router: inventoryRoutes },
  { prefix: '/products', router: productRoutes },
  { prefix: '/orders', router: backorderRoutes },
  { prefix: '/age-verifications', router: ageVerificationRoutes },
  { prefix: '/orders', router: orderRoutes },
  { prefix: '/reports', router: reportRoutes },
  { prefix: '/reports', router: customReportRoutes },
  { prefix: '/settings', router: settingsRoutes },
  { prefix: '/locations', router: locationRoutes },
  { prefix: '/registers', router: registerRoutes },
  { prefix: '/customers', router: customerRoutes },
  { prefix: '/audit', router: auditRoutes },
  { prefix: '/receipts', router: receiptRoutes },
  { prefix: '/webhooks', router: webhookRoutes },
  { prefix: '/loyalty', router: loyaltyRoutes },
  { prefix: '/loyalty', router: loyaltyTierRoutes },
  { prefix: '/restaurant', router: restaurantRoutes },
  { prefix: '/restaurant', router: restaurantExtRoutes },
  { prefix: '/accounting', router: accountingRoutes },
  { prefix: '/employees', router: employeeRoutes },
  { prefix: '/suppliers', router: supplierRoutes },
  { prefix: '/purchasing', router: purchasingRoutes },
  { prefix: '/ai', router: aiRoutes },
  { prefix: '/ai', router: aiAnalyticsRoutes },
  { prefix: '/developer', router: developerRoutes },
  { prefix: '/system', router: systemRoutes },
  { prefix: '/payments', router: paymentRoutes },
  { prefix: '/inventory-ops', router: inventoryOpsRoutes },
  { prefix: '/marketing', router: marketingRoutes },
  { prefix: '/marketing', router: promotionEngineRoutes },
  { prefix: '/copilot', router: copilotRoutes },
  { prefix: '/enterprise', router: enterpriseRoutes },
  { prefix: '/retail', router: retailRoutes },
  { prefix: '/permissions', router: permissionsRoutes },
  { prefix: '/devices', router: devicesRoutes },
  { prefix: '/commerce', router: commerceRoutes },
  { prefix: '/catalog', router: catalogRoutes },
  { prefix: '/sync', router: syncRoutes },
  { prefix: '/notifications', router: notificationRoutes },
  { prefix: '/compliance', router: complianceRoutes },
  { prefix: '/fraud', router: fraudRoutes },
  { prefix: '/slo', router: sloRoutes },
  { prefix: '/security', router: securityRoutes },
  { prefix: '/payment-links', router: paymentLinkRoutes },
  { prefix: '/public', router: publicOrderingRoutes },
  { prefix: '/storefront', router: storefrontRoutes },
  { prefix: '/delivery', router: deliveryRoutes },
  { prefix: '/realtime', router: realtimeRoutes },
  { prefix: '/push', router: pushRoutes },
  { prefix: '/media', router: mediaRoutes },
  { prefix: '/fiscal', router: fiscalRoutes },
  { prefix: '/regional', router: regionalRoutes },
  { prefix: '/rails', router: railsRoutes },
  { prefix: '/agent', router: agentOpsRoutes },
  { prefix: '/verticals', router: verticalsRoutes },
  { prefix: '/finance', router: financeRoutes },
  { prefix: '/agents', router: agentsRoutes },
  { prefix: '/mesh', router: meshRoutes },
  { prefix: '/franchise', router: franchiseRoutes },
  { prefix: '/apps', router: appsRoutes },
  { prefix: '/benchmark', router: benchmarkRoutes },
  { prefix: '/fx', router: fxRoutes },
  { prefix: '/subscriptions', router: subscriptionRoutes },
  { prefix: '/billing', router: billingRoutes },
  { prefix: '/platform', router: platformRoutes },
  { prefix: '/sso', router: ssoRoutes },
  { prefix: '/recipes', router: recipeRoutes },
  { prefix: '/labor', router: laborRoutes },
  { prefix: '/tips', router: tipRoutes },
  { prefix: '/terminal', router: terminalRoutes },
  { prefix: '/channels', router: channelRoutes },
  { prefix: '/quotes', router: quoteRoutes },
  { prefix: '/service', router: serviceOrderRoutes },
  { prefix: '/kiosk', router: kioskRoutes },
  { prefix: '/restaurant', router: kitchenOpsRoutes },
  { prefix: '/processing', router: processingRoutes },
  { prefix: '/cards', router: cardRoutes },
  { prefix: '/fee-programs', router: feeProgramRoutes },
  { prefix: '/tenders', router: tenderRoutes },
  { prefix: '/disputes', router: disputeCaseRoutes },
  { prefix: '/pre-dispute', router: preDisputeRoutes },
  { prefix: '/payouts', router: payoutRoutes },
  { prefix: '/acquirers', router: acquirerRoutes },
  { prefix: '/onboarding', router: onboardingRoutes },
  { prefix: '/fleet', router: fleetRoutes },
  { prefix: '/partners', router: partnerRoutes },
];

// Middleware names that authenticate a request. `authMiddleware` is the session
// JWT guard; `deviceOrOperator` accepts a signed device token OR an operator
// session (used by device-heartbeat style machine routes). A route carrying any
// of these is authenticated even though it does not use the plain session guard.
const KNOWN_AUTH_GUARDS = new Set(['authMiddleware', 'deviceOrOperator']);

// Routes intentionally reachable WITHOUT the session `authMiddleware`. Every
// entry is a reviewed, deliberate surface with the mechanism that protects it
// recorded in `because`. Full mount path is `${prefix}${route.path}`. Anything
// unauthenticated that is NOT matched here fails the guard, so a route can never
// be shipped open by accident.
const PUBLIC_ALLOWLIST: Array<{ re: RegExp; because: string }> = [
  { re: /^\/auth\/(login|register|signup|forgot-password|reset-password|refresh|logout|verify-email|resend-verification|mfa|two-factor|otp|session|config|providers|sso)/, because: 'pre-authentication credential / MFA / recovery flows' },
  { re: /^\/public\//, because: 'guest QR ordering — public by design, org resolved from the QR token' },
  { re: /^\/storefront\/public(\/|$)/, because: 'public storefront shop resolved by :slug' },
  { re: /^\/payment-links\/public(\/|$)/, because: 'public hosted-checkout landing resolved by link id' },
  { re: /^\/receipts\/public\//, because: 'public digital e-receipt resolved by a signed share JWT; customer copy only (no merchant cost/verification)' },
  { re: /^\/agents\/(public|\.well-known|manifest|machine)(\/|$)/, because: 'buying-agent machine discovery surface (RFC 8615)' },
  { re: /^\/sso\/(discover|authorize|acs|metadata|callback|login|logout|saml|oidc)/, because: 'pre-auth OIDC/SAML discovery + assertion-consumer endpoints' },
  { re: /^\/developer\/oauth\/(authorize|token)$/, because: 'OAuth authorize is an informational consent stub issuing nothing; token requires client_id+client_secret (timing-safe) and 401s otherwise' },
  { re: /^\/realtime\/(stream|status)$/, because: 'auth enforced in-handler via resolveUser() -> 401 when no user/organization (SSE cannot set headers)' },
  { re: /^\/push\/config$/, because: 'returns only the VAPID public key, required pre-auth to subscribe' },
  { re: /^\/subscriptions\/webhook$/, because: 'machine PSP callback gated by SUBSCRIPTION_WEBHOOK_SECRET (constant-time), fail-closed 503 when unset' },
  { re: /^\/kiosk\/session\/[^/]+\/(bootstrap|heartbeat|order|cart)$/, because: 'guest kiosk capability-gated by the paired session token (sessionByToken); prices re-read server-side' },
];

function publicBecause(fullPath: string): string | null {
  const hit = PUBLIC_ALLOWLIST.find((e) => e.re.test(fullPath));
  return hit ? hit.because : null;
}

function walk(prefix: string, router: Router): Array<{ fullPath: string; handlers: string[]; authed: boolean }> {
  const stack = (router as unknown as { stack: Layer[] }).stack || [];
  // Router-level auth: `router.use(authMiddleware)` authenticates every route.
  const routerLevelAuth = stack.some(
    (l) => !l.route && KNOWN_AUTH_GUARDS.has(handlerName(l.handle as { name?: string; roleGuard?: string[] })),
  );
  const out: Array<{ fullPath: string; handlers: string[]; authed: boolean }> = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    const rp = Array.isArray(layer.route.path) ? layer.route.path.join(',') : layer.route.path;
    const handlers = layer.route.stack.map((s) => handlerName(s.handle));
    const fullPath = `${prefix}${rp === '/' ? '' : rp}` || prefix;
    out.push({ fullPath, handlers, authed: routerLevelAuth || handlers.some((h) => KNOWN_AUTH_GUARDS.has(h)) });
  }
  return out;
}

describe('repo-wide business-logic authorization surface', () => {
  const all: Array<{ fullPath: string; handlers: string[]; authed: boolean }> = [];
  for (const { prefix, router } of TABLE) all.push(...walk(prefix, router));

  it('registers routes across the whole API', () => {
    expect(all.length).toBeGreaterThan(200);
  });

  it('every route is authenticated or explicitly allowlisted as public', () => {
    const unguarded = all.filter((r) => !r.authed);
    const violations = unguarded.filter((r) => publicBecause(r.fullPath) === null);
    // Surface the complete unauthenticated landscape on failure for review.
    const detail = violations.map((v) => `${v.fullPath}  [${v.handlers.join(', ')}]`).join('\n');
    expect(violations, `Routes missing authMiddleware and not allowlisted:\n${detail}`).toEqual([]);
  });
});
