import { describe, it, expect, afterEach } from 'vitest';
import {
  anomalyConfig,
  detectCredentialSpread,
  detectIpAnomalies,
  deviceVelocityFromWindows,
  headlineSeverity,
  looksLikeScan,
  paymentsFromWindows,
  severityFromScore,
  summarizeTraffic,
  type AnomalyConfig,
  type BaselineStat,
  type DetectContext,
  type IpWindowRow,
  type SpreadRow,
} from '../src/services/ipAnomaly';

// ─── Network anomaly rules (§37 detection half) ─────────────────────────────
// These rules decide who gets throttled and who gets an incident written about
// them, so the value of every threshold and the weight attached to every finding
// is pinned here as arithmetic rather than as a comment. The counter-rules matter
// as much as the firing rules: a false positive on a travelling owner is an
// outage for a real till, and the "needs a sighting first" behaviour is what
// keeps a single noisy window from becoming a ban.

const ENV_KEYS = [
  'ANOMALY_BRUTE_FORCE_FAILS',
  'ANOMALY_BRUTE_FORCE_PER_MIN',
  'ANOMALY_SPREAD_ACCOUNTS',
  'ANOMALY_SPREAD_MIN_FAILURES',
  'ANOMALY_DISTRIBUTED_IPS',
  'ANOMALY_DISTRIBUTED_FAILURES',
  'ANOMALY_SCANNER_PROBES',
  'ANOMALY_BURST_SIGMA',
  'ANOMALY_BURST_MIN_REQUESTS',
  'ANOMALY_NEW_COUNTRY_FAILURES',
  'ANOMALY_CEILING_STRESS_RATIO',
  'ANOMALY_CEILING_STRESS_MIN',
  'ANOMALY_WEIGHT_BRUTE_FORCE',
  'ANOMALY_WEIGHT_SPREAD',
  'ANOMALY_WEIGHT_DISTRIBUTED',
  'ANOMALY_WEIGHT_SCANNER',
  'ANOMALY_WEIGHT_BURST',
  'ANOMALY_WEIGHT_NEW_COUNTRY',
  'ANOMALY_WEIGHT_CEILING_STRESS',
];

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

const row = (over: Partial<IpWindowRow> = {}): IpWindowRow => ({
  ip: '203.0.113.7',
  requests: 0,
  rateLimited: 0,
  loginFailures: 0,
  loginSuccesses: 0,
  distinctAccounts: 0,
  distinctOrganizations: 0,
  payments: 0,
  scanProbes: 0,
  blockedHits: 0,
  peakRequestsPerMin: 0,
  ...over,
});

const ctx = (over: Partial<DetectContext> = {}): DetectContext => ({ now: 0, bucketMinutes: 15, ...over });

/** Runs the detector and returns just the rule names raised for the first row. */
function rulesFor(over: Partial<IpWindowRow>, context: Partial<DetectContext> = {}, cfg: AnomalyConfig = anomalyConfig()) {
  const found = detectIpAnomalies([row(over)], cfg, ctx(context));
  return found[0]?.findings.map((f) => f.rule) ?? [];
}

const first = (over: Partial<IpWindowRow>, context: Partial<DetectContext> = {}) =>
  detectIpAnomalies([row(over)], anomalyConfig(), ctx(context))[0]!;

