// ─── IP telemetry + adaptive enforcement (runtime, §37) ─────────────────────
// The glue between the pure decision modules (ipRanges, ipAnomaly, adaptiveRate)
// and the running server + database. Nothing here re-derives a threshold or a
// formula; it gathers, buffers, persists and applies.
//
// Hot-path cost is deliberately ~zero: every request only touches bounded
// in-memory Maps and a cached verdict lookup. Persistence, detection and
// escalation happen from scheduler jobs. The one synchronous DB dependency is
// the verdict cache, refreshed on a timer, so an adaptive ceiling never causes
// a query per request.
//
// Dependency direction is one-way: this module imports the pure services and
// observability; middleware/rateLimiter.ts receives its hooks via
// configureRateLimitHooks() rather than importing this file, so there is no
// cycle.

import { Request, Response, NextFunction } from 'express';
import { prisma } from '../db/client.js';
import {
  inflightCount,
  eventLoopDelayMs,
  recentTraffic,
  updateSecurityGauges,
} from './observability.js';
import { canonicalIp, isPrivateOrLoopback, matchesAny, parseCidrList, type CidrEntry } from './ipRanges.js';
import {
  anomalyConfig,
  detectIpAnomalies,
  detectCredentialSpread,
  headlineSeverity,
  looksLikeScan,
  summarizeTraffic,
  type BaselineStat,
  type IpWindowRow,
  type SpreadRow,
} from './ipAnomaly.js';
import {
  adaptiveConfig,
  computeCeiling,
  escalationConfig,
  escalateVerdict,
  type Finding,
  type IpLevel,
  type VerdictState,
} from './adaptiveRate.js';

// ─── Configuration readers ──────────────────────────────────────────────────

function numEnv(name: string, fallback: number): number {
  // A declared-but-empty variable is not a zero: blank falls back to the default,
  // the same rule adaptiveRate.ts applies, so one stray "=" line in an env file
  // cannot rewrite the telemetry windowing.
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** Rollup bucket width for the per-IP window (IP_WINDOW_BUCKET_MS, default 15m). */
export function bucketMs(): number {
  return Math.max(60_000, numEnv('IP_WINDOW_BUCKET_MS', 15 * 60_000));
}

let allowlistCache: { raw: string; entries: CidrEntry[] } = { raw: '', entries: [] };
let denylistCache: { raw: string; entries: CidrEntry[] } = { raw: '', entries: [] };

function allowEntries(): CidrEntry[] {
  const raw = process.env.IP_ALLOWLIST_CIDRS || '';
  if (raw !== allowlistCache.raw) allowlistCache = { raw, entries: parseCidrList(raw) };
  return allowlistCache.entries;
}

function denyEntries(): CidrEntry[] {
  const raw = process.env.IP_BLOCKLIST_CIDRS || '';
  if (raw !== denylistCache.raw) denylistCache = { raw, entries: parseCidrList(raw) };
  return denylistCache.entries;
}

/** A monitoring probe / merchant VPN that must never be throttled or blocked. */
export function isAllowlisted(ip: string): boolean {
  return matchesAny(ip, allowEntries());
}

/** Operator-pinned deny range (independent of the dynamic verdicts). */
export function isDenied(ip: string): boolean {
  if (!(process.env.IP_BLOCKLIST_CIDRS || '')) return false;
  return matchesAny(ip, denyEntries());
}

/** Best-effort client address, trusting the proxy header chain already enabled. */
export function clientIp(req: Request): string {
  const raw = (req.headers['x-real-ip'] as string) || req.ip || req.socket?.remoteAddress || '';
  return canonicalIp(raw);
}

function countryOf(req: Request): string | null {
  const h = (req.headers['cf-ipcountry'] || req.headers['x-client-country']) as string | undefined;
  if (!h) return null;
  const c = String(h).trim().toUpperCase();
  return c.length >= 2 && c.length <= 3 ? c : null;
}

// ─── In-memory request counters (bounded) ───────────────────────────────────

interface Buf {
  bucketStart: number;
  requests: number;
  rateLimited: number;
  loginFailures: number;
  loginSuccesses: number;
  payments: number;
  scanProbes: number;
  blockedHits: number;
  accounts: Set<string>;
  orgs: Set<string>;
  countries: Set<string>;
  minuteCounts: Map<number, number>;
  firstSeenAt: number;
  lastSeenAt: number;
  // Absolute totals already written, so each flush sends only the delta.
  flushed: {
    requests: number;
    rateLimited: number;
    loginFailures: number;
    loginSuccesses: number;
    payments: number;
    scanProbes: number;
    blockedHits: number;
    accounts: number;
    orgs: number;
  };
}

const MAX_IPS = numEnv('IP_TELEMETRY_MAX_IPS', 20000);
const buffers = new Map<string, Buf>();

// A bucket that rolls over while the flush job is still asleep is parked here so
// the next flush can write the traffic it counted. Overwriting the Map entry with
// the new bucket would silently drop everything since the last flush - up to a
// whole flush interval of requests, per address, per bucket.
const retired: Array<{ ip: string; buf: Buf }> = [];

interface BufferedEvent {
  organizationId: string | null;
  kind: string;
  ip: string;
  country: string | null;
  userAgent: string | null;
  userId: string | null;
  account: string | null;
  path: string | null;
  weight: number;
  detail?: any;
}
const MAX_EVENTS = numEnv('IP_TELEMETRY_MAX_EVENTS', 20000);
const eventBuffer: BufferedEvent[] = [];

function bucketOf(now: number): number {
  return Math.floor(now / bucketMs()) * bucketMs();
}

function getBuf(ip: string, now: number): Buf | null {
  // Private / loopback addresses are never tracked for abuse: on a single-host
  // or healthcheck-heavy deployment they would dominate the windows.
  if (isPrivateOrLoopback(ip)) return null;
  const cb = bucketOf(now);
  let b = buffers.get(ip);
  if (!b || b.bucketStart !== cb) {
    if (b && b.bucketStart !== cb) {
      // Bucket rolled over: hand the finished buffer to the next flush, and keep
      // memory bounded by dropping the coldest live entry if the map is full.
      retired.push({ ip, buf: b });
      if (retired.length > MAX_IPS) retired.splice(0, retired.length - MAX_IPS);
      if (buffers.size >= MAX_IPS) evictColdest();
    }
    b = {
      bucketStart: cb,
      requests: 0,
      rateLimited: 0,
      loginFailures: 0,
      loginSuccesses: 0,
      payments: 0,
      scanProbes: 0,
      blockedHits: 0,
      accounts: new Set(),
      orgs: new Set(),
      countries: new Set(),
      minuteCounts: new Map(),
      firstSeenAt: now,
      lastSeenAt: now,
      flushed: { requests: 0, rateLimited: 0, loginFailures: 0, loginSuccesses: 0, payments: 0, scanProbes: 0, blockedHits: 0, accounts: 0, orgs: 0 },
    };
    buffers.set(ip, b);
  }
  return b;
}

function evictColdest(): void {
  let oldestKey: string | null = null;
  let oldest = Infinity;
  for (const [ip, b] of buffers) {
    if (b.lastSeenAt < oldest) {
      oldest = b.lastSeenAt;
      oldestKey = ip;
    }
  }
  if (oldestKey) buffers.delete(oldestKey);
}

function pushEvent(e: BufferedEvent): void {
  if (eventBuffer.length >= MAX_EVENTS) return; // bounded: drop, never grow unbounded
  eventBuffer.push(e);
}

function bumpMinute(b: Buf, now: number): void {
  const m = Math.floor(now / 60_000);
  b.minuteCounts.set(m, (b.minuteCounts.get(m) || 0) + 1);
  if (b.minuteCounts.size > 16) {
    const cutoff = m - 15;
    for (const key of b.minuteCounts.keys()) if (key < cutoff) b.minuteCounts.delete(key);
  }
}

/** One request seen: the primary per-IP counter + a scan-probe fingerprint. */
export function recordRequest(req: Request): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (!b) return;
  b.requests++;
  b.lastSeenAt = now;
  bumpMinute(b, now);
  const path = req.originalUrl || req.url || '';
  if (looksLikeScan(path)) {
    b.scanProbes++;
    pushEvent({
      organizationId: null,
      kind: 'SCAN_PROBE',
      ip,
      country: countryOf(req),
      userAgent: (req.headers['user-agent'] as string) || null,
      userId: null,
      account: null,
      path: path.slice(0, 300),
      weight: 1,
    });
  }
}

