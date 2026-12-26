# Global Launch Checklist — Unified POS

Everything that must be true before the first paying merchant in the first
country, and before each additional region. Technical evidence already
produced by the codebase is linked inline; the remaining items need a human
decision, a signature, or money.

Legend: `[ ]` open · `[x]` done · Owner = who must act · Lead = realistic lead time.

## 0. Technical readiness (evidence already on file)

| Area | State | Evidence |
| --- | --- | --- |
| Feature completeness | All blueprint + hardening modules implemented | `IMPLEMENTATION_STATUS.md` |
| Unit/integration tests | 1,265 passed / 19 DB-gated skipped across 55 suites (52 run + 3 needing Postgres); tenant-isolation suite 16/16 against real Postgres | `npx vitest run`, `packages/server/test/` |
| Coverage gate | 93.1% statements / 82.1% branches / 94.7% functions on the money-critical **and** reliability modules; thresholds ratcheted to 88/77/90/90 so a regression in the SLA arithmetic fails CI | `npm run test:coverage`, `vitest.config.ts` |
| Typechecks & build | Server + web `tsc` clean, production Vite build green | CI `ci.yml` |
| Configuration parity | Every `SLO_*`/`IP_*`/`ADAPTIVE_*`/`ANOMALY_*`/`ALERT_*`/`PROBE_*` knob the server reads is also forwarded by `docker-compose.yml` and documented in `.env.example` | `npm run config:parity` (CI gate) |
| Alerting contract | Every metric named in the Prometheus rules is actually exported — a wrong name there does not error, it silently never fires | `npm run metrics:contract` (CI gate) |
| **SLA is measurable, not claimed** | Availability / p95 latency / payment-success / outside-in probe objectives computed from minute samples over a 30-day window with error budgets, 14.4x-1h + 6x-6h burn alerts and a published credit ladder; monitoring + rate-limit-refused traffic excluded exactly as `/legal/sla` §2 promises, and payment success measured as *terminality* so a card its issuer refuses counts as an answer rather than a failure, as §1 states | `services/slo.ts`, `sloPipeline.ts`, `observability.ts`; pinned by `slo.test.ts`, `sloPipeline.test.ts`, `observability.test.ts`, `legalContract.test.ts` |
| Network defense | Per-IP telemetry with zero per-request queries, seven anomaly detectors against a learned baseline, cached verdicts feeding an adaptive per-IP rate ceiling, `Retry-After` honoured by the client, WAF/CloudFront edge lists | `services/ipTelemetry.ts`, `ipAnomaly.ts`, `adaptiveRate.ts`; `deploy/aws/waf-*.json` |
| Outside-in monitoring | TLS/DNS/latency/auth-posture checks run from a network the platform does not control, ingested as probe evidence (fail-closed without `PROBE_TOKEN`). Only checks in one declared `CRITICAL` set gate the exit code and the reported `ok` flag — a run that could not reach the API can no longer write a green row | `scripts/outside-in.mjs`, `.github/workflows/outside-in.yml` |
| HTTP surface contract | Both prefixes serve every operational probe (`/api` and `/api/v1`; the probes are app-level routes, so the router alias loop originally missed all three), duplicated leading slashes are collapsed so `//api/…` can never answer the SPA shell with a 200, and every unmatched API route returns JSON naming the method and path. Nine supertest tests, no database required | `packages/server/test/routing.test.ts` |
| Live smoke gate | 27 checks with an operator session plus a probe and metrics token, 8 with nothing supplied: liveness/readiness and the public status page, then the **refusals** (unauthenticated `/api/metrics`, `/api/slo/probe`, `/api/slo`, `/api/security/overview`, `/api/platform/overview` must be 401/403/503 — body predicates apply only to 2xx, so a correctly locked endpoint cannot fail the run), then the authenticated read-back of the SLO console, live counters, latency, SLI history, incidents, defense overview/policy/blocklist, the operator console (roster with signup date and last sign-in, cross-tenant search, change log, fault log), the tenant-insight pair that proves an operator session cannot reach tenant data, the scrape-credential gate and the five SLA measurement classes, and a `201` probe ingest. A valid session with the wrong role prints skipped rather than failing the gate. Anything needing credentials is printed as skipped with the variable that enables it | `node scripts/smoke-test.mjs` |
| Legal documents | SLA, MSA, DPA, Terms, Privacy shipped in-app with correct precedence and cross-references; the numbers in `/legal/sla` are asserted against the code's own defaults | `packages/web/src/data/legal.ts`, `packages/web/test/legalContract.test.ts` |
| Schema migrations | Migrations apply to an empty PostgreSQL 16 database, then `migrate diff` exits 0 (no drift); CI `db-validate` re-proves it on every push | `packages/server/prisma/migrations/`, `DEPLOYMENT.md` §5 |
| Competitor parity | Weighed selling/PLU, recipes + depletion, promotions, loyalty tiers, labour + payroll, tip pooling, quotes/backorders, field service, KDS routing, kiosks, card-present, report builder, retailer connectors — each with unit tests | `docs/COMPETITOR-PARITY.md`, `parityServices.test.ts`, `posOffline.test.ts` |
| Security review | L3 deep review 0 findings on `main` | pre-push gate, Qoder security |
| Production config gate | Boot **refuses** with `STRICT_PROD_CONFIG=true` on weak/missing config (proved 2026-09-22: 2 errors → exit 1; clean config → boots) | `packages/server/src/services/productionConfig.ts` |
| Load capacity (single instance, prod mode) | 3,000/3,000 requests, 0 failures, ~725 req/s; floor-plan API p95 ≈ 102 ms under 50-way concurrency | `node scripts/load-test.mjs --base http://<host> --concurrency 50 --requests 60` |
| Abuse protection | Global limiter verified live (single-IP flood correctly throttled at 100 req/min); health probes exempt; adaptive ceiling reduction + `Retry-After` on refusal | `packages/server/src/middleware/rateLimiter.ts`, `services/ipTelemetry.ts` |
| Backups | `pg_dump` custom-format backup + **restore drill comparing 126 tables / 11k+ rows → PASS** | `node scripts/backup.mjs && node scripts/restore-drill.mjs` |
| Referential integrity | FK-orphan audit tool (found & fixed 39 dev-DB orphans) | `node scripts/integrity.mjs` |
| Secrets | Production secrets kit generated (per-region JWT + encryption keys, metrics token, DB password) — stored OUTSIDE the repo | Desktop `Unified POS Production Secrets.txt` → password manager, then delete |
| Demo-data safety | Seed refuses to run in production without `ALLOW_PROD_SEED=true` | `packages/server/src/db/seed.ts` |
| Multi-currency / SSO / i18n / RTL / a11y | Hardening tranche shipped | commit `cdf6b63`, User Manual §32.11–32.13 |

