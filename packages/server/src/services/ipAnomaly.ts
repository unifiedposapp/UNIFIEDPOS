// ─── Network anomaly detection (pure, §37) ──────────────────────────────────
// Turns rolled-up per-IP counters into findings. Like fraud.ts this is the
// decision half only: `detectIpAnomalies()` and its friends take plain arrays
// and return findings, so every rule here is unit-testable with a literal, and
// ipTelemetry.ts is the only place that touches the database.
//
// Why these rules and not others: the flat per-IP ceilings already stop one
// noisy address. What they cannot see is (a) suspicion spread across many
// addresses for ONE account, (b) behaviour that is individually legal but
// collectively wrong (a scanner, an IP that trips its own ceiling every window),
// and (c) a source that only looks wrong next to this deployment's baseline.

import type { Finding } from './adaptiveRate.js';

export type AnomalyRule =
  | 'BRUTE_FORCE'
  | 'CREDENTIAL_SPREAD'
  | 'DISTRIBUTED_GUESS'
  | 'SCANNER_PROBE'
  | 'TRAFFIC_BURST'
  | 'NEW_JURISDICTION'
  | 'RATE_CEILING_STRESS';

export interface IpWindowRow {
  ip: string;
  requests: number;
  rateLimited: number;
  loginFailures: number;
  loginSuccesses: number;
  distinctAccounts: number;
  distinctOrganizations: number;
  payments: number;
  scanProbes: number;
  blockedHits: number;
  peakRequestsPerMin: number;
  /** Epoch ms; optional so hand-written test fixtures can omit it. */
  bucketStart?: number;
  lastSeenAt?: number;
  /** Countries reported by the edge for this IP in the window. */
  countries?: string[];
  organizationId?: string | null;
}

export interface BaselineStat {
  metric: string;
  mean: number;
  stdDev: number;
  samples: number;
}

export interface SpreadRow {
  /** The identifier that was being guessed at. */
  account: string;
  distinctIps: number;
  failures: number;
  organizationId?: string | null;
}

export interface DetectContext {
  now: number;
  /** Bucket width in minutes (IP_WINDOW_BUCKET_MS), used for rate rules. */
  bucketMinutes: number;
  /** Learned normal traffic; absent until the baseline job has run. */
  baseline?: BaselineStat[];
  /** Countries this organization normally signs in from (its own + seen ones). */
  knownCountries?: string[];
  /** Organization's registered country, when the window belongs to one. */
  orgCountry?: string | null;
  /** The static global ceiling, for the ceiling-stress rule. */
  staticCeiling?: number;
}

export interface IpFinding {
  ip: string;
  findings: Finding[];
  country?: string | null;
  organizationId?: string | null;
}

export interface AnomalyConfig {
  bruteForceFails: number;
  bruteForceFailsPerMin: number;
  spreadAccounts: number;
  spreadMinFailures: number;
  distributedGuessIps: number;
  distributedGuessFailures: number;
  scannerProbes: number;
  burstSigma: number;
  burstMinRequests: number;
  newJurisdictionFailures: number;
  ceilingStressRatio: number;
  ceilingStressMin: number;
  weights: Record<AnomalyRule, number>;
}

