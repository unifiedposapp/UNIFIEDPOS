# Unified POS System — Implementation Status

> Last verified: full `npm run build` (shared + server + web) exits 0; `vitest run`
> = **1,836 passed / 19 DB-gated skipped** across 75 suites (72 files run, 3 held
> behind `RUN_DB_TESTS`); `prisma migrate deploy`
> applies all fourteen migrations to an empty database and `migrate diff` then reports
> no drift. Coverage is opt-in (`npm run test:coverage`) at **90.9% statements /
> 77.6% branches / 94.3% functions / 93.3% lines**, with thresholds ratcheted to 88/77/90/90 on the
> money-critical **and** reliability modules so a regression in the SLA arithmetic
> fails CI rather than shipping.

## Executive Summary

The Unified POS System is a comprehensive **Business Operating System** built to
the 54-segment specification "The Ultimate Architecture". All five development
phases (§48) plus the cross-cutting platform, intelligence, compliance and
depth/hardening work are implemented end to end: **191 Prisma models**, **88
server route modules**, **85 web pages**, a dependency-free background job
scheduler (34 registered jobs), real-time SSE + Web Push, statistical AI
(forecasting / anomaly / RFM), an env-gated S3 media adapter, an env-gated Stripe
PSP, and fraud detection — all multi-tenant and event-driven, with the register's
offline sale queue wired end to end (see *Corrections* below).

On top of the specification, **ten market-dominance subsystems** are implemented
and wired into navigation, API and database: per-country fiscalisation, local
payment rails with settlement reconciliation, agentic back-office replenishment,
vertical solution packs, embedded finance, agentic commerce with signed mandates,
the offline store mesh with write fencing, franchise royalties and consolidation,
an installable partner-app ecosystem with custom fields, and privacy-safe peer
benchmarking.

A **reliability and legal tranche** then closes the gap between "the features
exist" and "we can promise them": published objectives with error budgets and a
credit ladder that the code itself computes (§39 Observability), per-address
telemetry feeding seven anomaly detectors whose verdicts drive an adaptive rate
ceiling and an edge blocklist (§37 Security Architecture), outside-in probing so
the promise is evidenced from a network we do not control, and SLA/MSA documents
whose numbers are asserted against the code's own defaults. See
*Reliability & legal tranche* below.

A **payments-operations tranche** then takes card acceptance from "a charge can be
made" to "the money can be defended": eleven routers covering processing/pricing,
cards & mandates, fee programs, tender rules, dispute cases, ethoca-style
pre-dispute alerts, payout operations, acquirer routing, merchant onboarding,
terminal fleet and channel partners — each a pure, unit-tested service plus a
route module plus a screen. Commercial Level 2/3 interchange is assembled once
and driven through the real charge path (Adyen native `lineItems`, Stripe
metadata, only a fully-qualifiable payload goes on the wire), an Adyen
notification receiver verifies its HMAC fail-closed and forces SCA on the first
off-session mandate, pre-dispute callbacks are signed per tenant, a channel
partner can override the chargeback fee and rolling reserve, and the scheduler
guards its single leader with a PostgreSQL advisory lock so a rolling deploy
cannot double-run a money job. See *Payments-operations tranche* below.

Only **§24 Hardware** (physical device drivers) and the spec-deferred
**client SDKs** remain out of scope by design.

### Corrections to earlier revisions of this document

Four claims in the previous revision were wrong. They are corrected here rather
than quietly edited, because each described a gap a buyer would have hit in the
first week:

1. **"Offline-first" was an overstatement.** `offlineService` (IndexedDB queue +
   `SyncTransaction` ledger + idempotent `/sync` ingest) existed and worked, but
   the register never called it — a network blip during payment lost the sale.
   The POS now writes every sale to a local queue **before** the POST
   (`web/src/services/posOffline.ts`), replays it with the client order id as an
   `Idempotency-Key`, keeps the sale on a transport failure or 401, and parks a
   server rejection for a human instead of retrying it forever.
2. **The tip model was dead weight.** `Payment.tipAmount` was stored and shown on
   the receipt, but nothing pooled, split or exported it. Tip pooling now exists
   (EQUAL / HOURS / SALES / POINTS weights, largest-remainder cent allocation so
   the distributed total equals the pool exactly), along with tip-out splits,
   persisted distributions and payroll export (`services/tipPooling.ts`, `/tips`).
3. **The "~137 providers" catalogue was a directory, not integrations.** The
   catalog lists providers a merchant may ask for; no request was ever made.
   Real REST connectors now exist for Shopify, WooCommerce and BigCommerce
   (`services/channels.ts`, `/channels`) with provider-specific auth, pagination,
   order/product mappers and HMAC webhook verification — and
   `POST /commerce/integrations/:id/sync` no longer flips a status flag without
   calling anyone. Card-present is real too: Stripe Terminal reader registration,
   connection tokens, card-present PaymentIntents, capture, refund and tip adjust
   (`services/terminal.ts`, `/terminal`).
4. **The migration chain could not be applied.** `prisma migrate deploy` — the
   first command the container entrypoint runs — aborted at
   `20260922000000_global_hardening`, whose `migration.sql` had been saved as
   UTF-16LE and so read as "file not found" (P3015). Two model groups also had no
   migration at all: this build-out's 27 models, and the platform-billing tables
   the operator console reads. Every migration is now UTF-8,
   `20261028120000_competitor_parity` and `20261028130000_platform_billing` close
   the gaps, and the whole chain has been applied to an empty PostgreSQL database
   with `migrate diff` reporting no drift afterwards. The local database had been
   built with `db push`, which is why the drift was invisible in development.

### Reliability & legal tranche ✅

The specification's §37 (security) and §39 (observability) segments were
implemented as mechanisms — a rate limiter, a metrics endpoint — but a hosted
business also needs a *promise* that can be measured, defended and paid out on.
This tranche builds that layer, with `DEPLOYMENT.md` §15 as its operations guide.

- **Objectives and error budget** (`services/slo.ts`, `sloPipeline.ts`) — four
  platform SLIs (availability, probe availability, p95 latency inside budget,
  payment success) held as editable `SloTarget` rows bootstrapped from
  `SLO_*`/defaults; minute `SliSample`s roll into `SloSnapshot`s with the 7-day
  and 30-day error budgets, fast (14.4×/1h → page) and slow (6×/6h → ticket)
  burn-rate alerting, and `SloIncident` records. The burn arithmetic is pinned by
  `sloPipeline.test.ts` including its race behaviour.
- **Honest measurement** (`services/observability.ts`) — every response is
  classified exactly once at finish into `eligible`, `eligible_good`, `shed` (429)
  or `probe` (the monitoring routes), exported as four Prometheus counters. The
  availability SLI is computed over *eligible* traffic only, so a health checker
  polling every second and a client deliberately refused by the limiter cannot
  move the number a customer is billed against. Exclusion happens by
  mutually-exclusive classification, never by subtracting from a shared total.
- **Service credits** (`proposeCredits`) — the `/legal/sla` §6 ladder plus the §7
  latency remedy (`SLA_LATENCY_CREDIT_RATIO`, default 5%, disabled with an
  explicit `0`) are computed from the snapshots into `SlaCredit` rows and readable
  at `GET /api/slo/credits`; `legalContract.test.ts` asserts the document's
  figures against the code's defaults, so the promise and the arithmetic cannot
  drift apart silently.
- **Network defense** (`services/ipTelemetry.ts`, `ipAnomaly.ts`, `adaptiveRate.ts`)
  — per-IP counters kept in memory and flushed in batches (**zero queries on the
  request path**), seven anomaly detectors scored against a learned
  `SecurityBaseline` with decay, verdicts (`LOW → SUSPECT → THROTTLE → BLOCKED`)
  cached and fed to the rate limiter as a *dynamic per-IP ceiling* derived from
  live load (in-flight requests, event-loop lag), plus static allow/block CIDR
  lists applied before any scoring. Automated blocking is **off** by default.
  Every refusal carries `Retry-After`, which `packages/web/src/api/rateControl.ts`
  honours with backoff instead of hammering.
- **Console and routes** (`routes/slo.ts`, `routes/security.ts`) — the SLO panel on
  SystemPage (objectives, budget remaining, burn, incidents, proposed credits)
  and Network tabs on FraudPage (live windows, alerts, verdicts, blocklist,
  effective policy). Probe ingest is fail-closed: no `PROBE_TOKEN` configured →
  `503`, wrong token → `401`; everything else is SUPER_ADMIN-gated.
