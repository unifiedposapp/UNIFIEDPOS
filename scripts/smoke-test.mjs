#!/usr/bin/env node
/**
 * Post-deploy smoke test (zero dependencies — uses Node 20's global fetch).
 *
 * Hits a deployed instance and exits non-zero on any failure, so a deploy
 * pipeline or release hook can gate promotion on it.
 *
 * The script has two halves.
 *
 * 1. Unauthenticated. It asserts *refusals* as well as responses. The SLA console
 *    (/api/slo) and the network-defense console (/api/security) return
 *    platform-wide data with no tenant column, and probe ingest is required to
 *    fail closed when PROBE_TOKEN is unset. A smoke test that only checked
 *    /api/health would pass unchanged on a deployment where those endpoints are
 *    wide open, so an unauthenticated 200 is treated here as a failure, not a
 *    bonus.
 *
 * 2. Authenticated (optional). Given platform-operator credentials it reads the
 *    reliability surfaces back live, which is the only way to prove the SLO
 *    pipeline, the adaptive-limit policy and the response shapes the SPA expects
 *    are actually wired up in this build. Without credentials those checks print
 *    SKIPPED — visibly, with the reason — rather than looking like they ran.
 *
 * Usage:
 *   node scripts/smoke-test.mjs
 *   SMOKE_URL=https://pos.example.com node scripts/smoke-test.mjs
 *   SMOKE_TIMEOUT_MS=15000 node scripts/smoke-test.mjs
 *   SMOKE_ADMIN_EMAIL=ops@example.com SMOKE_ADMIN_PASSWORD=… node scripts/smoke-test.mjs
 *   SMOKE_PROBE_TOKEN=… node scripts/smoke-test.mjs
 *
 * Env:
 *   SMOKE_URL             base URL of the running app (default http://localhost:3001)
 *   SMOKE_TIMEOUT_MS      per-request timeout in ms (default 8000)
 *   SMOKE_ADMIN_EMAIL     SUPER_ADMIN sign-in for the read-back half (optional)
 *   SMOKE_ADMIN_PASSWORD  …and its password
 *   SMOKE_PROBE_TOKEN     the deployment's PROBE_TOKEN, to verify probe ingest writes
 */

const baseUrl = (process.env.SMOKE_URL || 'http://localhost:3001').replace(/\/+$/, '');
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 8000);

/** 401 (no session) and 403 (session, wrong role) both prove the gate holds. */
const operatorGate = (status) => status === 401 || status === 403;

/**
 * Checks that need no session. `expect` may be a status, a list of acceptable
 * statuses, or a predicate; `body`/`text` predicates are applied only to a 2xx
 * response (see runCheck).
 */
const checks = [
  {
    name: 'liveness    GET /api/health',
    path: '/api/health',
    expect: 200,
    body: (b) => b && b.status === 'ok',
  },
  {
    name: 'readiness   GET /api/ready',
    path: '/api/ready',
    expect: 200,
    body: (b) => b && b.status === 'ready',
  },
  {
    name: 'metrics     GET /api/metrics',
    path: '/api/metrics',
    // A 401 is a pass: it means METRICS_TOKEN is configured and the scrape
    // endpoint is not public. When it is open, the SLA measurement classes must
    // actually be exported — the availability promise is computed from these.
    expect: [200, 401],
    text: (t) =>
      ['eligible', 'eligible_good', 'shed', 'probe'].every((c) =>
        t.includes(`pos_http_measured_requests_total{class="${c}"}`),
      ),
  },
  {
    name: 'probe gate  POST /api/slo/probe',
    path: '/api/slo/probe',
    method: 'POST',
    json: { ok: true, latencyMs: 1, region: 'smoke' },
    // 503 = PROBE_TOKEN unset, so ingest refuses everything (fail closed).
    // 401 = token configured and this anonymous body was rejected.
    expect: [503, 401],
  },
  { name: 'slo guard   GET /api/slo', path: '/api/slo', expect: operatorGate },
  { name: 'security guard GET /api/security/overview', path: '/api/security/overview', expect: operatorGate },
];

/** Read-backs that need a platform session. Skipped without credentials. */
const authChecks = [
  {
    name: 'SLO console    GET /api/slo',
    path: '/api/slo',
    expect: 200,
    // Every published objective must be present, or the dashboard would silently
    // chart a subset of the SLA.
    body: (b) => {
      const d = b && b.data;
      return (
        !!d &&
        Array.isArray(d.targets) && d.targets.length >= 4 &&
        Array.isArray(d.snapshots) && Array.isArray(d.alerts) &&
        Array.isArray(d.defaults) && Array.isArray(d.kinds)
      );
    },
  },
  {
    name: 'live counters  GET /api/slo/observability',
    path: '/api/slo/observability',
    expect: 200,
    body: (b) => b && b.success === true && b.data && typeof b.data === 'object',
  },
  { name: 'latency        GET /api/slo/latency', path: '/api/slo/latency?days=7', expect: 200 },
  { name: 'SLI history    GET /api/slo/history/availability', path: '/api/slo/history/availability?days=30', expect: 200 },
  {
    name: 'incidents      GET /api/slo/incidents',
    path: '/api/slo/incidents?limit=10',
    expect: 200,
    body: (b) => b && b.success === true && Array.isArray(b.data),
  },
  { name: 'defense        GET /api/security/overview', path: '/api/security/overview?hours=6', expect: 200 },
  {
    // The UI renders this policy verbatim; a missing branch would leave the
    // operator console showing undefined thresholds.
    name: 'defense policy GET /api/security/config',
    path: '/api/security/config',
    expect: 200,
    body: (b) => {
      const d = b && b.data;
      return !!d && !!d.anomaly && !!d.escalation && !!d.adaptive && !!d.levelCeiling && !!d.severityBands;
    },
  },
  { name: 'blocklist      GET /api/security/blocklist', path: '/api/security/blocklist', expect: 200 },
];