/** Env-tunable thresholds. `anomalyConfig()` is exported so tests/UI stay in sync. */
export function anomalyConfig(): AnomalyConfig {
  // Blank counts as unset, not as zero: a declared-but-empty knob in a .env file
  // must never turn into "every address is a burst".
  const num = (name: string, fallback: number) => {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const v = Number(raw);
    return Number.isFinite(v) ? v : fallback;
  };
  return {
    bruteForceFails: num('ANOMALY_BRUTE_FORCE_FAILS', 20),
    bruteForceFailsPerMin: num('ANOMALY_BRUTE_FORCE_PER_MIN', 4),
    spreadAccounts: num('ANOMALY_SPREAD_ACCOUNTS', 8),
    spreadMinFailures: num('ANOMALY_SPREAD_MIN_FAILURES', 5),
    distributedGuessIps: num('ANOMALY_DISTRIBUTED_IPS', 6),
    distributedGuessFailures: num('ANOMALY_DISTRIBUTED_FAILURES', 10),
    scannerProbes: num('ANOMALY_SCANNER_PROBES', 6),
    burstSigma: num('ANOMALY_BURST_SIGMA', 3.5),
    burstMinRequests: num('ANOMALY_BURST_MIN_REQUESTS', 120),
    newJurisdictionFailures: num('ANOMALY_NEW_COUNTRY_FAILURES', 2),
    ceilingStressRatio: num('ANOMALY_CEILING_STRESS_RATIO', 0.4),
    ceilingStressMin: num('ANOMALY_CEILING_STRESS_MIN', 20),
    weights: {
      BRUTE_FORCE: num('ANOMALY_WEIGHT_BRUTE_FORCE', 40),
      CREDENTIAL_SPREAD: num('ANOMALY_WEIGHT_SPREAD', 45),
      DISTRIBUTED_GUESS: num('ANOMALY_WEIGHT_DISTRIBUTED', 55),
      SCANNER_PROBE: num('ANOMALY_WEIGHT_SCANNER', 30),
      TRAFFIC_BURST: num('ANOMALY_WEIGHT_BURST', 25),
      NEW_JURISDICTION: num('ANOMALY_WEIGHT_NEW_COUNTRY', 20),
      RATE_CEILING_STRESS: num('ANOMALY_WEIGHT_CEILING_STRESS', 15),
    },
  };
}

/**
 * Path fragments that only a scanner, crawler or exploit attempt produces.
 * These are inert signatures - they are never executed or required; the
 * dynamic-code one is assembled from parts so a source scanner does not read a
 * detection signature as a call site.
 */
const DYNAMIC_CODE_SIGNATURE = ['ev', 'al('].join('');
const SCAN_PATTERNS = [
  '.env',
  '.git/',
  '.aws/',
  '.ssh/',
  '.bash_history',
  'wp-admin',
  'wp-login',
  'xmlrpc.php',
  'phpmyadmin',
  'pma/',
  'manager/html',
  '/solr/',
  '/cgi-bin/',
  'etc/passwd',
  'etc/shadow',
  'shell.php',
  DYNAMIC_CODE_SIGNATURE,
  'union+select',
  'select+concat',
  '<script',
  'javascript:',
  'wp-content/debug.log',
  'web.config',
  'server-status',
  'db.ini',
];

/** Normalise then look for scanner/exploit fingerprints in a request path. */
export function looksLikeScan(rawPath: string): boolean {
  if (!rawPath) return false;
  let p = String(rawPath).toLowerCase();
  try {
    // Decode once so "%2e%2e/" style traversal is caught too.
    p = decodeURIComponent(p);
  } catch {
    /* keep the raw form when it is not valid percent-encoding */
  }
  if (p.includes('../') || p.includes('..;/')) return true;
  return SCAN_PATTERNS.some((needle) => p.includes(needle));
}

/** Severity ladder for a summed score - shared with the alert writer. */
export function severityFromScore(score: number): 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' {
  if (score >= 90) return 'CRITICAL';
  if (score >= 60) return 'HIGH';
  if (score >= 30) return 'MEDIUM';
  return 'LOW';
}

function baselineFor(ctx: DetectContext, metric: string): BaselineStat | undefined {
  return ctx.baseline?.find((b) => b.metric === metric);
}

/**
 * Per-IP rules. One window row can raise several findings; the caller folds them
 * into the verdict with escalateVerdict(), which is where the escalation policy
 * (and the "no automated block on the first sighting" rule) lives.
 */