export function recordRateLimited(req: Request): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (b) {
    b.rateLimited++;
    b.lastSeenAt = now;
  }
  pushEvent({
    organizationId: null,
    kind: 'RATE_LIMIT',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: null,
    account: null,
    path: (req.originalUrl || req.url || '').slice(0, 300),
    weight: 1,
  });
}

export interface AuthRecord {
  account?: string | null;
  organizationId?: string | null;
  userId?: string | null;
}

/**
 * An account identifier is matched case-insensitively and without stray spaces.
 * The same victim typed as "User@Example.com " must not count as two accounts in
 * the enumeration counter, nor split a distributed guess across two alert rows.
 */
function normalizeAccount(account: string): string {
  return String(account).trim().toLowerCase();
}

export function recordLoginFailure(req: Request, info: AuthRecord = {}): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (b) {
    b.loginFailures++;
    b.lastSeenAt = now;
    if (info.account) b.accounts.add(normalizeAccount(info.account));
    if (info.organizationId) b.orgs.add(info.organizationId);
  }
  pushEvent({
    organizationId: info.organizationId ?? null,
    kind: 'LOGIN_FAIL',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: info.userId ?? null,
    account: info.account ? normalizeAccount(info.account) : null,
    path: (req.originalUrl || req.url || '').slice(0, 300),
    weight: 1,
  });
}

export function recordLoginSuccess(req: Request, info: AuthRecord = {}): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (b) {
    b.loginSuccesses++;
    b.lastSeenAt = now;
    if (info.organizationId) b.orgs.add(info.organizationId);
  }
  pushEvent({
    organizationId: info.organizationId ?? null,
    kind: 'LOGIN_OK',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: info.userId ?? null,
    account: info.account ? normalizeAccount(info.account) : null,
    path: null,
    weight: 1,
  });
}