- **Outside-in evidence** (`scripts/outside-in.mjs`,
  `.github/workflows/outside-in.yml`) — DNS, TLS expiry, the SPA shell, deep-link
  fallback, JSON 404s, compression, security headers and auth posture measured
  from a network the platform does not control, ingested as `UptimeProbe` rows
  that feed the `probe_availability` SLI.
- **Edge infrastructure** (`deploy/aws/waf-*.json`, `cloudfront-distribution.json`,
  `scaling-policy*.json`, `deploy/observability/prometheus-rules.yml`,
  `scripts/sync-ip-blocklist.mjs`) — the application owns the *decision*; these
  deliver it to the edge, where hostile traffic never reaches Node.
- **Two static gates that did not exist before**: `npm run config:parity` (every
  knob the server reads is also forwarded by `docker-compose.yml`/`render.yaml`
  and documented in `.env.example`) and `npm run metrics:contract` (every metric
  named in the Prometheus rules is actually exported — a wrong name there does not
  error, it silently never fires). All env knobs treat a present-but-blank value
  as unset, because `Number('') === 0` would otherwise silently zero an objective.

### Defects found while proving that tranche

Verification is only worth doing if it is allowed to find things. Nine real
defects surfaced while building and documenting the evidence above; each is fixed
in source and covered by a test that fails without the fix.

1. **Two boot paths could create the same SLO targets.** `ensureSloTargets()` and
   the hourly rollup (registered `runOnStart`) both upsert on the composite
   `(scope, sli)` key. Prisma's upsert is read-then-insert, so the loser threw
   `P2002` and a healthy first boot printed a stack trace. The target pass is now
   coalesced into one shared promise and a per-row `P2002` is read as "someone
   else created it". Proved live: the four platform rows were deleted and the
   server restarted to a clean boot with all four recreated.
2. **`/api/v1/health`, `/api/v1/ready` and `/api/v1/metrics` did not exist.** The §28
   dual-mount loop iterates *routers*; these three probes are app-level
   `app.get` calls, so a client pinned to the versioned prefix got a JSON 404 from
   a healthy server while `/api/health` beside it answered 200. All three now
   answer on both prefixes, and `routing.test.ts` pins each pair.
3. **`//api/anything` served the SPA shell with HTTP 200.** `app.use('/api', …)` does
   not match a doubled leading slash, and the fallback's `req.path.startsWith('/api')`
   guard missed it too. A 200 carrying HTML is worse than a 404: the client fails
   somewhere far from the cause, the availability SLI records a good response, and
   a prober reports a healthy server as broken. Duplicate leading slashes are now
   collapsed before anything matches on the path.
4. **A stale verdict cache became a per-request database scan.** `cachedVerdict()`
   judged staleness by `verdictsLoadedAt`, which advances only on *success*, so one
   unreachable database left every replica permanently stale and each request fired
   a `findMany` + `groupBy` — maximum load on the pool precisely when it could least
   cope, reached through the flood path an attack walks. Attempts, not successes,
   now set the pace: one query per refresh floor per replica, whatever the traffic.
   Explicitly awaited callers — the detect job, `POST /api/security/run-detect`, an
   operator pinning an address — always get a real read, because handing them a
   cached pass would show a just-pinned address as clean. (The first fix coalesced
   those awaited callers too and was itself a regression; only the full suite saw
   it, and the tests now pin both halves of the rule.)
5. **An outage could report itself as healthy.** `outside-in.mjs` derived its exit
   code and the probe row's `ok` flag from a `critical` field its call sites never
   set, so a run with four failing API checks still exited 0 and wrote `ok: true` —
   handing the SLA evidence a green light for an outage. The critical set is now
   declared once and consulted by default, and the health checks must return JSON
   rather than merely a 200 (a status-only assertion had been "passing" against the
   SPA shell without ever reaching the API). The misleading historical probe rows
   written by that bug were deleted, and the gate was negative-tested against a
   dead port: 9 failures, 6 labelled CRITICAL, exit 1.
6. **The incident form's "SLA-eligible" box changed nothing** — found while writing the
   user manual, which had to say what the checkbox does. `createIncident` stored the flag
   and `proposeCredits` declared an `onlyEligibleIncidents` option that no code ever read,
   so every logged incident counted as downtime — including the provider-side failures the
   SLA itself excludes — and the control was decoration. Downtime is now filtered by one
   rule shared by the hourly rollup and the credit run: an incident counts **unless an
   operator explicitly declares it was not Service downtime**, because SLA §2 promises
   outages are "never under-counted" and silence must not be the way to make a claim
   cheaper. Tests pin both the default and the explicit opt-out, and the unused parameter
   is gone.
7. **The payment SLI did not measure the payment promise.** SLA §1 commits 99.5% of
   payment requests to reaching "a terminal, non-infrastructural state (approved,
   **declined**, or cleanly failed over)", while the counter behind the
   `payment_success` SLI filed every gateway `FAILED` result — issuer declines
   included — as a failure. The measured objective was systematically pessimistic
   against the published one, so a merchant's bad-card day spent platform error
   budget, armed `ALERT_PAYMENT_FAILURES` for a system that worked, and could
   propose credits nobody owes. Found while writing the manual sentence that had to
   explain the difference: the draft described the code, and the code did not match
   the document. One signal separates the two and is now read at the source — a
   processor answer carrying a `decline_code` is recorded as the new `declined`
   outcome, which is in the denominator but never in `failures`, while a call that
   never reached a decision stays a failure. The volume stays visible to operators
   as `pos_payments_by_outcome{outcome="declined"}` and in the metrics snapshot, so
   a decline spike is a revenue signal rather than a paging one. The payment ledger
   had already made the distinction (refusals are stored `DECLINED`, not `FAILED`),
   which is how one event meaning two opposite things became obvious. `CaptureResult`
   gained the same `declineCode`, SLA §2 now states how the metric is computed, and
   tests pin both halves at three layers: the classifier, the minute sample, and the
   contract test that reads the source against the published text.
8. **The reliability migration and the model disagreed about a table's identity,
   and only a clean database could see it.** `20261101120000_reliability_security`
   created `ip_verdicts` with its primary key on `ip` — the shape of an earlier
   draft, where the address *was* the identity — while the model had since moved to
   a uuid `id` with `ip @unique`, which is what every query in `ipTelemetry.ts`
   reads back. The local database had been built with `db push`, so `migrate
   deploy` had never been run against it and development could not notice. Applied
   to an empty database the migration succeeds and `migrate diff --exit-code`
   immediately reports the difference — which is precisely the `db-validate` job in
   CI, so the branch would have failed on its first push, and any environment built
   from the migrations would have carried a table whose identity the generated
   client does not expect. The migration text now matches the model: the chain
   applies to an empty PostgreSQL 16 database and `migrate diff` exits 0. The dev
   database has also been baselined with `migrate resolve --applied`, so it is
   migration-managed from here and `migrate deploy` reports "no pending migrations"
   instead of failing with P3005 — the failure mode that let a `db push` database
   drift from its own migration chain in the first place.
9. **`npm run smoke` printed sixteen results and claimed fifteen.** The sign-in
   that unlocks the authenticated half announced its own PASS but never incremented
   the tally, so a run listing sixteen assertions ended with "all 15 check(s)
   passed" — and that number was then written into this document and the launch
   checklist. The count now moves with the output. A release gate that cannot count
   its own checks turns a green result into arithmetic nobody verified.

## Architecture Overview

- **Monorepo**: npm workspaces — `packages/shared`, `packages/server`, `packages/web`.
- **Backend**: Express 4 + TypeScript (ESM) + Prisma 5.22 + PostgreSQL 16.
- **Frontend**: React 18 + Vite 6 + Tailwind + Zustand + react-router-dom 7, route-level code-splitting (`React.lazy`).
- **Auth**: JWT (Bearer) **and** httpOnly cookie sessions with CSRF double-submit; tokens carry `organizationId` + `employeeId`.
- **Multi-tenancy**: every tenant-owned record carries `organizationId`.
- **API versioning (§28)**: a single route table is dual-mounted at both `/api/*` and `/api/v1/*`.
- **Events (§27)**: a central `eventBus` fans out to notifications, webhooks (with retry), SSE realtime, and Web Push.

