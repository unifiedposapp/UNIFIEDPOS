# Deployment Runbook — Unified POS

This runbook covers taking the Unified POS monorepo from source to a production,
globally-deployable service. The application ships as a **single container** that
serves both the Express API (`/api/*`) and the built React SPA from one origin,
backed by **PostgreSQL 16**. Everything below is verified against the actual code
in this repository.

---

## 1. Architecture at a glance

```
                 ┌─────────────┐        ┌──────────────────────────┐
   Browser ─────▶│  CDN / WAF  │───────▶│  App container (node:20)  │
   (SPA + PWA)   └─────────────┘        │  Express API + static SPA │
                                        └────────────┬─────────────┘
                                                     │ Prisma
                                        ┌────────────▼─────────────┐
                                        │  PostgreSQL 16 (managed) │
                                        │  + optional PgBouncer     │
                                        └───────────────────────────┘
```

- **Stateless app tier.** Auth is JWT + httpOnly cookies; idempotency keys and the
  security-critical rate-limit counters live in Postgres (`IdempotencyKey`,
  `RateLimitCounter`). There is no in-process session store, so you can run any
  number of replicas behind a load balancer.
- **Single image.** `packages/web/dist` is served by the API (`WEB_DIST`), so one
  container is a complete deployment. You may instead host the SPA on a CDN and
  run the API separately (see §10).
- **Health probes.** `GET /api/health` (liveness), `GET /api/ready` (checks the DB
  before traffic is routed in), `GET /api/metrics` (Prometheus text, token-gated).

---

## 2. Prerequisites

- Docker + Docker Compose (for container deploys), **or** Node 20 + a PostgreSQL 16
  instance (for bare-metal/PaaS deploys).
- A committed, in-sync `package-lock.json` (the build uses `npm ci`).
- A transactional email provider (Resend, SendGrid, or any SMTP host) — **required
  in production** so password resets are emailed, never returned to the client.

---

## 3. Configuration & secrets

Copy `.env.example` to `.env` for local runs, or set these as secrets in your host's
dashboard. Values marked **REQUIRED** have no safe fallback: the server refuses to
start (or refuses to sign tokens) when they are missing under `NODE_ENV=production`.

| Variable | Required | Purpose |
|---|---|---|
| `NODE_ENV` | yes | Set `production` in prod. Enables secure cookies and fail-closed reset-token handling. |
| `PORT` | yes | Port the API listens on (default `3001`). |
| `DATABASE_URL` | yes | Prisma PostgreSQL connection string. |
| `JWT_SECRET` | **yes** | Token signing key. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. |
| `ENCRYPTION_KEY` | **yes** | AES-256-GCM key for credentials at rest. **Changing it after data is written makes existing rows undecryptable.** Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. |
| `CORS_ORIGIN` | yes | Comma-separated allow-list of browser origins (your public URL(s)). |
| `TRUST_PROXY` | yes | Proxy hops to trust behind Docker/Cloud Run/nginx (use `1`). |
| `WEB_DIST` | single-container | Absolute path to the built SPA (`/app/packages/web/dist` in the image). |
| `SKIP_MIGRATIONS` | no | `true` to run migrations from a one-off job instead of on every boot (recommended for multi-replica). |
| `STRICT_PROD_CONFIG` | recommended | `true` to **refuse to boot** when the startup production-config review (`packages/server/src/services/productionConfig.ts`) finds any error: missing/placeholder `JWT_SECRET` or `ENCRYPTION_KEY`, no email provider, a CORS wildcard, or no `DATABASE_URL`. Without it the same review only logs, so a mis-deploy is visible in the boot logs either way. |
| `APP_BASE_URL` | recommended | Public base URL used to build links in emails (falls back to `CORS_ORIGIN`). |
| `EMAIL_PROVIDER` / `RESEND_API_KEY` / `SENDGRID_API_KEY` / `SMTP_*` | **prod** | Transactional email. See §7. |
| `EMAIL_FROM` | no | From header (default `Unified POS <no-reply@unifiedpos.local>`). |
| `COOKIE_SAMESITE` / `COOKIE_SECURE` | no | Cookie hardening (`COOKIE_SECURE` auto-on in production). |
| `STRIPE_SECRET_KEY` / `STRIPE_PUBLISHABLE_KEY` / `STRIPE_WEBHOOK_SECRET` | for real card payments | Without them the app uses a built-in simulator. Card data is tokenized client-side (PCI SAQ-A scope). |
| `ADYEN_API_KEY` / `ADYEN_MERCHANT_ACCOUNT` / `ADYEN_CHECKOUT_URL` / `ADYEN_API_VERSION` | for Adyen acquiring | Second acquirer; activates only when key **and** merchant account are both set. Used for hosted checkout and tokenised MIT/off-session charges. |
| `ACQUIRER_STRATEGY` / `ACQUIRER_FAILURE_THRESHOLD` / `ACQUIRER_COOLDOWN_MINUTES` / `ACQUIRER_DEGRADED_APPROVAL_RATE` | no | Failover routing across configured acquirers (`PRIORITY`\|`COST`\|`WEIGHTED`; open/cooldown/heal thresholds). |
| `DISPUTE_*` | no | Dispute-case economics: auto-accept floor, represent cost, min win probability, escalation amount, urgent-window days. |
| `PREDISPUTE_WEBHOOK_SECRET` | for alert ingest | HMAC secret for the pre-dispute alert webhook. Unset ⇒ the endpoint **rejects** payloads (fails closed) instead of trusting the network. |
| `PREDISPUTE_AUTO_REFUND_ENABLED` / `PREDISPUTE_AUTO_REFUND_THRESHOLD` / `PREDISPUTE_HARD_CAP` / `PREDISPUTE_REFUND_ON_RDR` / `PREDISPUTE_CANCEL_ON_SUBSCRIPTION` / `PREDISPUTE_CHARGEBACK_FEE` / `PREDISPUTE_ALERT_FEE` | no | Auto-refund economics for incoming pre-dispute alerts. Auto-refund is **off** by default; the hard cap is never exceeded regardless of other config. |
| `PARTNER_*` / `ISV_SHARE_PERCENT` | no | Residual program: reserve %, aging/dormant windows, per-chargeback fee deduction, default ISV marketplace share. |
| `FLEET_*` | no | Terminal fleet lifecycle: stale/offline/dead heartbeat windows, low-battery alert, RMA return window and replacement-fee %. |
| `KYB_AUTO_APPROVE_ABOVE` / `KYB_REVIEW_BAND` / `KYB_REQUIRE_OWNER_VERIFICATION` | no | Merchant underwriting gates: auto-approve score, manual-review band, hard owner-verification block. |
| `PROCESSING_BACKFILL_MARKUP_BPS` | no | Markup assumed when costing historical transactions whose fee-program row is missing (default `0`). |
| `SENTRY_DSN` / `SENTRY_TRACES_SAMPLE_RATE` | no | Error tracking. Then `npm i @sentry/node` (loaded via a runtime-only dynamic import). |
| `METRICS_TOKEN` | no | Bearer token to scrape `GET /api/metrics` (open if unset — keep it off the public internet). |
| `PROBE_TOKEN` | for SLA evidence | Shared secret for outside-in probe ingest (`POST /api/slo/probe`, `x-probe-token`). Unset ⇒ the endpoint answers **503** by design: it fails closed instead of trusting the network, so nothing is recorded. |
| `SLO_*` / `SLA_LATENCY_CREDIT_RATIO` | no | The published objectives, window, p95 budget, burn-rate pair and latency-credit share that `/legal/sla` is measured against. **Changing these changes what you have promised** — see §15.2 and keep the legal text in step (the test suite enforces it). |
| `RATE_LIMIT_MAX_PER_MIN` / `ADAPTIVE_*` | no | Static per-IP ceiling and the adaptive layer that scales it down under load. See §15.3. |
| `IP_*` / `ANOMALY_*` | no | Edge allow/deny CIDR lists, telemetry buffering, verdict thresholds and detector weights. See §15.3. |
| `RELIABILITY_RETENTION_DAYS` | no | How long minute SLI samples, snapshots and probes are kept (`reliability.purge`). Must exceed your longest SLA window. |
| `SCHEDULER_ENABLED` / `SCHEDULER_TICK_MS` | yes (one leader) | Jobs must run on **exactly one** instance per region, or the SLO rollup, IP flush/detect and purge jobs double-fire. |
| `DISABLE_CSP` | no | Debug only; leave off in production. |