export function recordPinFailure(req: Request, info: AuthRecord = {}): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (b) {
    b.loginFailures++;
    b.lastSeenAt = now;
    if (info.organizationId) b.orgs.add(info.organizationId);
  }
  pushEvent({
    organizationId: info.organizationId ?? null,
    kind: 'PIN_FAIL',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: info.userId ?? null,
    account: info.account ? normalizeAccount(info.account) : null,
    path: null,
    weight: 1,
  });
}

export function recordPaymentAttempt(req: Request, organizationId: string | null = null): void {
  const now = Date.now();
  const ip = clientIp(req);
  const b = getBuf(ip, now);
  if (b) {
    b.payments++;
    b.lastSeenAt = now;
    if (organizationId) b.orgs.add(organizationId);
  }
  pushEvent({
    organizationId,
    kind: 'PAYMENT',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: null,
    account: null,
    path: (req.originalUrl || req.url || '').slice(0, 300),
    weight: 1,
  });
}

export function recordBlocked(req: Request): void {
  const now = Date.now();
  const ip = clientIp(req);
  blockedResponsesTotal++;
  const b = getBuf(ip, now);
  if (b) {
    b.blockedHits++;
    b.lastSeenAt = now;
  }
  pushEvent({
    organizationId: null,
    kind: 'BLOCKED_REQUEST',
    ip,
    country: countryOf(req),
    userAgent: (req.headers['user-agent'] as string) || null,
    userId: null,
    account: null,
    path: (req.originalUrl || req.url || '').slice(0, 300),
    weight: 1,
  });
}

// ─── Persistence: flush counters + events (called by the ip.flush job) ───────

// Lifetime counters for the Prometheus gauges (see publishSecurityGauges). They
// are per-process, like every other counter this module exports; the alert rules
// therefore use rate()/increase() over the whole fleet, not a single replica.
let blockedResponsesTotal = 0;
let escalationsTotal = 0;

export async function flushBuffers(now = Date.now()): Promise<{ windows: number; events: number }> {
  let windows = 0;
  let events = 0;

  const flushOne = async (ip: string, b: Buf) => {
    const dRequests = b.requests - b.flushed.requests;
    const dRateLimited = b.rateLimited - b.flushed.rateLimited;
    const dLoginFail = b.loginFailures - b.flushed.loginFailures;
    const dLoginOk = b.loginSuccesses - b.flushed.loginSuccesses;
    const dPayments = b.payments - b.flushed.payments;
    const dScan = b.scanProbes - b.flushed.scanProbes;
    const dBlocked = b.blockedHits - b.flushed.blockedHits;
    const dAccounts = b.accounts.size - b.flushed.accounts;
    const dOrgs = b.orgs.size - b.flushed.orgs;
    if (
      dRequests === 0 && dRateLimited === 0 && dLoginFail === 0 && dLoginOk === 0 &&
      dPayments === 0 && dScan === 0 && dBlocked === 0
    ) {
      return false;
    }
    const peak = Math.max(0, ...b.minuteCounts.values());
    const bucketStart = new Date(b.bucketStart);
    await prisma.ipWindow.upsert({
      where: { ip_bucketStart: { ip, bucketStart } },
      create: {
        ip,
        bucketStart,
        requests: dRequests,
        rateLimited: dRateLimited,
        loginFailures: dLoginFail,
        loginSuccesses: dLoginOk,
        distinctAccounts: Math.max(0, dAccounts),
        distinctOrganizations: Math.max(0, dOrgs),
        payments: dPayments,
        scanProbes: dScan,
        blockedHits: dBlocked,
        peakRequestsPerMin: peak,
        firstSeenAt: new Date(b.firstSeenAt),
        lastSeenAt: new Date(b.lastSeenAt),
      },
      update: {
        requests: { increment: dRequests },
        rateLimited: { increment: dRateLimited },
        loginFailures: { increment: dLoginFail },
        loginSuccesses: { increment: dLoginOk },
        distinctAccounts: { increment: Math.max(0, dAccounts) },
        distinctOrganizations: { increment: Math.max(0, dOrgs) },
        payments: { increment: dPayments },
        scanProbes: { increment: dScan },
        blockedHits: { increment: dBlocked },
        peakRequestsPerMin: peak,
        lastSeenAt: new Date(b.lastSeenAt),
      },
    });
    b.flushed = {
      requests: b.requests,
      rateLimited: b.rateLimited,
      loginFailures: b.loginFailures,
      loginSuccesses: b.loginSuccesses,
      payments: b.payments,
      scanProbes: b.scanProbes,
      blockedHits: b.blockedHits,
      accounts: b.accounts.size,
      orgs: b.orgs.size,
    };
    windows++;
    return true;
  };

  // Drain finished buckets fully; keep live buckets (still accumulating).
  const cb = bucketOf(now);
  const pending: Array<{ ip: string; buf: Buf; live: boolean }> = [...buffers.entries()].map(
    ([ip, buf]) => ({ ip, buf, live: buf.bucketStart === cb }),
  );
  pending.push(...retired.map((r) => ({ ...r, live: false })));
  retired.length = 0;
  for (const { ip, buf: b, live } of pending) {
    try {
      await flushOne(ip, b);
      // Only drop the live map entry when it is still the buffer we just wrote.
      if (!live && buffers.get(ip) === b) buffers.delete(ip);
    } catch (err) {
      console.error('ipTelemetry flush window failed:', err);
    }
  }

  if (eventBuffer.length > 0) {
    const batch = eventBuffer.splice(0, Math.min(eventBuffer.length, 5000));
    try {
      const res = await prisma.securityEvent.createMany({
        data: batch.map((e) => ({
          organizationId: e.organizationId,
          kind: e.kind,
          ip: e.ip,
          country: e.country,
          userAgent: e.userAgent,
          userId: e.userId,
          account: e.account,
          path: e.path,
          weight: e.weight,
          detail: e.detail ?? undefined,
        })),
      });
      events = res.count;
    } catch (err) {
      console.error('ipTelemetry flush events failed:', err);
    }
  }

  return { windows, events };
}

