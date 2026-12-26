import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.js';
import inventoryRoutes from './routes/inventory.js';
import productRoutes from './routes/products.js';
import orderRoutes from './routes/orders.js';
import reportRoutes from './routes/reports.js';
import settingsRoutes from './routes/settings.js';
import locationRoutes from './routes/locations.js';
import registerRoutes from './routes/registers.js';
import customerRoutes from './routes/customers.js';
import auditRoutes from './routes/audit.js';
import receiptRoutes from './routes/receipts.js';
import webhookRoutes from './routes/webhooks.js';
import loyaltyRoutes from './routes/loyalty.js';
import restaurantRoutes from './routes/restaurant.js';
import accountingRoutes from './routes/accounting.js';
import employeeRoutes from './routes/employees.js';
import supplierRoutes from './routes/suppliers.js';
import purchasingRoutes from './routes/purchasing.js';
import aiRoutes from './routes/ai.js';
import developerRoutes from './routes/developer.js';
import systemRoutes from './routes/system.js';
import paymentRoutes from './routes/payments.js';
import inventoryOpsRoutes from './routes/inventory-ops.js';
import marketingRoutes from './routes/marketing.js';
import copilotRoutes from './routes/copilot.js';
import enterpriseRoutes from './routes/enterprise.js';
import retailRoutes from './routes/retail.js';
import permissionsRoutes from './routes/permissions.js';
import devicesRoutes from './routes/devices.js';
import commerceRoutes from './routes/commerce.js';
import catalogRoutes from './routes/catalog.js';
import syncRoutes from './routes/sync.js';
import notificationRoutes from './routes/notifications.js';
import complianceRoutes from './routes/compliance.js';
import fraudRoutes from './routes/fraud.js';
import paymentLinkRoutes from './routes/paymentLinks.js';
import restaurantExtRoutes from './routes/restaurantExt.js';
import publicOrderingRoutes from './routes/publicOrdering.js';
import storefrontRoutes from './routes/storefront.js';
import deliveryRoutes, { deliveryWebhookHandler } from './routes/delivery.js';
import regionalRoutes, { regionalWebhookHandler } from './routes/regionalPayments.js';
import realtimeRoutes from './routes/realtime.js';
import pushRoutes from './routes/push.js';
import aiAnalyticsRoutes from './routes/aiAnalytics.js';
import mediaRoutes from './routes/media.js';
// ─── Global-expansion subsystems (fiscal, rails, agent ops, verticals, finance,
// agentic commerce, mesh, franchise, ecosystem, benchmarking) ───
import fiscalRoutes from './routes/fiscal.js';
import railsRoutes from './routes/rails.js';
import agentOpsRoutes from './routes/agentOps.js';
import verticalsRoutes from './routes/verticals.js';
import financeRoutes from './routes/finance.js';
import agentsRoutes from './routes/agents.js';
import meshRoutes from './routes/mesh.js';
import franchiseRoutes from './routes/franchise.js';
import appsRoutes from './routes/apps.js';
import benchmarkRoutes from './routes/benchmark.js';
import fxRoutes from './routes/fx.js';
import subscriptionRoutes from './routes/subscriptions.js';
import billingRoutes from './routes/billing.js';
import platformRoutes from './routes/platform.js';
import ssoRoutes from './routes/sso.js';
import wellKnownRoutes from './routes/wellKnown.js';
// ─── Competitor-parity subsystems (recipes, labour, tips, card-present, channel
// connectors, quotes, field service, kitchen ops, kiosk, report builder) ───
import recipeRoutes from './routes/recipes.js';
import laborRoutes from './routes/labor.js';
import tipRoutes from './routes/tips.js';
import terminalRoutes from './routes/terminal.js';
import channelRoutes, { channelWebhookHandler } from './routes/channels.js';
import quoteRoutes from './routes/quotes.js';
import serviceOrderRoutes from './routes/serviceOrders.js';
import kitchenOpsRoutes from './routes/kitchenOps.js';
import kioskRoutes from './routes/kiosk.js';
import customReportRoutes from './routes/customReports.js';
import promotionEngineRoutes from './routes/promotionEngine.js';
import loyaltyTierRoutes from './routes/loyaltyTiers.js';
import backorderRoutes from './routes/backorders.js';
// ─── Payments operations (processing plans, card vault, fee programs, restricted
// tenders, disputes, payouts, acquirer routing, onboarding, fleet, partners) ───
import processingRoutes from './routes/processing.js';
import cardRoutes from './routes/cards.js';
import feeProgramRoutes from './routes/feePrograms.js';
import tenderRoutes from './routes/tenders.js';
import disputeCaseRoutes from './routes/disputeCases.js';
import preDisputeRoutes, { preDisputeWebhookHandler } from './routes/preDispute.js';
import payoutRoutes from './routes/payoutOps.js';
import acquirerRoutes from './routes/acquirers.js';
import onboardingRoutes from './routes/onboarding.js';
import fleetRoutes from './routes/fleet.js';
import partnerRoutes from './routes/partners.js';
import ageVerificationRoutes from './routes/ageVerifications.js';
import sloRoutes from './routes/slo.js';
import securityRoutes from './routes/security.js';
import { requestLogger, errorLogger } from './middleware/logger.js';
import { apiRateLimiter, paymentRateLimiter, setRateLimitHooks } from './middleware/rateLimiter.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import { prisma } from './db/client.js';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { csrfProtection } from './middleware/csrf.js';
import { maintenanceGate } from './middleware/maintenance.js';
import { getMaintenance } from './services/platformSettings.js';
import { recordRequestError, type ErrorRequestLike } from './services/errorEvents.js';
import { stripeWebhookHandler, adyenWebhookHandler, stripePlatformWebhookHandler } from './routes/paymentWebhooks.js';
import { initObservability, metricsMiddleware, renderMetrics, metricsAuthorized, captureException } from './services/observability.js';
import { ipGuard, dynamicMax, recordRateLimited } from './services/ipTelemetry.js';
import { ensureSloTargets } from './services/sloPipeline.js';
import { reviewProductionConfig, formatConfigReview, strictProdConfig } from './services/productionConfig.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';
import { registerAllJobs } from './services/scheduledJobs.js';
import { ensurePlatformAdmin, ensureDefaultPlatformPlans, auditOperatorCredentials } from './services/platformBootstrap.js';
import { startPgListener, stopPgListener } from './services/realtime.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3001;
export { app };

