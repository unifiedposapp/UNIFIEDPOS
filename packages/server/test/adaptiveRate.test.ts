import { describe, it, expect, afterEach } from 'vitest';
import {
  LEVEL_CEILING,
  adaptiveConfig,
  abuseRatio,
  computeCeiling,
  decayScore,
  escalateVerdict,
  escalationConfig,
  levelFromScore,
  levelRank,
  loadFactor,
  loadRatio,
  throttlePressureFactor,
  type CeilingInput,
  type EscalationConfig,
  type Finding,
  type IpLevel,
  type LoadSignals,
  type VerdictState,
} from '../src/services/adaptiveRate';

// ─── Adaptive ceilings + verdict escalation (§37 network defence) ───────────
// This is the policy that decides, per request, how much of a limiter's ceiling
// an address keeps, and how far a standing verdict moves after new findings. It
// runs on the hot path of every authenticated call, so the rules it encodes are
// legal commitments in practice: an allow-listed monitoring probe must never be
// throttled, and a legitimate shop floor must never be locked out by a rounding
// error. Both are pinned below.

const ENV_KEYS = [
  'IP_SUSPECT_SCORE',
  'IP_THROTTLE_SCORE',
  'IP_BLOCK_SCORE',
  'IP_CRITICAL_SCORE',
  'IP_BLOCK_MS',
  'IP_SCORE_HALF_LIFE_MS',
  'IP_AUTO_BLOCK',
  'IP_AUTO_BLOCK_HITS',
  'IP_AUTO_BLOCK_HITS_BLOCK',
  'ADAPTIVE_CAPACITY_INFLIGHT',
  'ADAPTIVE_ELAPSED_BUDGET_MS',
  'ADAPTIVE_REFRESH_MS',
  'ADAPTIVE_WINDOW_MS',
  'ADAPTIVE_RATE_ENABLED',
];

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

const idle = (over: Partial<LoadSignals> = {}): LoadSignals => ({
  inFlight: 0,
  capacity: 200,
  eventLoopDelayMs: 0,
  eventLoopBudgetMs: 120,
  windowRequests: 0,
  windowThrottled: 0,
  ...over,
});

const ceiling = (over: Partial<CeilingInput> = {}): CeilingInput => ({
  baseMax: 100,
  level: 'LOW' as IpLevel,
  load: idle(),
  ...over,
});

const state = (over: Partial<VerdictState> = {}): VerdictState => ({
  score: 0,
  level: 'LOW',
  hits: 0,
  manual: false,
  autoBlocked: false,
  blockedUntil: null,
  reasons: [],
  lastSeenAt: 0,
  ...over,
});

const policy = (over: Partial<EscalationConfig> = {}): EscalationConfig => ({
  suspectScore: 25,
  throttleScore: 50,
  blockScore: 80,
  criticalScore: 95,
  blockMs: 30 * 60_000,
  halfLifeMs: 60 * 60_000,
  autoBlock: false,
  hitsToThrottle: 2,
  hitsToBlock: 3,
  ...over,
});

describe('loadRatio', () => {
  it('is concurrency when the process is busy but the loop is keeping up', () => {
    expect(loadRatio(idle({ inFlight: 100, capacity: 200 }))).toBe(0.5);
  });

  it('is event-loop lag when the loop is what hurts, even with few requests in flight', () => {
    // This is the case a pure concurrency counter misses: a few expensive
    // requests (a report export, a bulk sync) make the till wait for everyone.
    expect(loadRatio(idle({ inFlight: 4, eventLoopDelayMs: 240, eventLoopBudgetMs: 120 }))).toBe(2);
  });

  it('takes the worse of the two, because either one is enough to shed load', () => {
    expect(loadRatio(idle({ inFlight: 180, eventLoopDelayMs: 60 }))).toBe(0.9);
    expect(loadRatio(idle({ inFlight: 20, eventLoopDelayMs: 119 }))).toBeCloseTo(0.9917, 4);
  });

  it('is 0 on a guard-railed denominator instead of dividing by zero', () => {
    expect(loadRatio(idle({ capacity: 0, inFlight: 50 }))).toBe(0);
    expect(loadRatio(idle({ eventLoopBudgetMs: 0, eventLoopDelayMs: 500 }))).toBe(0);
    expect(loadRatio(idle({ capacity: 0, eventLoopBudgetMs: 0 }))).toBe(0);
  });
});

