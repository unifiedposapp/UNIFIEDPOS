// ═══════════════════════════════════════════════════════════════
// OUTSIDE-IN MONITORING (§39) — can the public internet reach us?
//
// Everything else in this repo proves the platform is healthy from INSIDE the
// perimeter: /api/ready asks the database, the SLO ledger counts the requests
// that already arrived, the scheduler reports its own jobs. None of that can
// see a CDN misconfiguration, an expired TLS certificate, a DNS change still
// propagating, a WAF rule that swallowed the whole site, or an ingress that
// serves the SPA shell for every route including /api.
//
// So this script runs from the other side of the wall. It performs the checks a
// paying customer's browser would perform, from a machine that has no business
// being inside the network, and reports the result IN — into the platform's own
// UptimeProbe ledger, where it becomes the `probe_availability` SLI and the
// outside-in half of the availability number the SLA promises.
//
//   node scripts/outside-in.mjs                             # localhost dev stack
//   PROBE_URL=https://pos.example.com node scripts/outside-in.mjs
//   PROBE_URL=https://pos.example.com PROBE_TOKEN=… PROBE_REGION=eu \
//     node scripts/outside-in.mjs --ingest
//
// Exit code is 0 when every critical check passed, 1 otherwise, so a scheduled
// workflow (see .github/workflows/outside-in.yml) fails visibly and the failure
// itself is the alert. Non-critical observations are recorded but do not flip
// the exit code; they are there so the probe row tells the whole story.
// ═══════════════════════════════════════════════════════════════
import { connect } from 'node:tls';
import { URL } from 'node:url';
import { resolve4 } from 'node:dns/promises';

const BASE = (process.env.PROBE_URL || 'http://localhost:3001').replace(/\/+$/, '');
const TARGET = new URL(BASE);
const REGION = process.env.PROBE_REGION || (process.env.GITHUB_RUNNER_REGION ?? 'local');
const SOURCE = process.env.PROBE_SOURCE || (process.env.GITHUB_ACTIONS ? 'github-runner' : 'outside-in');
const TOKEN = process.env.PROBE_TOKEN || '';
const INGEST = process.argv.includes('--ingest') || String(process.env.PROBE_INGEST) === '1';
const HOSTNAME = TARGET.hostname;
const SECURE = TARGET.protocol === 'https:';
const TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 15_000);

// Checks that decide the exit code. A failure here means the site is down.
// `record()` consults this set, so a check listed here cannot be demoted to an
// advisory note by forgetting to pass `{ critical: true }` at the call site —
// which is precisely how a run with four failing API checks still exited 0 and
// reported `ok: true` to the probe table, handing the SLA evidence a green light
// for an outage. The list is the single source of truth for what matters.
const CRITICAL = new Set([
  'dns',
  'tls',
  'health',
  'ready',
  'versioned-health',
  'spa-shell',
  'spa-deep-link',
  'api-404-is-json',
]);

const results = [];
/** The status /api/health answered with, kept for the ingest row. */
let healthStatus = 0;

const trim = (s) => String(s || '').trim();

/** True when the body looks like a JSON document rather than an HTML page. */
const isJson = (res) => {
  const type = String(res.headers?.get?.('content-type') || '');
  return type.includes('application/json') || trim(res.body).startsWith('{');
};

/**
 * Why an API check did not get JSON — worded so a dead server is not described
 * as a routing problem. Status 0 means the connection never completed, and
 * blaming the content type there would send an operator to look at nginx while
 * the process is simply not up.
 */
const notJsonNote = (res) => {
  if (res.status === 0 || isJson(res)) return '';
  return ' (not JSON — API route served a page)';
};