## Implementation Status by Segment

### Phase 1 — POS Foundation ✅
- **§4 Tenant model** — Platform → Organization → Location → Register → Device.
- **§6/§7 POS** — catalog, cart, variants/modifiers, discounts, taxes, tips, hold/recall, customer assignment; payment methods CASH, CARD, TAP, CHIP, APPLE_PAY, GOOGLE_PAY, GIFT_CARD, STORE_CREDIT, ACH, QR.
- **§6 competitor parity on the same order path** — weighed selling (UoM, 3-decimal quantities, scale-barcode and PLU entry), **age-restricted sales** (birth-date arithmetic, ID-required policy, supervisor override, auditable `AgeVerification`), recipe-driven ingredient depletion, automatic promotion application (BOGO / mix-and-match / quantity breaks / dayparts / bundles) and the offline sale queue. Card-present payments run through Stripe Terminal readers with tip adjust.
- **§7/§37 Cashier drawer isolation** — one register = one cashier at a time, with an
  **individual re-entry PIN** per cashier: occupancy is enforced at open time, held
  tickets are private to their owner, and a locked drawer (manual or idle auto-lock)
  refuses every sale, refund and cash move with `423 REGISTER_LOCKED` until the same
  cashier re-authenticates. See *Register drawer locks* below.
- **§8 Orders** — full lifecycle DRAFT → HELD → CONFIRMED → PAID → PROCESSING → FULFILLED → COMPLETED → CANCELLED → REFUNDED → PARTIALLY_REFUNDED.
- **§9/§10 Payments** — PSP orchestration, AUTHORIZED → CAPTURED → SETTLED → RECONCILED, refunds/voids/disputes/chargebacks, payouts & settlements, **payment links** (shareable tokenised checkout).
- **§11 Catalog** — products, categories, brands, variants, modifier groups, tax rules.
- **§12 Inventory** — states, movements, multi-location balances, batches/lots/serials/expiry, low-stock alerts.
- **§14 Customer 360**, **§15 Employee OS**, **§16 Audit**, **§41 Register lifecycle**, **§42 Receipts**, **§43 Returns/Refunds**, **§44 Inventory↔Order consistency**, **§45 Canonical data flow**.

### Phase 2 — Business Operations ✅
- Loyalty & stored value, purchasing/suppliers, multi-location enterprise, accounting integration.
- **§25/§26 Offline-first** — `offlineService` (IndexedDB, deviceId/sequence/enqueue/flush) + `SyncTransaction` ledger + idempotent batch ingest (`/sync`), **plus the register-level sale queue** (`web/src/services/posOffline.ts`): a sale is persisted before the request is attempted, replayed under its `Idempotency-Key`, retained on a transport or 401 failure, and parked for review on a permanent 4xx.
- **§5 Notifications** — Notification/NotificationPreference models, `notifyFromEvent` rules, bell badge, NotificationsPage.

### Phase 3 — Commerce Hub ✅
- Sales channels, online ordering, fulfillment (pickup/delivery), marketplace connections, omnichannel inventory (`commerce.ts` + CommercePage).
- **Channel connectors** — Shopify / WooCommerce / BigCommerce REST clients with per-provider auth headers, pagination, product and order mappers, inventory push, connection tests and HMAC webhook verification (`services/channels.ts`, `/channels`, Channels page).

### Phase 4 — Intelligence ✅
- **AI insights** (`/ai/insights`), **statistical depth** (`/ai` fall-through): least-squares **forecasting** with learned day-of-week seasonality + confidence bands, **z-score anomaly detection**, **RFM segmentation**.
- **AI Copilot** — natural-language business Q&A with an env-gated LLM bridge (OpenAI-compatible) and a deterministic fallback.
- Automated marketing, labor optimization.

### Phase 5 — Platform ✅
- **Developer portal** with a catalog-driven provider directory (~137 providers / 20 categories — a *directory*, i.e. what a merchant may connect, not 137 shipped clients), API keys, OAuth, sandbox, **webhooks with retry/backoff**. The implemented connectors are the three channel adapters and the Stripe/Terminal card-present path.
- **Observability/NFR** — env-gated Sentry (dynamic import), Prometheus-style `/api/metrics`, health/readiness.
- **Enterprise** — UN M49 global-region coverage, global provisioning.

### Cross-cutting sections ✅
- **§17 Restaurant** — tables/floor plans, KDS, courses, split checks **plus QR scan-to-order (public guest flow), catering orders, and food-cost analysis**.
- **§19 Loyalty/Marketing** — points, rewards, campaigns, segmentation, automated offers.
- **§31 Financial OS** — accounting entries, reconciliation, tax reporting, expenses, COGS, margins.
- **§36 Idempotency** (DB-backed) and **§37 Rate limiting** (hybrid DB + in-memory) **and Fraud detection** (env-tunable risk scoring → ALLOW/REVIEW/BLOCK + alert queue + scheduled retention purge). §37 now extends to the address layer — per-IP telemetry, seven anomaly detectors, an adaptive per-IP ceiling and an edge blocklist — and §39 (Observability) to a measured SLA: the SLO ledger, error budgets, burn alerts and proposed credits described in *Reliability & legal tranche*.
- **Compliance center** — Privacy / GDPR / CCPA / PCI-DSS.

### Depth & production hardening ✅
- **Background job scheduler** — dependency-free in-process tick + job registry (34 jobs: campaigns, payouts, webhook retry, retention purge, low-stock, stored-value & loyalty expiry, **fiscal transmit-pending + backfill-seals, finance daily sweep, agent auto-replenish, franchise royalty close, benchmark snapshot refresh, mesh lease watchdog**, the reliability set **slo.sample, slo.rollup, ip.flush, ip.verdict-refresh, ip.detect, ip.baseline, reliability.purge**, and the payments-operations set for statement backfill, dispute ageing, pre-dispute polling, reserve release and residual accrual), `JobRun` observability, single-leader via `SCHEDULER_ENABLED` **and a session-scoped PostgreSQL advisory lock** (`pg_try_advisory_lock` on a dedicated `connection_limit=1` client, `SCHEDULER_ADVISORY_LOCK` default-on with blank-as-unset) so a rolling deploy or a mis-configured second replica cannot double-run a money-moving job.
- **Real-time SSE** — `/realtime/stream` (JWT via query/cookie/header) bridging `eventBus` to browsers; web hook with shared ref-counted `EventSource` replaces 30s polling (120s fallback poll retained).
- **Web Push (VAPID)** — RFC 8291 (aes128gcm) + RFC 8292 (ES256) implemented natively with `node:crypto` (no `web-push` dep), env-gated; service-worker `push`/`notificationclick` handlers.
- **Media storage adapter** — AWS SigV4 hand-rolled (no SDK); S3 when configured, DB (base64) fallback; MediaAsset routes + library UI.

### Market-dominance subsystems ✅

Each is a pure, unit-tested service + a route module + a page; all ten are driven
by the `globalJobs.ts` scheduler additions.

- **Fiscalisation / e-invoicing** (`fiscalization.ts`, `/fiscal`, Fiscal) — 26
  country regimes plus a `SIMPLE` baseline; canonical document payload → HMAC seal
  → hash-chained document chain with **verify-chain**, sequence-gap detection, ISO
  check digits, TLV/QR blocks, retention windows and a queued transmitter with
  exponential back-off. Bridge availability is env-gated per country.
- **Payment rails + settlement** (`paymentRails.ts`, `settlement.ts`, `/rails`,
  Rails) — IBAN mod-97, ABA routing, sort code, CLABE, BSB, NUBAN, IFSC, VPA,
  CPF/CNPJ, PIX key types, E.164 and till-number validation; a rail routing table
  that picks instant/standard/wire by currency and ceiling with its fee, and
  statement reconciliation that classifies amount/fee/timing/unmatched variances
  and scores batch health.
- **Agentic back-office** (`replenishment.ts`, `/agent`, Agent Ops) —
  service-level safety stock, reorder point, EOQ, pack/minimum rounding, urgency
  scoring and ABC class; cash/line/supplier guardrails trim the least urgent lines
  and report what was deferred; drafts purchase orders that **a human approves**.
- **Vertical solutions** (`verticalSolutions.ts`, `/verticals`, Verticals) — 14
  trade packs declaring fields, settings deltas and register hints; install applies
  the delta, retire reverts only what the merchant has not since edited.
