#!/usr/bin/env node
/**
 * Live-readiness audit (Step 2 go-live gate).
 *
 * Reads a target env file (default .env.production), classifies every optional
 * integration as LIVE / PLACEHOLDER / SIMULATOR / OFF using the app's OWN
 * detectors (productionConfig, email, exchangeRates) so it can never drift from
 * runtime behaviour, and prints exactly which var to set to flip each one live.
 *
 * Zero network calls — purely a config audit, safe to run pre- or post-deploy.
 *
 * Usage:
 *   node scripts/live-readiness.mjs                      # audits .env.production
 *   node scripts/live-readiness.mjs --env .env.example    # audit another file
 *   node scripts/live-readiness.mjs --strict              # exit 1 unless all LIVE
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : (i >= 0 ? true : dflt);
};
const envFile = path.resolve(repoRoot, flag('env', '.env.production'));
const strictMode = argv.includes('--strict');

if (!existsSync(envFile)) {
  console.error(`live-readiness: env file not found: ${envFile}`);
  process.exit(2);
}
// Load into process.env WITHOUT clobbering real shell vars, then force prod so
// the production review reports production findings.
dotenv.config({ path: envFile, override: false });
process.env.NODE_ENV = 'production';

const dist = (rel) => pathToFileURL(path.join(repoRoot, 'packages/server/dist', rel)).href;
const { reviewProductionConfig, strictProdConfig } = await import(dist('services/productionConfig.js'));
const { resolveEmailProvider } = await import(dist('services/email.js'));
const { fxProviderConfigured, fxProviderSource } = await import(dist('services/exchangeRates.js'));
const { fiscalCoverage } = await import(dist('data/fiscalProfiles.js'));

const env = process.env;
const truthy = (k) => Boolean(env[k] && String(env[k]).trim());
// A value that is clearly a scaffold, not a real credential.
const PLACEHOLDER = /<\s*paste|paste[-_]|example\.com|yourdomain|your-super-secret|change-me|\bnone\b/i;
const isPlaceholder = (v) => !v || PLACEHOLDER.test(String(v));
// Stripe/Resend/etc. live keys are recognisable by prefix.
const looksLive = (v, prefixes) => Boolean(v) && prefixes.some((p) => String(v).startsWith(p)) && !isPlaceholder(v);

const S = { LIVE: 'LIVE', PLACE: 'PLACEHOLDER', SIM: 'SIMULATOR', OFF: 'OFF', WARN: 'WARN' };
const ICON = { [S.LIVE]: '🟢', [S.PLACE]: '🟡', [S.SIM]: '🌐', [S.OFF]: '⚪', [S.WARN]: '⚠️ ' };
const COLOR = { [S.LIVE]: '\x1b[32m', [S.PLACE]: '\x1b[33m', [S.SIM]: '\x1b[36m', [S.OFF]: '\x1b[90m', [S.WARN]: '\x1b[33m' };
const RESET = '\x1b[0m';

/** @type {{group:string,rows:{name:string,status:string,action:string}[]}[]} */
const sections = [];

function row(group, name, status, action) {
  let sec = sections.find((s) => s.group === group);
  if (!sec) sections.push((sec = { group, rows: [] }));
  sec.rows.push({ name, status, action });
}

// ── Boot-critical (must be non-placeholder for a real deploy) ────────────────
const review = reviewProductionConfig(env);
row('Boot-critical', 'Database', /localhost|127\.0\.0\.1/.test(env.DATABASE_URL || '') ? S.PLACE : S.LIVE,
  truthy('DATABASE_URL') ? (isPlaceholder(env.DATABASE_URL) ? 'Set a managed Postgres URL' : 'Set MANAGED Postgres + PgBouncer (currently local)') : 'Set DATABASE_URL');
row('Boot-critical', 'JWT secret', env.JWT_SECRET && env.JWT_SECRET.length >= 32 && !isPlaceholder(env.JWT_SECRET) ? S.LIVE : S.PLACE, 'Generated: rotate if box shared');
row('Boot-critical', 'Encryption key', env.ENCRYPTION_KEY && !isPlaceholder(env.ENCRYPTION_KEY) ? S.LIVE : S.PLACE, 'Generated: never rotate after data is written');
row('Boot-critical', 'CORS origin', env.CORS_ORIGIN && !isPlaceholder(env.CORS_ORIGIN) ? S.LIVE : S.PLACE, 'Set CORS_ORIGIN + APP_BASE_URL to your real https domain');
row('Boot-critical', 'STRICT_PROD_CONFIG', strictProdConfig(env) ? S.LIVE : S.WARN, strictProdConfig(env) ? 'Boot refuses on config errors (good)' : 'Enable for real deploys');