> **Blank means unset, not zero.** Every numeric knob above is read through a
> guard that treats a present-but-empty value (`SLO_WINDOW_DAYS=`) as unset and
> falls back to the code default, because `Number('') === 0` is a *valid-looking*
> number that would silently zero an objective, a window or an alert threshold.
> An explicit `0` is still honoured where it is meaningful
> (`SLA_LATENCY_CREDIT_RATIO=0` disables the latency remedy). For alert
> thresholds, prefer leaving them unset over setting them to `0` — a threshold of
> 0 fires on every scrape.
>
> `npm run config:parity` checks that every one of these names is read by the
> server, forwarded by `docker-compose.yml` **and** described in `.env.example`,
> and fails on any of the three drifting apart. CI runs it.

> Never commit the real `.env`. `.dockerignore` and `.gitignore` both exclude it, so
> secrets are never baked into the image.

---

## 4. Local production preview (Docker Compose)

```bash
cp .env.example .env
# Set strong POSTGRES_PASSWORD, JWT_SECRET, ENCRYPTION_KEY, and CORS_ORIGIN.
docker compose up --build -d
# Open http://localhost:3001 and create the first account via Register.
```

`docker compose up` starts **db** and **app** only. The `migrate`, `backup`, and
`pooling` services are gated behind Compose **profiles** and never start by default.

---

## 5. Database & migrations

- Ten committed migrations live in `packages/server/prisma/migrations/`
  (`20260907000000_init` … `20261028130000_platform_billing`). The chain has been
  applied in order to an empty PostgreSQL 16 database and then diffs empty against
  `schema.prisma`.
- **On container boot**, `docker-entrypoint.sh` runs `prisma migrate deploy`
  (idempotent) unless `SKIP_MIGRATIONS=true` or the migrations folder is absent.

Migration files must be **UTF-8**. A `migration.sql` saved as UTF-16LE makes
`migrate deploy` abort with P3015 ("could not find the migration file"), which reads
like a missing file rather than a bad encoding.

**Fresh database (normal deploy):** nothing to do — the entrypoint applies the
whole chain on first boot.

**Multi-replica (recommended):** decouple migrations from boot so replicas never
race each other:

```bash
docker compose run --rm migrate          # one-off: applies migrate deploy, then exits
# then run the app with SKIP_MIGRATIONS=true
```

**Existing database created with `prisma db push`** (e.g. a dev DB you are
promoting): mark the baseline as already applied so `migrate deploy` does not try
to recreate existing tables:

```bash
npx prisma migrate resolve --applied 20260907000000_init \
  --schema=packages/server/prisma/schema.prisma
```

**Changing the schema later:** run `npx prisma migrate dev --name <change>` locally,
commit the new migration folder, and let `migrate deploy` apply it. CI (§12) fails
if `schema.prisma` drifts from the committed migrations.

---

## 6. Deploying to a host

The image is portable — any Docker host works (Render, Railway, Fly.io, a VPS,
AWS ECS, Google Cloud Run).

> **Ready-made platform configs live in [`deploy/`](deploy/README.md):** `fly.toml`
> (multi-region, with a dedicated `scheduler` process group), `deploy/aws/` (ECS
> Fargate web + scheduler task definitions, service, and a setup README),
> `render.yaml` (web service + scheduler worker + managed Postgres), `railway.json`,
> and `deploy/regions/*.env.example` (per-region secret templates). Each encodes
> the same three-role model described in §11.

**Build & run the image:**

```bash
docker build -t unified-pos:latest .
docker run -d --name unified-pos -p 3001:3001 \
  -e NODE_ENV=production \
  -e DATABASE_URL="postgresql://user:pass@host:5432/unified_pos?schema=public" \
  -e JWT_SECRET="..." -e ENCRYPTION_KEY="..." \
  -e CORS_ORIGIN="https://pos.example.com" \
  -e TRUST_PROXY=1 \
  unified-pos:latest
```

**PaaS notes:**
- Point the platform's health check at `/api/health` (liveness) and, if supported,
  use `/api/ready` for traffic gating. The image already declares a `HEALTHCHECK`.
- Set `TRUST_PROXY=1` so `req.ip` and rate limiting see the real client behind the
  platform proxy.
- Use a **managed PostgreSQL** (Render/Railway/Neon/Superset/RDS/Cloud SQL). Prefer
  a private network link over a public DB endpoint.
- The container runs as a **non-root** user (`posapp`, uid 1001). Ensure any mounted
  volume is writable by that uid.

---

## 7. Transactional email (required in production)

Password resets are emailed via `packages/server/src/services/email.ts`, which has
**zero hard dependencies**. Pick one provider by setting its credential; the
provider is auto-detected (or force it with `EMAIL_PROVIDER`).

| Provider | Env | Notes |
|---|---|---|
| Resend | `RESEND_API_KEY` | HTTPS REST via the global `fetch`. No install. |
| SendGrid | `SENDGRID_API_KEY` | HTTPS REST via the global `fetch`. No install. |
| SMTP | `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | Run `npm i nodemailer` (loaded via a runtime-only dynamic import). |
| None | *(no keys)* | Safe no-op: logs and skips sending. **Dev only.** |

**Security contract:** in production `POST /api/auth/forgot-password` **never**
returns the reset token in the response body — it is only ever placed in the emailed
link. The token is returned inline **only** in non-production **and** only when no
email actually delivered (so the flow stays testable locally). This is enforced by
the pure, unit-tested `canExposeResetToken()` gate.

Set `APP_BASE_URL` (e.g. `https://pos.example.com`) so the emailed reset link points
at your public SPA (`/reset-password?token=…`, which the SPA consumes automatically).

---

## 8. Connection pooling

Each app replica opens its own Prisma pool, so total connections ≈
`replicas × pool size`. Under load or with many replicas, put a pooler in front of
Postgres to cap backend connections:

- **Compose (optional):** start the bundled PgBouncer with the `pooling` profile and
  point the app at it:
  ```bash
  docker compose --profile pooling up -d
  # app DATABASE_URL host becomes pgbouncer:6432 instead of db:5432
  ```
  It runs in **transaction** pooling mode (suits Prisma). Pin the image tag for prod.
- **Managed:** use your provider's pooler (e.g. PgBouncer/Supavisor/RDS Proxy) and
  set `DATABASE_URL` to the pooled endpoint.

Keep `DATABASE_URL` percent-encoded if the password contains `@ : / ?`.

---

## 9. Backups & disaster recovery

### 9.1 Taking a backup

Two equivalent producers of a `pg_dump` **custom-format** `.dump`:

- **Host scripts (native Postgres, no Docker):**
  ```bash
  npm run backup                       # scripts/backup.mjs -> Desktop\Unified POS Backups
  npm run backup -- --keep=14 --env=.env.production   # retention + explicit env file
  npm run restore-drill                # prove the newest dump restores (see 9.3)
  npm run backup:scheduled -- --verify # backup + verify + prune + audit line in backup.log
  ```
  `backup.mjs` finds `pg_dump`/`pg_restore` on `PATH` or under the standard
  PostgreSQL install dir, reads `DATABASE_URL` from `packages/server/.env` (override
  with `--env`/`BACKUP_ENV`), and **prunes** to the newest `--keep` dumps
  (`BACKUP_KEEP`, default 14; `0` disables pruning) so a scheduled job can never fill
  the disk.
- **Container (self-host/VPS):** `docker compose run --rm backup` → `pg_dump -Fc`
  into the `backups` volume. Manual restore:
  `pg_restore -U <user> -d <db> --clean --if-exists /backups/<file>.dump`.

### 9.2 Scheduling

Backups are **on-demand by default**; schedule them so they happen automatically.