## 1. Accounts & credentials — Owner: CEO/ops — Lead: 1–2 weeks

- [ ] Domain(s) + TLS (per region, e.g. `us.pos.app`, `eu.pos.app`) — buy today.
- [ ] Cloud account (pick ONE to start: Fly.io/Render/Railway single region, or AWS ECS per `deploy/aws/`).
- [ ] Managed Postgres (RDS/Neon/Supabase) + **PgBouncer** pooler; set the kit's `POSTGRES_PASSWORD`; nightly automated snapshots ON.
- [ ] Stripe **live-mode approval** (business registration needed first) + `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`.
- [ ] Stripe **Terminal** enabled on the account (card-present is a separate activation) and at least one reader per register; the register's tip-adjust flow is capped at Stripe's 20% over-authorisation limit. Without keys the module runs a simulator, so `GET /api/terminal/provider` must read `stripe` before card-present goes live.
- [ ] Storefront/channel credentials per connector — Shopify (admin token + webhook secret), WooCommerce (key/secret), BigCommerce (token) — plus the HMAC secret used to verify `POST /api/channels/webhooks/:connectionId`.
- [ ] Local rails per launch market (Flutterwave/DPO/Paystack/M-Pesa/…): partner contracts and API credentials. **Code validates the identifiers; only a signed agreement moves the money.**
- [ ] Transactional email: Resend/SendGrid account + verified sending domain (SPF/DKIM/DMARC) → `RESEND_API_KEY`/`SMTP_*`, `EMAIL_FROM`, `APP_BASE_URL`.
- [ ] S3-compatible bucket + keys for media (`AWS_S3_*`) or accept DB-stored media at first.
- [ ] Sentry account → `SENTRY_DSN`; uptime monitor (BetterStack/healthchecks.io) hitting `/api/health` + `/api/ready`.
- [ ] VAPID keys: generated locally for dev; for production regenerate on the deployed host (`POST /api/push/vapid-keys`, OWNER) with a real `VAPID_SUBJECT` email.
- [ ] All secrets pasted into the host's secret store from the kit file — **never committed**; delete the kit file after import.

## 2. Legal, fiscal & compliance — Owner: lawyers/local consultants — Lead: 1–6 months per market