// Initialise error tracking (Sentry) when SENTRY_DSN is configured. No-op otherwise.
initObservability().catch(() => { /* non-fatal */ });

// Consolidated production-configuration review (§37 hardening). Logs every gap an
// operator must close before go-live; under STRICT_PROD_CONFIG=true a production
// boot with any `error`-severity finding refuses to start rather than silently
// degrading (e.g. no email provider, a CORS wildcard, a placeholder secret).
{
  const review = reviewProductionConfig();
  const report = formatConfigReview(review);
  if (review.findings.some((f) => f.severity === 'error')) {
    console.error(report);
  } else if (review.findings.length > 0) {
    console.warn(report);
  } else {
    console.log(report);
  }
  if (!review.ok && strictProdConfig()) {
    console.error('[config] STRICT_PROD_CONFIG=true and the production configuration review failed — aborting startup.');
    process.exit(1);
  }
}

// Behind a load balancer / reverse proxy (Docker, Cloud Run, nginx): trust the
// first proxy hop so req.ip and rate limiting see the real client address.
app.set('trust proxy', process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) || 1 : 1);
app.disable('x-powered-by');

// Security headers (§37). CSP allows data:/blob: images because Settings branding
// stores base64 logos. Set DISABLE_CSP=true to tune the policy yourself.
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy:
      process.env.DISABLE_CSP === 'true'
        ? false
        : {
            useDefaults: true,
            directives: {
              defaultSrc: ["'self'"],
              // js.stripe.com is allowed so Stripe Elements can load for card
              // checkout when the PSP is enabled (harmless when it is not).
              scriptSrc: ["'self'", 'https://js.stripe.com'],
              // fonts.googleapis.com serves the Plus Jakarta Sans / Marcellus
              // stylesheet referenced by packages/web/index.html; fonts.gstatic.com
              // serves the actual font files. Without these the SPA logs a CSP
              // violation and falls back to system fonts.
              styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
              imgSrc: ["'self'", 'data:', 'blob:'],
              fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
              connectSrc: ["'self'", 'https://api.stripe.com'],
              frameSrc: ["'self'", 'https://js.stripe.com', 'https://hooks.stripe.com'],
              objectSrc: ["'none'"],
              frameAncestors: ["'self'"],
            },
          },
  })
);