- **Windows (this host):** `scripts/install-backup-task.ps1` registers an idempotent
  Scheduled Task **`UnifiedPOS-Backup`** that runs `scheduled-backup.mjs` daily:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1 -At 02:00 -Keep 14 -Verify
  ```
  It runs as the current user (no elevation) and fires while the user is logged on.
  Verify/remove with `Get-ScheduledTask -TaskName UnifiedPOS-Backup` /
  `Unregister-ScheduledTask -TaskName UnifiedPOS-Backup -Confirm:$false`.
- **Linux / macOS host:** cron the orchestrator, e.g.
  `0 2 * * * cd /path/to/repo && BACKUP_VERIFY=true node scripts/scheduled-backup.mjs --keep=14 >> /var/log/unifiedpos-backup.log 2>&1`.
- **Managed Postgres (Render/Railway/Neon/RDS/Cloud SQL):** prefer the provider's
  automated PITR + off-site snapshots for production; the host scripts are the
  portable fallback and the restore-proof.

`scheduled-backup.mjs` is the single cron/Task entry point: it runs the backup, and
with `--verify` (or `BACKUP_VERIFY=true`) also runs the restore drill, then appends
one audit line to `backup.log`. It exits **0** on success, **1** on backup failure,
**2** on a failed verification — so the scheduler can alert on a non-zero code.

### 9.3 Proving a restore (and what it tolerates)

`scripts/restore-drill.mjs` recreates the newest dump into a scratch database,
compares **table inventory + per-table row counts** against the live source, then
drops the scratch. Exit 0 = restorable and identical. It deliberately tolerates two
non-fatal conditions and warns loudly instead of failing:

- **FK-constraint errors from source orphans.** If the live database itself contains
  rows that violate a dumped foreign key, `pg_restore` exits non-zero when re-adding
  that constraint even though all data restored. The drill classifies
  `violates foreign key constraint` errors as a **source data-integrity finding** (to
  fix with `npm run db:fix-orphans`, below) and still validates the row counts.
- **Scheduler churn.** Telemetry tables appended every tick (`job_runs`,
  `rate_limit_counters`, `sli_samples`, `slo_snapshots`, `ip_verdicts`, `ip_windows`)
  grow between dump time and count time; a small delta there is churn, not loss.

> An untested backup is a rumor. Run the drill on a schedule after each backup
> (`--verify`) rather than trusting the dump alone.

**Auditing & fixing referential integrity.** `scripts/fix-orphan-rows.mjs`
(`npm run db:fix-orphans`) is data-driven: it discovers *every* foreign key in the
public schema from `pg_constraint`, counts orphan child rows for each, and reports
whether the constraint is validated. Bulk seed/wipe operations that delete parents
with FK enforcement bypassed (`session_replication_role=replica`) can leave orphans
that a *valid* constraint never re-scans, so they hide until a restore trips on them.

```bash
npm run db:fix-orphans                 # dry-run: report orphans + validity, no writes
npm run backup                         # ALWAYS back up first
npm run db:fix-orphans -- --apply      # delete orphans (iterative) + VALIDATE any NOT VALID FK
npm run restore-drill                  # should now report "pg_restore completed cleanly"
```

The `--apply` run deletes orphans in iterative passes (removing a dangling parent can
expose new orphans in its children) inside one transaction, then re-validates any
constraint that was `NOT VALID`. The live database was cleaned this way: 24 dangling
rows removed (`employee_locations`, `locations`, `payments`) and the restore drill now
completes cleanly with zero FK tolerance.

### 9.4 Local prod supervision (auto-restart)

The containerized deploy self-heals (`restart: unless-stopped` + `HEALTHCHECK`), but
a bare `node packages/server/dist/index.js` preview does not. On a Windows host,
`scripts/install-prod-watchdog.ps1` registers an idempotent Scheduled Task
**`UnifiedPOS-ProdWatchdog`** that runs `scripts/prod-watchdog.ps1` every minute (and
optionally `-AtStartup`, which needs an elevated shell). The watchdog probes
`/api/health`, and only when it is down clears any orphaned prod process and
relaunches it **detached via WMI** (so it survives the task exit), then re-probes to
confirm recovery — logging each action to `_watchdog.log` (gitignored):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-prod-watchdog.ps1 -Port 3055 -EveryMinutes 1
```

> **Before a local rebuild**, pause the watchdog so it does not relaunch prod and
> compete for RAM mid-build: `Disable-ScheduledTask -TaskName UnifiedPOS-ProdWatchdog`,
> then `Enable-ScheduledTask -TaskName UnifiedPOS-ProdWatchdog` afterwards.

### 9.5 DR objectives

Decide your RPO/RTO. For a payments system target frequent (e.g. ≤ 15 min) backups
and a tested restore. Store `ENCRYPTION_KEY` and `JWT_SECRET` in your secrets manager
— losing `ENCRYPTION_KEY` makes encrypted credential rows permanently unreadable.
Keep dumps off-site and access-controlled: they contain tenant PII.

---

## 10. CDN, caching & the SPA/PWA

- The SPA is a Vite build with **route-level code-splitting** (`React.lazy`) and a
  stable, long-cacheable `vendor-react` chunk. Serve `packages/web/dist` behind a
  CDN and set long `Cache-Control` on the hashed `/assets/*` files; keep
  `index.html` short-lived (or no-cache) so releases are picked up immediately.
- **Option A (single container):** the API serves the SPA — put the CDN in front of
  the whole origin.
- **Option B (split):** host `packages/web/dist` on a static CDN and run the API
  separately; set `CORS_ORIGIN` to the SPA origin and `APP_BASE_URL` accordingly.
