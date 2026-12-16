#!/usr/bin/env node
// ─── Environment configuration parity ────────────────────────────────────────
// A knob that the server reads but docker-compose does not forward is silently
// ignored in the one deployment style where operators most expect config to work,
// and a knob that is forwarded but never read is a lie in .env.example. Both
// failures are invisible at runtime, so they are checked here at build time.
//
// Three things must agree:
//   1. names read by the reliability/abuse-defense modules
//   2. names forwarded to the container by docker-compose.yml
//   3. names documented in .env.example
//
// It also guards the YAML mapping itself against the failure modes that actually
// break `docker compose up` (tabs, ragged indentation, duplicate keys), because
// there is no YAML parser in the dependency set and no reason to add one for a
// file this static.
//
// Usage: node scripts/config-parity.mjs      (exit 1 on any mismatch)
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

// Names that belong to this check. Deliberately prefixed: the platform has ~130
// env vars, and the ones that were added without touching docker-compose.yml are
// the reliability/abuse-defense family plus the payments-operations family
// (acquirer routing, disputes, pre-dispute alerts, partners, fleet, KYB gating).
const NAMES =
  'SLO_[A-Z0-9_]+|SLA_[A-Z0-9_]+|IP_[A-Z0-9_]+|ADAPTIVE_[A-Z0-9_]+|ANOMALY_[A-Z0-9_]+|ALERT_[A-Z0-9_]+|PROBE_[A-Z0-9_]+|FISCAL_[A-Z0-9_]+|RATE_LIMIT_[A-Z0-9_]+|RELIABILITY_[A-Z0-9_]+|METRICS_TOKEN|FRAUD_[A-Z0-9_]+|ACQUIRER_[A-Z0-9_]+|DISPUTE_[A-Z0-9_]+|PREDISPUTE_[A-Z0-9_]+|PARTNER_[A-Z0-9_]+|ISV_SHARE_PERCENT|FLEET_[A-Z0-9_]+|KYB_[A-Z0-9_]+|PROCESSING_BACKFILL_MARKUP_BPS|ADDON_[A-Z0-9_]+|USAGE_[A-Z0-9_]+|RENEWAL_[A-Z0-9_]+';

const MODULES = [
  'packages/server/src/services/slo.ts',
  'packages/server/src/services/sloPipeline.ts',
  'packages/server/src/services/observability.ts',
  'packages/server/src/services/ipTelemetry.ts',
  'packages/server/src/services/ipAnomaly.ts',
  'packages/server/src/services/adaptiveRate.ts',
  'packages/server/src/middleware/rateLimiter.ts',
  'packages/server/src/services/scheduledJobs.ts',
  'packages/server/src/routes/slo.ts',
  'packages/server/src/routes/security.ts',
  'packages/server/src/index.ts',
  // Payments operations: policy knobs read by the routes/services added to close
  // the payments-ops gap (routing, dispute economics, fleet lifecycle, KYB).
  'packages/server/src/services/fraud.ts',
  'packages/server/src/services/preDisputeOps.ts',
  'packages/server/src/services/partnerOps.ts',
  'packages/server/src/services/cardLedger.ts',
  'packages/server/src/routes/acquirers.ts',
  'packages/server/src/routes/disputeCases.ts',
  'packages/server/src/routes/preDispute.ts',
  'packages/server/src/routes/fleet.ts',
  'packages/server/src/routes/onboarding.ts',
  'packages/server/src/routes/processing.ts',
  // Paid add-ons: entitlement/checkout/usage knobs read by the add-on billing
  // service and the catalog trial-days default.
  'packages/server/src/data/appCatalog.ts',
  'packages/server/src/services/addonBilling.ts',
  // Fiscalisation: the legal receipt-sealing / e-invoice knobs (FISCAL_*) were
  // previously outside the gate, so compose/.env.example drift went unnoticed.
  'packages/server/src/services/fiscalization.ts',
];

// The probe script's own knobs are read on the host that runs it, never inside
// the container, so they must not be expected in the service environment.
// PROBE_TOKEN is the exception: it is shared with the ingest endpoint.
const HOST_ONLY = new Set([
  'PROBE_URL',
  'PROBE_REGION',
  'PROBE_SOURCE',
  'PROBE_INGEST',
  'PROBE_TIMEOUT_MS',
  'PROBE_REQUIRE_HTTPS',
  'PROBE_CERT_WARN_DAYS',
  'PROBE_EXPECT_METRICS_AUTH',
  'PROBE_GITHUB_ACTIONS',
]);

