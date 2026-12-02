// ─── Adaptive rate ceilings + IP verdict escalation (pure, §37) ─────────────
// The static limiters answer "how many requests may this IP make per minute";
// this module answers the question they could not: "how many may it make RIGHT
// NOW, given how loaded and how abused the service looks". Everything here is a
// pure function of its inputs so the policy is unit-testable and reviewable
// without a database or a traffic generator.
//
// Design rules, in priority order:
//  1. Never fail open on an allow-listed address (monitoring probes, a
//     merchant's own VPN range) - a self-inflicted outage is the most likely
//     way an adaptive limiter causes harm.
//  2. Shed load before punishing strangers: the load factor applies to
//     everybody, the reputation factor only to IPs with findings.
//  3. Always keep a non-zero ceiling for an IP with no findings, so degradation
//     is a slowdown and never a silent lockout of legitimate staff.
//  4. A human decision (manual ban) outranks an automated one in both
//     directions - auto-escalation never downgrades it.

export type IpLevel = 'LOW' | 'SUSPECT' | 'THROTTLE' | 'BLOCKED';

/** The level an IP sits at decides what fraction of its ceiling it keeps. */
export const LEVEL_CEILING: Record<IpLevel, number> = {
  LOW: 1,
  SUSPECT: 0.75,
  THROTTLE: 0.25,
  BLOCKED: 0,
};

const LEVEL_ORDER: IpLevel[] = ['LOW', 'SUSPECT', 'THROTTLE', 'BLOCKED'];

export interface LoadSignals {
  /** Requests currently being handled by this process. */
  inFlight: number;
  /** Soft concurrency ceiling (ADAPTIVE_CAPACITY_INFLIGHT). */
  capacity: number;
  /** Event-loop lag in ms from monitorEventLoopDelay, or 0 when unavailable. */
  eventLoopDelayMs: number;
  /** Budget for that lag in ms (ADAPTIVE_ELAPSED_BUDGET_MS) - the denominator. */
  eventLoopBudgetMs: number;
  /** Requests counted in the recent observation window. */
  windowRequests: number;
  /** Of those, how many were throttled (429). */
  windowThrottled: number;
}

export interface EscalationConfig {
  /** Score at/above which an IP is SUSPECT. */
  suspectScore: number;
  /** Score at/above which an IP is THROTTLED. */
  throttleScore: number;
  /** Score at/above which an IP may be BLOCKED (needs autoBlock enabled). */
  blockScore: number;
  /** Score at/above which a BLOCKED verdict is applied automatically. */
  criticalScore: number;
  /** How long an automated block lasts, ms. */
  blockMs: number;
  /** Exponential decay half-life for accumulated score, ms. */
  halfLifeMs: number;
  /** Allow automated blocking at all (IP_AUTO_BLOCK). */
  autoBlock: boolean;
  /** Findings must be seen this many times before a THROTTLE (IP_AUTO_BLOCK_HITS). */
  hitsToThrottle: number;
  /** ...and this many before a BLOCK. */
  hitsToBlock: number;
}

export interface Finding {
  rule: string;
  weight: number;
  severity?: string;
  detail?: string;
}

export interface CeilingInput {
  /** The static ceiling for this limiter/bucket (e.g. 100 requests/minute). */
  baseMax: number;
  /** Standing verdict for the caller's address. */
  level: IpLevel;
  /** Verdict multiplier persisted on the IP (1 when none). */
  ceilingRatio?: number;
  /** Load picture for this process right now. */
  load: LoadSignals;
  /** Address is allow-listed: never reduced, never blocked. */
  allowlisted?: boolean;
}

export interface CeilingDecision {
  ceiling: number;
  multiplier: number;
  reasons: string[];
}

function clampRatio(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > 1 ? 1 : n;
}

/** Worst of the concurrency ratio and the event-loop-lag ratio (0 = idle). */
export function loadRatio(l: LoadSignals): number {
  const concurrency = l.capacity > 0 ? l.inFlight / l.capacity : 0;
  const lag = l.eventLoopBudgetMs > 0 ? l.eventLoopDelayMs / l.eventLoopBudgetMs : 0;
  return Math.max(concurrency, lag);
}

/** Share of recent traffic that hit a throttle (0 when the window is empty). */
export function abuseRatio(l: LoadSignals): number {
  if (l.windowRequests <= 0) return 0;
  return clampRatio(l.windowThrottled / l.windowRequests);
}

/**
 * Load shedding factor. Steady degradation instead of a cliff: an idle service
 * keeps the full ceiling, and even a saturated one keeps 20% so a queued real
 * transaction still gets through rather than failing like a rejection.
 */