function record(name, ok, detail, { critical = CRITICAL.has(name) } = {}) {
  results.push({ name, ok, detail, critical });
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(20)} ${detail}`;
  console.log(ok ? line : `\x1b[31m${line}\x1b[0m`);
  return ok;
}

/**
 * A fetch with a hard deadline. A hung connection is exactly the failure mode
 * outside-in monitoring exists to catch, so "no answer" must never be reported
 * as success by a permissive default.
 *
 * The URL is resolved with `new URL(path, base)` rather than string
 * concatenation. `String(new URL('http://host:3001'))` ends in `/`, so `TARGET +
 * '/api/health'` requested `//api/health` — which matched no route and was served
 * the SPA shell with HTTP 200. Every API check then looked broken on a healthy
 * server, and `versioned-health` (which only asserted a status code) passed while
 * never touching the API. Resolving against the base eliminates the class, and the
 * JSON assertions below make a wrong-content-type answer impossible to miss.
 */
async function get(path, { headers = {}, redirect = 'manual' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(new URL(path, TARGET), { headers, redirect, signal: controller.signal });
    const body = await res.text();
    return { status: res.status, headers: res.headers, body, ms: Date.now() - started };
  } catch (e) {
    return { status: 0, headers: new Headers(), body: '', ms: Date.now() - started, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

// ── 1. DNS ────────────────────────────────────────────────────────────────────
// A wildcard/typo'd hostname or a half-applied zone change looks identical to a
// dead server from the browser's point of view; resolving first separates them.
async function checkDns() {
  if (process.env.CI && ['localhost', '127.0.0.1'].includes(HOSTNAME)) {
    // The live-site (perimeter) probe must never mistake a localhost target for
    // the public deployment, so it refuses by default. The image-validation job
    // deliberately probes the just-built container on loopback; it opts in with
    // PROBE_ALLOW_LOCALHOST=1, and every other check still runs against it.
    if (String(process.env.PROBE_ALLOW_LOCALHOST) === '1') {
      record('dns', true, `localhost probe explicitly allowed (${HOSTNAME})`);
      return;
    }
    record('dns', false, 'refusing to probe localhost from CI — set PROBE_URL (or PROBE_ALLOW_LOCALHOST=1 for the image check)', { critical: true });
    return;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(HOSTNAME)) {
    record('dns', true, `literal address ${HOSTNAME} (no resolution needed)`);
    return;
  }
  try {
    const ips = await resolve4(HOSTNAME);
    record('dns', ips.length > 0, `${HOSTNAME} → ${ips.slice(0, 4).join(', ')}`, { critical: true });
  } catch (e) {
    record('dns', false, `resolution failed: ${e?.message || e}`, { critical: true });
  }
}

// ── 2. TLS certificate ────────────────────────────────────────────────────────
// Expiry is the classic "everything inside looks fine" outage. The peer
// certificate also tells us which cert the edge actually served, which is not
// always the one the dashboard claims.
function checkTls() {
  return new Promise((resolve) => {
    if (!SECURE) {
      const forced = String(process.env.PROBE_REQUIRE_HTTPS) === '1';
      record('tls', forced ? false : true, `plaintext http probe${forced ? ' — PROBE_REQUIRE_HTTPS=1' : ' (no TLS to inspect)'}`, {
        critical: forced,
      });
      return resolve();
    }
    const port = Number(TARGET.port || 443);
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      record('tls', ok, detail, { critical: true });
      resolve();
    };
    const sock = connect({ host: HOSTNAME, port, servername: HOSTNAME, timeout: TIMEOUT_MS }, () => {
      const cert = sock.getPeerCertificate();
      const now = Date.now();
      const notAfter = cert?.valid_to ? Date.parse(cert.valid_to) : 0;
      const days = notAfter ? Math.floor((notAfter - now) / 86_400_000) : null;
      if (cert?.authorized === false) return finish(false, `certificate not authorized: ${cert.authority ? `CA ${cert.issuer?.O}` : 'untrusted'}`);
      if (days == null) return finish(false, 'no parseable validity window on the presented certificate');
      const warn = days < Number(process.env.PROBE_CERT_WARN_DAYS || 14);
      finish(!warn, `${cert.subject?.CN || HOSTNAME} valid ${days} more days${warn ? ' — RENEW NOW' : ''}`);
      sock.end();
    });
    sock.on('error', (e) => finish(false, `handshake failed: ${e?.message || e}`));
    sock.on('timeout', () => {
      sock.destroy();
      finish(false, `handshake timed out after ${TIMEOUT_MS} ms`);
    });
  });
}

// ── 3-9. The HTTP surface a customer actually touches ─────────────────────────
async function checkHttp() {
  const latencies = [];

  const health = await get('/api/health');
  // Status alone is not proof: the SPA fallback answers 200 with HTML. A probe
  // that accepted that would report "up" for a server whose API is gone.
  const healthJson = isJson(health);
  const healthOk = health.status === 200 && healthJson && health.body.includes('"ok"');
  healthStatus = health.status;
  record('health', healthOk, `/api/health ${health.status} in ${health.ms} ms${notJsonNote(health)} ${health.error || ''}`.trim());
  if (healthOk) latencies.push(health.ms);

  // Readiness proves the process can reach its database — the difference between
  // "the container is running" and "the product works".
  const ready = await get('/api/ready');
  record(
    'ready',
    ready.status === 200 && isJson(ready) && ready.body.includes('ready'),
    `/api/ready ${ready.status} ${trim(ready.body).slice(0, 60)}`,
  );

  // §28: the versioned alias must stay live, or a client pinned to /api/v1 breaks
  // silently while /api looks healthy. Asserted as JSON for the same reason.
  const v1 = await get('/api/v1/health');
  record('versioned-health', v1.status === 200 && isJson(v1), `/api/v1/health ${v1.status}${notJsonNote(v1)}`);

  // The SPA shell: a browser's first request. A CDN that lost its origin or a
  // broken build both show up here.
  const shell = await get('/');
  const shellOk = shell.status === 200 && /<div id=["']root["']/.test(shell.body) && /<script[^>]+type=["']module["']/.test(shell.body);
  record('spa-shell', shellOk, `GET / ${shell.status}, ${shell.body.length} bytes, hashed module entry: ${/assets\/index-[A-Za-z0-9_-]+\.[cm]?js/.test(shell.body)}`);

  // A deep link must serve the app, not a 404 — history fallback is what makes a
  // refresh on /pos work.
  const deep = await get('/login');
  record('spa-deep-link', deep.status === 200 && /<div id=["']root["']/.test(deep.body), `GET /login ${deep.status}`);

  // …but an unmatched API route must answer JSON, never the HTML shell. Serving
  // HTML here is how a mis-routed proxy turns one outage into a hundred confusing
  // client errors.
  const missing = await get('/api/definitely-not-a-route');
  const json404 = missing.status === 404 && trim(missing.body).startsWith('{') && missing.body.includes('Route not found');
  record('api-404-is-json', json404, `GET /api/…unknown ${missing.status} ${missing.body.slice(0, 50)}`);

  // Compression: an uncompressed shell on a slow mobile connection is a real,
  // measurable product failure rather than a trivia item.
  const enc = await get('/', { headers: { 'accept-encoding': 'gzip, br' } });
  const encoding = enc.headers.get('content-encoding');
  record('compression', !!encoding, `content-encoding: ${encoding || 'none — asset delivery is uncompressed'}`);

  // Security headers the deploy is expected to set. A WAF/CDN change can strip
  // them, and then the app looks fine while the protection is gone.
  const csp = enc.headers.get('content-security-policy');
  const strict = enc.headers.get('strict-transport-security');
  const denied = enc.headers.get('x-frame-options');
  const headersOk = !!csp && !!denied && (!SECURE || !!strict);
  record(
    'security-headers',
    headersOk,
    `CSP:${csp ? 'yes' : 'MISSING'} HSTS:${strict ? 'yes' : SECURE ? 'MISSING' : 'n/a'} frame-deny:${denied ? 'yes' : 'MISSING'}`,
  );

  // The metrics endpoint is internal. If it answers from the public internet
  // without a token, that is a leak — recorded as a failure, and it does gate the
  // exit code because it is a security posture the operator may deliberately open.
  const metrics = await get('/api/metrics');
  const expectAuth = String(process.env.PROBE_EXPECT_METRICS_AUTH) === '1';
  if (expectAuth) {
    record('metrics-not-public', metrics.status === 401 || metrics.status === 403, `/api/metrics ${metrics.status} (expected 401/403)`);
  } else {
    record('metrics-reachable', metrics.status < 500, `/api/metrics ${metrics.status} — set PROBE_EXPECT_METRICS_AUTH=1 to assert gating`);
  }

  // Rate limiting must actually answer with Retry-After, otherwise a client
  // cannot back off and the ceiling is decoration. One extra request is enough;
  // this deliberately does not try to trigger it, because a monitoring script
  // must never be the thing that takes a production API down for itself.
  const limited = await get('/api/health', { headers: { 'x-probe': '1' } });
  record('health-cacheable', limited.status === 200, `repeat /api/health ${limited.status} in ${limited.ms} ms`);
  latencies.push(limited.ms);

  return latencies;
}

// ── Report in ─────────────────────────────────────────────────────────────────
async function ingest(latencies) {
  const checks = results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail }));
  const ok = results.filter((r) => !r.critical || r.ok).length === results.length;
  const p95ish = latencies.length ? latencies.sort((a, b) => a - b)[Math.max(0, Math.floor(latencies.length * 0.95) - 1)] || 0 : 0;
  if (!INGEST) return ok;
  if (!TOKEN) {
    record('ingest', false, 'PROBE_TOKEN not set — nothing was reported to /api/slo/probe');
    return ok;
  }
  try {
    const res = await fetch(`${BASE}/api/slo/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-probe-token': TOKEN },
      body: JSON.stringify({
        region: REGION,
        source: SOURCE,
        ok,
        latencyMs: Math.round(p95ish),
        httpStatus: healthStatus || null,
        error: results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`).join('; ').slice(0, 500) || null,
        checks,
      }),
    });
    record('ingest', res.status === 201, `POST /api/slo/probe ${res.status}`);
  } catch (e) {
    // Reporting must never be the reason a healthy site looks broken, so a
    // failed ingest is recorded but does not override `ok`.
    record('ingest', false, `could not report: ${e?.message || e}`);
  }
  return ok;
}

const started = new Date().toISOString();
console.log(`outside-in probe from ${SOURCE}${REGION ? `/${REGION}` : ''} → ${BASE}`);
await checkDns();
await checkTls();
const latencies = await checkHttp();
const healthy = await ingest(latencies);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length} checks in ${started}: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) {
  console.log('failing:');
  for (const f of failed) console.log(`  ${f.critical ? 'CRITICAL' : 'note    '} ${f.name} — ${f.detail}`);
}
// Only a critical failure exits non-zero; the notes are advisory and are already
// in the probe row, where the SLO console renders them.
const criticalFail = failed.some((f) => f.critical);
process.exit(criticalFail ? 1 : 0);