- **Embedded finance** (`embeddedFinance.ts`, `/finance`, Finance) — underwriting
  from the store's own trading history (score, band, limit, decline codes, factor
  breakdown), annuity amortisation, effective-vs-nominal rate, term sheets, and a
  capped daily sweep applied oldest-instalment-first with leftover reported.
- **Agentic commerce** (`agenticCommerce.ts`, `/agents` + public `/wellKnown`,
  Agent Storefront) — JSON-LD Product/Offer/ItemList catalogue, `/.well-known/unifiedpos[/{merchantId}]`
  descriptors, and canonical-JSON HMAC **mandates** with ceiling, TTL, per-line
  price guards and a nonce, evaluated through a specific rejection-code ladder.
- **Store mesh** (`mesh.ts`, `/mesh`, Mesh) — deterministic leader election
  (role → priority → heartbeat → id), membership-hashed terms, leases with takeover
  epochs, `acceptWrite` fencing (STALE_EPOCH/FUTURE_EPOCH/STALE_LEADER/STALE_SEQUENCE), delta-merging
  conflict resolution and a HEALTHY/DEGRADED/ISOLATED roll-up.
- **Franchise** (`franchise.ts`, `/franchise`, Franchise) — percent/tiered/per-item/fixed
  royalty models with agreed exclusions and monthly minimums printed as an
  auditable calculation trail, cost-plus transfer pricing, and consolidated P&L
  with intercompany eliminations, unrealised profit and royalty ageing.
- **Ecosystem** (`appCatalog.ts`, `customFields.ts`, `/apps`, Apps) — 11 catalog
  apps with declared scopes/endpoints/events, write-implies-read scope closure, a
  HIGH/MEDIUM/LOW risk gate that needs an explicit 428 acknowledgement to install,
  show-once revocable tokens, and typed custom fields with edge-strict coercion.
- **Peer benchmarking** (`benchmark.ts`, `/benchmark`, Benchmark) — k-anonymity
  suppression per metric, 5th/95th percentile clipping, injected Laplace noise, and
  a published privacy ledger (cohort size, k, ε, noise, participation) so a
  suppressed cell reads as the model working.

### Competitor-parity build-out ✅

Benchmarked against Square, Shopify POS, Toast, Lightspeed Retail, Erply, Clover,
Revel, Oracle MICROS, ZOHO POS and Aloha. Each item below is a pure (unit-tested)
service plus a route module plus a screen; the gap-by-gap mapping lives in
`docs/COMPETITOR-PARITY.md`.

- **Weighed selling & PLU** (`units.ts`, POS keypad, `/products` barcode lookup) —
  3-decimal quantities for KG/G/L/ML/M, integer enforcement for EACH/PACK, metric
  conversion, EAN-13/UPC-A check digits and GS1-style store scale barcodes
  (leading `2`, PLU in digits 2–6, grams-or-cents value in 7–11).
- **Recipes & depletion** (`recipes.ts`, `depletion.ts`, `/recipes`) — BOM roll-up
  with sub-recipes, waste uplift before costing, yield division, cycle guard and
  depth cap; a sale writes ingredient draws as inventory movements.
- **Promotion engine** (`promotions.ts`, `/marketing` fall-through) — percentage,
  fixed, BOGO, mix-and-match, bundle, quantity-break and daypart mechanics with
  priority-ordered automatic application, a non-stackable short-circuit, and
  proportional per-line allocation reconciled to the cent.
- **Loyalty tiers** (`/loyalty-tiers`, Loyalty Tiers page) — earn rates, tier
  thresholds and audited manual adjustments over the points ledger.
- **Labour** (`labor.ts`, `/labor`, Labor page) — shift hours with unpaid breaks,
  daily-then-weekly overtime, cost at the multiplier, overlap / insufficient-rest
  / over-long / inverted-shift detection, availability violations, coverage gaps,
  SPLH and labour-%, time-off and shift-swap requests, frozen payroll runs + CSV.
- **Tips** (`tipPooling.ts`, `/tips`, Tips page) — per-role pool rules, four
  weighting methods, cent-exact distribution, tip-out to support staff.
- **Quotes & backorders** (`/quotes`, `/backorders`) — estimate-to-order
  conversion, and partial fulfilment that keeps the outstanding quantity visible.
- **Field service** (`/service`, Service Orders page) — appointments with clash
  detection and free-slot search, work orders with labour/part/fee lines and a
  guarded status flow, rentals at hourly/daily/weekly rates with per-line returns,
  condition and a merchant-set late fee.
- **KDS routing** (`kds.ts`, `/restaurant` fall-through) — modifier-then-category
  station routing, per-station grouping, course-at-a-time firing that never
  re-fires a sent item, and ON_TIME / AT_RISK / LATE service levels.
- **Self-service devices** (`/kiosk`, Kiosk page, public `/device/:token`) —
  manager-only pairing with a show-once token, customer-display cart mirroring,
  and a kiosk checkout that reprices server-side and reports the age-check flag.
- **Card-present** (`terminal.ts`, `/terminal`, Terminal page) — reader
  registration and listing, connection tokens, card-present PaymentIntents,
  capture, cancel, refund and tip adjust bounded by the authorised amount.
- **Report builder** (`reportBuilder.ts`, `/reports` fall-through) — a closed
  vocabulary of sources and columns (no string SQL anywhere), `FilterSet`
  operators, grouping with sums, RFC 4180 CSV and cron-scheduled definitions.
- **Channel connectors** — Shopify / WooCommerce / BigCommerce, see Phase 3.

### Payments-operations tranche ✅

Card acceptance existed (§9/§10 payments, Stripe + simulator), but a merchant who
processes real volume needs the operational depth around it — cheaper
interchange on commercial cards, defensible disputes, controlled payouts and a
route to change acquirers. This tranche adds eleven subsystems, each a pure
service + a route module + a screen, and honesty is a design constraint
throughout: no payment facilitation or fund holding, no invented physical
terminals, and no provider field that does not actually exist.

- **Level 2/3 interchange** (`services/levelData.ts`, wired into
  `services/paymentProvider.ts`, `POST /api/processing/level-assess`, Processing
  page) — `buildLevelPayload` assesses a sale against the commercial-card
  qualification rules and returns the level, the payload, what is `missing`, the
  `savingsBps`/`savingsAmount`, a `downgradeTo` and per-brand `prompts`. The
  charge path assembles this once and routes it by connector: **Adyen** takes the
  `lineItems` + `additionalData` tax/invoice/customer fields **natively**, but
  **only a fully-qualifiable payload is sent**; **Stripe** PaymentIntents have no
  Level 2/3 fields, so the summary is recorded as metadata and reported back for
  the pricing screen — the code never pretends a field exists on a provider that
  does not carry it. A line-less Level-3 attempt correctly **downgrades to
  Level 2** rather than claiming a saving it cannot substantiate.