- [ ] Terms of Service, Privacy Policy, Cookie Policy, DPA reviewed **per launch jurisdiction** (GDPR, Kenya DPA, Nigeria NDPR, POPIA, LGPD…). Current texts ship in-app but need counsel sign-off.
- [ ] Fiscal registrations, per country — the app emits compliant documents but cannot register you:
  - [ ] KSA: ZATCA Phase 2 certified solution/provider contract.
  - [ ] KE: eTIMS generator/controlled-device agreement.
  - [ ] MX: SAT PAC provider. BR: NFC-e SEFAZ authorizer. IN: GST e-invoice IRN provider (etc. per §32.1 regime you enable).
  - [ ] DE TSE device, IT SdI channel, PL KSeF certificate… as demanded per market.
- [ ] Data-residency mapping: which tenant countries live in which region (`deploy/regions/*.env.example`).
- [ ] PCI scope confirmed SAQ-A (Stripe Elements only — never proxy raw PANs; enforced by design).
- [ ] SCA/3DS enabled per region (EU PSD2 requires it — Stripe handles it once configured).
- [ ] Franchise/enterprise SSO: one real-world integration test against Okta or Entra ID before selling it.

## 3. Operational readiness — Owner: you + first on-call hire — Lead: 2–4 weeks

- [ ] Staging environment on the actual host, running the same image (Dockerfile → ECS/Fly).
- [ ] `STRICT_PROD_CONFIG=true` set on every production task/service (gate proven above).
- [ ] Scheduler leader rule: exactly ONE instance with `SCHEDULER_ENABLED=true` (documented in `.env.example`; enforce in task defs).
- [ ] Backup schedule: nightly `pg_dump` (host-managed or `scripts/backup.mjs` on cron) shipped to off-region storage; **`scripts/restore-drill.mjs` monthly, restore time under 30 min proven**.
- [ ] Rollout: blue/green or rolling deploys via `deploy.yml`; one-click rollback rehearsed (`DEPLOYMENT.md` §13).
- [ ] On-call rotation + alert routing (Sentry → Slack/WhatsApp; uptime monitor → phone).
- [ ] Rate-limit tuning decision: per-IP ceilings are sane defaults (100/min API, 30/min login) — document any per-customer exceptions.
- [ ] **The objectives are a business decision, not a default.** The shipped targets — 99.9% availability, 99% of eligible requests inside the 400 ms p95 budget (`SLO_LATENCY_P95_MS`), 99.5% payment success, over a 30-day window — are exactly what `/legal/sla` promises and what the credit ladder pays against. `SLO_*` overrides live in one place and `legalContract.test.ts` fails when the document and the code disagree: decide the promise before you change a knob.
- [ ] Payment objective wording agreed with the commercial promise: SLA §1 counts a card its issuer refuses as a terminal answer, so declines spend no error budget and never arm `ALERT_PAYMENT_FAILURES` (that rule reads infrastructure loss only, and declines are reported apart in the payment outcomes at `/api/metrics`). If your contract instead promises an *approval* rate, that is a different SLI and has to be written into §1 before launch — `legalContract.test.ts` fails the build whenever the document and the arithmetic disagree.
- [ ] Alert routing for the two burn-rate thresholds: `SLO_BURN_FAST` (14.4× over 1h) → page, `SLO_BURN_SLOW` (6× over 6h) → ticket. Load `deploy/observability/prometheus-rules.yml` on the real scraper, confirm the `pos_slo_*` and `pos_security_*` series arrive, and prove at least one alert reaches the on-call channel.
- [ ] SLA credit process: who reads `GET /api/slo/credits` at month close, and the refund path that actually applies them (Stripe refund or credit note). A credit the system proposes and nobody issues is still owed.
- [ ] Evidence retention: `RELIABILITY_RETENTION_DAYS` (default 120) must outlast the 30-day measurement window **plus** claim-settlement time — purging minute samples before a dispute closes leaves the decision unprovable.
- [ ] Outside-in probes scheduled from somewhere the platform does not control: `outside-in.yml` (or a second-region cron) with `PROBE_URL` set to the real hostname, `PROBE_TOKEN` in the runner's secrets, `PROBE_REQUIRE_HTTPS=1` and `PROBE_EXPECT_METRICS_AUTH=1`. A localhost probe says nothing about the DNS → WAF → CloudFront → origin path a customer actually walks.
- [ ] Adaptive-limiting posture: `ADAPTIVE_RATE_ENABLED=true` ships on and `IP_AUTO_BLOCK` ships **off** — the platform throttles rather than refuses until a human pins a verdict or the repeat-offence count escalates. Switching auto-block on is a false-positive decision: a wrong BLOCK denies a real merchant behind a shared NAT, which is precisely what the availability SLI measures. Put your own egress and monitoring ranges in `IP_ALLOWLIST_CIDRS` **and** the `unified-pos-allowed-ipv4` edge set first (the allowlist must win).
- [ ] Edge enforcement: apply `deploy/aws/waf-*.json` + `cloudfront-distribution.json` (and scope the ALB security group to CloudFront only), then schedule `node scripts/sync-ip-blocklist.mjs --target=waf` every few minutes so app verdicts are enforced before traffic reaches Node. A sync that silently stops is degraded protection, not an outage — the in-process limiter keeps working and nothing will notice, so its non-zero exit must page.
- [ ] `scripts/integrity.mjs` scheduled weekly (orphan detector).
- [ ] Support plumbing: in-app "Getting Help" → a real inbox/ticketing; refund policy workflow rehearsed with Stripe test cards then live.
- [ ] Payments operations posture — a decision, not a default (all knobs in `.env.example` §Payments operations):
  - [ ] `PREDISPUTE_WEBHOOK_SECRET` issued and pasted at the alert provider (Ethoca/Verifi/RDR channel). Unset, the ingest endpoint answers **503** by design — alerts silently never arrive. Confirm one test alert lands end-to-end in staging.
  - [ ] Auto-refund stance decided: `PREDISPUTE_AUTO_REFUND_ENABLED` ships **off** — every alert queues for a human. Turning it on is a money decision bounded by `PREDISPUTE_AUTO_REFUND_THRESHOLD` and the `PREDISPUTE_HARD_CAP` the code enforces regardless of config.
  - [ ] Dispute deadlines verified on the scheduler leader: `disputes.deadline-alerts` / `predispute.alert-sweep` / `payout.retry-sweep` / `reserve.release-sweep` / `fleet.heartbeat` / `partners.*` / `kyb.recheck-sweep` only run where `SCHEDULER_ENABLED=true` — a missed represent window is lost money that no error log will explain.
  - [ ] Acquirer routing set deliberately (`ACQUIRER_STRATEGY` + failover thresholds) and the cooldown rehearsed: force one acquirer to fail `ACQUIRER_FAILURE_THRESHOLD` times in staging and watch traffic move and heal.
  - [ ] KYB gating agreed with whoever reviews applications: `KYB_AUTO_APPROVE_ABOVE` / `KYB_REVIEW_BAND` decide who is approved by arithmetic; `KYB_REQUIRE_OWNER_VERIFICATION=true` makes owner ID a hard block (fraud-onboarding is charged back to the ISO, not the network).