- **PWA:** `manifest.webmanifest`, icons, and a service worker (`sw.js`) are already
  present. After choosing your domain, set an **absolute** `og:image`/`twitter:image`
  URL in `packages/web/index.html` so social previews render.
- `robots.txt` allows public pages and disallows `/api/`.

---

## 11. Multi-region & data residency

- The app is **region-agnostic** and multi-tenant: each `Organization` carries
  `country`/`countryCode`/`currency`, and all queries are scoped by
  `organizationId`. Enterprise regions/warehouses are modeled in the schema.
- **Data residency** (GDPR/CCPA and local laws) is an **infrastructure decision**:
  deploy the app + database in the required region(s) and keep each tenant's data in
  its home region. The Compliance Center (`/api/compliance`) tracks RoPA, retention,
  legal hold, purge, and breach notification.
- For multi-region, run one stack per region with its own database; do not share a
  single primary across regions unless you have a concrete latency/consistency design.
- Attestations that cannot be satisfied in code (PCI DSS SAQ, KYC/AML, SOC 2, signed
  DPA/DPO, in-country residency, HIPAA BAA) remain **operator responsibilities** and
  are flagged as such in the compliance catalog — they are intentionally not faked.

### 11.1 Three deployment roles (one image)

Every platform config in `deploy/` runs the same image in up to three roles that
only differ by environment:

| Role | Key env | Replicas | Why |
|---|---|---|---|
| **Web/API** | `SCHEDULER_ENABLED=false`, `SKIP_MIGRATIONS=true` | N (autoscale) | Stateless; no sticky sessions needed (JWT/cookies + DB-backed idempotency & rate-limit counters). |
| **Scheduler** | `SCHEDULER_ENABLED=true`, `SKIP_MIGRATIONS=true` | **exactly 1 per region** | The in-process tick loop drives campaigns, payouts, webhook retry, retention purge, low-stock, stored-value/loyalty expiry, and reconciliation. Jobs are idempotent, but a **single leader** avoids duplicate side effects across replicas. |
| **Migrator** | one-off `prisma migrate deploy` | 1 per deploy | Decoupled from boot (Fly `[release]`, compose `migrate` profile, ECS `run-task`) so rolling replicas never race. |

With the recommended **one-stack-per-region** model, each region runs its own
scheduler leader against its own database — there is no cross-region job
coordination to design. If you run multiple web replicas in a region, do **not**
enable the scheduler on them; give it the dedicated process/service/worker each
platform config already defines.

### 11.2 Concrete multi-region rollout

1. Provision managed Postgres 16 (+ pooler) **in each region**; private network.
2. Create **unique** `JWT_SECRET`/`ENCRYPTION_KEY` per region (never shared); vault
   the encryption key for DR.
3. Fill `deploy/regions/<region>.env.example` and load it into the platform secret
   store; set `STRICT_PROD_CONFIG=true`.
4. Deploy web (N) + scheduler (1) + run the migrator once per region.
5. Route tenants to their home region at the DNS/anycast layer (Cloudflare or Route
   53 latency/geolocation); confirm residency.

---

## 12. CI/CD

`.github/workflows/ci.yml` runs on pushes/PRs to `main`:

1. **verify** — `npm ci` → `npm audit` (production tree at `moderate`, whole tree
   at `high`) → `npm run config:parity` → `npm run metrics:contract` →
   `prisma generate` → `npm run build` (shared + server + web type check and Vite
   build) → `npm run test:coverage` (unit + coverage gate) → `docker build`.
2. **db-validate** — spins up an ephemeral Postgres 16, applies the committed
   migration with `prisma migrate deploy`, then asserts **zero schema drift**
   (`prisma migrate diff --exit-code`). A forgotten migration fails the build.

The two static gates exist because both failure modes are silent at runtime:
`config:parity` fails if a knob the server reads is not forwarded by
`docker-compose.yml` or not described in `.env.example` (otherwise an operator
sets a value, nothing complains, and the SLA keeps measuring at the default);
`metrics:contract` fails if `deploy/observability/prometheus-rules.yml` names a
metric the server never exports — Prometheus does not reject that, the expression
simply returns nothing and the alert **never fires**.

**Continuous deployment** is provided by `.github/workflows/deploy.yml`: after CI is
green on `main` it builds the image, pushes to **GHCR**, deploys to the platform
selected by the `DEPLOY_TARGET` repository variable (`fly` | `ecs` | `none`), and
runs the smoke test (§13) against `SMOKE_URL`. The ECS path runs migrations from a
one-off task before rolling the services. With no target set it only builds +
pushes, so it is safe to enable before a platform is wired. See
[`deploy/README.md`](deploy/README.md) for the required variables/secrets.

---

## 13. Smoke test & rollback

**Smoke test** a deployed instance (health + readiness):

```bash
SMOKE_URL=https://pos.example.com npm run smoke
# exits non-zero if /api/health or /api/ready fail
```

That proves the process answers. It does **not** prove a customer can reach it,
so also run the outside-in check from a network you do not control:

```bash
PROBE_URL=https://pos.example.com PROBE_TOKEN=… PROBE_INGEST=1 \
  npm run outside-in -- --ingest
# exits non-zero on a failed check; --ingest records the result as probe evidence
# that feeds the probe_availability SLI (503 if PROBE_TOKEN is unset)
```

**Rollback:** deployments are immutable images. Roll back by re-deploying the
previous image tag. Migrations are forward-only — if a release included a migration,
keep it backward-compatible (expand/contract) so the previous image still runs
against the migrated schema. Restore the database from backup only as a last resort.