describe('abuseRatio', () => {
  it('is the share of recent traffic that was throttled', () => {
    expect(abuseRatio(idle({ windowRequests: 1000, windowThrottled: 40 }))).toBe(0.04);
    expect(abuseRatio(idle({ windowRequests: 1000, windowThrottled: 0 }))).toBe(0);
  });

  it('is 0 for an empty window, where a share would be undefined', () => {
    expect(abuseRatio(idle({ windowRequests: 0, windowThrottled: 0 }))).toBe(0);
    expect(abuseRatio(idle({ windowRequests: -5, windowThrottled: 3 }))).toBe(0);
  });

  it('clamps a corrupt counter rather than reporting 140% abuse', () => {
    expect(abuseRatio(idle({ windowRequests: 10, windowThrottled: 14 }))).toBe(1);
  });
});

describe('loadFactor', () => {
  it('keeps the full ceiling until the service is half loaded', () => {
    expect(loadFactor(0)).toBe(1);
    expect(loadFactor(0.49)).toBe(1);
  });

  it('degrades in steps instead of falling off a cliff', () => {
    expect(loadFactor(0.5)).toBe(0.85);
    expect(loadFactor(0.99)).toBe(0.85);
    expect(loadFactor(1)).toBe(0.6);
    expect(loadFactor(1.49)).toBe(0.6);
    expect(loadFactor(1.5)).toBe(0.4);
    expect(loadFactor(1.99)).toBe(0.4);
  });

  it('always leaves some headroom, so a queued real sale still gets through', () => {
    // A hard zero would turn load-shedding into a self-inflicted outage: the
    // difference between slow and refused is the whole point of the ladder.
    expect(loadFactor(2)).toBe(0.2);
    expect(loadFactor(50)).toBe(0.2);
  });
});

describe('throttlePressureFactor', () => {
  it('ignores the noise floor of a normal deployment', () => {
    expect(throttlePressureFactor(0)).toBe(1);
    expect(throttlePressureFactor(0.02)).toBe(1);
  });

  it('tightens mildly as more of traffic is being pushed back', () => {
    expect(throttlePressureFactor(0.05)).toBe(0.95);
    expect(throttlePressureFactor(0.15)).toBe(0.85);
    expect(throttlePressureFactor(0.5)).toBe(0.7);
  });

  it('never clamps everyone to zero, because a chatty integration is not an attack', () => {
    expect(throttlePressureFactor(1)).toBe(0.7);
  });
});