export function loadFactor(ratio: number): number {
  if (ratio < 0.5) return 1;
  if (ratio < 1) return 0.85;
  if (ratio < 1.5) return 0.6;
  if (ratio < 2) return 0.4;
  return 0.2;
}

/**
 * Throttle-pressure factor. A high 429 share means the ceilings are fighting
 * real traffic (a burst from a shop floor, a chatty integration); tightening
 * further on everyone makes it worse, so this is a mild reduction only - the
 * signal mostly matters for the dashboard and for auto-blocking decisions.
 */
export function throttlePressureFactor(ratio: number): number {
  if (ratio <= 0.02) return 1;
  if (ratio < 0.08) return 0.95;
  if (ratio < 0.2) return 0.85;
  return 0.7;
}

/** The live ceiling for one request: verdict multiplier x load x pressure. */
export function computeCeiling(input: CeilingInput): CeilingDecision {
  const base = Math.max(0, Math.round(input.baseMax));
  if (input.allowlisted) return { ceiling: base, multiplier: 1, reasons: ['allowlisted'] };

  const reasons: string[] = [];
  const verdictRatio = input.level === 'BLOCKED' ? 0 : clampRatio(input.ceilingRatio ?? LEVEL_CEILING[input.level]);
  if (verdictRatio < 1) reasons.push(`verdict:${input.level}@${verdictRatio}`);

  const lr = loadRatio(input.load);
  const lf = loadFactor(lr);
  if (lf < 1) reasons.push(`load:${lr.toFixed(2)}x->${lf}`);

  const ar = abuseRatio(input.load);
  const af = throttlePressureFactor(ar);
  if (af < 1) reasons.push(`throttle-pressure:${(ar * 100).toFixed(1)}%->${af}`);

  const multiplier = verdictRatio * lf * af;
  if (multiplier <= 0) return { ceiling: 0, multiplier: 0, reasons: reasons.length ? reasons : ['blocked'] };

  // Never round a non-zero multiplier down to a total lockout for a clean IP -
  // but a limiter that was configured with a zero ceiling stays at zero.
  const floor = input.level === 'LOW' && base > 0 ? 1 : 0;
  const ceiling = Math.max(floor, Math.round(base * multiplier));
  return { ceiling, multiplier, reasons };
}

/** Exponential decay of an accumulated score - old suspicion fades. */
export function decayScore(score: number, ageMs: number, halfLifeMs: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0;
  if (!(halfLifeMs > 0) || !Number.isFinite(ageMs) || ageMs <= 0) return Math.max(0, score);
  return Math.max(0, score * Math.pow(0.5, ageMs / halfLifeMs));
}

/** SUSPECT < THROTTLE < BLOCKED, compared by rank. */
export function levelRank(level: IpLevel): number {
  const i = LEVEL_ORDER.indexOf(level);
  return i < 0 ? 0 : i;
}

export function levelFromScore(score: number, cfg: EscalationConfig, hits: number): IpLevel {
  if (cfg.autoBlock && score >= cfg.blockScore && hits >= cfg.hitsToBlock) return 'BLOCKED';
  if (score >= cfg.throttleScore && hits >= cfg.hitsToThrottle) return 'THROTTLE';
  if (score >= cfg.suspectScore) return 'SUSPECT';
  return 'LOW';
}

export interface VerdictState {
  score: number;
  level: IpLevel;
  hits: number;
  manual: boolean;
  autoBlocked: boolean;
  blockedUntil: Date | null;
  reasons: Finding[];
  lastSeenAt: number;
}

export interface VerdictUpdate {
  score: number;
  level: IpLevel;
  hits: number;
  ceilingRatio: number;
  autoBlocked: boolean;
  blockedUntil: Date | null;
  reasons: Finding[];
  /** Why the level moved, for the audit trail / UI tooltip. */
  changed: boolean;
}

/**
 * Fold a batch of new findings into an IP's standing verdict.
 *
 * Score decays with elapsed time since the last sighting, then the new weights
 * are added. Level is derived from the score plus the sighting count, so a
 * single noisy scan cannot jump straight to a block. A manual verdict is
 * authoritative: an automated pass may keep/extend the block but can never lift
 * one, and a manual note/reason list is preserved.
 */