// gzip response compression (a reverse proxy/CDN can also handle this).
app.use(compression());

// CORS — comma-separated allow-list so multiple frontends/regions are supported.
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / server-to-server requests (no Origin header).
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      const err = new Error('Origin not allowed by CORS') as Error & { status?: number };
      err.status = 403;
      return callback(err);
    },
    credentials: true,
  })
);

// Collapse duplicated leading slashes before anything matches on the path.
// A reverse proxy written as `proxy_pass http://origin/` in front of a client (or
// a monitoring script) whose base URL also ends in `/` produces `//api/health`,
// which matches no route. It also slipped past the JSON 404 handler below — that
// one is mounted on the *prefix* `/api`, and `//api/…` is not under it — and landed
// in the SPA history fallback, so an API request was answered with `index.html` and
// HTTP 200. A status code that says "success" over a body that is not JSON is the
// worst possible outcome: the client fails somewhere far from the cause, the
// availability SLI records a good response, and an outside-in prober reports a
// healthy server as broken. Normalising here means a request either reaches its
// real route or 404s as JSON — never silently succeeds with the wrong type.
app.use((req, _res, next) => {
  if (req.url.startsWith('//')) req.url = req.url.replace(/^\/+/, '/');
  next();
});

// Stripe webhooks need the RAW body for HMAC signature verification, so this
// route is mounted BEFORE the global JSON body parser below.
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhookHandler);

// Paid add-on (platform-collection) Stripe events: a separate raw mount verified
// with its own secret, so entitlement state only moves on a signed delivery.
app.post('/api/webhooks/stripe-platform', express.raw({ type: 'application/json' }), stripePlatformWebhookHandler);

// Adyen notifications carry their HMAC inside the payload, but the raw body is
// still taken so the exact bytes reach the parser untouched; fails closed with
// no ADYEN_WEBHOOK_SECRET configured.
app.post('/api/webhooks/adyen', express.raw({ type: 'application/json' }), adyenWebhookHandler);
app.post('/api/v1/webhooks/adyen', express.raw({ type: 'application/json' }), adyenWebhookHandler);

// Delivery-partner status callbacks are HMAC-verified the same way: raw bytes,
// any content type, on both API prefixes.
app.post('/api/delivery/webhooks/:provider', express.raw({ type: () => true }), deliveryWebhookHandler);
app.post('/api/v1/delivery/webhooks/:provider', express.raw({ type: () => true }), deliveryWebhookHandler);

// Regional payment-gateway callbacks (Paystack / Flutterwave / M-Pesa) must see the
// exact bytes to verify their signature, so mount them raw before the JSON parser.
app.post('/api/regional/webhooks/:provider', express.raw({ type: () => true }), regionalWebhookHandler);

// Pre-dispute (alerting-network) callbacks carry an HMAC over the exact bytes and
// name the tenant only inside the payload, so they are verified raw before the
// JSON parser and resolved to an organization there.
app.post('/api/webhooks/pre-dispute/:provider', express.raw({ type: () => true }), preDisputeWebhookHandler);
app.post('/api/v1/webhooks/pre-dispute/:provider', express.raw({ type: () => true }), preDisputeWebhookHandler);

// Marketplace/webshop callbacks (Shopify / WooCommerce / BigCommerce) verify an
// HMAC over the exact body bytes, so the connection id is resolved from the path
// and the signature checked BEFORE any JSON parsing happens.
app.post('/api/channels/webhooks/:connectionId', express.raw({ type: () => true }), channelWebhookHandler);
app.post('/api/v1/channels/webhooks/:connectionId', express.raw({ type: () => true }), channelWebhookHandler);

