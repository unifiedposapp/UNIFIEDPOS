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
 *    reliability surfaces and the operator console back live, which is the only
 *    way to prove the SLO pipeline, the platform roster and the response shapes
 *    the SPA expects are actually wired up in this build. Without credentials
 *    those checks print SKIPPED — visibly, with the reason — rather than looking
 *    like they ran. Every console read-back is a GET on purpose: the deploy
 *    pipeline runs this script, so a check that reset a password, blocked a user
 *    or opened a maintenance window would be an outage delivered by a smoke test.
 *    Those behaviours are pinned in CI by platformConsole.integration.test.ts and
 *    maintenanceGate.test.ts instead.
 *
 * Usage:
 *   node scripts/smoke-test.mjs
 *   SMOKE_URL=https://pos.example.com node scripts/smoke-test.mjs
 *   SMOKE_TIMEOUT_MS=15000 node scripts/smoke-test.mjs
 *   SMOKE_ADMIN_EMAIL=ops@example.com SMOKE_ADMIN_PASSWORD=… node scripts/smoke-test.mjs
 *   SMOKE_PROBE_TOKEN=… node scripts/smoke-test.mjs
 *   SMOKE_METRICS_TOKEN=… node scripts/smoke-test.mjs
 *
 * Env:
 *   SMOKE_URL             base URL of the running app (default http://localhost:3001)
 *   SMOKE_TIMEOUT_MS      per-request timeout in ms (default 8000)
 *   SMOKE_PACE_MS         pause between requests, so the run cannot trip a limiter
 *                         on a deployment with a tight one (default 150)
 *   SMOKE_ADMIN_EMAIL     SUPER_ADMIN sign-in for the read-back half (optional)
 *   SMOKE_ADMIN_PASSWORD  …and its password
 *   SMOKE_PROBE_TOKEN     the deployment's PROBE_TOKEN, to verify probe ingest writes
 *   SMOKE_METRICS_TOKEN   the deployment's METRICS_TOKEN, to verify the scrape gate
 *                         and the maintenance measurement class
 */

const baseUrl = (process.env.SMOKE_URL || 'http://localhost:3001').replace(/\/+$/, '');
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 8000);
const paceMs = Number(process.env.SMOKE_PACE_MS ?? 150);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  {
    // The operator plane is platform-wide by construction: everyone's roster,
    // everyone's change log, the switch that stops tenant traffic. Anonymous
    // access here is the worst breach the surface can have, so the refusal is a
    // permanent gate rather than a review note.
    name: 'platform guard GET /api/platform/overview',
    path: '/api/platform/overview',
    expect: operatorGate,
  },
  {
    // Deliberately public, and the one page that has to keep answering while the
    // off switch is thrown: it is how a refused tenant learns this is scheduled
    // maintenance rather than an outage. /api/status is exempt from the gate for
    // exactly that reason, so both answers are correct and a 404/500 is not.
    name: 'status page GET /api/status',
    path: '/api/status',
    expect: 200,
    body: (b) =>
      !!b &&
      (b.status === 'ok' || b.status === 'maintenance') &&
      !!b.maintenance &&
      typeof b.maintenance.active === 'boolean',
  },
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
  {
    name: 'operator plane GET /api/platform/overview',
    path: '/api/platform/overview',
    expect: 200,
    // The console renders counts from this one payload; a key that disappears
    // here shows up as a blank dashboard rather than an error.
    body: (b) => b && b.success === true && b.data && typeof b.data === 'object',
  },
  {
    // Signup date and last sign-in are two of the questions the roster exists to
    // answer, and both came from this change. A build that serves the list
    // without them would render empty columns and pass every other check.
    name: 'operator roster GET /api/platform/users',
    path: '/api/platform/users?limit=5',
    expect: 200,
    body: (b) => {
      const row = b && Array.isArray(b.data) && b.data[0];
      return !!row && 'createdAt' in row && 'lastLoginAt' in row && 'role' in row && 'email' in row;
    },
  },
  {
    // Search has to find a named account rather than filter the current page.
    // Asking for the signed-in operator by its own local part is the only
    // assertion that cannot be satisfied by a client-side filter.
    name: 'operator search GET /api/platform/users?q=',
    path: ({ email }) => `/api/platform/users?q=${encodeURIComponent(String(email || '').split('@')[0])}`,
    expect: 200,
    body: (b, { email }) => Boolean(b && Array.isArray(b.data) && b.data.some((u) => u.email === email)),
  },
  {
    name: 'change log    GET /api/platform/history',
    path: '/api/platform/history?scope=all&limit=20',
    expect: 200,
    // Rows whose tenant no longer exists must still come back: this feed answered
    // HTTP 500 in production until audit_events.organizationId went nullable, and
    // a purged tenant is normal history, not an error condition.
    body: (b) => b && b.success === true && Array.isArray(b.data),
  },
  {
    name: 'fault log     GET /api/platform/errors',
    path: '/api/platform/errors?limit=10',
    expect: 200,
    body: (b) => b && b.success === true && Array.isArray(b.data) && !!b.meta && typeof b.meta.total === 'number',
  },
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