describe('computeCeiling', () => {
  it('leaves an allow-listed address at the full static ceiling', () => {
    // Even a BLOCKED verdict cannot cut a monitoring probe or a merchant VPN:
    // the most likely way an adaptive limiter causes harm is a self-inflicted
    // outage, and this is the rule that prevents it.
    const input = ceiling({ level: 'BLOCKED', allowlisted: true, load: idle({ inFlight: 4000 }) });
    expect(computeCeiling(input)).toEqual({ ceiling: 100, multiplier: 1, reasons: ['allowlisted'] });
  });

  it('keeps everything when the service is idle and the IP is clean', () => {
    expect(computeCeiling(ceiling())).toEqual({ ceiling: 100, multiplier: 1, reasons: [] });
  });

  it('applies the verdict multiplier for each level', () => {
    expect(computeCeiling(ceiling({ level: 'SUSPECT' })).ceiling).toBe(75);
    expect(computeCeiling(ceiling({ level: 'THROTTLE' })).ceiling).toBe(25);
    expect(computeCeiling(ceiling({ level: 'BLOCKED' })).ceiling).toBe(0);
  });

  it('says why it cut the ceiling, so the UI and the audit trail agree', () => {
    const decision = computeCeiling(
      ceiling({ level: 'SUSPECT', load: idle({ inFlight: 400, windowRequests: 1000, windowThrottled: 300 }) }),
    );
    expect(decision.reasons).toEqual([
      'verdict:SUSPECT@0.75',
      'load:2.00x->0.2',
      'throttle-pressure:30.0%->0.7',
    ]);
    expect(decision.multiplier).toBeCloseTo(0.75 * 0.2 * 0.7, 6);
    expect(decision.ceiling).toBe(11); // 100 x 0.105
  });

  it('multiplies a persisted verdict ratio in preference to the level default', () => {
    expect(computeCeiling(ceiling({ level: 'SUSPECT', ceilingRatio: 0.5 })).ceiling).toBe(50);
    // BLOCKED is the exception: no stored ratio can talk its way back to a pass.
    expect(computeCeiling(ceiling({ level: 'BLOCKED', ceilingRatio: 0.9 })).ceiling).toBe(0);
  });

  it('clamps a nonsense stored ratio instead of granting extra headroom', () => {
    expect(computeCeiling(ceiling({ level: 'SUSPECT', ceilingRatio: 5 })).ceiling).toBe(100);
    expect(computeCeiling(ceiling({ level: 'SUSPECT', ceilingRatio: -2 })).ceiling).toBe(0);
  });

  it('never rounds a clean IP down into a silent lockout', () => {
    // One request per minute is not a ceiling worth having, but zero is a till
    // that stops, with no error a cashier can read.
    const decision = computeCeiling(ceiling({ baseMax: 1, load: idle({ inFlight: 400 }) }));
    expect(decision.ceiling).toBe(1);
    expect(decision.multiplier).toBe(0.2);
    // A throttled IP does lose its last request, which is the point.
    expect(computeCeiling(ceiling({ baseMax: 1, level: 'THROTTLE', load: idle({ inFlight: 400 }) })).ceiling).toBe(0);
  });

  it('honours a limiter configured with a zero ceiling', () => {
    expect(computeCeiling(ceiling({ baseMax: 0 })).ceiling).toBe(0);
  });

  it('records which multiplier took the ceiling away', () => {
    const decision = computeCeiling(ceiling({ level: 'LOW', ceilingRatio: 0 }));
    expect(decision.ceiling).toBe(0);
    expect(decision.reasons).toEqual(['verdict:LOW@0']);
  });

  it('rounds the ceiling to a whole number of requests', () => {
    expect(computeCeiling(ceiling({ baseMax: 7, level: 'SUSPECT' })).ceiling).toBe(5); // 5.25
    expect(computeCeiling(ceiling({ baseMax: 3, level: 'SUSPECT' })).ceiling).toBe(2); // 2.25
    expect(LEVEL_CEILING).toEqual({ LOW: 1, SUSPECT: 0.75, THROTTLE: 0.25, BLOCKED: 0 });
  });
});

describe('decayScore', () => {
  it('halves the score every half-life', () => {
    expect(decayScore(80, 60 * 60_000, 60 * 60_000)).toBe(40);
    expect(decayScore(80, 120 * 60_000, 60 * 60_000)).toBe(20);
    expect(decayScore(80, 180 * 60_000, 60 * 60_000)).toBe(10);
  });

  it('keeps the score when nothing has aged', () => {
    expect(decayScore(80, 0, 60 * 60_000)).toBe(80);
    expect(decayScore(80, -1000, 60 * 60_000)).toBe(80);
  });

  it('keeps the score when decay is switched off', () => {
    expect(decayScore(80, 10 * 60 * 60_000, 0)).toBe(80);
  });

  it('fades towards zero and never below it', () => {
    expect(decayScore(80, 1000 * 60 * 60_000, 60 * 60_000)).toBeLessThan(0.0001);
    expect(decayScore(0, 1000, 1000)).toBe(0);
    expect(decayScore(-5, 1000, 1000)).toBe(0);
    expect(decayScore(Number.NaN, 1000, 1000)).toBe(0);
  });
});

describe('levelFromScore', () => {
  const cfg = policy({ autoBlock: true });

  it('needs both the score and the sighting count to escalate', () => {
    // One very noisy scan must not jump straight to a block; it has to be seen
    // repeatedly before the platform stops serving it.
    expect(levelFromScore(99, cfg, 1)).toBe('SUSPECT'); // score, but only one sighting
    expect(levelFromScore(99, cfg, 2)).toBe('THROTTLE');
    expect(levelFromScore(99, cfg, 3)).toBe('BLOCKED');
    expect(levelFromScore(60, cfg, 5)).toBe('THROTTLE');
    expect(levelFromScore(30, cfg, 5)).toBe('SUSPECT');
    expect(levelFromScore(24, cfg, 5)).toBe('LOW');
  });

  it('will not block automatically when the operator has turned that off', () => {
    expect(levelFromScore(100, policy(), 10)).toBe('THROTTLE');
  });

  it('orders the levels the way the ladder means them', () => {
    expect(levelRank('LOW')).toBeLessThan(levelRank('SUSPECT'));
    expect(levelRank('SUSPECT')).toBeLessThan(levelRank('THROTTLE'));
    expect(levelRank('THROTTLE')).toBeLessThan(levelRank('BLOCKED'));
    expect(levelRank('NONSENSE' as IpLevel)).toBe(0);
  });
});