---

## 14. Production security checklist

- [ ] `NODE_ENV=production`; strong unique `JWT_SECRET` and `ENCRYPTION_KEY`.
- [ ] Email provider configured — password resets are emailed, never returned.
- [ ] `CORS_ORIGIN` restricted to your real origin(s) (no `*`).
- [ ] `TRUST_PROXY=1` behind the proxy; TLS terminated at the edge (HTTPS only).
- [ ] CSP enabled (do not set `DISABLE_CSP`); `helmet` security headers active.
- [ ] `METRICS_TOKEN` set if `/api/metrics` is reachable; otherwise keep it private.
- [ ] Database on a private network; least-privilege DB role; pooled connections.
- [ ] Container runs as non-root (`posapp`); image built with `npm ci`.
- [ ] Automated backups + a tested restore; secrets stored in a secrets manager.
- [ ] `STRICT_PROD_CONFIG=true`; the startup `[config]` review logs **no ERROR** findings.
- [ ] Background scheduler enabled on **exactly one** leader per region (web replicas off).
- [ ] Rate limiting active: `auth`/`payment` limiters are **DB-backed** (shared
      across replicas); the global `api` limiter is in-memory (per replica).
- [ ] `METRICS_TOKEN` **and** `PROBE_TOKEN` set. Without the latter the outside-in
      ingest endpoint answers 503 by design (fail closed), so probe-based SLA
      evidence silently never accumulates.
- [ ] Your own egress/monitoring ranges are in `IP_ALLOWLIST_CIDRS` **before**
      anything is put in `IP_BLOCKLIST_CIDRS`, so operations cannot lock itself out.
- [ ] `IP_AUTO_BLOCK` left `false` unless a human reviews verdicts from
      **Fraud → Network**; a wrong auto-block is customer-visible downtime the
      platform caused to itself.
- [ ] The published SLA numbers in `/legal/sla` still match the `SLO_*` config in
      use — `npm run test:coverage` fails if they diverge (legal contract suite).
- [ ] Stripe webhooks: the raw-body route is mounted before the JSON parser — ensure
      your proxy/CDN does not buffer or rewrite the request body.

---

## 15. Observability, reliability & scaling

### 15.1 Metrics

- **Metrics:** `GET /api/metrics` exposes Prometheus text. Per-replica process
  series: `pos_http_requests_total`, `pos_http_errors_total`,
  `pos_http_request_duration_seconds` (histogram), `pos_http_inflight_requests`,
  `pos_payments_total`, `pos_payment_failures_total`, `pos_captures_total`,
  `pos_refunds_total`, `pos_settled_volume_cents`, `pos_refunded_volume_cents`,
  `pos_sync_{received,applied,failed}_total`, `pos_alert{name=…}`,
  `pos_uptime_seconds`.
- **Measurement classes:** `pos_http_measured_requests_total{class="…"}` carries
  `eligible`, `eligible_good`, `shed` and `probe`. This is how the SLA exclusion
  is auditable rather than asserted: `eligible` is what availability is measured
  over, `shed` is traffic refused by rate limiting (a working control, not
  downtime) and `probe` is monitoring traffic. They are classified once, at
  response-finish, as **mutually exclusive** categories — subtracting probe and
  429 counts from one shared total would double-count a throttled health check
  and could drive the denominator negative, which reads as "no traffic, therefore
  healthy".
- **Security:** `pos_security_ip_verdicts{level=…}` (standing per-address
  verdicts), `pos_security_anomaly_alerts{status=…}`,
  `pos_security_blocked_responses_total`. Emitted only once the telemetry loop
  has published gauges, so a replica that has not run the security jobs exports
  no zero-valued series pretending to be coverage.
- **SLO:** `pos_slo_objective_ratio`, `pos_slo_current_ratio`,
  `pos_slo_budget_remaining_ratio`, `pos_slo_burn_rate_short`,
  `pos_slo_burn_rate_long`, `pos_slo_alert`, all labelled
  `{sli="…",window="30d|7d"}`. These come from the **database rollup**, not from
  in-process counters, so they survive restarts and are identical on every
  replica. They are absent until the first `slo.rollup` pass — an absent series
  means "not yet measured", which is honest; a zero would mean "0% availability".
- Counters are **in-process/per-replica** — scrape every replica and aggregate
  in Prometheus. Only the `pos_slo_*` family is globally consistent.
- The exposition is guaranteed free of `NaN`/`Infinity`: one illegal sample
  value invalidates the **entire** scrape, so a cold `monitorEventLoopDelay()`
  histogram (whose mean is NaN before it has samples) is emitted as `0` rather
  than poisoning the scrape and losing the SLO and security gauges with it.
- **Alerts:** absolute thresholds are env-tunable (`ALERT_PAYMENT_FAILURES`,
  `ALERT_PAYMENT_FAILURE_RATE`, `ALERT_SYNC_FAILURES`, `ALERT_HTTP_5XX`) and
  surface as `pos_alert{name=…}` for Alertmanager. Leave them unset rather than
  setting them to `0`: a threshold of 0 fires on every scrape. The two payment
  rules count attempts **lost to infrastructure failure** only — see 15.2 for why
  an issuer decline is not one.
- `deploy/observability/prometheus-rules.yml` mirrors the burn-rate alerts at the
  Alertmanager level (with `prometheus.yml.example` for the scrape config), for
  teams whose paging lives outside the app.