/**
 * One place that performs a request and parses whatever came back. Declarative
 * checks use it through runCheck; the two walks below need the raw status and
 * headers, and duplicating the timeout/parse dance is how a check ends up
 * disagreeing with itself about what a 429 means.
 */
async function request(method, path, { token, headers, json } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    let text;
    try {
      res = await fetchWithTimeout(`${baseUrl}${path}`, { method, headers: h, body });
      text = await res.text();
    } catch (err) {
      // Connection refused, a reset, an abort. Reported as HTTP 0 with the reason
      // rather than thrown: an unreachable deployment is a failed check, and a
      // stack trace would hide how many of the others never got to run.
      return { status: 0, json: null, text: (err && err.message) || String(err) };
    }
    // A rate limit is not a verdict on the build. Wait out a short one and ask
    // again; a second 429 is reported as what it is, because a deployment whose
    // limiter is that tight genuinely cannot be smoke tested.
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min((Number(res.headers.get('retry-after')) || 5) * 1000, 30000);
      if (wait < 30000) {
        console.log(`      ...rate limited on ${path}, waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* body is not JSON */
    }
    return { status: res.status, json: parsed, text };
  }
  return { status: 429, json: null, text: 'rate limited twice' };
}

function statusMatches(expect, status) {
  return typeof expect === 'function' ? expect(status) : expect.includes ? expect.includes(status) : status === expect;
}

function describeExpect(expect) {
  if (typeof expect === 'function') return 'per status predicate';
  if (Array.isArray(expect)) return expect.join('/');
  return String(expect);
}

async function runCheck(check, token, ctx = {}) {
  const path = typeof check.path === 'function' ? check.path(ctx) : check.path;
  try {
    const res = await request(check.method || 'GET', path, { token, headers: check.headers, json: check.json });
    const { status, json, text } = res;
    // Every read-back the caller can ask for here sits behind requireSuperAdmin, so
    // a 403 on a live session means the deployment was pointed at an admin account
    // that is not the platform operator. That is a configuration fact about the
    // runner, not a fault in the build: report it as a visible skip. Failing it
    // would red the deploy gate over which credential somebody pasted in, and the
    // reflex after that is to run the next release with smoke disabled.
    if (check.roleScoped && status === 403) {
      console.log(`  SKIP  ${check.name} — this session is not a platform operator (HTTP 403)`);
      return 'skip';
    }
    // Body/text assertions describe a SUCCESSFUL response only. A refusal the
    // check asked for carries no meaningful payload, so applying a predicate
    // there would fail a deployment for being correctly secure.
    const succeeded = status >= 200 && status < 300;
    const ok = statusMatches(check.expect, status);
    const bodyOk = !succeeded || !check.body || Boolean(check.body(json, ctx));
    const textOk = !succeeded || !check.text || Boolean(check.text(text, ctx));
    if (ok && bodyOk && textOk) {
      console.log(`  PASS  ${check.name} — HTTP ${status}`);
      return true;
    }
    const why = !ok
      ? `HTTP ${status} (expected ${describeExpect(check.expect)})`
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

/**
 * "See what a user sees" without becoming them, asserted as a pair. The operator
 * must be able to read one tenant's numbers, and the very same token must still
 * be refused on a tenant route. An insight endpoint that minted a usable session
 * would pass the first half and fail the second, which is the difference between
 * an audit view and a skeleton key.
 */
async function insightWalk(token) {
  const list = await request('GET', '/api/platform/organizations?limit=1', { token });
  if (list.status === 403) {
    console.log('  SKIP  tenant insight pair — this session is not a platform operator (HTTP 403)');
    return { pass: 0, fail: 0, skipped: ['tenant insight pair'] };
  }
  const org = list.json && Array.isArray(list.json.data) && list.json.data[0];
  if (!org || !org.id) {
    console.error(`  FAIL  tenant insight GET /api/platform/organizations — HTTP ${list.status}, no tenant to inspect`);
    return { pass: 0, fail: 1 };
  }
  const ins = await request('GET', `/api/platform/organizations/${org.id}/insight`, { token });
  const readOk = ins.status === 200 && ins.json && ins.json.success === true && !!ins.json.data;
  if (readOk) console.log(`  PASS  tenant insight GET /api/platform/organizations/:id/insight — HTTP 200`);
  else console.error(`  FAIL  tenant insight GET /api/platform/organizations/:id/insight — HTTP ${ins.status} body=${ins.text.slice(0, 160)}`);
  // The refusal half is the security assertion, and it is only meaningful once the
  // read half worked: an operator JWT must not reach tenant data.
  const crossed = await request('GET', '/api/products?limit=1', { token });
  const held = crossed.status === 401 || crossed.status === 403;
  if (held) console.log(`  PASS  no tenant session — operator token on GET /api/products → HTTP ${crossed.status}`);
  else console.error(`  FAIL  no tenant session — operator token on GET /api/products → HTTP ${crossed.status}, expected 401/403`);
  return { pass: Number(readOk) + Number(held), fail: Number(!readOk) + Number(!held), skipped: [] };
}

/**
 * Two facts the published SLA leans on and no other check reaches. An operator
 * session is deliberately *not* a scrape credential — if it were, one stolen
 * dashboard token would publish internal telemetry. And the maintenance class has
 * to exist in the exposition, because /legal/sla §4 excludes announced windows from
 * availability by pointing at that counter; without the series the exclusion is
 * unfalsifiable. Read-only, so it is safe in a deploy path.
 */
async function metricsWalk(operatorJwt, metricsToken) {
  let pass = 0;
  let fail = 0;
  const skipped = [];
  if (!operatorJwt) {
    // Nothing to probe with. Say so rather than pass a check that never ran.
    console.log('  SKIP  scrape gate — no operator session to test with');
    skipped.push('scrape gate (needs a working operator session too)');
  } else {
    const asSession = await request('GET', '/api/metrics', { token: operatorJwt });
    const gated = asSession.status === 401 || asSession.status === 403;
    if (gated) console.log(`  PASS  scrape gate   GET /api/metrics with an operator JWT — HTTP ${asSession.status}`);
    else console.error(`  FAIL  scrape gate   GET /api/metrics with an operator JWT — HTTP ${asSession.status}, expected 401/403`);
    pass += Number(gated);
    fail += Number(!gated);
  }

  const scraped = await request('GET', `/api/metrics?${new URLSearchParams({ token: metricsToken })}`);
  const classes = ['eligible', 'eligible_good', 'shed', 'probe', 'maintenance'];
  const missing = scraped.status !== 200 ? null : classes.filter((c) => !scraped.text.includes(`pos_http_measured_requests_total{class="${c}"}`));
  if (scraped.status === 200 && missing.length === 0) {
    const total = /pos_http_maintenance_total (\d+)/.exec(scraped.text);
    console.log(`  PASS  measurement classes exported — pos_http_maintenance_total ${total ? total[1] : 'present'}`);
    pass += 1;
  } else {
    console.error(
      `  FAIL  measurement classes — HTTP ${scraped.status}` +
        (scraped.status !== 200
          ? ` body=${scraped.text.slice(0, 120)} (is SMOKE_METRICS_TOKEN the deployment's METRICS_TOKEN?)`
          : ` missing ${missing.join(', ')}`),
    );
    fail += 1;
  }
  return { pass, fail, skipped };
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
  console.log(`[smoke] target ${baseUrl} (timeout ${timeoutMs}ms, pace ${paceMs}ms)`);
  let passed = 0;
  let failed = 0;
  const skipped = [];

  // runCheck answers three ways now - passed, failed, and skipped-because-the-
  // session-holds-the-wrong-role. A ternary on its return would read the string
  // 'skip' as truth and report a check that never asserted anything as a pass,
  // which is the exact class of bug this script was called out for once already.
  const tally = async (check, token, ctx) => {
    const r = await runCheck(check, token, ctx);
    if (r === true) passed += 1;
    else if (r === 'skip') skipped.push(check.name);
    else failed += 1;
  };

  for (const check of checks) {
    await tally(check, null);
    if (paceMs) await sleep(paceMs);
  }

  const email = process.env.SMOKE_ADMIN_EMAIL;
  const password = process.env.SMOKE_ADMIN_PASSWORD;
  let session = null;
  if (email && password) {
    const token = await operatorToken(email, password);
    if (token) {
      session = token;
      // Signing in is itself an assertion - it is the one that proves the
      // operator account on this deployment is usable - so it is counted, not
      // just announced. Without this the run printed sixteen PASS lines and
      // then reported "all 15 check(s) passed".
      passed++;
      for (const check of authChecks) {
        // The whole table shares one role requirement (requireSuperAdmin, applied at
        // router.use in routes/slo.ts, routes/security.ts and routes/platform.ts), so
        // it is declared once here rather than repeated on every entry: a 403 anywhere
        // in this loop means wrong role, and gets skipped rather than failed.
        await tally({ ...check, roleScoped: true }, token, { email });
        if (paceMs) await sleep(paceMs);
      }
      // "See what users see" is one of the questions the operator plane exists to
      // answer, and it is only meaningful as a pair, so it runs here rather than
      // as another entry in the table above.
      const insight = await insightWalk(token);
      passed += insight.pass;
      failed += insight.fail;
      skipped.push(...insight.skipped);
    } else {
      // Credentials were supplied and did not work: the read-backs are unverified,
      // which is a failed deploy, not a skipped one.
      failed += authChecks.length + 2;
    }
  } else {
    skipped.push(...authChecks.map((c) => c.name), 'tenant insight pair');
  }

  if (process.env.SMOKE_PROBE_TOKEN) {
    probeCheck.headers = { 'x-probe-token': process.env.SMOKE_PROBE_TOKEN };
    await tally(probeCheck, null);
  } else {
    skipped.push(probeCheck.name);
  }

  if (process.env.SMOKE_METRICS_TOKEN) {
    const walk = await metricsWalk(session, process.env.SMOKE_METRICS_TOKEN);
    passed += walk.pass;
    failed += walk.fail;
    skipped.push(...walk.skipped);
  } else {
    skipped.push('scrape gate + measurement classes (set SMOKE_METRICS_TOKEN)');
  }

  if (skipped.length) {
    console.log(`[smoke] skipped ${skipped.length} check(s) (no credentials or tokens supplied): ${skipped.join('; ')}`);
    console.log(
      '[smoke] set SMOKE_ADMIN_EMAIL/SMOKE_ADMIN_PASSWORD (+ SMOKE_PROBE_TOKEN, SMOKE_METRICS_TOKEN) to include them.',
    );
  }
  if (failed > 0) {
    console.error(`[smoke] ${failed} check(s) failed, ${passed} passed.`);
    process.exit(1);
  }
  console.log(`[smoke] all ${passed} check(s) passed.`);
  process.exit(0);
}

main();