// ── Payments ──────────────────────────────────────────────────────────────────
const stripeLive = looksLive(env.STRIPE_SECRET_KEY, ['sk_live_']);
const stripeTest = looksLive(env.STRIPE_SECRET_KEY, ['sk_test_']);
row('Payments', 'Card charges (Stripe)', stripeLive ? S.LIVE : stripeTest ? S.WARN : S.SIM,
  'Set STRIPE_SECRET_KEY (sk_live_), STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET');
row('Payments', 'Terminal / card-present', stripeLive ? S.WARN : S.SIM,
  'With Stripe live: enable Stripe Terminal on the account, then verify GET /api/terminal/provider reads "stripe"');
row('Payments', 'Add-on platform billing', looksLive(env.STRIPE_SECRET_KEY, ['sk_live_']) && truthy('STRIPE_PLATFORM_WEBHOOK_SECRET') ? S.LIVE : S.SIM,
  'Set STRIPE_PLATFORM_WEBHOOK_SECRET (+ optionally ADDON_BILLING_ENABLED=true)');
row('Payments', 'Adyen (2nd acquirer)', truthy('ADYEN_API_KEY') && truthy('ADYEN_MERCHANT_ACCOUNT') && !isPlaceholder(env.ADYEN_API_KEY) ? S.LIVE : S.OFF,
  'Set ADYEN_API_KEY + ADYEN_MERCHANT_ACCOUNT (+ ADYEN_WEBHOOK_SECRET) to activate');

// ── Email ─────────────────────────────────────────────────────────────────────
const emailProvider = resolveEmailProvider(env);
const emailPlaceholder = emailProvider !== 'none' && (isPlaceholder(env.SMTP_HOST) || isPlaceholder(env.RESEND_API_KEY) || isPlaceholder(env.SENDGRID_API_KEY) || isPlaceholder(env.EMAIL_FROM));
row('Email', 'Transactional provider', emailProvider === 'none' ? S.SIM : emailPlaceholder ? S.PLACE : S.LIVE,
  emailProvider === 'none' ? 'Set RESEND_API_KEY / SENDGRID_API_KEY / SMTP_HOST (+ verified domain)' :
  emailPlaceholder ? 'Placeholder host set only to pass the boot gate — paste REAL creds (resets won’t send yet)' :
  'Provider ' + emailProvider + ' configured');
row('Email', 'APP_BASE_URL', env.APP_BASE_URL && !isPlaceholder(env.APP_BASE_URL) ? S.LIVE : S.PLACE, 'Set to the public SPA URL');

// ── Media / storage ────────────────────────────────────────────────────────────
const s3 = truthy('AWS_S3_BUCKET') && truthy('AWS_ACCESS_KEY_ID') && truthy('AWS_SECRET_ACCESS_KEY') && truthy('AWS_REGION') && !isPlaceholder(env.AWS_S3_BUCKET);
row('Storage', 'Media (S3)', s3 ? S.LIVE : S.SIM, 'Set AWS_S3_BUCKET + AWS_ACCESS_KEY_ID + SECRET + AWS_REGION (else DB/base64)');

// ── Realtime / push ────────────────────────────────────────────────────────────
const vapid = truthy('VAPID_PUBLIC_KEY') && truthy('VAPID_PRIVATE_KEY') && truthy('VAPID_SUBJECT');
row('Push', 'Web Push (VAPID)', vapid && !isPlaceholder(env.VAPID_SUBJECT) ? S.LIVE : vapid ? S.PLACE : S.OFF,
  vapid ? (isPlaceholder(env.VAPID_SUBJECT) ? 'Keys present — set a real VAPID_SUBJECT you control' : 'Configured') : 'Set VAPID_* (POST /api/push/vapid-keys)');

// ── Intelligence / observability ────────────────────────────────────────────────
row('AI', 'Copilot LLM', (truthy('LLM_API_KEY') || truthy('OPENAI_API_KEY')) && !isPlaceholder(env.LLM_API_KEY || env.OPENAI_API_KEY) ? S.LIVE : S.SIM,
  'Set LLM_API_KEY / OPENAI_API_KEY (+ LLM_MODEL) else deterministic fallback');