- **Errors:** set `SENTRY_DSN` (+ `npm i @sentry/node`) to enable error tracking.

### 15.2 SLOs, error budgets and SLA credits

The published `/legal/sla` promises 99.9% availability, 99% of requests under
400 ms p95 and 99.5% payment success. Those are now **measured**, not asserted:

- `slo.sample` (every minute) drains the counters and writes minute SLI rows over
  eligible traffic only; `slo.rollup` (hourly) folds them into 30-day and 7-day
  snapshots, recomputes burn-rate alerts and publishes the `pos_slo_*` gauges;
  `reliability.purge` (daily) applies `RELIABILITY_RETENTION_DAYS`.
- **Burn rate** is `observed bad share / tolerated share` and is dimensionless —
  the window length cancels out of the division. Dividing the tolerated share by
  the number of hours in the window instead would inflate every reading ~720× for
  a 30-day SLO, so a service sitting exactly at 99.9% would page forever.
- Paging pair: **14.4× over 1h** (spends 2% of the month) and **6× over 6h**
  (spends 5%), per SLA §3.
- **Availability folds in logged incidents.** The reported ratio is the
  conservative `min()` of the request-based figure, the downtime-derived figure
  and the outside-in probe result — a request-weighted average would let a busy
  hour hide an outage, and an outage is not diluted by traffic. An incident counts
  as downtime **unless an operator explicitly marks it not SLA-eligible** (a
  provider-side failure, which SLA §4 excludes): the flag is an opt-out and never a
  default, because SLA §2 promises outages are never under-counted.
- The **latency budget is a histogram bound**. `SLO_LATENCY_P95_MS` is merged
  into the bucket set, because a 300 ms response under a 400 ms promise otherwise
  lands in the 500 bucket and can only be read as late. Percentiles are taken by
  reading the cumulative count at the bound, never by exact key lookup.
- **Service credits** (`POST /api/slo/credits/propose`) are computed from the
  published ladder in SLA §6 against **money actually paid** in the period, not
  against list price, and the §7 latency credit (5%) applies only when
  availability itself was met.
- **Payment terminality counts answers, not approvals.** The `payment_success`
  SLI is the share of gateway attempts that reached a terminal,
  non-infrastructural state — SLA §1 promises "approved, declined, or cleanly
  failed over" — so an issuer decline is a *good* event and only an attempt our
  side of the rail never carried spends budget. One signal separates the two at
  the source: a decline code means somebody at the issuer looked at the
  transaction and answered it. The same rule governs `ALERT_PAYMENT_FAILURES`, so
  a bad-card day moves `pos_payments_by_outcome{outcome="declined"}` instead of
  paging an on-call for a healthy system; the payment ledger agrees, storing
  refusals with status `DECLINED` rather than `FAILED`.
- Console: `/api/slo` + the SLO panel on **System** in the SPA (SUPER_ADMIN).

Nothing here changes the legal text automatically — if you adjust an objective
via `SLO_*`, update `/legal/sla` in `packages/web/src/data/legal.ts` to match.
The suite `packages/web/test/legalContract.test.ts` pins the published numbers
against the code's defaults and **fails CI if the document and the arithmetic
diverge**, so the promise and the measurement cannot drift silently.

### 15.3 Network defense: IP telemetry and adaptive rate limiting

- Per-IP counters are kept in memory and flushed in batches (`ip.flush`, every
  minute). **No request path issues a database query.**
- `ip.detect` (every `IP_DETECT_INTERVAL_MS`, default 5 min) scores the buckets
  in `ipAnomaly.ts` across seven finding kinds — `BRUTE_FORCE`,
  `CREDENTIAL_SPREAD`, `DISTRIBUTED_GUESS`, `SCANNER_PROBE`, `TRAFFIC_BURST`,
  `NEW_JURISDICTION`, `RATE_CEILING_STRESS` — each with its own weight; and
  `ip.baseline` (6-hourly) learns what normal looks like per deployment so
  burst detection is statistical rather than a hardcoded number.
- Verdicts are cached and applied two ways: `ipGuard` refuses outright at the
  edge, and `rateLimiter` calls `dynamicMax()` to scale that address's ceiling
  down under load. **Refusals return `Retry-After`**, which the SPA honours with
  jittered backoff (`packages/web/src/api/rateControl.ts`) instead of retrying
  into a 429 wall.
- **`IP_AUTO_BLOCK` defaults to `false`** — the platform throttles rather than
  blocks until a human escalates from the **Fraud → Network** console
  (`/api/security`). Enable it only with your false-positive rate in mind: a
  wrong block denies a real customer, which the SLA then measures as an outage
  you caused yourself.
- `deploy/aws/waf-web-acl.json` + the IP sets put the same allow/deny lists at
  CloudFront/WAF so obvious abuse is refused before it reaches a replica; the
  app-side list is exported for sync (see [`deploy/aws/README.md`](deploy/aws/README.md)).
- The limiter is **fail-open by design**: if the adaptive layer throws, the
  static ceiling is used, because a bug in abuse detection must never take the
  payment path down.

### 15.4 Outside-in monitoring

`npm run outside-in` (`scripts/outside-in.mjs`) checks the service from outside
the perimeter — DNS resolution, TLS validity and expiry, HTTP status, latency
percentiles and `/api/metrics` auth posture — and can post the result to
`POST /api/slo/probe` with the `x-probe-token` header when `PROBE_INGEST=1`.
`.github/workflows/outside-in.yml` runs it on a schedule from a GitHub runner,
which is a genuinely different network path from your own replicas.