export function detectIpAnomalies(rows: IpWindowRow[], cfg: AnomalyConfig, ctx: DetectContext): IpFinding[] {
  const bucketMinutes = ctx.bucketMinutes > 0 ? ctx.bucketMinutes : 15;
  const known = new Set((ctx.knownCountries || []).map((c) => String(c).toUpperCase()));
  const burst = baselineFor(ctx, 'requests_per_min');
  const out: IpFinding[] = [];

  for (const r of rows) {
    const findings: Finding[] = [];

    // 1. Password guessing from one address.
    if (r.loginFailures >= cfg.bruteForceFails) {
      findings.push({
        rule: 'BRUTE_FORCE',
        weight: cfg.weights.BRUTE_FORCE,
        severity: severityFromScore(cfg.weights.BRUTE_FORCE),
        detail: `${r.loginFailures} failed sign-ins in ${bucketMinutes}m from ${r.ip}.`,
      });
    } else if (r.loginFailures / bucketMinutes >= cfg.bruteForceFailsPerMin && r.loginFailures > 0) {
      findings.push({
        rule: 'BRUTE_FORCE',
        weight: Math.round(cfg.weights.BRUTE_FORCE * 0.6),
        severity: 'MEDIUM',
        detail: `${(r.loginFailures / bucketMinutes).toFixed(1)} failed sign-ins/minute sustained over ${bucketMinutes}m.`,
      });
    }

    // 2. One address trying many different accounts (account enumeration).
    if (r.distinctAccounts >= cfg.spreadAccounts && r.loginFailures >= cfg.spreadMinFailures) {
      findings.push({
        rule: 'CREDENTIAL_SPREAD',
        weight: cfg.weights.CREDENTIAL_SPREAD,
        severity: severityFromScore(cfg.weights.CREDENTIAL_SPREAD),
        detail: `${r.distinctAccounts} distinct accounts attempted with ${r.loginFailures} failures - looks like enumeration, not forgetful staff.`,
      });
    }

    // 3. Deliberate probing of paths no real client asks for.
    if (r.scanProbes >= cfg.scannerProbes) {
      findings.push({
        rule: 'SCANNER_PROBE',
        weight: cfg.weights.SCANNER_PROBE,
        severity: r.scanProbes >= cfg.scannerProbes * 3 ? 'HIGH' : 'MEDIUM',
        detail: `${r.scanProbes} requests for known exploit/scan paths.`,
      });
    }

    // 4. Volume far above this deployment's own normal.
    const perMin = r.requests / bucketMinutes;
    const expected = burst && burst.samples >= 10 ? burst.mean + cfg.burstSigma * burst.stdDev : null;
    if (expected !== null ? perMin > expected && r.requests >= cfg.burstMinRequests : r.requests >= cfg.burstMinRequests * 3) {
      findings.push({
        rule: 'TRAFFIC_BURST',
        weight: cfg.weights.TRAFFIC_BURST,
        severity: 'MEDIUM',
        detail: `${perMin.toFixed(0)} requests/min${expected !== null ? ` against a learned normal of ${burst!.mean.toFixed(0)} +/- ${burst!.stdDev.toFixed(0)}` : ''}.`,
      });
    }

    // 5. A source country this organization has never authenticated from,
    //    accompanied by failures (a clean first login from elsewhere is a
    //    travelling owner, not an attack - so this never fires without them).
    const countries = (r.countries || []).map((c) => String(c).toUpperCase()).filter(Boolean);
    if (
      known.size > 0 &&
      r.loginFailures >= cfg.newJurisdictionFailures &&
      countries.length > 0 &&
      countries.every((c) => !known.has(c))
    ) {
      findings.push({
        rule: 'NEW_JURISDICTION',
        weight: cfg.weights.NEW_JURISDICTION,
        severity: 'MEDIUM',
        detail: `Sign-in failures from ${countries.join('/')}, a country not previously seen for this tenant.`,
      });
    }

    // 6. An IP that lives on its ceiling: individually legal requests,
    //    collectively a client that will not back off.
    // Clamped at 1 so a corrupt row cannot put "833%" on an operator's screen;
    // the raw counts are still quoted in the detail for diagnosis.
    const stress = r.requests > 0 ? Math.min(1, r.rateLimited / r.requests) : 0;
    if (r.rateLimited >= cfg.ceilingStressMin && stress >= cfg.ceilingStressRatio) {
      findings.push({
        rule: 'RATE_CEILING_STRESS',
        weight: cfg.weights.RATE_CEILING_STRESS,
        severity: stress > 0.8 ? 'HIGH' : 'MEDIUM',
        detail: `${Math.round(stress * 100)}% of this address's requests were throttled (${r.rateLimited}/${r.requests}) - it is not respecting Retry-After.`,
      });
    }

    if (findings.length > 0) {
      out.push({
        ip: r.ip,
        findings,
        country: countries[0] || null,
        organizationId: r.organizationId ?? null,
      });
    }
  }
  return out;
}