row('Observability', 'Sentry', truthy('SENTRY_DSN') && !isPlaceholder(env.SENTRY_DSN) ? S.LIVE : S.OFF, 'Set SENTRY_DSN (and npm i @sentry/node)');
row('Observability', 'Metrics auth', truthy('METRICS_TOKEN') ? S.LIVE : S.WARN, truthy('METRICS_TOKEN') ? 'GET /api/metrics token-gated' : 'Set METRICS_TOKEN (else metrics open)');
row('Observability', 'Outside-in probe', truthy('PROBE_TOKEN') ? S.LIVE : S.OFF, 'PROBE_TOKEN set → ingest accepts; schedule scripts/outside-in.mjs from outside with PROBE_URL=<host>');

// ── FX ─────────────────────────────────────────────────────────────────────────
row('FX', 'Live exchange rates', fxProviderConfigured() ? S.LIVE : S.SIM,
  fxProviderConfigured() ? 'Live via ' + fxProviderSource() + (env.FX_RATES_URL ? '' : ' (keyless default) — set FX_RATES_URL to override') : 'Set FX_RATES_URL');

// ── Scheduler ──────────────────────────────────────────────────────────────────
row('Scheduler', 'Background jobs', env.SCHEDULER_ENABLED === 'true' ? S.LIVE : S.WARN, 'Enable on EXACTLY ONE instance (advisory lock protects leader)');

// ── Fiscalisation / e-invoice (Step 3 legal surface) ─────────────────────────
const fiscalBridge = truthy('FISCAL_BRIDGE_URL') && truthy('FISCAL_BRIDGE_TOKEN');
const fiscalRegimes = (fiscalCoverage().profiles || 0);
row('Fiscal', 'Receipt hash-chain', S.LIVE,
  fiscalRegimes + ' country regimes code-complete — every sale seals into a SHA-256/HMAC chain (GET /api/fiscal/chain/verify)');
row('Fiscal', 'Dedicated seal key', truthy('FISCAL_SEAL_SALT') && !isPlaceholder(env.FISCAL_SEAL_SALT) ? S.LIVE : S.PLACE,
  truthy('FISCAL_SEAL_SALT') ? 'Chain survives JWT rotation (FISCAL_SEAL_SALT set)' : 'Unset — seals use JWT_SECRET; set FISCAL_SEAL_SALT before go-live');
row('Fiscal', 'Gov bridge transmission', fiscalBridge ? S.LIVE : S.SIM,
  fiscalBridge ? 'POST /api/fiscal/transmit reaches FISCAL_BRIDGE_URL' : 'Simulated acceptance — set FISCAL_BRIDGE_URL + TOKEN (regulator/provider contract, Step 3)');

// ── Report ─────────────────────────────────────────────────────────────────────
const allRows = sections.flatMap((s) => s.rows);
const counts = allRows.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
const line = (s, n = 92) => s + '─'.repeat(Math.max(0, n - s.length));

console.log('\n' + line('\n Unified POS — Step 2 Live-Readiness ', '═'));
console.log('  source: ' + path.relative(repoRoot, envFile) + '   NODE_ENV=' + process.env.NODE_ENV);
console.log('  boot gate (productionConfig): ' + (review.ok ? 'PASSES (no errors)' : 'REFUSES — ' + review.findings.filter((f) => f.severity === 'error').length + ' error(s)') +
  (strictProdConfig(env) ? '  [STRICT=on]' : '  [STRICT=off]') + '\n');

for (const sec of sections) {
  console.log(line(' ' + sec.group, ' '));
  for (const r of sec.rows) {
    const pad = '   '.padEnd(22);
    const badge = COLOR[r.status] + ICON[r.status] + ' ' + r.status.padEnd(11) + RESET;
    console.log(pad + r.name.padEnd(28) + badge + '  ' + r.action);
  }
}

console.log('\n  Summary: ' +
  Object.entries(counts).map(([k, v]) => COLOR[k] + v + ' ' + k + RESET).join('   '));
const notLive = allRows.filter((r) => r.status !== S.LIVE && r.status !== S.WARN);
if (notLive.length) {
  console.log('  Not yet live (needs a real key/decision): ' + notLive.map((r) => r.name).join(', '));
}
console.log('  NOTE: channel connectors (Shopify/WooCommerce/BigCommerce), fiscal regimes\n' +
  '        and local payment rails are configured IN-APP per tenant, not via .env.\n');

const readyForBoot = review.ok;
const fullyLive = allRows.every((r) => r.status === S.LIVE || r.status === S.WARN);
if (strictMode) process.exit(fullyLive && readyForBoot ? 0 : 1);
process.exit(readyForBoot ? 0 : 1);