This matters because `/api/health` returning 200 from inside the VPC proves
nothing about what a customer sees. Probe results feed the
`probe_availability` SLI and are combined conservatively with the
request-based measurement. **`PROBE_TOKEN` must be set** or ingest returns 503 —
the endpoint fails closed rather than trusting the network.

### 15.5 Scaling and shutdown

- **Graceful shutdown:** the server drains connections on `SIGTERM`/`SIGINT` and
  closes the Prisma pool, so rolling deploys and autoscaling are safe. Give the
  container a termination grace period ≥ 10s.
- **Scaling:** add replicas behind the load balancer; the stateless design plus
  DB-backed idempotency/rate-limiting means no sticky sessions are required.
  Scale the database (or add a pooler per §8) as the bottleneck shifts downstream.
  `deploy/aws/scaling-policy-alb.json` scales on ALB request count; the adaptive
  limiter is the complementary per-IP control and does not replace capacity.
- **Restart cost:** in-memory IP buffers and the current sampling window are
  lost on restart. That costs telemetry, never correctness — the counters are
  cumulative-in-process and drained per minute, so nothing is double-counted.

---

## 16. Go-live checklist

1. Secrets set (`JWT_SECRET`, `ENCRYPTION_KEY`, DB creds, email provider).
2. `CORS_ORIGIN` + `APP_BASE_URL` point at the real domain; absolute `og:image`.
3. Migrations strategy chosen (boot vs. one-off `migrate` job + `SKIP_MIGRATIONS`).
4. Backups scheduled and a restore tested.
5. CDN/TLS in front; health checks wired; `/api/metrics` protected.
6. CI green on `main`; image built and pushed.
7. `npm run smoke` passes against the deployed URL.
8. `METRICS_TOKEN` and `PROBE_TOKEN` set, and `npm run outside-in -- --ingest`
   reports green from a network you do not control.
9. Scheduler leader confirmed (`SCHEDULER_ENABLED=true` on exactly one instance)
   and the first `slo.rollup` pass has published `pos_slo_*` series — until then
   the SLA is unmeasured, not met.
10. Compliance items that are operator responsibilities acknowledged (PCI/KYC/SOC 2/
   DPA/residency).

## 17. Handover snapshot

`scripts/make-deployment-zip.ps1` cuts the whole project into one archive for carry,
handover or cold storage:

```powershell
# Full, self-contained snapshot (sources + tests + docs + build output + node_modules)
powershell -NoProfile -ExecutionPolicy Bypass -Command `
  "& 'scripts/make-deployment-zip.ps1' -RootName 'UNIFIED POS ADVANCED DEPLOYMENT' " `
  "-Destination \"$env:USERPROFILE\Desktop\UNIFIED POS ADVANCED DEPLOYMENT.zip\" " `
  "-ExcludeFile '.env','*.log','*.zip'; exit $LASTEXITCODE"

# Lean source-only variant (rebuild with `npm ci && npm run build` on the other side)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/make-deployment-zip.ps1 -ExcludeNodeModules
```

Use `-Command`, not `-File`, as soon as an exclusion list is needed: `powershell -File
script.ps1 -ExcludeFile 'a','b'` hands the array over as one literal string, every
filter then matches nothing, and the run still reports success — which is how a live
`.env` once reached an archive.

Three things about it are load-bearing, not incidental:

- **Workspace links are expanded.** A ZIP has no entry type for a directory junction
  and the file walk does not descend into one, so a naive archive silently loses
  `node_modules/@pos/{server,shared,web}` — no error, and the unpacked tree cannot
  resolve `@pos/*`. The script enumerates each reparse point and writes its target's
  files under the link's own path, then *verifies* those three entries exist.
- **Secrets are refused, not merely filtered.** The live `.env` (database password,
  `JWT_SECRET`, `ENCRYPTION_KEY`, metrics and probe tokens) never belongs in an
  artifact that travels; `.env.example` ships in its place. Because an exclusion
  argument can fail to bind without saying so (see above), the script re-reads the
  archive it just wrote and deletes it if any live `.env` is inside (exit 3).
- **Nothing is dropped quietly.** Every entry is added inside its own `try`, so a
  file locked by a running dev server is reported and the run exits 2 rather than
  producing a half-archive that looks complete; an existing snapshot at the
  destination is renamed with its own date instead of overwritten.
- **The archive is read back and proved.** Before the script says success it reopens
  the file it just wrote and runs four checks on it: the key sources exist, no live
  `.env` is inside, a sample spread over every top-level area and folder decompresses
  to the same SHA-256 as the file on disk (which is what shows a dereferenced
  workspace link carries real content and not just a plausible name), and every entry
  traces back to a file the run actually read. Failures exit 1 (missing key file),
  3 (secret), 4 (bad bytes) or 5 (an entry that exists nowhere).
- **A wrapper has to forward the exit code.** Calling this script with `&` from another
  script does *not* end the process when the archive is rejected; it returns to the
  caller with `$LASTEXITCODE` set. A wrapper that finishes without
  `exit $LASTEXITCODE` therefore reports a rejected archive as a successful run, which
  is how a byte-check failure once printed as `EXIT=0`. Invocations from a shell
  directly (`-File`, or `-Command "& …"` at the prompt) carry the code out on their own.

A full snapshot (including `node_modules`) is Windows-specific in its dependency
binaries. On another platform, use the lean variant and `npm ci`.
