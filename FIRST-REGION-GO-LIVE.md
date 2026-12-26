# First-Region Go-Live Runbook — Unified POS

This is the shortest ordered path from "CI is green, deploy jobs are *skipped*" to
**one real region trading with one real merchant**. It is deliberately a single
region, not "global" — `LAUNCH-CHECKLIST.md` §5 makes multi-region an *after
region 1 is profitable* step. Each gate below names the exact secret/variable the
workflows read, so nothing stays `skipped` for a reason you can't see.

Reference target: **Fly.io** (`DEPLOY_TARGET=fly`) — one image, two process
groups, managed Postgres, no VPC to hand-build. The AWS ECS branch is called out
where it differs. Everything here is wired to `.github/workflows/deploy.yml`
(gate → build → deploy-fly/deploy-ecs → smoke) and the boot-time gate in
`packages/server/src/services/productionConfig.ts`.

Legend: **[YOU]** = a human must act (money/account/signature) · **[GIT]** = a
GitHub Actions setting · **[FLY]**/**[AWS]** = cloud console or CLI ·
**[GATE]** = must be proven before the next section.

---

## Phase 0 — Confirm the pipeline is actually ready (no cloud needed)

Already proven on `main` (`54285a0`): CI `verify`, `db-validate`, `integration`,
and the outside-in image probe are all green, and the app runs against a real
Postgres locally (`/api/ready` → `ready`). Re-confirm on the SHA you will ship:

```
git rev-parse --short HEAD            # note this SHA
```

**[GATE 0]** The deploy workflow currently *skips* Fly/ECS/smoke because
`DEPLOY_TARGET` is unset (defaults to `none` → build+push image only). That is
expected and safe. Do not set it until Phase 1–2 are done.

---

## Phase 1 — Accounts & credentials  **[YOU]**  Lead: 3–7 days

Do these in parallel; nothing below runs until they exist.

1. **Domain** — buy the region hostname, e.g. `us.pos.example.com`. TLS is issued
   automatically by Fly (`[services.ports] handlers=[tls,http]`) / ACM (ECS+ALB).
2. **Cloud account** — Fly.io org (or an AWS account + the `deploy/aws/` stack).
3. **Managed Postgres** — Fly Postgres or RDS/Aurora, **with a pooler**
   (PgBouncer / `?pgbouncer=true`). Note: `DATABASE_URL`, user, password. Enable
   nightly automated snapshots. Do **not** reuse the dev `unified_pos` DB.
4. **Stripe live mode** — business registration → live-mode approval → set
   `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (endpoint `POST
   /api/payments/stripe/webhook`), `STRIPE_PUBLISHABLE_KEY` (web). Optional for
   day 1 but then payments stay in **simulator** mode (`/api/terminal/provider`
   must read `stripe` before card-present).
5. **Transactional email** — Resend or SendGrid, **verified sending domain**
   (SPF/DKIM/DMARC) → `RESEND_API_KEY` (or `SMTP_*`), `EMAIL_FROM`.
6. **Generate the production secrets kit** (per-region, values ONLY in a password
   manager, never committed):
   - `JWT_SECRET` — random, **≥ 32 chars** (`productionConfig.ts` rejects shorter
     or the literal placeholder).
   - `ENCRYPTION_KEY` — long random passphrase, not the placeholder.
   - `METRICS_TOKEN` — required, or `/api/metrics` is unauthenticated (a `warn`
     that must be resolved before public launch).
   - `POSTGRES_PASSWORD` — matches the managed DB from step 3.

**[GATE 1]** You can state, from memory, the values behind: domain, `DATABASE_URL`,
`JWT_SECRET`, `ENCRYPTION_KEY`, `METRICS_TOKEN`, email key, Stripe keys.

---

## Phase 2 — Load secrets into GitHub (Environment `production`)  **[GIT]**

`deploy-fly` and `deploy-ecs` run under `environment: production`, so put
deploy-time secrets there (Settings → Secrets and variables → Actions →
Environments → **production**). The `gate`/`build` jobs only need repo-level ones.

**Repository Variables** (decide the target + what to smoke):

| Variable | Value (Fly) | Value (ECS) |
| --- | --- | --- |
| `DEPLOY_TARGET` | `fly` | `ecs` |
| `SMOKE_URL` | `https://us.pos.example.com` | same |
| `AWS_REGION` | — | e.g. `eu-central-1` |
| `AWS_ECS_CLUSTER` | — | `unified-pos` |
| `AWS_ECS_SERVICE` | — | `unified-pos-web` |
| `AWS_ECS_SCHED_SERVICE` | — | `unified-pos-scheduler` |
| `AWS_PRIVATE_SUBNET` | — | `subnet-xxxx` (migrate task) |
| `AWS_APP_SG` | — | `sg-xxxx` (migrate task) |
| `AWS_ECR_REPO` | — | `unified-pos` |

**Environment `production` Secrets:**

| Secret | Used by | Notes |
| --- | --- | --- |
| `FLY_API_TOKEN` | deploy-fly | `flyctl tokens api-restricted` |
| `FLY_APP_NAME` | deploy-fly | `unified-pos` (matches `fly.toml`) |
| `AWS_ROLE_ARN` + `AWS_OIDC_PROVIDER` | deploy-ecs | prefer OIDC over access keys |

`GITHUB_TOKEN` is automatic for the GHCR push (`permissions: packages: write`).

**[GATE 2]** `DEPLOY_TARGET=fly` is set but you have **not** pushed yet. Do a dry
read of `deploy.yml` and confirm every `${{ secrets.* }}`/`${{ vars.* }}` above is
populated — a missing one makes that job fail, not silently skip.

---

## Phase 3 — Provision the runtime environment (Fly)  **[FLY]**

The image is portable; the per-instance config is secrets you set on the host, not
in git (`fly.toml` `[env]` holds only non-secret defaults).

```
fly launch --no-deploy --copy-config          # creates app, keeps fly.toml
fly postgres create --name unified-pos-db --region iad   # or set DATABASE_URL to managed PG
fly secrets set DATABASE_URL=postgres://...      # the pooled managed-DB URL
fly secrets set JWT_SECRET=... ENCRYPTION_KEY=... METRICS_TOKEN=...
fly secrets set CORS_ORIGIN=https://us.pos.example.com APP_BASE_URL=https://us.pos.example.com
fly secrets set RESEND_API_KEY=... EMAIL_FROM=billing@us.pos.example.com
fly secrets set STRIPE_SECRET_KEY=... STRIPE_WEBHOOK_SECRET=...   # or omit → simulator
fly secrets set TRUST_PROXY=1 STRICT_PROD_CONFIG=true
fly scale count 1 --region iad
fly scale count 1 --region iad --process-group scheduler          # exactly ONE scheduler
```

Non-negotiables the boot gate (`STRICT_PROD_CONFIG=true`) enforces — the process
**exits 1** if any is wrong:
- `DATABASE_URL` present; `JWT_SECRET` ≥32 & not placeholder; `ENCRYPTION_KEY` not
  placeholder.
- `CORS_ORIGIN`/`APP_BASE_URL` are the **real https host** (no wildcard, no
  `localhost` in production).
- A transactional email provider is set; `TRUST_PROXY=1` behind the edge.
- Exactly one host has `SCHEDULER_ENABLED=true` (the scheduler process group), so
  campaign/payout/expiry/dispute jobs never fire twice. `SKIP_MIGRATIONS=true` on
  web; migrations run once via `[release]`.

**[GATE 3]** `fly ps` shows a running `web` and a single `scheduler`; app boot log
has **no** `production configuration review` errors.

---

## Phase 4 — Deploy through CI (this is what was skipping)  **[GIT]**

Push a trivial commit (or run **Deploy → workflow_dispatch, target=fly**) once CI
is green on `main`. The chain now executes end to end:

```
CI (green) → deploy.yml: gate → build (push ghcr.io/…:SHA) → deploy-fly → smoke
```

`smoke` runs `node scripts/smoke-test.mjs` against `SMOKE_URL` and checks
liveness/readiness + the authenticated read-backs. For the full 27-check smoke
(also the SLO console, the operator console, defense overview, the scrape gate,
201 probe ingest), add these to
Environment `production` secrets — otherwise those checks print "skipped":

| Secret | Enables |
| --- | --- |
| `SMOKE_URL` (var, already set) | base URL |
| `SMOKE_ADMIN_EMAIL` / `SMOKE_ADMIN_PASSWORD` | the authenticated console reads. This must be the **platform operator** account: `/api/slo`, `/api/security` and `/api/platform` all sit behind `requireSuperAdmin`, so a plain owner makes those 13 checks print skipped (not fail) and the run tells you nothing about the consoles |
| `SMOKE_PROBE_TOKEN` | the `POST /api/slo/probe` ingest check |
| `SMOKE_METRICS_TOKEN` | the `/api/metrics` scrape gate + the five SLA measurement-class checks |

**[GATE 4]** The **smoke** job is green against the real hostname (not localhost).
If it fails: `scripts/smoke-test.mjs` prints which check and the variable that was
missing — fix the secret, re-dispatch. Do not proceed on a partial smoke.

---

## Phase 5 — Turn on outside-in monitoring (so "green dashboard, red internet"
can't persist)  **[GIT] / [YOU]**

Configure the scheduled/perimeter probe (`outside-in.yml`), which today only runs
the *image* job. In repo Secrets/Variables:

- Secret `PROBE_URL` = `https://us.pos.example.com`
- Secret `PROBE_TOKEN` (an OWNER-issued probe token; matches `METRICS_TOKEN` scope)
- Variable `PROBE_EXPECT_METRICS_AUTH` = `true`
- The workflow already sets `PROBE_REQUIRE_HTTPS=1`.

**[GATE 5]** `node scripts/outside-in.mjs --ingest` green from a runner against the
real host; the next scheduled run writes a `probe_availability` row visible in
`/api/slo`. A localhost probe does **not** count.

---

## Phase 6 — Legal, fiscal & operational sign-off  **[YOU]**  Lead: 1–6 months

These cannot be coded away; `LAUNCH-CHECKLIST.md` §2/§3 own them. Before opening
signup for a real merchant you need at minimum, for the **one** launch country:

- Counsel-reviewed ToS / Privacy / DPA for that jurisdiction (the in-app texts in
  `packages/web/src/data/legal.ts` ship as drafts; `legalContract.test.ts` keeps
  their numbers aligned with the code defaults).
- Fiscal registration for the regime(s) you enable (ZATCA/eTIMS/SAT/TSE/…); the
  app emits compliant documents but cannot register you.
- PCI confirmed SAQ-A (Stripe Elements only — never proxy raw PANs; by design).
- Alert routing proven: load `deploy/observability/prometheus-rules.yml` on the
  real scraper, confirm `pos_slo_*`/`pos_security_*` series arrive, and fire one
  test alert to the on-call channel.
- Restore drill **on the hosted DB** (`scripts/restore-drill.mjs`), < 30 min.
- Rollback rehearsed: `deploy.yml` re-run of prior SHA + DB PITR on 5-min notice.
- Decide the SLA objectives are the ones you'll honor (99.9% avail / 99% under
  `SLO_LATENCY_P95_MS=400ms` / 99.5% payment success, 30-day window) — they are
  what `/legal/sla` and the credit ladder pay against.

---

## Phase 7 — First merchant go-live gate  **[YOU]**  (ALL must be ✅)

- [ ] One real pilot merchant registered (via **Register**, never `ALLOW_PROD_SEED`
      — production DBs are not seeded) and traded end-to-end:
      sale → payment → receipt → fiscal queue → settlement reconciliation.
- [ ] Load test re-run against the live host at ~6-month traffic:
      `node scripts/load-test.mjs --base https://us.pos.example.com --concurrency 100 --requests 100`.
- [ ] One real Stripe charge **and** one real refund executed in live mode.
- [ ] Reset/welcome email lands in Gmail **and** Outlook inboxes (DKIM aligned).
- [ ] `npm run smoke` **and** `outside-in --ingest` green against the live hostname.
- [ ] One 429 observed end-to-end: drive a client past its ceiling, confirm
      `Retry-After` is honored and the SPA backs off (`packages/web/src/api/rateControl.ts`).
- [ ] One SLO alert observed to fire in `/api/slo` **and** in the on-call route, then clear it.
- [ ] Legal docs for the launch country signed off.

Only after Phase 7 is fully green is region 1 "live." Expansion (regions 2/3 via
`deploy/regions/{eu,apac}.env.example`, per-market fiscal activation, SSO/SCIM)
follows the same phases per region — each region gets its own `DATABASE_URL`,
`CORS_ORIGIN`, `APP_BASE_URL`, and per-region secrets; **never** share one primary
across regions.

---

## Quick reference — what flips each currently-skipped job

| Job that's `skipped` today | What makes it run |
| --- | --- |
| deploy-fly | `DEPLOY_TARGET=fly` + `FLY_API_TOKEN`/`FLY_APP_NAME` in `production` env + Fly app provisioned |
| deploy-ecs | `DEPLOY_TARGET=ecs` + AWS OIDC vars/secrets + ECS cluster/services exist (`deploy/aws/README.md`) |
| smoke | `SMOKE_URL` set + a deploy job succeeded |
| outside-in perimeter | `PROBE_URL` secret set (schedule/dispatch only; push path runs the image job) |
| prod boot | `STRICT_PROD_CONFIG=true` enforces the config gate — missing secrets → exit 1, not a silent degrade |

## Guardrails (do not)
- Never commit the live `.env` or paste real secrets into a PR/log; they live in
  the host secret store + GitHub `production` environment.
- Never enable `IP_AUTO_BLOCK` or `PREDISPUTE_AUTO_REFUND_ENABLED` as a launch
  default — both are deliberate money/false-positive decisions (see checklist §3).
- Never seed the production DB; first merchant comes from Register.
- Never weaken the CI gates (coverage ratchet, config:parity, metrics:contract,
  db-validate) to make a deploy "go through."