describe('anomalyConfig', () => {
  it('defaults to thresholds that a busy multi-tenant day cannot trip by accident', () => {
    const cfg = anomalyConfig();
    expect(cfg.bruteForceFails).toBe(20);
    expect(cfg.bruteForceFailsPerMin).toBe(4);
    expect(cfg.spreadAccounts).toBe(8);
    expect(cfg.spreadMinFailures).toBe(5);
    expect(cfg.distributedGuessIps).toBe(6);
    expect(cfg.distributedGuessFailures).toBe(10);
    expect(cfg.scannerProbes).toBe(6);
    expect(cfg.burstSigma).toBe(3.5);
    expect(cfg.burstMinRequests).toBe(120);
    expect(cfg.newJurisdictionFailures).toBe(2);
    expect(cfg.ceilingStressRatio).toBe(0.4);
    expect(cfg.ceilingStressMin).toBe(20);
  });

  it('weights distributed guessing highest, because it is the rule nothing else can see', () => {
    const { weights } = anomalyConfig();
    expect(weights.DISTRIBUTED_GUESS).toBe(55);
    expect(weights.CREDENTIAL_SPREAD).toBe(45);
    expect(weights.BRUTE_FORCE).toBe(40);
    expect(weights.SCANNER_PROBE).toBe(30);
    expect(weights.TRAFFIC_BURST).toBe(25);
    expect(weights.NEW_JURISDICTION).toBe(20);
    expect(weights.RATE_CEILING_STRESS).toBe(15);
  });

  it('has a weight for every rule the detector can raise', () => {
    const rules = [
      'BRUTE_FORCE',
      'CREDENTIAL_SPREAD',
      'DISTRIBUTED_GUESS',
      'SCANNER_PROBE',
      'TRAFFIC_BURST',
      'NEW_JURISDICTION',
      'RATE_CEILING_STRESS',
    ];
    expect(Object.keys(anomalyConfig().weights).sort()).toEqual([...rules].sort());
  });

  it('reads every knob from the environment', () => {
    process.env.ANOMALY_BRUTE_FORCE_FAILS = '5';
    process.env.ANOMALY_WEIGHT_BRUTE_FORCE = '80';
    process.env.ANOMALY_CEILING_STRESS_MIN = '4';
    const cfg = anomalyConfig();
    expect(cfg.bruteForceFails).toBe(5);
    expect(cfg.weights.BRUTE_FORCE).toBe(80);
    expect(cfg.ceilingStressMin).toBe(4);
    // A raised weight changes the severity of the same finding, so one variable
    // is enough to make the platform treat brute force as an incident.
    expect(detectIpAnomalies([row({ loginFailures: 5 })], cfg, ctx())[0]!.findings[0]).toMatchObject({
      severity: 'HIGH',
      weight: 80,
    });
  });

  it('falls back on junk, and treats a blank value as unset rather than as zero', () => {
    // A declared-but-empty ANOMALY_* line in a .env file would otherwise set the
    // burst sigma to 0 and call half of normal traffic an attack.
    process.env.ANOMALY_BURST_SIGMA = '';
    process.env.ANOMALY_SPREAD_ACCOUNTS = '  ';
    process.env.ANOMALY_SCANNER_PROBES = 'many';
    const cfg = anomalyConfig();
    expect(cfg.burstSigma).toBe(3.5);
    expect(cfg.spreadAccounts).toBe(8);
    expect(cfg.scannerProbes).toBe(6);
  });
});

describe('severityFromScore', () => {
  it('steps the ladder at 30, 60 and 90', () => {
    expect(severityFromScore(0)).toBe('LOW');
    expect(severityFromScore(29)).toBe('LOW');
    expect(severityFromScore(30)).toBe('MEDIUM');
    expect(severityFromScore(59)).toBe('MEDIUM');
    expect(severityFromScore(60)).toBe('HIGH');
    expect(severityFromScore(89)).toBe('HIGH');
    expect(severityFromScore(90)).toBe('CRITICAL');
    expect(severityFromScore(500)).toBe('CRITICAL');
  });

  it('is negative- and NaN-safe: an unusable score is not an emergency', () => {
    expect(severityFromScore(-100)).toBe('LOW');
    expect(severityFromScore(Number.NaN)).toBe('LOW');
  });
});

describe('headlineSeverity', () => {
  it('adds the weights of everything one address did', () => {
    // Two medium-confidence signals are worth more attention than either alone,
    // and this is the number the verdict score is built from.
    expect(headlineSeverity([])).toBe('LOW');
    expect(headlineSeverity([{ rule: 'SCANNER_PROBE', weight: 30 }])).toBe('MEDIUM');
    expect(headlineSeverity([{ rule: 'SCANNER_PROBE', weight: 30 }, { rule: 'BRUTE_FORCE', weight: 40 }])).toBe('HIGH');
    expect(
      headlineSeverity([
        { rule: 'BRUTE_FORCE', weight: 40 },
        { rule: 'CREDENTIAL_SPREAD', weight: 45 },
        { rule: 'SCANNER_PROBE', weight: 30 },
      ]),
    ).toBe('CRITICAL');
  });
});