/** Names actually read through an env helper, not merely mentioned in a string. */
function readNames() {
  // A bare quoted 'IP_VERDICT' is an audit action name, so a match has to sit in
  // an env-reading call: envNum('X', d) / numEnv('X', d) / num('X', d) /
  // envRaw('X') / process.env.X.
  const callRe = new RegExp(
    `(?:env(?:Num|Raw|Ratio|Bool|Str)|numEnv|num|intEnv|boolEnv|flag)\\(\\s*['"](${NAMES})['"]`,
    'g',
  );
  const dotRe = new RegExp(`process\\.env\\.(${NAMES})\\b`, 'g');
  const found = new Set();
  for (const rel of MODULES) {
    const text = read(rel);
    for (const m of text.matchAll(callRe)) found.add(m[1]);
    for (const m of text.matchAll(dotRe)) found.add(m[1]);
  }
  for (const k of HOST_ONLY) found.delete(k);
  return found;
}

/** Parse the app service's `environment:` mapping, checking its shape as we go. */
function composeEnv() {
  const lines = read('docker-compose.yml').split(/\r?\n/);
  const problems = [];
  lines.forEach((line, i) => {
    if (line.includes('\t')) problems.push(`docker-compose.yml L${i + 1}: tab character (YAML forbids tabs)`);
  });
  const appAt = lines.findIndex((l) => /^ {2}app:\s*$/.test(l));
  if (appAt < 0) return { keys: new Map(), problems: [...problems, 'no "app" service found'] };
  const envAt = lines.findIndex((l, i) => i > appAt && /^ {4}environment:\s*$/.test(l));
  if (envAt < 0) return { keys: new Map(), problems: [...problems, 'app service has no environment: block'] };

  const keys = new Map();
  let passthrough = 0;
  for (let i = envAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent < 6) break; // end of the mapping
    if (indent !== 6) {
      problems.push(`docker-compose.yml L${i + 1}: indent ${indent}, expected 6 -> "${line.trim()}"`);
      continue;
    }
    const m = line.match(/^ {6}([A-Za-z0-9_]+):(.*)$/);
    if (!m) {
      problems.push(`docker-compose.yml L${i + 1}: not a KEY: value entry -> "${line.trim()}"`);
      continue;
    }
    const [, key, rawValue] = m;
    if (keys.has(key)) problems.push(`duplicate key "${key}" at L${i + 1} (first at L${keys.get(key)})`);
    keys.set(key, i + 1);
    const pt = /^\s*\$\{([A-Za-z0-9_]+):-\}\s*$/.exec(rawValue);
    if (pt) {
      if (pt[1] !== key) problems.push(`L${i + 1}: forwards "${pt[1]}" under the name "${key}"`);
      passthrough++;
    }
  }
  return { keys, problems, passthrough };
}

const used = readNames();
const compose = composeEnv();
const problems = [...compose.problems];

const missing = [...used].filter((k) => !compose.keys.has(k)).sort();
if (missing.length) {
  problems.push(
    `read by the server but NOT forwarded to the container (a compose deploy would ignore it): ${missing.join(', ')}`,
  );
}

// Only the prefixed family is audited for the reverse direction: the compose
// block legitimately carries unrelated vars (NODE_ENV, DATABASE_URL, ...).
const family = new RegExp(`^(${NAMES})$`);
const stale = [...compose.keys.keys()].filter((k) => family.test(k) && !used.has(k) && !HOST_ONLY.has(k)).sort();
if (stale.length) {
  problems.push(`forwarded but not read by any module under test (typo, or the read moved): ${stale.join(', ')}`);
}

// Every forwarded knob must be discoverable, and the reverse catches a documented
// variable that nothing reads.
const example = read('.env.example');
const documented = new Set();
for (const m of example.matchAll(/^\s*#?\s*([A-Z0-9_]+)=/gm)) documented.add(m[1]);

const undescribed = [...compose.keys.keys()]
  .filter((k) => family.test(k) && !documented.has(k))
  .sort();
if (undescribed.length) {
  problems.push(`forwarded but not documented in .env.example: ${undescribed.join(', ')}`);
}

const unreadDoc = [...documented].filter((k) => family.test(k) && !used.has(k) && !HOST_ONLY.has(k)).sort();
if (unreadDoc.length) {
  problems.push(`documented in .env.example but never read (delete or fix the name): ${unreadDoc.join(', ')}`);
}

const undocumentedUsed = [...used].filter((k) => !documented.has(k)).sort();
if (undocumentedUsed.length) {
  problems.push(`read by the server but undocumented in .env.example: ${undocumentedUsed.join(', ')}`);
}

console.log(
  `config parity: ${used.size} knobs read, ${compose.keys.size} forwarded ` +
    `(${compose.passthrough ?? 0} blank-passthrough), ${documented.size} names in .env.example`,
);

if (problems.length) {
  console.error('\nconfig parity FAILED:');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('OK: code, docker-compose and .env.example agree on every reliability/abuse-defense knob.');