/** Probe ingest round-trip: only meaningful when the caller knows the shared token. */
const probeCheck = {
  name: 'probe ingest POST /api/slo/probe',
  path: '/api/slo/probe',
  method: 'POST',
  json: { ok: true, latencyMs: 1, httpStatus: 200, region: 'smoke', source: 'smoke-test' },
  expect: 201,
  body: (b) => Boolean(b && b.success === true && b.data && b.data.id),
};

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

function describeExpect(expect) {
  if (typeof expect === 'function') return 'per status predicate';
  if (Array.isArray(expect)) return expect.join('/');
  return String(expect);
}

async function runCheck(check, token) {
  const url = `${baseUrl}${check.path}`;
  const headers = { ...(check.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  let body;
  if (check.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(check.json);
  }
  try {
    const res = await fetchWithTimeout(url, { method: check.method || 'GET', headers, body });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* body is not JSON */
    }
    // Body/text assertions describe a SUCCESSFUL response only. A refusal the
    // check asked for carries no meaningful payload, so applying a predicate
    // there would fail a deployment for being correctly secure.
    const succeeded = res.status >= 200 && res.status < 300;
    const ok = typeof check.expect === 'function' ? check.expect(res.status) : (check.expect.includes
      ? check.expect.includes(res.status)
      : res.status === check.expect);
    const bodyOk = !succeeded || !check.body || Boolean(check.body(json));
    const textOk = !succeeded || !check.text || Boolean(check.text(text));
    if (ok && bodyOk && textOk) {
      console.log(`  PASS  ${check.name} — HTTP ${res.status}`);
      return true;
    }
    const why = !ok
      ? `HTTP ${res.status} (expected ${describeExpect(check.expect)})`
      : !bodyOk
        ? 'response body did not match the expected shape'
        : 'response text did not match';
    console.error(`  FAIL  ${check.name} — ${why}` + (text ? ` body=${text.slice(0, 160)}` : ''));
    return false;
  } catch (err) {
    console.error(`  FAIL  ${check.name} — ${err && err.message ? err.message : err}`);
    return false;
  }
}

/** Returns a bearer token, or null if sign-in did not produce one. */
async function operatorToken(email, password) {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const json = await res.json().catch(() => null);
    const token = json && json.data && json.data.token;
    if (!token) {
      console.error(
        `  FAIL  sign-in POST /api/auth/login — HTTP ${res.status}` +
          ` ${(json && (json.error || json.message)) || 'no token in response'}`,
      );
      return null;
    }
    console.log(`  PASS  sign-in POST /api/auth/login — HTTP ${res.status}`);
    return token;
  } catch (err) {
    console.error(`  FAIL  sign-in POST /api/auth/login — ${err && err.message ? err.message : err}`);
    return null;
  }
}

async function main() {
  console.log(`[smoke] target ${baseUrl} (timeout ${timeoutMs}ms)`);
  let passed = 0;
  let failed = 0;
  const skipped = [];

  for (const check of checks) {
    (await runCheck(check, null)) ? passed++ : failed++;
  }

  const email = process.env.SMOKE_ADMIN_EMAIL;
  const password = process.env.SMOKE_ADMIN_PASSWORD;
  if (email && password) {
    const token = await operatorToken(email, password);
    if (token) {
      // Signing in is itself an assertion - it is the one that proves the
      // operator account on this deployment is usable - so it is counted, not
      // just announced. Without this the run printed sixteen PASS lines and
      // then reported "all 15 check(s) passed".
      passed++;
      for (const check of authChecks) {
        (await runCheck(check, token)) ? passed++ : failed++;
      }
    } else {
      // Credentials were supplied and did not work: the read-backs are unverified,
      // which is a failed deploy, not a skipped one.
      failed += authChecks.length;
    }
  } else {
    skipped.push(...authChecks.map((c) => c.name));
  }

  if (process.env.SMOKE_PROBE_TOKEN) {
    probeCheck.headers = { 'x-probe-token': process.env.SMOKE_PROBE_TOKEN };
    (await runCheck(probeCheck, null)) ? passed++ : failed++;
  } else {
    skipped.push(probeCheck.name);
  }

  if (skipped.length) {
    console.log(`[smoke] skipped ${skipped.length} check(s) (no credentials supplied): ${skipped.join('; ')}`);
    console.log('[smoke] set SMOKE_ADMIN_EMAIL/SMOKE_ADMIN_PASSWORD (+ SMOKE_PROBE_TOKEN) to include them.');
  }
  if (failed > 0) {
    console.error(`[smoke] ${failed} check(s) failed, ${passed} passed.`);
    process.exit(1);
  }
  console.log(`[smoke] all ${passed} check(s) passed.`);
  process.exit(0);
}

main();