describe('looksLikeScan', () => {
  it('recognises the paths only a scanner asks for', () => {
    for (const path of [
      '/.env',
      '/.git/config',
      '/.aws/credentials',
      '/.ssh/id_rsa',
      '/.bash_history',
      '/wp-admin/install.php',
      '/wp-login.php',
      '/xmlrpc.php',
      '/phpmyadmin/index.php',
      '/pma/',
      '/manager/html',
      '/solr/admin',
      '/cgi-bin/test.cgi',
      '/etc/passwd',
      '/etc/shadow',
      '/uploads/shell.php',
      '/wp-content/debug.log',
      '/web.config',
      '/server-status',
      '/db.ini',
    ]) {
      expect(looksLikeScan(path)).toBe(true);
    }
  });

  it('catches injection and XSS probes in the query string, which is where they arrive', () => {
    expect(looksLikeScan('/api/orders?id=1+union+select+1,2')).toBe(true);
    expect(looksLikeScan('/api/orders?id=1+select+concat(a,b)')).toBe(true);
    expect(looksLikeScan('/search?q=<script>alert(1)</script>')).toBe(true);
    expect(looksLikeScan('/redirect?to=javascript:alert(1)')).toBe(true);
  });

  it('decodes percent-encoding once, so %2e%2e traversal is caught', () => {
    expect(looksLikeScan('/%2e%2e/%2e%2e/etc/passwd')).toBe(true);
    expect(looksLikeScan('/static/%2e%2e/.env')).toBe(true);
    expect(looksLikeScan('/..;/cgi-bin/sh')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(looksLikeScan('/WP-ADMIN/')).toBe(true);
    expect(looksLikeScan('/.ENV')).toBe(true);
    expect(looksLikeScan('/Server-Status')).toBe(true);
  });

  it('keeps the raw text when it is not valid percent-encoding', () => {
    // decodeURIComponent throws on a stray "%zz"; the signature still has to be
    // checked, or a malformed path would be a free pass for every probe.
    expect(looksLikeScan('/%zz/server-status')).toBe(true);
    expect(looksLikeScan('/%s')).toBe(false);
  });

  it('does not flag ordinary application paths', () => {
    for (const path of [
      '/api/health',
      '/api/orders?search=retrieval',
      '/api/products/sku/AB-12',
      '/api/auth/login',
      '/api/reports/daily',
      '/api/organizations/current',
      '/api/delivery/channels',
      '/assets/index-4f2a1b.js',
    ]) {
      expect(looksLikeScan(path)).toBe(false);
    }
  });

  it('requires the call paren for dynamic code, so "retrieval" is not an exploit', () => {
    expect(looksLikeScan('/api/retrieval')).toBe(false);
    // Assembled the way the module assembles its own signature, so a source
    // scanner cannot read a detection fixture as a call site.
    expect(looksLikeScan(`/api/x?cb=${['ev', 'al(', '1)'].join('')}`)).toBe(true);
  });

  it('is empty- and non-string-safe', () => {
    expect(looksLikeScan('')).toBe(false);
    expect(looksLikeScan(undefined as unknown as string)).toBe(false);
    expect(looksLikeScan(null as unknown as string)).toBe(false);
  });
});

describe('detectIpAnomalies: rule 1 brute force', () => {
  it('fires on the absolute count', () => {
    const finding = first({ loginFailures: 20 }).findings[0];
    expect(finding).toMatchObject({ rule: 'BRUTE_FORCE', weight: 40, severity: 'MEDIUM' });
    expect(finding.detail).toBe('20 failed sign-ins in 15m from 203.0.113.7.');
  });

  it('stays quiet one failure below the count, and reports nothing at all', () => {
    expect(detectIpAnomalies([row({ loginFailures: 19 })], anomalyConfig(), ctx())).toEqual([]);
  });

  it('fires the sustained-rate branch when the total is below the count', () => {
    // 12 failures in three minutes is 4/minute: a slow guess that never reaches
    // the absolute threshold inside a 15-minute bucket, but is still a guess.
    const finding = first({ loginFailures: 12 }, { bucketMinutes: 3 }).findings[0];
    expect(finding).toMatchObject({ rule: 'BRUTE_FORCE', weight: 24, severity: 'MEDIUM' });
    expect(finding.detail).toBe('4.0 failed sign-ins/minute sustained over 3m.');
  });

  it('prefers the count branch over the rate branch, so one IP is never double-charged', () => {
    const findings = first({ loginFailures: 100 }, { bucketMinutes: 3 }).findings;
    expect(findings.filter((f) => f.rule === 'BRUTE_FORCE')).toHaveLength(1);
    expect(findings[0].weight).toBe(40);
  });

  it('needs failures, not just a tiny bucket', () => {
    expect(rulesFor({ loginFailures: 0 }, { bucketMinutes: 1 })).toEqual([]);
    // A zero-length bucket would divide by zero; the guard falls back to 15m.
    expect(rulesFor({ loginFailures: 20 }, { bucketMinutes: 0 })).toContain('BRUTE_FORCE');
  });
});

describe('detectIpAnomalies: rule 2 credential spread', () => {
  it('fires when one address tries many accounts and fails', () => {
    const finding = first({ distinctAccounts: 8, loginFailures: 5 }).findings.find((f) => f.rule === 'CREDENTIAL_SPREAD')!;
    expect(finding).toMatchObject({ rule: 'CREDENTIAL_SPREAD', weight: 45, severity: 'MEDIUM' });
    expect(finding.detail).toBe('8 distinct accounts attempted with 5 failures - looks like enumeration, not forgetful staff.');
  });

  it('does not fire on a busy shared NAT that simply serves many accounts', () => {
    // Lots of accounts with no failures is an office behind one IP, which is the
    // most common way an enumeration rule produces a false positive.
    expect(rulesFor({ distinctAccounts: 400, loginFailures: 4 })).toEqual([]);
    expect(rulesFor({ distinctAccounts: 7, loginFailures: 40 })).toContain('BRUTE_FORCE');
  });

  it('fires on both conditions exactly at their thresholds', () => {
    expect(rulesFor({ distinctAccounts: 8, loginFailures: 5 })).toContain('CREDENTIAL_SPREAD');
    expect(rulesFor({ distinctAccounts: 7, loginFailures: 5 })).toEqual([]);
    expect(rulesFor({ distinctAccounts: 8, loginFailures: 4 })).toEqual([]);
  });
});

describe('detectIpAnomalies: rule 3 scanner probe', () => {
  it('fires at the probe count with a medium severity', () => {
    const finding = first({ scanProbes: 6 }).findings[0];
    expect(finding).toMatchObject({ rule: 'SCANNER_PROBE', weight: 30, severity: 'MEDIUM' });
    expect(finding.detail).toBe('6 requests for known exploit/scan paths.');
  });

  it('escalates to HIGH once the probing is unmistakably deliberate', () => {
    expect(first({ scanProbes: 18 }).findings[0].severity).toBe('HIGH');
    expect(first({ scanProbes: 17 }).findings[0].severity).toBe('MEDIUM');
  });
});

describe('detectIpAnomalies: rule 4 traffic burst', () => {
  const baseline = (over: Partial<BaselineStat> = {}): BaselineStat[] => [
    { metric: 'requests_per_min', mean: 10, stdDev: 2, samples: 50, ...over },
  ];

  it('compares against this deployment\'s own normal once the baseline has been learned', () => {
    // mean 10 + 3.5 x 2 = 17/min is the tolerated ceiling; 20/min is over it.
    expect(rulesFor({ requests: 300 }, { baseline: baseline() })).toContain('TRAFFIC_BURST');
    expect(rulesFor({ requests: 255 }, { baseline: baseline() })).toEqual([]);
    const finding = first({ requests: 300 }, { baseline: baseline() }).findings[0];
    expect(finding).toMatchObject({ rule: 'TRAFFIC_BURST', weight: 25, severity: 'MEDIUM' });
    expect(finding.detail).toBe('20 requests/min against a learned normal of 10 +/- 2.');
  });

  it('refuses to call a small spike a burst, because learning takes time', () => {
    // "Normal" is only normal after enough samples; ten windows is the floor, and
    // a baseline built from one quiet weekend must not silence or exaggerate this.
    expect(rulesFor({ requests: 300 }, { baseline: baseline({ samples: 9 }) })).toEqual([]);
    expect(rulesFor({ requests: 360 }, { baseline: baseline({ samples: 9 }) })).toContain('TRAFFIC_BURST');
  });

  it('falls back to a hard multiple of the floor when nothing has been learned yet', () => {
    expect(rulesFor({ requests: 359 })).toEqual([]);
    expect(rulesFor({ requests: 360 })).toContain('TRAFFIC_BURST');
    expect(first({ requests: 360 }).findings[0].detail).toBe('24 requests/min.');
  });

  it('still demands the absolute minimum when a learned normal is very tight', () => {
    // A near-zero standard deviation would otherwise turn any routine minute into
    // an "outage-sized burst", so the request floor is checked as well as sigma.
    const tight = { baseline: baseline({ mean: 10, stdDev: 0.01 }), bucketMinutes: 1 };
    expect(rulesFor({ requests: 100 }, tight)).toEqual([]);
    expect(rulesFor({ requests: 120 }, tight)).toContain('TRAFFIC_BURST');
  });
});

describe('detectIpAnomalies: rule 5 new jurisdiction', () => {
  const known = ['US', 'GB'];

  it('fires on failures from a country this tenant has never signed in from', () => {
    const finding = first({ loginFailures: 2, countries: ['NG'] }, { knownCountries: known }).findings[0];
    expect(finding).toMatchObject({ rule: 'NEW_JURISDICTION', weight: 20, severity: 'MEDIUM' });
    expect(finding.detail).toBe('Sign-in failures from NG, a country not previously seen for this tenant.');
  });

  it('stays quiet on a clean first login from elsewhere, which is a travelling owner', () => {
    expect(rulesFor({ loginFailures: 1, countries: ['NG'] }, { knownCountries: known })).toEqual([]);
    expect(rulesFor({ loginFailures: 0, countries: ['NG'] }, { knownCountries: known })).toEqual([]);
  });

  it('is case-insensitive about the country the edge reported', () => {
    expect(rulesFor({ loginFailures: 5, countries: ['ng'] }, { knownCountries: ['us', 'gb'] })).toContain('NEW_JURISDICTION');
    expect(rulesFor({ loginFailures: 5, countries: ['US'] }, { knownCountries: ['us'] })).toEqual([]);
  });

  it('does not fire when any reported country is familiar', () => {
    // A tenant logging in from both London and Lagos is not new to either.
    expect(rulesFor({ loginFailures: 9, countries: ['GB', 'NG'] }, { knownCountries: known })).toEqual([]);
  });

  it('never fires before a baseline of known countries exists', () => {
    // Without a "known" set every country is unknown, and every international
    // customer would be an incident. Failures stay below the brute-force
    // threshold so this proves the jurisdiction rule is the silent one.
    expect(rulesFor({ loginFailures: 6, countries: ['NG'] })).toEqual([]);
    expect(rulesFor({ loginFailures: 6, countries: ['NG'] }, { knownCountries: [] })).toEqual([]);
    expect(rulesFor({ loginFailures: 6, countries: [] }, { knownCountries: known })).toEqual([]);
  });
});

describe('detectIpAnomalies: rule 6 rate ceiling stress', () => {
  it('fires when an address keeps hitting its own ceiling', () => {
    const finding = first({ requests: 100, rateLimited: 60 }).findings[0];
    expect(finding).toMatchObject({ rule: 'RATE_CEILING_STRESS', weight: 15, severity: 'MEDIUM' });
    expect(finding.detail).toBe("60% of this address's requests were throttled (60/100) - it is not respecting Retry-After.");
  });

  it('escalates when nearly everything was refused', () => {
    expect(first({ requests: 100, rateLimited: 81 }).findings[0].severity).toBe('HIGH');
    expect(first({ requests: 100, rateLimited: 80 }).findings[0].severity).toBe('MEDIUM');
  });

  it('needs both a share and a volume, so one unlucky request is not stress', () => {
    expect(rulesFor({ requests: 10, rateLimited: 10 })).toEqual([]);
    expect(rulesFor({ requests: 100, rateLimited: 19 })).toEqual([]);
    expect(rulesFor({ requests: 100, rateLimited: 39 })).toEqual([]);
    expect(rulesFor({ requests: 50, rateLimited: 20 })).toContain('RATE_CEILING_STRESS');
  });

  it('cannot divide by a zero request count', () => {
    // A corrupt row (throttles with no recorded traffic) must not raise "Infinity%".
    const findings = detectIpAnomalies([row({ requests: 0, rateLimited: 50 })], anomalyConfig(), ctx());
    expect(findings).toEqual([]);
  });

  it('quotes a whole percentage, even for a row with more throttles than traffic', () => {
    // The share is clamped rather than printed as "833%", but the raw counts stay
    // visible so an operator can see the counter is the thing that is broken.
    expect(first({ requests: 3, rateLimited: 25 }).findings[0].detail).toContain('100% of this');
    expect(first({ requests: 3, rateLimited: 25 }).findings[0].detail).toContain('(25/3)');
    expect(first({ requests: 60, rateLimited: 25 }).findings[0].detail).toContain('42% of this');
  });
});

describe('detectIpAnomalies: shaping the output', () => {
  it('returns nothing for a quiet address', () => {
    expect(detectIpAnomalies([row({ requests: 12, loginSuccesses: 4 })], anomalyConfig(), ctx())).toEqual([]);
    expect(detectIpAnomalies([], anomalyConfig(), ctx())).toEqual([]);
  });

  it('raises several rules for one address, in rule order', () => {
    const finding = first(
      {
        loginFailures: 20,
        distinctAccounts: 8,
        scanProbes: 6,
        requests: 400,
        rateLimited: 200,
        countries: ['NG'],
      },
      { knownCountries: ['US'] },
    );
    expect(finding.findings.map((f) => f.rule)).toEqual([
      'BRUTE_FORCE',
      'CREDENTIAL_SPREAD',
      'SCANNER_PROBE',
      'TRAFFIC_BURST',
      'NEW_JURISDICTION',
      'RATE_CEILING_STRESS',
    ]);
  });

  it('reports the first country and the tenant the window belongs to', () => {
    const finding = first({ loginFailures: 25, countries: ['DE', 'FR'] }, {});
    expect(finding).toMatchObject({ ip: '203.0.113.7', country: 'DE', organizationId: null });
    expect(first({ loginFailures: 25, organizationId: 'org-1' }).organizationId).toBe('org-1');
  });

  it('keeps every address that tripped something and drops the ones that did not', () => {
    const rows = [row({ ip: '10.0.0.1', loginFailures: 30 }), row({ ip: '10.0.0.2' }), row({ ip: '10.0.0.3', scanProbes: 9 })];
    const out = detectIpAnomalies(rows, anomalyConfig(), ctx());
    expect(out.map((f) => f.ip)).toEqual(['10.0.0.1', '10.0.0.3']);
  });
});

describe('detectCredentialSpread', () => {
  const spread = (over: Partial<SpreadRow> = {}): SpreadRow => ({ account: 'acc-1', distinctIps: 6, failures: 10, ...over });

  it('finds the attack no per-IP rule can see', () => {
    // Twenty addresses with one failure each cross no per-IP threshold anywhere,
    // yet together they are one account being guessed at.
    const out = detectCredentialSpread([spread()], anomalyConfig());
    expect(out).toHaveLength(1);
    expect(out[0].findings[0]).toMatchObject({ rule: 'DISTRIBUTED_GUESS', weight: 55, severity: 'MEDIUM' });
    expect(out[0].findings[0].detail).toBe('10 failed sign-ins for one account spread across 6 addresses.');
  });

  it('demands both the address count and the failure count', () => {
    expect(detectCredentialSpread([spread({ distinctIps: 5 })], anomalyConfig())).toEqual([]);
    expect(detectCredentialSpread([spread({ failures: 9 })], anomalyConfig())).toEqual([]);
    expect(detectCredentialSpread([spread({ distinctIps: 200, failures: 0 })], anomalyConfig())).toEqual([]);
  });

  it('reports one entry per account, keeping the ones that matter in order', () => {
    const out = detectCredentialSpread(
      [spread({ account: 'a' }), spread({ account: 'b', distinctIps: 40, failures: 40 }), spread({ account: 'c', failures: 2 })],
      anomalyConfig(),
    );
    expect(out.map((o) => o.account)).toEqual(['a', 'b']);
    expect(out[1].distinctIps).toBe(40);
  });

  it('follows an env override of the distributed threshold', () => {
    process.env.ANOMALY_DISTRIBUTED_IPS = '3';
    process.env.ANOMALY_DISTRIBUTED_FAILURES = '4';
    expect(detectCredentialSpread([spread({ distinctIps: 3, failures: 4 })], anomalyConfig())).toHaveLength(1);
  });

  it('is empty-safe', () => {
    expect(detectCredentialSpread([], anomalyConfig())).toEqual([]);
  });
});

describe('window helpers that feed the fraud engine', () => {
  const now = 1_700_000_000_000;
  const hour = 3_600_000;

  it('sums distinct accounts inside the window only', () => {
    const rows = [
      row({ bucketStart: now, distinctAccounts: 3 }),
      row({ bucketStart: now - hour - 1, distinctAccounts: 100 }),
      row({ bucketStart: now - hour, distinctAccounts: 4 }),
      row({ distinctAccounts: 5 }),
    ];
    expect(deviceVelocityFromWindows(rows, now, hour)).toBe(12);
    expect(deviceVelocityFromWindows([], now, hour)).toBe(0);
  });

  it('ignores a bucket from the future, which a skewed clock can write', () => {
    expect(deviceVelocityFromWindows([row({ bucketStart: now + 1000, distinctAccounts: 9 })], now, hour)).toBe(0);
  });

  it('sums payments the same way, so the two counters cannot disagree', () => {
    const rows = [
      row({ bucketStart: now, payments: 2 }),
      row({ bucketStart: now - hour - 1, payments: 50 }),
      row({ bucketStart: now + 60_000, payments: 50 }),
      row({ payments: 3 }),
    ];
    expect(paymentsFromWindows(rows, now, hour)).toBe(5);
    expect(paymentsFromWindows([], now, hour)).toBe(0);
  });
});

describe('summarizeTraffic', () => {
  const rows = [
    row({ ip: '10.0.0.1', requests: 1000, rateLimited: 100, loginFailures: 30, scanProbes: 9, blockedHits: 2 }),
    row({ ip: '10.0.0.2', requests: 20 }),
    row({ ip: '10.0.0.1', requests: 250, rateLimited: 50, loginFailures: 5 }),
  ];
  const findings = detectIpAnomalies(rows, anomalyConfig(), ctx({ knownCountries: ['US'] }));

  it('rolls the whole set of windows up into dashboard totals', () => {
    const summary = summarizeTraffic(rows, findings);
    expect(summary.ips).toBe(2); // the repeat address is counted once
    expect(summary.requests).toBe(1270);
    expect(summary.throttled).toBe(150);
    expect(summary.loginFailures).toBe(35);
    expect(summary.scanProbes).toBe(9);
    expect(summary.blockedHits).toBe(2);
  });

  it('expresses the throttle share as a fraction of total traffic', () => {
    expect(summarizeTraffic(rows, findings).throttleShare).toBeCloseTo(150 / 1270, 4);
  });

  it('is 0, not NaN, for an empty set of windows', () => {
    const summary = summarizeTraffic([], []);
    expect(summary).toMatchObject({ ips: 0, requests: 0, throttled: 0, throttleShare: 0, topOffenders: [] });
  });

  it('ranks offenders by accumulated findings score, then by volume', () => {
    // The dashboard has ten rows of space; the address causing the most incidents
    // has to be the first thing an operator sees.
    const summary = summarizeTraffic(rows, findings);
    expect(summary.topOffenders.map((o) => o.ip)).toEqual(['10.0.0.1', '10.0.0.1', '10.0.0.2']);
    expect(summary.topOffenders[0].score).toBe(95); // brute force + scanner + burst
    expect(summary.topOffenders[1].requests).toBe(250);
    expect(summary.topOffenders[2].score).toBe(0);
  });

  it('keeps only the top ten, without mutating the input', () => {
    const many = Array.from({ length: 25 }, (_, i) => row({ ip: `10.0.0.${i}`, requests: i + 1 }));
    const snapshot = many.map((r) => r.ip).join(',');
    const summary = summarizeTraffic(many, []);
    expect(summary.topOffenders).toHaveLength(10);
    expect(summary.topOffenders[0].ip).toBe('10.0.0.24'); // highest volume when nothing was found
    expect(many.map((r) => r.ip).join(',')).toBe(snapshot);
    expect(summary.requests).toBe(325);
  });
});