export function escalateVerdict(state: VerdictState, findings: Finding[], cfg: EscalationConfig, now: number): VerdictUpdate {
  const decayed = decayScore(state.score, now - state.lastSeenAt, cfg.halfLifeMs);
  const added = findings.reduce((sum, f) => sum + Math.max(0, f.weight), 0);
  const score = Math.min(100, Math.round(decayed + added));
  const hits = state.hits + (findings.length > 0 ? 1 : 0);

  // Merge reasons by rule, keeping the heaviest occurrence of each.
  const reasonMap = new Map<string, Finding>();
  for (const f of [...state.reasons, ...findings]) {
    const prev = reasonMap.get(f.rule);
    if (!prev || f.weight > prev.weight) reasonMap.set(f.rule, f);
  }
  // Drop reasons whose rule did not reappear and has decayed away.
  const reasons = findings.length > 0 ? [...reasonMap.values()] : [...reasonMap.values()].filter(() => score >= cfg.suspectScore);

  const stillBlocked = !!state.blockedUntil && state.blockedUntil.getTime() > now;
  let level: IpLevel = state.level;
  let blockedUntil = state.blockedUntil;
  let autoBlocked = state.autoBlocked;

  if (state.manual) {
    // Human decision wins. Escalate only upward, never downward.
    const derived = levelFromScore(score, cfg, hits);
    level = levelRank(derived) > levelRank(state.level) ? derived : state.level;
    if (level === 'BLOCKED' && !blockedUntil) blockedUntil = new Date(now + cfg.blockMs);
    autoBlocked = state.autoBlocked;
  } else if (stillBlocked && levelRank(state.level) === levelRank('BLOCKED')) {
    level = 'BLOCKED';
    autoBlocked = true;
  } else {
    const derived = levelFromScore(score, cfg, hits);
    // Without autoBlock the ceiling may drop to THROTTLE at most.
    level = cfg.autoBlock ? derived : (levelRank(derived) > levelRank('THROTTLE') ? 'THROTTLE' : derived);
    if (level === 'BLOCKED') {
      blockedUntil = new Date(now + cfg.blockMs);
      autoBlocked = true;
    } else if (!stillBlocked) {
      blockedUntil = null;
      autoBlocked = false;
    }
  }

  // A clean sighting with no new findings relaxes an automated verdict.
  if (findings.length === 0 && !state.manual && !stillBlocked) {
    level = score >= cfg.suspectScore ? 'SUSPECT' : 'LOW';
  }

  return {
    score,
    level,
    hits,
    ceilingRatio: LEVEL_CEILING[level],
    autoBlocked,
    blockedUntil,
    reasons: reasons.sort((a, b) => b.weight - a.weight),
    changed: level !== state.level,
  };
}

/**
 * Reads a numeric knob, treating a blank value the same as an absent one: a
 * declared-but-empty variable in a compose or PaaS config would otherwise arrive
 * as `Number('')` = 0 and silently rewrite the policy around it.
 */
function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** Env-tunable escalation policy. Defaults are deliberately conservative. */
export function escalationConfig(): EscalationConfig {
  const num = numEnv;
  const MIN = 60_000;
  return {
    suspectScore: num('IP_SUSPECT_SCORE', 25),
    throttleScore: num('IP_THROTTLE_SCORE', 50),
    blockScore: num('IP_BLOCK_SCORE', 80),
    criticalScore: num('IP_CRITICAL_SCORE', 95),
    blockMs: num('IP_BLOCK_MS', 30 * MIN),
    halfLifeMs: num('IP_SCORE_HALF_LIFE_MS', 60 * MIN),
    autoBlock: String(process.env.IP_AUTO_BLOCK ?? 'false').trim().toLowerCase() === 'true',
    hitsToThrottle: num('IP_AUTO_BLOCK_HITS', 2),
    hitsToBlock: num('IP_AUTO_BLOCK_HITS_BLOCK', 3),
  };
}

export interface AdaptiveConfig {
  /** Concurrency treated as "full capacity" for the load ratio. */
  capacity: number;
  /** Event-loop lag considered acceptable before shedding starts. */
  eventLoopBudgetMs: number;
  /** How often the verdict cache is reloaded from the database. */
  refreshMs: number;
  /** Observation window used for the 429-pressure signal. */
  windowMs: number;
  /** Master switch (ADAPTIVE_RATE_ENABLED). */
  enabled: boolean;
}

export function adaptiveConfig(): AdaptiveConfig {
  const num = numEnv;
  return {
    capacity: num('ADAPTIVE_CAPACITY_INFLIGHT', 200),
    eventLoopBudgetMs: num('ADAPTIVE_ELAPSED_BUDGET_MS', 120),
    refreshMs: num('ADAPTIVE_REFRESH_MS', 15_000),
    windowMs: num('ADAPTIVE_WINDOW_MS', 60_000),
    enabled: String(process.env.ADAPTIVE_RATE_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
  };
}