// ─── Verdict cache (read by ipGuard + dynamicMax; refreshed on a timer) ──────

interface CachedVerdict {
  level: IpLevel;
  ceilingRatio: number;
  blockedUntil: number | null;
  manual: boolean;
}
let verdictCache = new Map<string, CachedVerdict>();
let verdictsLoadedAt = 0;
/** When the request path last *attempted* a refresh, whether or not it worked. */
let verdictRefreshAt = 0;
/**
 * Minimum gap between request-path refreshes. This is the hot path, so the cost of
 * a refresh has to be bounded independently of the request rate — see
 * {@link refreshVerdicts}.
 */
const REFRESH_RETRY_FLOOR_MS = 5_000;

/**
 * Reload the enforcement cache that `ipGuard` and `dynamicMax` read on every
 * request. Awaited by the scheduler jobs and the operator console, which want a
 * real read of what they just wrote — so this always queries.
 *
 * The *request path* may not call it freely, and used to: `cachedVerdict()` asked
 * "is the cache stale?" using `verdictsLoadedAt`, which only advances on SUCCESS.
 * A slow or unreachable database therefore left the cache permanently stale and
 * every single request fired a `findMany(take: 5000)` + `groupBy` — maximum load
 * on the pool precisely when it could least cope, from inside the layer whose job
 * is to survive a flood. Attempts now set the pace (see `cachedVerdict`), which
 * bounds the hot path to one query per floor per replica whatever the traffic.
 * Staleness costs at most that floor of accuracy; a stalled database costing the
 * request path its remaining capacity costs everything.
 */
export async function refreshVerdicts(now = Date.now()): Promise<void> {
  try {
    const rows = await prisma.ipVerdict.findMany({
      where: {
        OR: [
          { level: { not: 'LOW' } },
          { blockedUntil: { gt: new Date(now) } },
          { manual: true },
        ],
      },
      take: 5000,
    });
    const next = new Map<string, CachedVerdict>();
    for (const r of rows) {
      next.set(r.ip, {
        level: r.level as IpLevel,
        ceilingRatio: r.ceilingRatio,
        blockedUntil: r.blockedUntil ? r.blockedUntil.getTime() : null,
        manual: r.manual,
      });
    }
    verdictCache = next;
    verdictsLoadedAt = now;
    await publishSecurityGauges();
  } catch (err) {
    console.error('ipTelemetry verdict refresh failed:', err);
  }
}

/**
 * Hands the current enforcement picture to the metrics renderer. Called from
 * the two scheduler jobs that already touch this state, so exporting it costs no
 * extra timer and no scrape ever runs a query. Failures are swallowed: metrics
 * are never allowed to break the defense path.
 */
async function publishSecurityGauges(): Promise<void> {
  try {
    const levels: Record<string, number> = { LOW: 0, SUSPECT: 0, THROTTLE: 0, BLOCKED: 0 };
    for (const v of verdictCache.values()) levels[v.level] = (levels[v.level] || 0) + 1;
    const grouped = await prisma.anomalyAlert.groupBy({ by: ['status'], _count: { _all: true } });
    const anomalies: Record<string, number> = {};
    for (const g of grouped) anomalies[g.status] = g._count._all;
    updateSecurityGauges({
      levels,
      anomalies,
      blockedResponses: blockedResponsesTotal,
      escalations: escalationsTotal,
      trackedIps: buffers.size,
    });
  } catch (err) {
    console.error('ipTelemetry gauge publish failed:', err);
  }
}

function cachedVerdict(ip: string): CachedVerdict | undefined {
  const cfg = adaptiveConfig();
  // Lazy first load so a request before the first job still sees pinned blocks.
  // The floor is what keeps a failing refresh off the hot path: a stale cache is
  // still a usable cache, so retrying a few times a minute per replica is enough.
  const stale = verdictsLoadedAt === 0 || Date.now() - verdictsLoadedAt > cfg.refreshMs;
  if (stale && Date.now() - verdictRefreshAt >= REFRESH_RETRY_FLOOR_MS) {
    verdictRefreshAt = Date.now();
    void refreshVerdicts(verdictRefreshAt);
  }
  const v = verdictCache.get(ip);
  if (v && v.level === 'BLOCKED' && v.blockedUntil && v.blockedUntil <= Date.now() && !v.manual) {
    return undefined; // expired auto-block
  }
  return v;
}