app.use(express.json({ limit: '12mb' })); // Raised limit: Settings branding stores base64 logo/media uploads
app.use(express.urlencoded({ extended: false, limit: '2mb' })); // SAML POST-binding ACS sends form-encoded SAMLResponse (§sso)
app.use(cookieParser()); // Parse cookies so the httpOnly session + CSRF cookies are readable (§37)
app.use(requestLogger); // Structured request logging (§39)
app.use(metricsMiddleware); // In-process request metrics (§39) — exposed at /api/metrics
app.use(ipGuard); // Network-defense tier (§37): records telemetry, enforces blocks before limiters/routes
app.use(apiRateLimiter); // Global rate limiting (§37)
app.use(idempotencyMiddleware()); // Idempotency for POST/PUT/PATCH (§36)
app.use(csrfProtection); // Double-submit-cookie CSRF guard for cookie-authenticated writes (§37)
// Platform off switch. Mounted after the raw webhook handlers on purpose: a
// provider callback that is refused during a maintenance window is a real
// reconciliation problem, whereas business writes can simply be retried by the
// client once the switch is off. See middleware/maintenance.ts for what stays
// reachable (health/ready/metrics so no supervisor restart loop, plus the
// consoles and sign-in the operator needs in order to switch it back on).
app.use(maintenanceGate);

// Wire the adaptive ceiling + throttle telemetry into the limiters without
// creating an import cycle (rateLimiter owns no dependency on ipTelemetry).
setRateLimitHooks({ dynamicMax, onThrottle: recordRateLimited });