- **Adyen notifications + SCA** (`paymentProvider.ts`, `POST
  /api/webhooks/adyen`) — `computeAdyenHmac` reproduces Adyen's
  NUL-joined/`:`-and-`\`-escaped HMAC-SHA256 (hex-decoded key, base64), and
  `verifyAdyenWebhook` accepts a single notification or a `notificationItems`
  batch and **fails closed** when `ADYEN_WEBHOOK_SECRET` is unset or the
  signature is absent or tampered. `scaRequiredForMandate` forces 3-D Secure on
  the CIT that raises an off-session mandate for EEA/UK cards in EUR (PSD2), and
  `adyenCharge` sets `executeThreeD` for the challenge flow — card-present is
  exempt.
- **Pre-dispute (ethoca-style)** (`services/preDispute.ts`, `routes/preDispute.ts`,
  Pre-Dispute page) — alerts matched to a payment (ARN first, then a heuristic
  score) can auto-refund before a chargeback lands; `POST
  /api/pre-dispute/webhook-secret` mints a **per-tenant signing secret**
  (`MerchantApplication.preDisputeSecretEncrypted`, AES-GCM at rest) that
  `/api/webhooks/pre-dispute/:provider` verifies raw.
- **Channel partners & residual** (`services/partnerOps.ts`, `revenueShare.ts`,
  Partners page) — ISO/agent residual and ISV marketplace share are accrued from
  trading volume, and a partner may carry a **`chargebackFee` / `reservePercent`
  override** (`ChannelPartner` columns) that beats the platform env policy in
  `accrueResidual` — gross → chargeback clawback → after-clawback → reserve held
  → net.
- **Acquirer routing, disputes, payouts, fee programs, tenders, onboarding,
  fleet, cards & processing plans** — `acquirerRouting.ts` (failover health with
  a cooldown a tripped route cannot instantly re-enter), `disputeOps.ts`,
  `payoutPlan.ts` (holiday roll, oldest-first reserve allocation, pinned
  destination), `feePrograms.ts`, `tenderRules.ts` (SNAP cash conversion,
  benefit availability distinguishing explicit-0 from unset),
  `merchantUnderwriting.ts` (KYB, control-person, risk-tier floor),
  `terminalFleet.ts` (SKU catalogue, warranty/RMA policy, lease break-even) and
  `cardLedger.ts`/`receiptCardData.ts` — all covered by their own pure suites
  (360+ vitest cases across fifteen payments-ops files at the close of this build).
- **Scheduler leader guard** — see *Depth & production hardening*: the advisory
  lock makes the single-leader promise hold against a rolling deploy, not just a
  correctly-set env var; `advisoryLockEnabled()` treats blank as unset (default
  true) and `isSchedulerLeader()` is false until the lock is actually acquired.

### Out of scope (by design)
- **§24 Hardware** — physical device drivers.
- **Client SDKs** (JavaScript/Python) — spec-deferred; the REST API + developer catalog are complete.

## Data Model

**191 Prisma models.** Groups: Tenant (Organization, Location, Register, Device, Region, Warehouse), Identity (User, Employee, Role, Permission, EmployeeLocation, TimeEntry), Customer & Loyalty, Catalog (Product, Variant, Category, Brand, ModifierGroup, Modifier, TaxRule), Inventory (Balance, Movement, Batch, SerialNumber, Supplier), Orders (Order, OrderItem, OrderDiscount, OrderTax, OrderFulfillment), Payments (Payment, Refund, Dispute, Payout, Settlement, GiftCard, StoreCredit, **PaymentLink**), Restaurant (Table, Course, **QrToken**, **CateringOrder**), Commerce, Accounting, Notifications, Platform (Webhook, ApiKey, Integration, **JobRun**, **PushSubscription**, **MediaAsset**), Security (AuditEvent, IdempotencyKey, RateLimitCounter, SyncTransaction, **FraudAlert**), Compliance, and the new **Global Expansion** group: FiscalDevice, FiscalDocument, RailAccount, SettlementBatch, SettlementLine, ReplenishmentRun, VerticalInstallation, CreditFacility, LoanRepayment, AgentMandate, MeshFence, FranchiseAgreement, RoyaltyAccrual, AppInstallation, CustomFieldDefinition, CustomFieldValue, BenchmarkSnapshot.

A **Competitor-parity** group adds 27 models: Recipe, RecipeLine, AgeVerification, ShiftSchedule, ShiftSwapRequest, EmployeeAvailability, TimeOffRequest, TipPoolRule, TipDistribution, PayrollRun, TerminalReader, ChannelConnection, ExternalProductMapping, ChannelSyncLog, Quote, QuoteLine, KitchenStation, LoyaltyTier, ReportDefinition, ReportRun, Appointment, WorkOrder, WorkOrderLine, RentalAgreement, RentalLine, KioskSession and Backorder.

A **Reliability & defense** group adds 11: SloTarget, SliSample, SloSnapshot, SloIncident, SlaCredit, UptimeProbe (the SLA evidence), and SecurityEvent, IpWindow, IpVerdict, AnomalyAlert, SecurityBaseline (the network defense). `IpWindow` is keyed on `(ip, bucketStart)` with a unique compound index so the batched flush can upsert, and `SloTarget` on (scope, sli) — the two composite keys the pipeline contends on, which is why both the upsert paths tolerate a concurrent creator.

A **Payments-operations** group adds 24 across three migrations: `ProcessingPlan`, `CardCostLine`, `CardChargeDetail`, `LevelSubmission` (Level 2/3 interchange capture), `CardMethod`, `PaymentMandate` (cards on file + CIT/MIT), `FeeProgram`, `DisputeCase`, `DisputeEvidence`, `PreDisputeAlert` (ethoca-style), `PayoutDestination`, `PayoutPolicy`, `ReserveHold`, `AcquirerCatalog`, `AcquirerRoute`, `MerchantApplication` (carries `preDisputeSecretEncrypted`), `TerminalModel`, `TerminalUnit`, `RmaCase`, `ChannelPartner` (carries the `chargebackFee`/`reservePercent` overrides), `PartnerMerchant`, `ResidualAccrual`, `IsvRevenueEvent`, `TenderPolicy`.

Fourteen migrations live in `packages/server/prisma/migrations/` and are applied by the Docker entrypoint via `migrate deploy` — the baseline `20260907000000_init`, the expansion `20260921120000_global_expansion`, the hardening and storefront steps, then `20261028120000_competitor_parity` (the 27 models above plus the weighed-item, PLU and age-gate columns), `20261028130000_platform_billing`, `20261101120000_reliability_security` (the 11 models above) and the payments-operations chain `20261129000000_payment_processor_depth`, `20261129120000_payment_processor_depth_followup` and `20261130000000_payments_ops_followup` (the 24 models above). The chain applies clean to an empty database, and `prisma migrate diff --from-url <db> --to-schema-datamodel packages/server/prisma/schema.prisma` then prints an empty migration, so the schema and the migrations cannot drift apart unnoticed.

## Server Routes (dual-mounted at `/api` and `/api/v1`)

`auth, inventory, inventory-ops, products, catalog, orders, reports, settings, locations, registers, customers, audit, receipts, webhooks, loyalty, restaurant (+ restaurant-ext: QR/catering/food-cost), accounting, employees, suppliers, purchasing, ai (+ ai-analytics: forecast/anomalies/segments), developer, system, payments, marketing, copilot, enterprise, retail, permissions, devices, commerce, sync, notifications, compliance, fraud, payment-links, public (guest QR ordering), realtime (SSE), push (VAPID), media, **fiscal, rails, agent (replenishment), verticals, finance, agents (agentic commerce), mesh, franchise, apps, benchmark**, and the competitor-parity set **quotes, backorders (mounted on `/orders`), service (appointments/work orders/rentals), labor, tips, terminal, channels, recipes, age-verifications, plus `/reports` (custom builder), `/loyalty` (tiers), `/marketing` (promotion engine) and `/restaurant` (kitchen ops) as fall-throughs**, and the reliability pair **slo** (`GET /slo`, `/slo/observability`, `/slo/latency`, `/slo/history/:sli`, `/slo/incidents`, `/slo/credits`, `/slo/probe/summary`, `/slo/probe/recent` + the incident and credit mutations) and **security** (`/security/overview`, `/config`, `/verdicts`, `/anomalies`, `/blocklist`, `/blocklist.txt`, `/run-detect`, plus pin/unpin of a verdict)`, and the **payments-operations set** **processing** (`/processing`: plans, `POST /estimate`, `POST /level-assess`, statements, cost audit), **cards** (`/cards`: SAQ-A token vault + CIT/MIT `mandates`), **fee-programs** (`/fee-programs`: surcharge / cash-discount / dual-pricing), **tenders** (`/tenders`: SNAP/WIC/FSA/HSA splits, cash-back, cheque acceptance), **disputes** (`/disputes`: representment triage, evidence, packets, outcomes), **pre-dispute** (`/pre-dispute`: ethoca-style alerts + automatic refunds, `POST /webhook-secret` for a per-tenant signing secret — callbacks are raw-mounted), **payouts** (`/payouts`: scheduling, destinations, reserves, retries), **acquirers** (`/acquirers`: multi-acquirer catalogue, routing, failover health), **onboarding** (`/onboarding`: KYB, MCC, owners, decisions), **fleet** (`/fleet`: terminal SKUs, intake, heartbeat, RMA) and **partners** (`/partners`: ISO/agent residuals, ISV marketplace share) — every one `authMiddleware`-guarded (role-gated where mutating) and pinned by `paymentsOpsSurface.test.ts`.

Public (no-auth) surfaces: `/api/payment-links/public/:token` (+ `/pay`), `/api/public/*` guest QR ordering, `/api/agents/public/*` (machine-readable catalogue, mandate verification, order status), `/api/kiosk/*` device bootstrap / heartbeat / cart read (token in the path, scoped per session), `/api/channels/webhooks/:connectionId` (raw body, HMAC-verified), `/api/realtime/stream` (token-authenticated), Stripe webhook at `/api/webhooks/stripe`, **Adyen notifications at `/api/webhooks/adyen`** (raw body; the HMAC is verified against `ADYEN_WEBHOOK_SECRET` and the receiver **fails closed** — an unset secret rejects every notification rather than trusting an unsigned one) and **pre-dispute alert callbacks at `/api/webhooks/pre-dispute/:provider`** (raw body, verified against the tenant's own per-merchant signing secret), the RFC 8615 discovery documents at `/.well-known/unifiedpos` and `/.well-known/unifiedpos/{merchantId}`, and **`POST /api/slo/probe`** — no JWT, but `x-probe-token` must equal `PROBE_TOKEN`, and with no token configured it answers `503` to everything rather than trusting the network. The operational probes `/api/health`, `/api/ready` and `/api/metrics` are reachable without a session on **both** `/api` and `/api/v1`; metrics are gated behind `METRICS_TOKEN` whenever it is set.

## Frontend Pages (85)

Auth/public shell: Login, Register, Reset Password, Legal, **PayLink (`/pay/:token`)**, **GuestOrder (`/order/:token`)**, **Shop (`/shop/:slug`, plus its `/status/:token` view)**, **Platform Login (`/platform/login`)**, **Device (`/device/:token`)** — these render without the merchant Layout, because a customer scanning a QR code, browsing the web shop or tapping a kiosk has no account here; `/admin` sends a signed-out visitor to the operator entrance rather than the merchant form.

Authenticated app: POS, Orders, Inventory, Catalog, **Media**, Labels, Transfers, Purchasing, Suppliers, Customers, Loyalty, Marketing, AI Insights, **Predictive Analytics**, Copilot, Employees, Permissions, Registers, Devices, Hardware, Accounting, Reports, Developer, Webhooks, Enterprise, System, Sync, Notifications, Audit, **Fraud**, Compliance, Settings, Restaurant, **Restaurant Ops (QR/catering/food-cost)**, Retail, Commerce, **Storefront builder (`/storefront`)**, **Delivery (`/delivery`)**, Payments, **Payment Links**, **FX (`/fx`)**, **Subscriptions (`/subscriptions`)**, **Pricing (`/pricing`)**, Receipt.

Competitor-parity screens (11 new): **Quotes (`/quotes`), Backorders (`/backorders`), Loyalty Tiers (`/loyalty-tiers`), Terminal (`/terminal`), Channels (`/channels`), Tips (`/tips`), Labor (`/labor`), Service Orders (`/service`), Report Builder (`/report-builder`), Kiosks (`/kiosks`), Device (`/device/:token`)** — lazy-loaded, grouped in navigation, and translated in every locale.

Operator console: **Admin Portal (`/admin`)** — cross-tenant organizations and users, the plans tenants buy, a recorded-payments ledger, a 12-month platform revenue trend and account lifecycle history; SUPER_ADMIN only, and a SUPER_ADMIN with no organization lands here instead of on a POS screen that could never load.

Market-dominance screens: **Fiscalization (`/fiscalization`), Rails (`/rails`), AgentOps (`/agent-ops`), Verticals (`/verticals`), Finance (`/finance`), AgentStorefront (`/agents`), Mesh (`/mesh`), Franchise (`/franchise`), Apps (`/apps`), Benchmark (`/benchmark`)** — each lazy-loaded, grouped in navigation, and localised in all 17 locales.

Reliability screens (no new pages): the **SLO console lives on SystemPage** (`/system`) — objectives with budget remaining, burn rates, incidents and proposed credits, all read from `/api/slo/*`; the **network-defense console lives on FraudPage** (`/fraud`) as Network tabs — live per-IP windows, anomaly alerts with resolve, verdicts with pin/unpin, the edge blocklist export, and the *effective* policy from `/api/security/config` so an operator sees the thresholds actually in force rather than the ones in a file. The legal suite gained **`/legal/sla`** and **`/legal/msa`**, cross-referenced from Terms and linked in the footer; the SPA client now honours `Retry-After` with backoff (`api/rateControl.ts`) instead of retrying into a 429 wall.

Payments-operations screens (11 new): **Processing (`/processing`)** — pricing/plans with a Level 2/3 data-savings panel that posts `/processing/level-assess` and shows the interchange saving, best-qualifiable level and what is still missing; **Card Vault (`/cards`)** — SAQ-A tokenised cards on file and CIT/MIT mandates; **Fee Programs (`/fee-programs`)** — surcharge / cash-discount / dual-pricing programs; **Tenders (`/tenders`)** — SNAP/WIC/FSA/HSA split-tender config and cheque acceptance; **Disputes (`/disputes`)** — representment cases with evidence packets and outcomes; **Pre-Dispute (`/pre-dispute`)** — ethoca-style alerts, automatic refunds and the per-tenant webhook secret; **Payout Ops (`/payouts`)** — payout scheduling, destinations, rolling reserves and retries; **Acquirers (`/acquirers`)** — multi-acquirer catalogue, routing and failover health; **Onboarding (`/onboarding`)** — merchant KYB, MCC and underwriting decisions; **Terminal Fleet (`/fleet`)** — SKU catalogue, intake, heartbeat and RMA; **Partners (`/partners`)** — ISO/agent residuals and the ISV marketplace share (with the per-partner chargeback-fee / reserve override). All lazy-loaded, grouped under a "Payments" collection in navigation and localised in every locale; `packages/web/test/paymentsOpsA11y.test.tsx` boots the Processing screen in jsdom and runs an axe walk over the Level 2/3 form.

Navigation is grouped into luxury "collections" and fully i18n-localised via `t(labelKey)`: **17 locales** (en master + es, fr, de, pt, ar, zh, hi, tr, ja, ko, vi, id, th, sw, he, fa), including the RTL pair ar/he. `packages/web/test/i18n.test.ts` enforces complete parity — no missing, blank, untagged or whitespace-padded value, and no orphan key — in every one of them.

## Security & Compliance

- JWT + httpOnly cookie sessions, CSRF double-submit, dual-mode auth middleware.
- Organization-scoped isolation, RBAC (OWNER/ADMIN/MANAGER/CASHIER), granular permissions.
- bcrypt password hashing, MFA (TOTP) + lockout, helmet CSP (Stripe widgets allowed), CORS, Zod validation on all inputs.
- DB-backed idempotency + hybrid rate limiting (stricter on `/auth` and `/payments`).
- AES-256-GCM encryption at rest for sensitive fields; PCI-safe tokenised cards (SAQ-A scope — no raw PAN touches the server).
- Immutable audit log; fraud risk scoring with an ops alert queue.
- **Address-level defense** — per-IP telemetry flushed in batches (zero queries on the request path), seven anomaly detectors scored against a learned baseline, verdicts driving an adaptive per-IP ceiling with `Retry-After` on refusal, static allow/block CIDRs applied before any scoring, and an edge blocklist the platform publishes to WAF/CDN. Automated blocking is off by default: a wrong BLOCK denies a real merchant behind a shared NAT, which is exactly what the availability SLI then measures against us.
- **Measured reliability** — availability, p95 latency, payment success and outside-in probe availability are computed over *eligible* traffic only (monitoring endpoints and deliberately-shed 429s are excluded by mutually-exclusive classification, never by subtraction), with error budgets, 14.4×/1h and 6×/6h burn alerts, and SLA credits derived by the same code the legal documents quote.
- **Credential visibility, decided once** — `components/PasswordField.tsx` is the only place in the app that masks an input. Every typed secret (sign-in passwords, new and reset passwords, a PIN being created, SSO client secrets, channel tokens, delivery API keys, webhook signing secrets, an operator-issued temp password) is masked by default with an in-field eye so the typist can check their own keystrokes; nothing reveals itself unprompted, and the reveal control is `type="button"` so pressing it can never submit the form. Fields that only *authenticate* an already-locked till (the POS lock screen and the unlock/"Current PIN" boxes) deliberately keep no reveal: those codes are typed on an open shop floor. Browser hints travel with the field (`current-password` on sign-in, `new-password` on creation) so a password manager offers the right credential instead of fighting the user.

## Register drawer locks (per-cashier isolation)

- **Individual PIN** per employee (`Employee.registerPin`, bcrypt-hashed, never
  returned): 4–8 digits, repeats (`1111`) and straight runs (`1234`) rejected;
  rotation requires the current PIN, so an unattended screen cannot be hijacked.
- **Handover lock** on `RegisterSession` (`locked`, `lockedAt`, `lockReason`,
  `lockedCount`). `middleware/registerAccess.ts` gates 6 order routes + 3 payment
  routes: a locked session cannot create, discount, hold, cancel, refund, void or
  settle anything (HTTP 423). Closing a drawer also requires unlocking first.
- **Occupancy**: `POST /registers/open` refuses a register holding another cashier's
  session (`OCCUPIED` / `LOCKED_TO_OTHER`), scoped to the caller's organization; a
  cashier may not even open a drawer they have no PIN to lock again.
- **Idle auto-lock** — org policy `StoreSettings.registerIdleLockMinutes` (default 5,
  supervisor-editable); the POS arms it and calls `POST /registers/lock`, so the
  server, not the browser, decides. A cashier with no PIN is never trapped.
- **Brute force** — 5 wrong PINs freezes the PIN for 5 minutes (`423 PIN_COOLDOWN`)
  plus a shared DB rate limiter keyed by employee (12/min on both PIN endpoints).
- **Supervisor escape hatches** (all audited): `GET /registers/sessions/active`,
  force unlock, force close, PIN reset. Cashiers never see a colleague's identity —
  only that a register is "in use".
- **POS UI** — `useRegisterLock` + `RegisterLockScreen` (full-screen PIN pad), real
  register name in the header, manual "Lock register", and RegistersPage with PIN
  setup, lock/unlock, occupancy column and the supervisor drawer console.

## Testing

- `vitest` suites in each package's `test/` folder (excluded from the production `tsc` build).
- **Pure unit coverage**: moneyMath (FIFO gift-card/store-credit), currencies, crypto (AES-GCM), payment provider + Stripe webhook signature, email, payment methods, escpos, i18n parity, product types, **aiEngine** (regression/forecast/anomaly/RFM), **fraud** (`scoreFraud` verdicts + thresholds), **scheduler** (registry, overlap guard, success/failure capture), **registerAccess** (PIN strength, hash/verify, freeze arithmetic, idle window, occupancy verdicts, sales gate).
- **Market-dominance unit coverage** (10 further suites, all pure, no database): `fiscalization` (canonical payload → seal → chain breakage, sequence gaps, TLV, retention, back-off, bridge env matrix), `paymentRails` (IBAN/ABA/CLABE/CPF/CNPJ/NUBAN/IFSC/VPA/BSB vectors, rail choice), `settlement` (variance classification, tolerance, duplicates, batch health), `replenishment` (z-scores, safety stock, EOQ, pack rounding, guardrail trimming, supplier roll-up), `embeddedFinance` (annuity + amortisation to the cent, underwriting decline codes, term-sheet monotonicity, sweep allocation), `mesh` (election determinism, quorum, fencing, lease takeover, conflict merge), `franchise` (banded royalty with auditable steps, exclusions, transfer pricing, consolidation eliminations), `benchmark` (percentiles, clipping, injected Laplace draw, k-suppression, participation), `agenticCommerce` (canonical JSON, sign/verify/tamper, every rejection code, JSON-LD shape), `customFields` (slug/definition validation, per-type coercion, scope closure, token issue/verify).
- **Competitor-parity unit coverage** — `packages/server/test/parityServices.test.ts` (100 tests) pins the money- and stock-critical pure services: quantity normalisation and UoM conversion, weighed pricing, GTIN/EAN-13/UPC-A and store scale-barcode decoding, tip allocation to the cent (largest remainder, zero drift), promotion planning with non-stackable short-circuit and proportional discount allocation, recipe roll-up (depth cap, cycle guard, waste uplift, sub-recipe precedence), depletion draws, margin, age-gate verdicts, KDS station routing / course fire / SLA, daily-then-weekly overtime, shift conflicts, availability, coverage, and report-builder validation / grouping / RFC 4180 CSV. `packages/web/test/posOffline.test.ts` (10 tests) pins the register's offline queue: write-before-send, `Idempotency-Key`, transport/5xx/401/4xx handling, oldest-first replay and the no-resurrection rule.
- **Live route smoke** — `npm run smoke:global` (`scripts/smoke-global.mjs`) registers a throwaway tenant against a running server and walks all ten subsystems end to end: fiscal device + seal + `chain/verify`, rail validation + settlement reconciliation, a replenishment run, a vertical pack through its 428 confirmation gate, underwriting + quote, app install + token verify + custom field values, a signed mandate verified (and a tampered one rejected 401) on the public surface, mesh claim/heartbeat/commit with an invented-epoch write fenced off at 409, a franchise agreement + accrual + consolidation, and the benchmark cohort endpoints. A new **payments-operations walk (section 11)** signs in anonymously to confirm the 401 guard, then reads `/processing/overview`+`/plans`+`/estimate`, asserts `POST /processing/level-assess` returns a numeric `savingsAmount` with a `missing` array and a `worthCollecting` verdict, and touches `/cards/overview`+`/mandates`, `/fee-programs`, `/tenders/config`+`/catalogue`, `/disputes/overview`, `/pre-dispute/overview`, `/payouts`, `/acquirers`+`/catalogue`, `/onboarding/summary`, `/fleet/summary`, `/partners` and mints a `POST /pre-dispute/webhook-secret`. It paces itself on 429s, so a run takes a few minutes.
- **DB-gated integration**: `moneyPath.integration.test.ts` exercises the payment-link charge → PAID transition and gift-card deduction against a real DB. Skipped unless `RUN_DB_TESTS=1` with a disposable `DATABASE_URL`.
- **Reliability & defense unit coverage** — `slo.test.ts` (objectives, error-budget arithmetic, the credit ladder including the §7 latency remedy), `sloPipeline.test.ts` (sample → snapshot → burn alert, target bootstrap including the concurrent-creator race, and the payment objective counting *terminal answers* rather than approvals, driven through a real simulated decline), `observability.test.ts` (the four measurement classes are mutually exclusive; probe and shed traffic cannot move the SLI; a latency budget between histogram bounds is still honoured; an issuer decline is not a platform failure and ten of them cannot arm the paging rule), `payments.test.ts` (the classifier itself: a refusal carrying a `decline_code` is an answer, a gateway that never answered is ours), `ipTelemetry.test.ts` (buffer→flush batching with zero per-request queries, verdict escalation and decay, the refresh-pacing floor while the database is down, and that awaited callers always get a real read), `ipAnomaly.test.ts` (all seven detectors against their thresholds), `adaptiveRate.test.ts` (ceiling as a function of in-flight load and event-loop lag, floors and clamps), `ipRanges.test.ts` (IPv4/IPv6 CIDR parsing and matching, allowlist precedence), `routing.test.ts` (every probe on both API prefixes, doubled-slash normalisation, JSON-not-HTML 404s — supertest against the exported app, no database), and on the web side `legalContract.test.ts` (every figure the SLA and MSA text quotes asserted against the server's own defaults, and the §2 measurement clauses read back against the source that implements them), `credentialVisibility.test.ts` (no surface hand-rolls a masked input any more, what the shared component promises is pinned — masked until asked, a toggle that cannot submit, an accessible name in both states, RTL-safe anchoring, label association, correct `autoComplete` — and the PIN boxes that must stay hidden are pinned as hidden) and `rateControl.test.ts` (`Retry-After` parsing and backoff).
- **Live evidence, not only unit tests** — `node scripts/smoke-test.mjs` (27 checks with an operator session plus a probe and metrics token, 8 without any credentials: liveness/readiness, the public status page, the unauthenticated *refusals* on metrics / probe ingest / SLO / security / platform, then the authenticated read-back of the SLO console, of the operator console (roster with signup date and last sign-in, cross-tenant search, change log, fault log), the tenant-insight pair, the scrape-credential gate, the five SLA measurement classes, and a `201` probe ingest — body predicates apply only to 2xx, so an endpoint that is correctly locked cannot fail the run) and `node scripts/outside-in.mjs --ingest` (13 checks from outside the perimeter, with one declared CRITICAL set gating both the exit code and the `ok` flag written to the probe ledger). Both were run against the live dev server for this revision: 16/16 and 13/13, with a metrics exposition carrying the measurement classes, 48 `pos_slo_*` and 7 `pos_security_*` samples and no illegal values. The operator-console additions were then run against the deployed production build (26/26 with an operator session, 8/8 with no credentials at all), and the gate's *judgement* was proved against a stub origin in three modes: an operator session passes 27, a valid non-operator session skips 14 and still exits 0, and a planted fault — a search that only filters the current page, a change log answering 500 on an orphaned tenant row, an insight endpoint handing the operator token a usable tenant session — fails 3 and exits 1. A check that cannot fail is not evidence, which is why the negative mode exists. The payment classification was also watched end to end on that server rather than only in a unit test: a throwaway tenant (cleaned up afterwards by `scripts/cleanup-smoke-tenants.mjs`) charged a payment link with a card the processor refuses, the API answered `402`, and the exposition moved `pos_payments_total 1` / `pos_payments_by_outcome{outcome="declined"} 1` with `pos_payment_failures_total` still `0` and `pos_alert{name="payment_failures"} 0` — a refused card on a healthy platform, exactly as SLA §1 describes it. The same link then approved normally and only `succeeded` joined the outcome series.
- **Payments-operations unit coverage** — fifteen pure/near-pure server suites (360+ cases) pin the new services without a database: `payoutPlan`, `acquirerRouting`, `merchantUnderwriting`, `terminalFleet`, `tenderRules`, `preDispute`, `revenueShare`, `partnerOps` (including the per-partner chargeback-fee / reserve override beating the env policy), plus this build's `paymentsOpsSurface.test.ts` (25 — walks each of the eleven routers' layer stack and asserts every route runs `authMiddleware`, with the mutating ones also role-guarded — `requireRole` now carries a `roleGuard` marker so the structural check survives esbuild name-stripping), `paymentsOpsFollowup.test.ts` (12 — `scaRequiredForMandate`, `computeAdyenHmac`/`verifyAdyenWebhook` including the fail-closed and batch cases, `buildLevelPayload`/`levelSavings*`/`suggestCommodityCode` including the L3→L2 downgrade), `paymentProviderNetwork.test.ts` (14 — fetch-mocked Adyen charge/capture/refund + native Level 2/3 lineItems assembly, and the customer/attach/detach/setupIntent/retrieve vault paths across all three connectors), and the extended `scheduler.test.ts` (`advisoryLockEnabled` blank-as-unset matrix, `isSchedulerLeader` default). On the web side, `packages/web/test/paymentsOpsA11y.test.tsx` (3) is the repo's first component test — jsdom + @testing-library/react + axe-core render the Processing screen with its API client stubbed, assert every Level 2/3 control is programmatically labelled, and run an axe walk that fails on any serious/critical violation (it caught and forced the fix of an unlabelled month input).
- Coverage gate (`npm run test:coverage`) scoped to the money-critical **and** reliability modules; thresholds ratcheted to 88/77/90/90 (statements/branches/functions/lines), currently 90.9/77.6/94.3/93.3 overall — `sloPipeline.ts` 99.0/90.9, `adaptiveRate.ts` 99.1/96.5, `ipTelemetry.ts` 90.1/75.9, `observability.ts` 94.8/86.4, and `paymentProvider.ts` back up to 76.3/62.1 after `paymentProviderNetwork.test.ts` (fetch-mocked Adyen + Stripe/vault paths).

```bash
npm test                                              # pure suites (DB-gated file skips)
RUN_DB_TESTS=1 DATABASE_URL=postgresql://... npm test # include the money-path integration suite
npm run test:coverage                                 # coverage gate
npm run config:parity                                 # every knob read = every knob forwarded + documented
npm run metrics:contract                              # every metric named in the alert rules is exported
npm run smoke                                         # 27 checks with creds, 8 without
node scripts/outside-in.mjs --ingest                  # 13 checks from outside the perimeter
```

## Deployment

### Production (Docker — recommended)
Multi-stage `Dockerfile` (API + built SPA in one image) and `docker-compose.yml`
(app + PostgreSQL 16). The entrypoint runs `prisma migrate deploy` on boot.

```bash
cp .env.example .env    # POSTGRES_PASSWORD, JWT_SECRET, ENCRYPTION_KEY, CORS_ORIGIN, + optional STRIPE_*/AWS_S3_*/VAPID_*/LLM_*/SENTRY_*/METRICS_TOKEN
docker compose up --build -d
# http://localhost:3001 · health /api/health · readiness /api/ready
```

Deploy the same image to any Docker host (Render, Railway, Fly.io, VPS, ECS,
Cloud Run). Set the `.env.example` vars in the host's secret store.

**Env-gated adapters** run in deterministic simulator/no-op mode when their keys
are absent, so the app is fully functional out of the box:
- Payments — `STRIPE_SECRET_KEY` (else simulator).
- Media — `AWS_S3_BUCKET` + credentials (else DB storage).
- Web Push — `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` (else disabled).
- LLM Copilot — `LLM_API_KEY`/`OPENAI_API_KEY` (else deterministic fallback).
- Observability — `SENTRY_DSN`, `METRICS_TOKEN`.
- Reliability — `PROBE_TOKEN` (probe ingest answers `503` until it is set, so an unset token cannot become an open write endpoint), `SLO_*` objectives, `ADAPTIVE_RATE_ENABLED`, `IP_AUTO_BLOCK` (off unless set true), `IP_ALLOWLIST_CIDRS`/`IP_BLOCKLIST_CIDRS`.
- Scheduler — `SCHEDULER_ENABLED` (default true; enable on exactly one instance), `SCHEDULER_TICK_MS`.

### Local development
```bash
npm install
npx prisma generate --schema=packages/server/prisma/schema.prisma
npm run db:push          # or db:migrate / db:deploy with migration files
npm run db:seed          # dev only — refuses when NODE_ENV=production
npm run dev              # API :3001 + Vite :5173
```

### CI
`.github/workflows/ci.yml` typechecks/builds all packages, builds the Docker
image, runs `npm test`, and validates the Prisma schema against an ephemeral
Postgres on every push and pull request. The reliability tranche adds the
`config:parity` and `metrics:contract` gates, an `npm audit` / dependency-review
step, `.github/workflows/outside-in.yml` (a scheduled probe run from a runner
outside the perimeter, ingesting into the probe ledger) and Dependabot updates
for npm and GitHub Actions.

## Conclusion

Every in-scope segment of the 54-part specification is implemented across
backend, database and frontend, and the platform depth items (scheduler,
real-time, push, AI statistics, media storage, fraud detection, versioning,
payment links, QR/catering/food-cost) are complete and verified green. On top of
the specification, the ten market-dominance subsystems (fiscalisation, payment
rails + settlement, agentic replenishment, vertical packs, embedded finance,
agentic commerce, store mesh, franchise consolidation, partner-app ecosystem,
peer benchmarking) are implemented end to end — pure services with unit tests,
route modules, scheduler jobs, pages and navigation.

A third layer is not in the specification at all, and it is what turns the other
two into something a customer can buy: measured reliability with a contract around
it — published objectives with error budgets and burn-rate alerts, credits the code
itself computes, per-address defense that adapts under attack, and evidence
gathered from outside the perimeter. Its figures are asserted against the SLA and
MSA texts in tests, so a promise and the mechanism that keeps it cannot drift
apart, and the nine defects found while producing and documenting that evidence are
recorded above rather than quietly fixed.

A fourth layer, the **payments-operations tranche**, takes card acceptance from
"the charge works" to "the money is optimised and defensible": Level 2/3
interchange assembled once and routed correctly per provider (Adyen native,
Stripe metadata — never a field that does not exist), an HMAC-verified Adyen
receiver that fails closed and forces SCA on the first mandate, ethoca-style
pre-dispute alerts signed per tenant, defensible disputes and controlled
payouts, per-partner fee/reserve overrides, and a scheduler whose single-leader
guarantee now holds against a rolling deploy behind a PostgreSQL advisory lock.
Eleven subsystems, each with a pure service, a guarded route module, a screen and
a test — 360+ payments-ops tests, and the repo's first axe-core accessibility
suite over the money-moving forms.

The artifact is buildable, horizontally scalable and deployable; remaining tasks are operational (host,
secrets, live payment/email/S3/push providers, TLS/CDN, backups, compliance
attestations) plus the intentionally out-of-scope hardware drivers and client
SDKs.