// ─── Middleware + adaptive ceiling ───────────────────────────────────────────

/**
 * Blocks deny-listed / actively-blocked addresses before they reach a limiter or
 * a route, and records the request for telemetry. Mounted early in index.ts.
 */
export function ipGuard(req: Request, res: Response, next: NextFunction): void {
  const ip = clientIp(req);
  recordRequest(req);

  if (isAllowlisted(ip)) return next();

  const now = Date.now();
  if (isDenied(ip)) {
    recordBlocked(req);
    res.setHeader('Retry-After', bucketMs() / 1000);
    res.status(403).json({ success: false, message: 'Access denied from this address.' });
    return;
  }

  const v = cachedVerdict(ip);
  if (v && v.level === 'BLOCKED') {
    const until = v.blockedUntil ?? now + bucketMs();
    const retryAfter = Math.max(1, Math.ceil((until - now) / 1000));
    recordBlocked(req);
    res.setHeader('Retry-After', retryAfter);
    res.status(403).json({
      success: false,
      message: 'Access temporarily blocked from this address due to suspicious activity.',
      retryAfter,
    });
    return;
  }

  // Nothing is stamped onto the request or response here: `dynamicMax` re-reads
  // the same cached verdict, and echoing a verdict to the client would hand an
  // attacker the exact escalation state they are probing for.
  next();
}

/**
 * The adaptive ceiling handed to the rate limiters via configureRateLimitHooks.
 * Combines the IP's standing verdict multiplier with current load and 429
 * pressure (all in adaptiveRate.computeCeiling). Returns baseMax when the
 * feature is disabled or the address is allow-listed.
 */
export function dynamicMax(req: Request, baseMax: number): number {
  const cfg = adaptiveConfig();
  if (!cfg.enabled) return baseMax;
  const ip = clientIp(req);
  if (isAllowlisted(ip)) return baseMax;
  const v = cachedVerdict(ip);
  const level: IpLevel = v?.level ?? 'LOW';
  const traffic = recentTraffic(1);
  const decision = computeCeiling({
    baseMax,
    level,
    ceilingRatio: v?.ceilingRatio,
    allowlisted: false,
    load: {
      inFlight: inflightCount(),
      capacity: cfg.capacity,
      eventLoopDelayMs: eventLoopDelayMs(),
      eventLoopBudgetMs: cfg.eventLoopBudgetMs,
      windowRequests: traffic.requests,
      windowThrottled: traffic.throttled,
    },
  });
  if (decision.reasons.length) (req as any)._adaptiveReasons = decision.reasons;
  return decision.ceiling;
}

// ─── Detection + escalation (called by the ip.detect job) ────────────────────

async function loadBaseline(): Promise<BaselineStat[]> {
  try {
    const rows = await prisma.securityBaseline.findMany({ where: { scope: 'PLATFORM' }, orderBy: { windowEnd: 'desc' }, take: 12 });
    const byMetric = new Map<string, BaselineStat>();
    for (const r of rows) if (!byMetric.has(r.metric)) byMetric.set(r.metric, { metric: r.metric, mean: r.mean, stdDev: r.stdDev, samples: r.samples });
    return [...byMetric.values()];
  } catch {
    return [];
  }
}

async function knownCountriesFor(): Promise<string[]> {
  try {
    const since = new Date(Date.now() - 30 * 24 * 3_600_000);
    const rows = await prisma.securityEvent.findMany({
      where: { kind: 'LOGIN_OK', country: { not: null }, createdAt: { gte: since } },
      distinct: ['country'],
      select: { country: true },
      take: 100,
    });
    return rows.map((r) => r.country).filter((c): c is string => !!c);
  } catch {
    return [];
  }
}