// Routes — every router is mounted at BOTH /api/* and the §28 versioned alias
// /api/v1/* (non-breaking: existing /api/* clients keep working unchanged, while
// integrators can pin to /api/v1). Per-route security middleware (auth brute-force
// + payment abuse limiters) is mirrored on both prefixes.
const routeTable: { path: string; stack: any[] }[] = [
  { path: '/auth', stack: [authRoutes] }, // brute-force limiting is applied per credential route inside authRoutes (§37) - not on /me and friends, which every app load calls
  { path: '/inventory', stack: [inventoryRoutes] },
  { path: '/products', stack: [productRoutes] },
  // Backorders live under /orders/backorders and must be registered before the
  // order router, whose GET /:id would otherwise swallow the path.
  { path: '/orders', stack: [backorderRoutes] },
  { path: '/age-verifications', stack: [ageVerificationRoutes] },
  { path: '/orders', stack: [orderRoutes] },
  { path: '/reports', stack: [reportRoutes] },
  { path: '/reports', stack: [customReportRoutes] }, // §16 report builder (fall-through)
  { path: '/settings', stack: [settingsRoutes] },
  { path: '/locations', stack: [locationRoutes] },
  { path: '/registers', stack: [registerRoutes] },
  { path: '/customers', stack: [customerRoutes] },
  { path: '/audit', stack: [auditRoutes] },
  { path: '/receipts', stack: [receiptRoutes] },
  { path: '/webhooks', stack: [webhookRoutes] },
  { path: '/loyalty', stack: [loyaltyRoutes] },
  { path: '/loyalty', stack: [loyaltyTierRoutes] }, // §8 tiers over the flat program (fall-through)
  { path: '/restaurant', stack: [restaurantRoutes] },
  { path: '/restaurant', stack: [restaurantExtRoutes] }, // §17 QR tokens / catering / food-cost (fall-through)
  { path: '/accounting', stack: [accountingRoutes] },
  { path: '/employees', stack: [employeeRoutes] },
  { path: '/suppliers', stack: [supplierRoutes] },
  { path: '/purchasing', stack: [purchasingRoutes] },
  { path: '/ai', stack: [aiRoutes] },
  { path: '/ai', stack: [aiAnalyticsRoutes] }, // §AI depth: forecast / anomalies / RFM segments (fall-through)
  { path: '/developer', stack: [developerRoutes] },
  { path: '/system', stack: [systemRoutes] },
  { path: '/payments', stack: [paymentRateLimiter, paymentRoutes] }, // stricter limit on payment endpoints (§37)
  { path: '/inventory-ops', stack: [inventoryOpsRoutes] },
  { path: '/marketing', stack: [marketingRoutes] },
  { path: '/marketing', stack: [promotionEngineRoutes] }, // §19 auto-apply planner (fall-through)
  { path: '/copilot', stack: [copilotRoutes] },
  { path: '/enterprise', stack: [enterpriseRoutes] },
  { path: '/retail', stack: [retailRoutes] },
  { path: '/permissions', stack: [permissionsRoutes] },
  { path: '/devices', stack: [devicesRoutes] },
  { path: '/commerce', stack: [commerceRoutes] },
  { path: '/catalog', stack: [catalogRoutes] },
  { path: '/sync', stack: [syncRoutes] },
  { path: '/notifications', stack: [notificationRoutes] }, // §5 Notification domain
  { path: '/compliance', stack: [complianceRoutes] }, // Privacy / GDPR / CCPA / PCI-DSS compliance center
  { path: '/fraud', stack: [fraudRoutes] }, // §37 fraud alert queue
  { path: '/slo', stack: [sloRoutes] }, // §39 reliability console: SLOs / error budgets / incidents / SLA credits (SUPER_ADMIN)
  { path: '/security', stack: [securityRoutes] }, // §37 network-defense console: IP verdicts / anomaly alerts / blocklist export (SUPER_ADMIN)
  { path: '/payment-links', stack: [paymentLinkRoutes] }, // §9 payment links (+ public checkout)
  { path: '/public', stack: [publicOrderingRoutes] }, // §17 public guest QR ordering (no auth)
  { path: '/storefront', stack: [storefrontRoutes] }, // online storefront: merchant CRUD + public /storefront/public/:slug shop
  { path: '/delivery', stack: [deliveryRoutes] }, // delivery-channel connections + dispatch queue (status callbacks are raw-mounted above)
  { path: '/realtime', stack: [realtimeRoutes] }, // Real-time SSE stream (eventBus bridge)
  { path: '/push', stack: [pushRoutes] }, // Web Push (VAPID) subscriptions
  { path: '/media', stack: [mediaRoutes] }, // Media asset library (S3/DB adapter)
  { path: '/fiscal', stack: [fiscalRoutes] }, // Fiscalisation: devices, hash-chain seals, verification
  { path: '/regional', stack: [paymentRateLimiter, regionalRoutes] }, // Regional gateways: Paystack / Flutterwave / M-Pesa charges
  { path: '/rails', stack: [paymentRateLimiter, railsRoutes] }, // Local payment rails + settlement reconciliation
  { path: '/agent', stack: [agentOpsRoutes] }, // Agentic back-office: replenishment plans awaiting approval
  { path: '/verticals', stack: [verticalsRoutes] }, // Vertical solution manifests + install/retire
  { path: '/finance', stack: [financeRoutes] }, // Embedded finance: underwriting, facilities, sweeps
  { path: '/agents', stack: [paymentRateLimiter, agentsRoutes] }, // Agentic commerce: mandates + public machine surface
  { path: '/mesh', stack: [meshRoutes] }, // Store mesh: leader election + fencing tokens
  { path: '/franchise', stack: [franchiseRoutes] }, // Royalties, transfer pricing, consolidated P&L
  { path: '/apps', stack: [appsRoutes] }, // Ecosystem: partner apps, scopes, custom fields
  { path: '/benchmark', stack: [benchmarkRoutes] }, // Peer benchmarking (k-anonymous, noised)
  { path: '/fx', stack: [fxRoutes] }, // FX / exchange-rate layer (multi-currency consolidation)
  { path: '/subscriptions', stack: [subscriptionRoutes] }, // Recurring subscription billing engine
  { path: '/billing', stack: [billingRoutes] }, // Tenant self-serve SaaS-tier checkout (Stripe Session or Payment-Link fallback)
  { path: '/platform', stack: [platformRoutes] }, // SaaS-operator admin console (SUPER_ADMIN only, cross-tenant)
  { path: '/sso', stack: [ssoRoutes] }, // Enterprise SSO (OIDC/SAML) + SCIM provisioning
  // ── Competitor-parity subsystems ──
  { path: '/recipes', stack: [recipeRoutes] }, // §17 recipes / BOM costing + ingredient depletion
  { path: '/labor', stack: [laborRoutes] }, // roster, availability, time off, swaps, payroll export
  { path: '/tips', stack: [tipRoutes] }, // §10 tip pooling + distributions
  { path: '/terminal', stack: [paymentRateLimiter, terminalRoutes] }, // Stripe Terminal card-present + tip adjust
  { path: '/channels', stack: [channelRoutes] }, // Shopify / WooCommerce / BigCommerce connectors (webhooks are raw-mounted above)
  { path: '/quotes', stack: [quoteRoutes] }, // estimates → order
  { path: '/service', stack: [serviceOrderRoutes] }, // appointments, work orders, rentals
  { path: '/kiosk', stack: [kioskRoutes] }, // self-service kiosk + customer display pairing
  // Kitchen: `restaurantRoutes` already owns /kitchen/*, so register this router
  // AFTER it. Our paths (stations/tickets/tabs/fire) never overlap, and the
  // existing ones keep working.
  { path: '/restaurant', stack: [kitchenOpsRoutes] },
  // ── Payments operations ──
  { path: '/processing', stack: [processingRoutes] }, // interchange++ plans, estimates, statements, cost audit
  { path: '/cards', stack: [paymentRateLimiter, cardRoutes] }, // SAQ-A token vault + CIT/MIT mandates
  { path: '/fee-programs', stack: [feeProgramRoutes] }, // surcharge / cash discount / dual pricing
  { path: '/tenders', stack: [tenderRoutes] }, // SNAP/WIC/FSA/HSA splits, cash back, cheque acceptance
  { path: '/disputes', stack: [disputeCaseRoutes] }, // representment cases: triage, evidence, packets, outcomes
  { path: '/pre-dispute', stack: [paymentRateLimiter, preDisputeRoutes] }, // ethoca-style alerts + automatic refunds (callbacks are raw-mounted above)
  { path: '/payouts', stack: [paymentRateLimiter, payoutRoutes] }, // payout scheduling, destinations, reserves, retries
  { path: '/acquirers', stack: [acquirerRoutes] }, // multi-acquirer catalogue, routing, failover health
  { path: '/onboarding', stack: [onboardingRoutes] }, // merchant underwriting: KYB, MCC, owners, decisions
  { path: '/fleet', stack: [fleetRoutes] }, // terminal fleet: SKUs, intake, heartbeat, RMA
  { path: '/partners', stack: [partnerRoutes] }, // ISO/agent residuals, ISV marketplace share
];
for (const r of routeTable) {
  app.use(`/api${r.path}`, ...r.stack);
  app.use(`/api/v1${r.path}`, ...r.stack); // §28 versioned public API alias
}