- [ ] Demo-data policy: production databases never seed (`ALLOW_PROD_SEED` guard); first real merchant created via Register.

## 4. Go-live gates — do not open signup until ALL are ✅

- [ ] One real pilot merchant trading in one country end-to-end (sale → payment → receipt → fiscal queue → settlement reconciliation).
- [ ] Load test re-run against staging at expected 6-month traffic: `node scripts/load-test.mjs --base https://staging… --concurrency 100 --requests 100`.
- [ ] Restore drill passed on the *hosted* database, not just locally.
- [ ] Email deliverability: reset email lands in Gmail/Outlook inboxes (DKIM aligned).
- [ ] Legal docs signed off for the launch country.
- [ ] Stripe live mode: one real charge + one real refund executed.
- [ ] Kill switch rehearsed: `deploy.yml` rollback + DB PITR restore on 5-minute notice.
- [ ] `npm run smoke` **and** `node scripts/outside-in.mjs --ingest` green against the *staging hostname* (not localhost) with credentials and `PROBE_TOKEN`, immediately before signup opens.
- [ ] A refusal observed end-to-end: drive one client past its ceiling and confirm the API sends `Retry-After` and the SPA backs off instead of hammering (`packages/web/src/api/rateControl.ts`). The 429 path is the code you meet during an incident; untested here means discovered in production.
- [ ] One SLO alert proven to fire: breach an objective deliberately in staging (inject 5xx, or raise the target above what is observed) and confirm it arrives in `/api/slo` **and** in the on-call route, then clear it. An alert rule that has never fired is a hypothesis, not a control.

## 5. Expansion (after region 1 is profitable)

- [ ] Region 2 + 3: copy `deploy/regions/eu.env.example` / `apac.env.example` into the host dashboard with the kit's per-region secrets; residency routing for new signups by country.
- [ ] Per-market fiscal activation in Settings → Fiscal, one regime at a time, with the provider contract for that regime signed (§32.1 of the User Manual describes what the app expects).
- [ ] Enterprise features (SSO/SCIM, franchise consolidation, benchmark cohorts) sold only after the first real integration test of each.