export async function detectAndEscalate(now = Date.now()): Promise<{ ips: number; alerts: number; escalated: number }> {
  const cfg = anomalyConfig();
  const esc = escalationConfig();
  const widthMs = bucketMs();
  const from = new Date(now - widthMs * 2);

  const windowRows = await prisma.ipWindow.findMany({ where: { bucketStart: { gte: from } } });
  if (windowRows.length === 0) return { ips: 0, alerts: 0, escalated: 0 };

  // Fold multiple buckets per IP into one IpWindowRow for the detectors.
  const byIp = new Map<string, IpWindowRow & { _seen: number }>();
  for (const w of windowRows) {
    const cur = byIp.get(w.ip) || {
      ip: w.ip, requests: 0, rateLimited: 0, loginFailures: 0, loginSuccesses: 0,
      distinctAccounts: 0, distinctOrganizations: 0, payments: 0, scanProbes: 0,
      blockedHits: 0, peakRequestsPerMin: 0, bucketStart: w.bucketStart.getTime(),
      lastSeenAt: w.lastSeenAt.getTime(), countries: [] as string[], _seen: 0,
    };
    cur.requests += w.requests;
    cur.rateLimited += w.rateLimited;
    cur.loginFailures += w.loginFailures;
    cur.loginSuccesses += w.loginSuccesses;
    cur.distinctAccounts += w.distinctAccounts;
    cur.distinctOrganizations += w.distinctOrganizations;
    cur.payments += w.payments;
    cur.scanProbes += w.scanProbes;
    cur.blockedHits += w.blockedHits;
    cur.peakRequestsPerMin = Math.max(cur.peakRequestsPerMin, w.peakRequestsPerMin);
    cur.lastSeenAt = Math.max(cur.lastSeenAt ?? 0, w.lastSeenAt.getTime());
    cur._seen++;
    byIp.set(w.ip, cur);
  }

  // Attach countries seen for each IP in the detection window.
  const countryRows = await prisma.securityEvent.findMany({
    where: { ip: { in: [...byIp.keys()] }, country: { not: null }, createdAt: { gte: from } },
    select: { ip: true, country: true },
    take: 5000,
  });
  for (const c of countryRows) {
    const row = byIp.get(c.ip);
    if (row && c.country) (row.countries ||= []).push(c.country);
  }

  const baseline = await loadBaseline();
  const known = await knownCountriesFor();
  const ctx = {
    now,
    bucketMinutes: Math.round(widthMs / 60_000),
    baseline,
    knownCountries: known,
    staticCeiling: numEnv('RATE_LIMIT_MAX_PER_MIN', 100),
  };
  const rows = [...byIp.values()];
  const findings = detectIpAnomalies(rows, cfg, ctx);

  let escalated = 0;
  let alerts = 0;

  for (const f of findings) {
    const existing = await prisma.ipVerdict.findUnique({ where: { ip: f.ip } });
    const state: VerdictState = existing
      ? {
          score: existing.score,
          level: existing.level as IpLevel,
          hits: existing.hits,
          manual: existing.manual,
          autoBlocked: existing.autoBlocked,
          blockedUntil: existing.blockedUntil,
          reasons: (existing.reasons as unknown as Finding[]) || [],
          lastSeenAt: existing.lastSeenAt.getTime(),
        }
      : { score: 0, level: 'LOW', hits: 0, manual: false, autoBlocked: false, blockedUntil: null, reasons: [], lastSeenAt: now };

    const update = escalateVerdict(state, f.findings, esc, now);
    const levelChanged = update.level !== state.level;
    if (levelChanged) {
      escalated++;
      escalationsTotal++;
    }

    await prisma.ipVerdict.upsert({
      where: { ip: f.ip },
      create: {
        ip: f.ip,
        score: update.score,
        level: update.level,
        reasons: update.reasons as object,
        autoBlocked: update.autoBlocked,
        blockedUntil: update.blockedUntil,
        ceilingRatio: update.ceilingRatio,
        hits: update.hits,
        lastSeenAt: new Date(now),
      },
      update: {
        score: update.score,
        level: update.level,
        reasons: update.reasons as object,
        autoBlocked: update.autoBlocked,
        ceilingRatio: update.ceilingRatio,
        hits: update.hits,
        blockedUntil: update.blockedUntil,
        lastSeenAt: new Date(now),
      },
    });
    verdictCache.set(f.ip, { level: update.level, ceilingRatio: update.ceilingRatio, blockedUntil: update.blockedUntil ? update.blockedUntil.getTime() : null, manual: state.manual });

    // Persist an AnomalyAlert per rule, deduplicated against a still-OPEN alert.
    for (const finding of f.findings) {
      const open = await prisma.anomalyAlert.findFirst({
        where: { ip: f.ip, rule: finding.rule, status: 'OPEN', createdAt: { gte: from } },
        select: { id: true },
      });
      if (open) continue;
      await prisma.anomalyAlert.create({
        data: {
          organizationId: f.organizationId ?? null,
          rule: finding.rule,
          severity: headlineSeverity(f.findings),
          ip: f.ip,
          country: f.country ?? null,
          score: update.score,
          message: finding.detail || `${finding.rule} from ${f.ip}`,
          autoAction: update.level === 'BLOCKED' ? 'BLOCK' : update.level === 'THROTTLE' ? 'THROTTLE' : 'NONE',
          metadata: { weight: finding.weight, windowMinutes: ctx.bucketMinutes } as object,
        },
      });
      alerts++;
    }
  }

  // Distributed guessing across IPs (per-account), the case flat limits miss.
  const failEvents = await prisma.securityEvent.findMany({
    where: { kind: { in: ['LOGIN_FAIL', 'PIN_FAIL'] }, createdAt: { gte: from }, account: { not: null } },
    select: { account: true, ip: true, organizationId: true },
    take: 20000,
  });
  const spreadMap = new Map<string, SpreadRow>();
  for (const e of failEvents) {
    if (!e.account) continue;
    const cur = spreadMap.get(e.account) || { account: e.account, distinctIps: 0, failures: 0, organizationId: e.organizationId, _ips: new Set<string>() };
    (cur as any)._ips.add(e.ip);
    cur.failures++;
    spreadMap.set(e.account, cur);
  }
  const spread: SpreadRow[] = [...spreadMap.values()].map((s) => ({ ...s, distinctIps: (s as any)._ips.size }));
  const guesses = detectCredentialSpread(spread, cfg);
  for (const g of guesses) {
    const open = await prisma.anomalyAlert.findFirst({
      where: { account: g.account, rule: 'DISTRIBUTED_GUESS', status: 'OPEN', createdAt: { gte: from } },
      select: { id: true },
    });
    if (open) continue;
    await prisma.anomalyAlert.create({
      data: {
        organizationId: spreadMap.get(g.account)?.organizationId ?? null,
        rule: 'DISTRIBUTED_GUESS',
        severity: headlineSeverity(g.findings),
        account: g.account,
        score: g.findings.reduce((s, x) => s + x.weight, 0),
        message: `${g.failures} failed sign-ins for one account across ${g.distinctIps} addresses - distributed guessing.`,
        autoAction: 'NONE',
        metadata: { distinctIps: g.distinctIps, failures: g.failures } as object,
      },
    });
    alerts++;
  }

  await publishSecurityGauges();
  return { ips: findings.length, alerts, escalated };
}