// Machine-facing discovery documents for buying agents (RFC 8615).
app.use('/.well-known', wellKnownRoutes);

// The three operational probes are registered on BOTH prefixes, like every
// router in `routeTable` above. `app.use('/api', …)` and `app.use('/api/v1', …)`
// do not cover them, because they are app-level routes rather than routers — so a
// client pinned to the §28 versioned API got a JSON 404 from a perfectly healthy
// server, which an outside-in prober (correctly) scores as an outage.

// Liveness probe — process is up.
app.get(['/api/health', '/api/v1/health'], (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/**
 * Platform status — the one question a blocked client is still allowed to ask.
 * Exempt from the maintenance gate by design: a merchant's browser needs to read
 * it *while* traffic is stopped, both to show the operator's message and to learn
 * when the window ended. Unauthenticated, because a locked-out customer is exactly
 * who is asking, and it reveals nothing beyond what their own failed call said.
 */
app.get(['/api/status', '/api/v1/status'], async (_req, res) => {
  try {
    const state = await getMaintenance();
    res.json({
      status: state.enabled ? 'maintenance' : 'ok',
      timestamp: new Date().toISOString(),
      maintenance: {
        active: state.enabled,
        message: state.enabled ? state.message : null,
        until: state.enabled ? state.until : null,
      },
    });
  } catch (error) {
    // A status probe that cannot read its own state must still answer; the client
    // treats anything that is not an explicit maintenance notice as "serving".
    console.error('[status] maintenance state unreadable:', error);
    res.json({ status: 'unknown', timestamp: new Date().toISOString(), maintenance: { active: false, message: null, until: null } });
  }
});

// Prometheus-style metrics (token-gated when METRICS_TOKEN is set).
app.get(['/api/metrics', '/api/v1/metrics'], (req, res) => {
  if (!metricsAuthorized(req)) {
    res.status(401).set('Content-Type', 'text/plain').send('Unauthorized\n');
    return;
  }
  res.status(200).set('Content-Type', 'text/plain; version=0.0.4').send(renderMetrics());
});

// Readiness probe — verifies the database before traffic is routed in.
app.get(['/api/ready', '/api/v1/ready'], async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ready', timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: 'unavailable', reason: 'database' });
  }
});

// Any unmatched /api route returns JSON (never the SPA shell).
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
});