describe('escalateVerdict', () => {
  const now = Date.parse('2026-10-28T12:00:00Z');
  const brute: Finding = { rule: 'BRUTE_FORCE', weight: 40, severity: 'HIGH' };

  it('decays the old score before adding the new findings', () => {
    // 80 points an hour old is 40 after one half-life; +40 from this sighting.
    const update = escalateVerdict(state({ score: 80, lastSeenAt: now - 60 * 60_000 }), [brute], policy(), now);
    expect(update.score).toBe(80);
    expect(update.level).toBe('SUSPECT');
    expect(update.hits).toBe(1);
    expect(update.changed).toBe(true);
  });

  it('caps the score at 100', () => {
    const update = escalateVerdict(state({ score: 95, hits: 5, lastSeenAt: now }), [{ rule: 'X', weight: 90 }], policy({ autoBlock: true }), now);
    expect(update.score).toBe(100);
    expect(update.level).toBe('BLOCKED');
    expect(update.autoBlocked).toBe(true);
    expect(update.blockedUntil!.getTime()).toBe(now + 30 * 60_000);
  });

  it('keeps a clean sighting from being punished by an old score', () => {
    const update = escalateVerdict(state({ score: 30, level: 'SUSPECT', lastSeenAt: now - 3 * 60 * 60_000 }), [], policy(), now);
    expect(update.score).toBeLessThan(5); // decayed to almost nothing
    expect(update.level).toBe('LOW');
    expect(update.ceilingRatio).toBe(1);
    expect(update.changed).toBe(true);
  });

  it('lifts an automated THROTTLE back to LOW on a clean pass', () => {
    const update = escalateVerdict(state({ score: 55, level: 'THROTTLE', hits: 3, lastSeenAt: now }), [], policy(), now);
    expect(update.level).toBe('SUSPECT'); // still above the suspect score, so it stays suspicious
    const clean = escalateVerdict(state({ score: 10, level: 'THROTTLE', hits: 3, lastSeenAt: now }), [], policy(), now);
    expect(clean.level).toBe('LOW');
  });

  it('never lets an automated pass undo a human ban', () => {
    const until = new Date(now + 10 * 60_000);
    const manual = state({ score: 0, level: 'BLOCKED', manual: true, autoBlocked: false, blockedUntil: until, lastSeenAt: now });
    const update = escalateVerdict(manual, [], policy(), now);
    expect(update.level).toBe('BLOCKED');
    expect(update.blockedUntil).toBe(until);
    expect(update.autoBlocked).toBe(false); // still a human decision, not an auto one
    expect(update.changed).toBe(false);
  });

  it('lets a human decision escalate upward as evidence arrives', () => {
    const manual = state({ score: 0, level: 'SUSPECT', manual: true, lastSeenAt: now });
    const update = escalateVerdict(manual, [{ rule: 'DISTRIBUTED_GUESS', weight: 95 }], policy({ autoBlock: true, hitsToBlock: 1 }), now);
    expect(update.level).toBe('BLOCKED');
    expect(update.blockedUntil!.getTime()).toBe(now + 30 * 60_000);
  });

  it('extends an unexpired automated block even without new findings', () => {
    const until = new Date(now + 20 * 60_000);
    const blocked = state({ score: 90, level: 'BLOCKED', hits: 4, autoBlocked: true, blockedUntil: until, lastSeenAt: now });
    const update = escalateVerdict(blocked, [], policy({ autoBlock: true }), now);
    expect(update.level).toBe('BLOCKED');
    expect(update.blockedUntil).toBe(until);
    expect(update.autoBlocked).toBe(true);
  });

  it('does not re-stamp a block that has already run its course', () => {
    const expired = new Date(now - 60_000);
    const stale = state({ score: 0, level: 'BLOCKED', hits: 4, autoBlocked: true, blockedUntil: expired, lastSeenAt: now - 2 * 60 * 60_000 });
    const update = escalateVerdict(stale, [], policy(), now);
    expect(update.level).toBe('LOW');
    expect(update.blockedUntil).toBeNull();
    expect(update.autoBlocked).toBe(false);
  });

  it('refuses to block automatically when the switch is off', () => {
    const update = escalateVerdict(state({ score: 60, hits: 9, lastSeenAt: now }), [{ rule: 'SCANNER_PROBE', weight: 60 }], policy({ autoBlock: false }), now);
    expect(update.level).toBe('THROTTLE');
    expect(update.blockedUntil).toBeNull();
  });

  it('merges reasons by rule, keeps the heaviest, and sorts by weight', () => {
    const findings: Finding[] = [
      { rule: 'BRUTE_FORCE', weight: 40 },
      { rule: 'SCANNER_PROBE', weight: 30 },
      { rule: 'BRUTE_FORCE', weight: 55 },
    ];
    const previous: Finding[] = [{ rule: 'TRAFFIC_BURST', weight: 25 }];
    const update = escalateVerdict(state({ score: 10, reasons: previous, lastSeenAt: now }), findings, policy(), now);
    expect(update.reasons.map((r) => r.rule)).toEqual(['BRUTE_FORCE', 'SCANNER_PROBE', 'TRAFFIC_BURST']);
    expect(update.reasons[0].weight).toBe(55);
  });

  it('carries the ceiling multiplier through to what the limiter will use', () => {
    const update = escalateVerdict(state({ score: 55, hits: 3, lastSeenAt: now }), [{ rule: 'BRUTE_FORCE', weight: 40 }], policy(), now);
    expect(update.level).toBe('THROTTLE');
    expect(update.ceilingRatio).toBe(LEVEL_CEILING.THROTTLE);
  });

  it('counts a sighting only when something was actually found', () => {
    const withFindings = escalateVerdict(state({ hits: 2, lastSeenAt: now }), [brute], policy(), now);
    const without = escalateVerdict(state({ hits: 2, lastSeenAt: now }), [], policy(), now);
    expect(withFindings.hits).toBe(3);
    expect(without.hits).toBe(2);
  });
});