// ─── Learned baseline (called by the ip.baseline job) ────────────────────────

export async function buildBaseline(now = Date.now(), lookbackDays = 7): Promise<{ metrics: number }> {
  const since = new Date(now - lookbackDays * 24 * 3_600_000);
  const rows = await prisma.ipWindow.findMany({
    where: { bucketStart: { gte: since } },
    select: { requests: true, loginFailures: true, rateLimited: true, bucketStart: true },
    take: 200000,
  });
  if (rows.length === 0) return { metrics: 0 };
  const minutes = Math.max(1, Math.round(bucketMs() / 60_000));
  const perMetric: Record<string, number[]> = {
    requests_per_min: [],
    login_failures_per_min: [],
    rate_limited_per_min: [],
  };
  for (const r of rows) {
    perMetric.requests_per_min.push(r.requests / minutes);
    perMetric.login_failures_per_min.push(r.loginFailures / minutes);
    perMetric.rate_limited_per_min.push(r.rateLimited / minutes);
  }
  const windowStart = since;
  const windowEnd = new Date(now);
  let metrics = 0;
  for (const [metric, values] of Object.entries(perMetric)) {
    const n = values.length || 1;
    const mean = values.reduce((s, v) => s + v, 0) / n;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
    const stdDev = Math.sqrt(variance);
    await prisma.securityBaseline.upsert({
      where: { scope_metric_windowStart: { scope: 'PLATFORM', metric, windowStart } },
      create: { scope: 'PLATFORM', metric, mean, stdDev, samples: n, windowStart, windowEnd },
      update: { mean, stdDev, samples: n, windowEnd },
    });
    metrics++;
  }
  return { metrics };
}

// ─── Manual verdict controls + listings + exports ────────────────────────────

export async function manualVerdict(ip: string, input: { level: IpLevel; note?: string; untilMs?: number; actorId?: string }): Promise<void> {
  const canonical = canonicalIp(ip);
  const now = Date.now();
  const blockedUntil = input.level === 'BLOCKED' ? new Date(now + (input.untilMs ?? escalationConfig().blockMs)) : null;
  await prisma.ipVerdict.upsert({
    where: { ip: canonical },
    create: {
      ip: canonical,
      level: input.level,
      manual: true,
      score: input.level === 'BLOCKED' ? 100 : 0,
      ceilingRatio: input.level === 'BLOCKED' ? 0 : 1,
      blockedUntil,
      note: input.note ?? null,
      updatedById: input.actorId ?? null,
      lastSeenAt: new Date(now),
    },
    update: {
      level: input.level,
      manual: true,
      score: input.level === 'BLOCKED' ? 100 : 0,
      ceilingRatio: input.level === 'BLOCKED' ? 0 : 1,
      blockedUntil,
      note: input.note ?? null,
      updatedById: input.actorId ?? null,
      lastSeenAt: new Date(now),
    },
  });
  verdictCache.set(canonical, { level: input.level, ceilingRatio: input.level === 'BLOCKED' ? 0 : 1, blockedUntil: blockedUntil ? blockedUntil.getTime() : null, manual: true });
}

export async function clearVerdict(ip: string, actorId?: string): Promise<void> {
  const canonical = canonicalIp(ip);
  await prisma.ipVerdict.updateMany({
    where: { ip: canonical },
    data: { level: 'LOW', score: 0, ceilingRatio: 1, blockedUntil: null, manual: false, autoBlocked: false, hits: 0, updatedById: actorId ?? null },
  });
  verdictCache.delete(canonical);
}

export async function listVerdicts(opts: { level?: string; limit?: number } = {}) {
  const where: any = {};
  if (opts.level) where.level = opts.level;
  else where.level = { not: 'LOW' };
  const rows = await prisma.ipVerdict.findMany({ where, orderBy: { lastSeenAt: 'desc' }, take: opts.limit ?? 100 });
  return rows.map((r) => ({
    ip: r.ip,
    level: r.level,
    score: r.score,
    hits: r.hits,
    manual: r.manual,
    autoBlocked: r.autoBlocked,
    ceilingRatio: r.ceilingRatio,
    reasons: r.reasons,
    note: r.note,
    blockedUntil: r.blockedUntil ? r.blockedUntil.getTime() : null,
    lastSeenAt: r.lastSeenAt.getTime(),
  }));
}