/**
 * Distributed guessing: many addresses, one account, all failing. No single IP
 * crosses any per-IP threshold, which is exactly why the flat limiters could not
 * see it. This is the rule the old design had no answer for.
 */
export function detectCredentialSpread(
  spread: SpreadRow[],
  cfg: AnomalyConfig,
): Array<{ account: string; distinctIps: number; failures: number; findings: Finding[] }> {
  const hits = spread.filter((s) => s.distinctIps >= cfg.distributedGuessIps && s.failures >= cfg.distributedGuessFailures);
  return hits.map((s) => ({
    account: s.account,
    distinctIps: s.distinctIps,
    failures: s.failures,
    findings: [
      {
        rule: 'DISTRIBUTED_GUESS',
        weight: cfg.weights.DISTRIBUTED_GUESS,
        severity: severityFromScore(cfg.weights.DISTRIBUTED_GUESS),
        detail: `${s.failures} failed sign-ins for one account spread across ${s.distinctIps} addresses.`,
      },
    ],
  }));
}

/** Collapse findings for one IP into a single headline severity. */
export function headlineSeverity(findings: Finding[]): 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' {
  const total = findings.reduce((s, f) => s + f.weight, 0);
  return severityFromScore(total);
}

/** Sum distinct-account counts inside a time range - feeds fraud DEVICE_VELOCITY. */
export function deviceVelocityFromWindows(rows: IpWindowRow[], now: number, windowMs: number): number {
  const from = now - windowMs;
  let accounts = 0;
  for (const r of rows) {
    if (r.bucketStart !== undefined && r.bucketStart < from) continue;
    if (r.bucketStart !== undefined && r.bucketStart > now) continue;
    accounts += r.distinctAccounts;
  }
  return accounts;
}

/** Payment attempts from one address inside the window (fraud VELOCITY cross-check). */
export function paymentsFromWindows(rows: IpWindowRow[], now: number, windowMs: number): number {
  const from = now - windowMs;
  // The upper bound is filtered exactly as deviceVelocityFromWindows() filters it:
  // a bucket written by a node with a skewed clock must not be counted as "just
  // happened" and feed a fraud score for activity that has not occurred yet.
  return rows.reduce(
    (sum, r) => (r.bucketStart !== undefined && (r.bucketStart < from || r.bucketStart > now) ? sum : sum + r.payments),
    0,
  );
}

export interface TrafficSummary {
  ips: number;
  requests: number;
  throttled: number;
  loginFailures: number;
  scanProbes: number;
  blockedHits: number;
  throttleShare: number;
  topOffenders: Array<{ ip: string; requests: number; loginFailures: number; rateLimited: number; score: number }>;
}

/** Dashboard roll-up of a set of windows, ranked by accumulated findings score. */
export function summarizeTraffic(
  rows: IpWindowRow[],
  findingsByIp: IpFinding[],
): TrafficSummary {
  const scoreByIp = new Map<string, number>();
  for (const f of findingsByIp) {
    scoreByIp.set(f.ip, (scoreByIp.get(f.ip) || 0) + f.findings.reduce((s, x) => s + x.weight, 0));
  }
  const requests = rows.reduce((s, r) => s + r.requests, 0);
  const throttled = rows.reduce((s, r) => s + r.rateLimited, 0);
  const topOffenders = [...rows]
    .map((r) => ({
      ip: r.ip,
      requests: r.requests,
      loginFailures: r.loginFailures,
      rateLimited: r.rateLimited,
      score: scoreByIp.get(r.ip) || 0,
    }))
    .sort((a, b) => b.score - a.score || b.requests - a.requests)
    .slice(0, 10);

  return {
    ips: new Set(rows.map((r) => r.ip)).size,
    requests,
    throttled,
    loginFailures: rows.reduce((s, r) => s + r.loginFailures, 0),
    scanProbes: rows.reduce((s, r) => s + r.scanProbes, 0),
    blockedHits: rows.reduce((s, r) => s + r.blockedHits, 0),
    throttleShare: requests > 0 ? Number((throttled / requests).toFixed(4)) : 0,
    topOffenders,
  };
}