describe('configuration readers', () => {
  it('defaults escalation to a conservative posture with no automated blocking', () => {
    const cfg = escalationConfig();
    expect(cfg.suspectScore).toBe(25);
    expect(cfg.throttleScore).toBe(50);
    expect(cfg.blockScore).toBe(80);
    expect(cfg.criticalScore).toBe(95);
    expect(cfg.blockMs).toBe(30 * 60_000);
    expect(cfg.halfLifeMs).toBe(60 * 60_000);
    expect(cfg.autoBlock).toBe(false);
    expect(cfg.hitsToThrottle).toBe(2);
    expect(cfg.hitsToBlock).toBe(3);
  });

  it('switches automated blocking on only on an explicit "true"', () => {
    process.env.IP_AUTO_BLOCK = 'true';
    expect(escalationConfig().autoBlock).toBe(true);
    process.env.IP_AUTO_BLOCK = 'TRUE ';
    expect(escalationConfig().autoBlock).toBe(true);
    process.env.IP_AUTO_BLOCK = 'yes';
    expect(escalationConfig().autoBlock).toBe(false);
  });

  it('reads the escalation thresholds from the environment', () => {
    process.env.IP_SUSPECT_SCORE = '10';
    process.env.IP_BLOCK_SCORE = '60';
    process.env.IP_BLOCK_MS = '60000';
    const cfg = escalationConfig();
    expect(cfg.suspectScore).toBe(10);
    expect(cfg.blockScore).toBe(60);
    expect(cfg.blockMs).toBe(60_000);
  });

  it('defaults the adaptive limiter to on, with a two-hundred request capacity', () => {
    const cfg = adaptiveConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.capacity).toBe(200);
    expect(cfg.eventLoopBudgetMs).toBe(120);
    expect(cfg.refreshMs).toBe(15_000);
    expect(cfg.windowMs).toBe(60_000);
  });

  it('can be switched off with one variable, which is the rollback plan', () => {
    process.env.ADAPTIVE_RATE_ENABLED = 'false';
    expect(adaptiveConfig().enabled).toBe(false);
    process.env.ADAPTIVE_RATE_ENABLED = 'FALSE';
    expect(adaptiveConfig().enabled).toBe(false);
    process.env.ADAPTIVE_RATE_ENABLED = '0';
    expect(adaptiveConfig().enabled).toBe(true); // only the literal word disables it
  });

  it('falls back when a knob is not a number', () => {
    process.env.ADAPTIVE_CAPACITY_INFLIGHT = 'plenty';
    expect(adaptiveConfig().capacity).toBe(200);
  });
});