export async function listAnomalies(opts: { status?: string; limit?: number } = {}) {
  const where: any = {};
  if (opts.status) where.status = opts.status;
  const rows = await prisma.anomalyAlert.findMany({ where, orderBy: { createdAt: 'desc' }, take: opts.limit ?? 100 });
  return rows.map((r) => ({
    id: r.id, rule: r.rule, severity: r.severity, ip: r.ip, account: r.account, country: r.country,
    score: r.score, status: r.status, message: r.message, autoAction: r.autoAction,
    createdAt: r.createdAt.getTime(),
  }));
}

export async function resolveAnomaly(id: string, actorId?: string): Promise<void> {
  await prisma.anomalyAlert.update({ where: { id }, data: { status: 'RESOLVED', resolvedById: actorId ?? null, resolvedAt: new Date() } });
}

/** CIDR lines for the edge blocklist export (AWS WAF IP set / CloudFront). */
export async function blocklistCidrText(cap = 1000): Promise<{ text: string; count: number; truncated: boolean }> {
  const now = Date.now();
  const rows = await prisma.ipVerdict.findMany({
    where: { level: 'BLOCKED' },
    orderBy: { lastSeenAt: 'desc' },
    take: cap,
  });
  const ips = rows.filter((r) => !isPrivateOrLoopback(r.ip) && (r.manual || (r.blockedUntil && r.blockedUntil.getTime() > now)));
  const text = ips.map((r) => (r.ip.includes(':') ? `${r.ip}/128` : `${r.ip}/32`)).join('\n');
  return { text, count: ips.length, truncated: rows.length >= cap };
}

// ─── Dashboard roll-up ───────────────────────────────────────────────────────

export async function securityOverview(hours = 6) {
  const from = new Date(Date.now() - hours * 3_600_000);
  const [windows, blocked, suspect, openAlerts] = await Promise.all([
    prisma.ipWindow.findMany({ where: { bucketStart: { gte: from } }, take: 5000 }),
    prisma.ipVerdict.count({ where: { level: 'BLOCKED' } }),
    prisma.ipVerdict.count({ where: { level: { in: ['SUSPECT', 'THROTTLE'] } } }),
    prisma.anomalyAlert.count({ where: { status: 'OPEN' } }),
  ]);
  const rows: IpWindowRow[] = windows.map((w) => ({
    ip: w.ip, requests: w.requests, rateLimited: w.rateLimited, loginFailures: w.loginFailures,
    loginSuccesses: w.loginSuccesses, distinctAccounts: w.distinctAccounts, distinctOrganizations: w.distinctOrganizations,
    payments: w.payments, scanProbes: w.scanProbes, blockedHits: w.blockedHits, peakRequestsPerMin: w.peakRequestsPerMin,
    bucketStart: w.bucketStart.getTime(), lastSeenAt: w.lastSeenAt.getTime(),
  }));
  const findings = detectIpAnomalies(rows, anomalyConfig(), { now: Date.now(), bucketMinutes: Math.round(bucketMs() / 60_000), staticCeiling: numEnv('RATE_LIMIT_MAX_PER_MIN', 100) });
  const summary = summarizeTraffic(rows, findings);
  return {
    windowHours: hours,
    blocked,
    suspect,
    openAlerts,
    adaptiveEnabled: adaptiveConfig().enabled,
    autoBlockEnabled: escalationConfig().autoBlock,
    ...summary,
  };
}

// ─── Fraud velocity feed (activates fraud.ts DEVICE_VELOCITY) ────────────────

export async function fraudVelocitySignals(ip: string, windowMs: number): Promise<{ distinctAccounts: number; payments: number }> {
  const canonical = canonicalIp(ip);
  const from = new Date(Date.now() - windowMs);
  const rows = await prisma.ipWindow.findMany({ where: { ip: canonical, bucketStart: { gte: from } }, take: 50 });
  const distinctAccounts = rows.reduce((s, r) => s + r.distinctAccounts, 0);
  const payments = rows.reduce((s, r) => s + r.payments, 0);
  return { distinctAccounts, payments };
}

// ─── Housekeeping (called by the ip.purge job) ───────────────────────────────

export async function purgeOlderThan(days: number): Promise<{ events: number; windows: number; alerts: number }> {
  const cutoff = new Date(Date.now() - days * 24 * 3_600_000);
  const [events, windows, alerts] = await Promise.all([
    prisma.securityEvent.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.ipWindow.deleteMany({ where: { bucketStart: { lt: cutoff } } }),
    prisma.anomalyAlert.deleteMany({ where: { createdAt: { lt: cutoff }, status: { in: ['RESOLVED', 'DISMISSED'] } } }),
  ]);
  // Auto-blocks whose timer expired drop back to LOW so the cache stays small.
  await prisma.ipVerdict.updateMany({
    where: { level: 'BLOCKED', autoBlocked: true, manual: false, blockedUntil: { lt: new Date() } },
    data: { level: 'LOW', ceilingRatio: 1, blockedUntil: null, autoBlocked: false },
  });
  return { events: events.count, windows: windows.count, alerts: alerts.count };
}