// Serve the built SPA when present (single-container deploy). Set WEB_DIST to the
// folder holding the Vite build output; defaults to ../web/dist.
const webDist = process.env.WEB_DIST || path.resolve(__dirname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist, { index: false, maxAge: '1h' }));
  // SPA history fallback: send index.html for any non-API GET.
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(webDist, 'index.html'));
  });
  console.log(`Serving SPA from ${webDist}`);
}

// Error handler
app.use((err: Error & { status?: number }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  errorLogger(err, req, res, _next);
  console.error('Unhandled error:', err);
  const status = err.status || 500;
  // One attribution record, used by both sinks: Sentry gets the acting account and
  // request id, and the platform console persists the same facts so "which error,
  // and who hit it" is answerable without a third-party account. Assembling it once
  // rather than twice by hand is what stops the two views disagreeing about who did
  // something.
  const requestInfo: ErrorRequestLike = {
    method: req.method,
    originalUrl: req.originalUrl || req.url,
    ip: req.ip ?? null,
    headers: req.headers,
    requestId: (req as express.Request & { requestId?: string }).requestId ?? null,
    user: (req as express.Request & { user?: { id?: string; email?: string; role?: string; organizationId?: string } }).user ?? null,
  };
  const actor = requestInfo.user;
  captureException(err, {
    user: actor ? { id: actor.id, email: actor.email, role: actor.role } : null,
    requestId: requestInfo.requestId,
    method: req.method,
    path: requestInfo.originalUrl,
    statusCode: status,
  });
  recordRequestError(requestInfo, err, status);
  res.status(status).json({ success: false, message: status === 500 ? 'Internal server error' : err.message });
});

// Boot side-effects only when executed directly (`tsx src/index.ts`), never on
// bare `import { app }` — the HTTP integration suites mount the app in-process.
const isMainProcess = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMainProcess) {
  const server = app.listen(PORT, () => {
    console.log(`POS Server listening on port ${PORT} (NODE_ENV=${process.env.NODE_ENV || 'development'})`);
    // Start background jobs (§19 campaigns, §10 payouts, §29 webhook retry, §37
    // retention purge, expiry + reconciliation) once HTTP is accepting traffic.
    registerAllJobs();
    startScheduler();
    // Ensure the published SLO objectives exist so the first rollup has targets
    // to measure against (idempotent: never overwrites an operator edit).
    void ensureSloTargets().catch((e) => console.error('[slo] target bootstrap failed:', e));
    // Ensure the platform operator account + default SaaS tiers exist so the
    // admin console is reachable without a destructive reseed (idempotent).
    void ensureDefaultPlatformPlans().catch((e) => console.error('[platform] plan bootstrap failed:', e));
    void ensurePlatformAdmin()
      // Report (and refuse sign-in for) any operator account still using the
      // fallback password this repository publishes. Runs after the bootstrap so
      // an env-supplied rotation has already been applied.
      .then(() => auditOperatorCredentials())
      .catch((e) => console.error('[platform] admin bootstrap failed:', e));
    // Multi-replica SSE fan-out (no-op unless REALTIME_MODE=pg-notify).
    void startPgListener();
  });

  // Connection hardening (§37 / DDoS response). Node 18+ defaults a keep-alive
  // socket open far longer than most load balancers/idle timeouts, which lets a
  // slow-loris or a connection-exhaustion burst tie up sockets. Cap how long a
  // header may trickle in and keep the keep-alive idle window short and above
  // any upstream proxy's idle timeout so we never serve a half-written response.
  server.headersTimeout = Number(process.env.HTTP_HEADERS_TIMEOUT_MS || 15_000);
  server.keepAliveTimeout = Number(process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS || 65_000);
  server.requestTimeout = Number(process.env.HTTP_REQUEST_TIMEOUT_MS || 120_000);

  // Graceful shutdown — stop accepting connections, drain, then close the DB pool.
  function shutdown(signal: string) {
    console.log(`\n${signal} received — shutting down gracefully...`);
    stopScheduler(); // stop background jobs before draining connections
    void stopPgListener();
    server.close(async () => {
      try {
        await prisma.$disconnect();
      } finally {
        console.log('Closed HTTP server and database connections.');
        process.exit(0);
      }
    });
    // Force-exit if connections do not drain in time.
    setTimeout(() => {
      console.error('Forced shutdown after timeout.');
      process.exit(1);
    }, 10_000).unref();
  }

  ['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => shutdown(sig)));
}
