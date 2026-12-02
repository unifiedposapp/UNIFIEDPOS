import { describe, it, expect } from 'vitest';
import {
  ACQUIRER_CAPABILITIES,
  COOLDOWN_MINUTES,
  DEGRADED_APPROVAL_RATE,
  FAILURE_THRESHOLD,
  catalogFor,
  compareAcquirers,
  connectorCoverage,
  failoverReport,
  isCrossBorder,
  isRoutingFailure,
  recordOutcome,
  seedCatalogue,
  selectAcquirer,
  validateRoute,
  type CatalogEntry,
  type RouteLike,
  type RoutingContext,
} from '../src/services/acquirerRouting';

// ─── Multi-acquirer routing, failover and health ────────────────────────────
// The router is the only place that decides which connector a live charge reaches,
// so the two things pinned here are (1) that nothing is ever sent to an acquirer
// this build cannot actually talk to, and (2) that a route which trips comes back
// after its cooldown instead of failing over permanently. All timestamps are pinned
// to Friday 13 March 2026 noon UTC.

const NOW = new Date('2026-03-13T12:00:00Z');
const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60000).toISOString();

const route = (over: Partial<RouteLike> = {}): RouteLike => ({
  acquirerCode: 'STRIPE',
  priority: 1,
  enabled: true,
  healthStatus: 'HEALTHY',
  consecutiveFailures: 0,
  ...over,
});

const context = (over: Partial<RoutingContext> = {}): RoutingContext => ({
  amount: 1000,
  currency: 'USD',
  brand: 'VISA',
  cardType: 'CREDIT',
  entry: 'ECOMMERCE',
  country: 'US',
  cardCountry: 'US',
  now: NOW,
  ...over,
});

const plan = { model: 'INTERCHANGE_PLUS' as const, markupBps: 0 };

/** A two-entry catalogue keeps the capability/brand/country assertions readable. */
const miniCatalog = (over: Partial<CatalogEntry> = {}): CatalogEntry[] => [
  {
    code: 'ALPHA', name: 'Alpha Pay', connector: 'stripe', countries: ['US', 'GB'],
    cardBrands: ['VISA', 'MASTERCARD'], supports: ['ECOMMERCE', 'VAULT', 'LEVEL3'],
    markupBps: 10, settledInDays: 1, riskTiers: ['LOW', 'MEDIUM'], status: 'AVAILABLE',
    ...over,
  },
  {
    code: 'BETA', name: 'Beta Acquiring', connector: 'adyen', countries: ['US'],
    cardBrands: ['VISA', 'MASTERCARD', 'AMEX'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'VAULT', 'TOKENISATION'],
    markupBps: 25, settledInDays: 2, riskTiers: ['LOW', 'MEDIUM', 'HIGH'], status: 'AVAILABLE',
  },
];

describe('seed catalogue + connector coverage', () => {
  it('ships a coherent directory', () => {
    const catalogue = seedCatalogue();
    expect(catalogue.length).toBeGreaterThanOrEqual(5);
    expect(new Set(catalogue.map((e) => e.code)).size).toBe(catalogue.length);
    for (const entry of catalogue) {
      expect(entry.cardBrands.length).toBeGreaterThan(0);
      expect(entry.countries.length).toBeGreaterThan(0);
      expect(entry.settledInDays).toBeGreaterThanOrEqual(0);
      expect(entry.supports.every((s) => ACQUIRER_CAPABILITIES.includes(s))).toBe(true);
      expect(['stripe', 'adyen', 'none']).toContain(entry.connector);
    }
  });

  it('is honest about which entries have a live connector', () => {
    const coverage = connectorCoverage();
    expect(coverage.live.map((l) => l.code)).toEqual(['STRIPE', 'ADYEN']);
    expect(coverage.directory).toContain('WORLDPAY');
    expect(coverage.liveCount + coverage.directoryCount).toBe(seedCatalogue().length);
    expect(connectorCoverage([])).toMatchObject({ live: [], directory: [], liveCount: 0, directoryCount: 0 });
  });

  it('finds entries through the mess a human types', () => {
    expect(catalogFor('stripe')?.code).toBe('STRIPE');
    expect(catalogFor(' Authorize Net ')?.code).toBe('AUTHORIZE_NET');
    expect(catalogFor('authorize.net')?.code).toBe('AUTHORIZE_NET');
    expect(catalogFor(null)).toBeNull();
    expect(catalogFor('NOPE')).toBeNull();
    expect(catalogFor('STRIPE', [])).toBeNull();
  });
});

describe('isCrossBorder', () => {
  it('compares two-letter countries only', () => {
    expect(isCrossBorder('us', 'GB')).toBe(true);
    expect(isCrossBorder('US', 'US')).toBe(false);
    expect(isCrossBorder(' US ', 'US')).toBe(false);
    expect(isCrossBorder(null, 'US')).toBe(false);
    expect(isCrossBorder('USA', 'US')).toBe(false);
    expect(isCrossBorder('', '')).toBe(false);
  });
});

describe('selectAcquirer eligibility', () => {
  it('takes the highest-priority eligible route and names the fallback', () => {
    const decision = selectAcquirer({
      routes: [route({ acquirerCode: 'ADYEN', priority: 2 }), route({ acquirerCode: 'STRIPE', priority: 1 })],
      context: context(),
    });
    expect(decision).toMatchObject({ acquirerCode: 'STRIPE', connector: 'stripe', strategy: 'PRIORITY', fallback: 'ADYEN' });
    expect(decision.reason).toContain('Highest-priority healthy route (1)');
    expect(decision.attemptedOrder).toEqual(['STRIPE', 'ADYEN']);
    expect(decision.candidates.find((c) => c.selected)?.acquirerCode).toBe('STRIPE');
  });

  it('refuses traffic for a disabled, unknown or directory-only route', () => {
    const blocked = (routes: RouteLike[], code: string) =>
      selectAcquirer({ routes, context: context() }).candidates.find((c) => c.acquirerCode === code);

    expect(blocked([route({ enabled: false })], 'STRIPE')).toMatchObject({ eligible: false });
    expect(blocked([route({ enabled: false })], 'STRIPE')?.blockers).toContain('route is disabled');
    expect(blocked([route({ acquirerCode: 'GHOST' })], 'GHOST')?.blockers[0]).toContain('not in the acquirer catalogue');
    expect(blocked([route({ acquirerCode: 'WORLDPAY' })], 'WORLDPAY')?.blockers[0]).toContain('no live connector');
  });

  it('respects the acquirer footprint: country, brand and risk tier', () => {
    const routes = [route({ acquirerCode: 'ALPHA' })];
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ country: 'JP' }) }).candidates[0].blockers[0])
      .toContain('does not acquire in JP');
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ brand: 'AMEX' }) }).candidates[0].blockers[0])
      .toContain('does not accept AMEX');
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ riskTier: 'HIGH' }) }).candidates[0].blockers[0])
      .toContain('will not underwrite a HIGH risk tier');
  });

  it('treats an unrecognised brand as unknown rather than unsupported', () => {
    // An unknown BIN brand must not lock the merchant out of every route; the charge
    // still needs somewhere to go.
    const decision = selectAcquirer({ routes: [route({ acquirerCode: 'ALPHA' })], catalogue: miniCatalog(), context: context({ brand: 'CARTEBANCAIRE' }) });
    expect(decision.candidates[0].eligible).toBe(true);
  });

  it('requires the capabilities the transaction depends on', () => {
    const routes = [route({ acquirerCode: 'ALPHA' })];
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ entry: 'CHIP' }) }).candidates[0].blockers)
      .toContain('Alpha Pay lacks CARD_PRESENT support');
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ cardOnFile: true, capabilities: ['INSTALLMENTS'] }) }).candidates[0].blockers)
      .toEqual(expect.arrayContaining(['Alpha Pay lacks INSTALLMENTS support']));
    expect(selectAcquirer({ routes, catalogue: miniCatalog(), context: context({ requiresLevel3: true }) }).candidates[0].eligible).toBe(true);
  });

  it('applies the tenant route allow-lists', () => {
    const catalogue = miniCatalog();
    expect(selectAcquirer({ routes: [route({ acquirerCode: 'ALPHA', brandAllow: ['AMEX'] })], catalogue, context: context() }).candidates[0].blockers)
      .toContain("brand is outside this route's allow-list");
    expect(selectAcquirer({ routes: [route({ acquirerCode: 'ALPHA', mccAllow: ['5411'] })], catalogue, context: context({ mcc: '5999' }) }).candidates[0].blockers)
      .toContain("MCC is outside this route's allow-list");
    expect(selectAcquirer({ routes: [route({ acquirerCode: 'ALPHA', countryAllow: ['gb'] })], catalogue, context: context({ country: 'US' }) }).candidates[0].blockers)
      .toContain("country is outside this route's allow-list");
  });

  it('stops sending volume once the monthly cap is reached', () => {
    const decision = selectAcquirer({
      routes: [route({ acquirerCode: 'STRIPE', monthlyVolumeCap: 50000 }), route({ acquirerCode: 'ADYEN' })],
      context: context({ monthlyVolumeToDate: 50000 }),
    });
    expect(decision.candidates[0].blockers[0]).toContain('monthly volume cap');
    expect(decision.acquirerCode).toBe('ADYEN');
    expect(selectAcquirer({ routes: [route({ monthlyVolumeCap: 50000 })], context: context({ monthlyVolumeToDate: 100 }) }).acquirerCode).toBe('STRIPE');
  });

  it('reports no route rather than a wrong one', () => {
    const decision = selectAcquirer({ routes: [], context: context() });
    expect(decision).toMatchObject({ acquirerCode: null, connector: null, strategy: 'NONE', fallback: null, attemptedOrder: [], candidates: [] });
    expect(decision.reason).toContain('No enabled acquirer route');
    const allBlocked = selectAcquirer({ routes: [route({ enabled: false })], context: context() });
    expect(allBlocked.strategy).toBe('NONE');
    expect(allBlocked.candidates[0].eligible).toBe(false);
  });
});

describe('health, cooldown and self-healing', () => {
  it('keeps a DOWN route out of rotation during its cooldown', () => {
    const decision = selectAcquirer({
      routes: [route({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, lastProbedAt: minutesBefore(5) }), route({ acquirerCode: 'ADYEN', priority: 2 })],
      context: context(),
    });
    expect(decision.candidates[0].blockers[0]).toBe(`marked DOWN, next probe after ${COOLDOWN_MINUTES}-minute cooldown`);
    expect(decision.acquirerCode).toBe('ADYEN');
    expect(decision.fallback).toBeNull();
  });

  it('lets a tripped route back in as a probe once the cooldown has run', () => {
    // This is the failover deadlock: if the failure count stayed a blocker, the route
    // could never serve a charge, so it could never record the success that clears it.
    const decision = selectAcquirer({
      routes: [route({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, lastProbedAt: minutesBefore(COOLDOWN_MINUTES + 1) }), route({ acquirerCode: 'ADYEN', priority: 2 })],
      context: context(),
    });
    expect(decision.candidates[0]).toMatchObject({ eligible: true, healthStatus: 'DOWN' });
    expect(decision.candidates[0].reason).toContain('probe this route');
    expect(decision.acquirerCode).toBe('STRIPE');
    expect(decision.attemptedOrder).toEqual(['STRIPE', 'ADYEN']);
  });

  it('honours a tenant-configured cooldown, in the message as well as the maths', () => {
    const routes = [route({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, lastProbedAt: minutesBefore(20) })];
    expect(selectAcquirer({ routes, context: context(), cooldownMinutes: 60 }).candidates[0].blockers[0])
      .toBe('marked DOWN, next probe after 60-minute cooldown');
    expect(selectAcquirer({ routes, context: context(), cooldownMinutes: 15 }).acquirerCode).toBe('STRIPE');
  });

  it('leaves a DEGRADED route in rotation', () => {
    const decision = selectAcquirer({ routes: [route({ healthStatus: 'DEGRADED', consecutiveFailures: 1 })], context: context() });
    expect(decision.candidates[0]).toMatchObject({ eligible: true, healthStatus: 'DEGRADED' });
    expect(decision.acquirerCode).toBe('STRIPE');
  });

  it('cools down a route that hit the threshold even before it is flagged DOWN', () => {
    const tripped = (minutes: number) => selectAcquirer({
      routes: [route({ healthStatus: 'DEGRADED', consecutiveFailures: FAILURE_THRESHOLD, lastProbedAt: minutesBefore(minutes) })],
      context: context(),
    }).candidates[0];
    expect(tripped(2).blockers[0]).toBe('3 consecutive failures — route is cooling down');
    expect(tripped(COOLDOWN_MINUTES + 1)).toMatchObject({ eligible: true });
    expect(tripped(COOLDOWN_MINUTES + 1).reason).toContain('probe this route');
  });

  it('uses the failover stamp when no probe was recorded', () => {
    const decision = selectAcquirer({
      routes: [route({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, failedOverAt: minutesBefore(2) })],
      context: context(),
    });
    expect(decision.candidates[0].eligible).toBe(false);
    expect(decision.candidates[0].blockers[0]).toContain('marked DOWN');
  });
});

describe('routing strategies', () => {
  it('cost-routes when it can price every candidate', () => {
    const decision = selectAcquirer({
      routes: [route({ acquirerCode: 'ADYEN', priority: 1 }), route({ acquirerCode: 'STRIPE', priority: 2 })],
      context: context({ plan }),
      strategy: 'COST',
    });
    const stripe = decision.candidates.find((c) => c.acquirerCode === 'STRIPE')!;
    const adyen = decision.candidates.find((c) => c.acquirerCode === 'ADYEN')!;
    expect(stripe.estimatedBps).not.toBeNull();
    expect(stripe.estimatedCost!).toBeGreaterThan(0);
    expect(stripe.estimatedBps!).toBeLessThan(adyen.estimatedBps!);
    expect(decision.acquirerCode).toBe('STRIPE');
    expect(decision.reason).toContain('Cheapest eligible route at');
    expect(decision.attemptedOrder[0]).toBe('STRIPE');
    expect(decision.strategy).toBe('COST');
  });

  it('says so when a cost strategy has nothing to compare', () => {
    // Without a plan every estimate is null. Silently answering "cheapest route"
    // would be a fabricated justification for the chosen acquirer.
    const decision = selectAcquirer({
      routes: [route({ acquirerCode: 'ADYEN', priority: 2 }), route({ priority: 1 })],
      context: context(),
      strategy: 'COST',
    });
    expect(decision.acquirerCode).toBe('STRIPE');
    expect(decision.strategy).toBe('PRIORITY');
    expect(decision.reason).toContain('could not be cost-compared');
  });

  it('breaks a priority tie on estimated cost', () => {
    const decision = selectAcquirer({
      routes: [route({ acquirerCode: 'ADYEN', priority: 1 }), route({ acquirerCode: 'STRIPE', priority: 1 })],
      context: context({ plan }),
    });
    expect(decision.acquirerCode).toBe('STRIPE');
  });

  it('splits volume deterministically and ignores zero-weight routes', () => {
    const routes = [route({ acquirerCode: 'STRIPE', weight: 0 }), route({ acquirerCode: 'ADYEN', priority: 2, weight: 100 })];
    const pick = () => selectAcquirer({ routes, context: context(), strategy: 'WEIGHTED' }).acquirerCode;
    expect(pick()).toBe('ADYEN');
    expect(pick()).toBe(pick());
    const both = [route({ acquirerCode: 'STRIPE', weight: 50 }), route({ acquirerCode: 'ADYEN', priority: 2, weight: 50 })];
    const first = selectAcquirer({ routes: both, context: context(), strategy: 'WEIGHTED' });
    expect(selectAcquirer({ routes: both, context: context(), strategy: 'WEIGHTED' }).acquirerCode).toBe(first.acquirerCode);
    expect(first.reason).toContain('volume split across 2 healthy route(s)');
    // Nothing left to balance → the first eligible route still takes the charge.
    expect(selectAcquirer({ routes: [route({ weight: 0 })], context: context(), strategy: 'WEIGHTED' }).acquirerCode).toBe('STRIPE');
  });
});

describe('outcome folding', () => {
  it('separates infrastructure failures from customer declines', () => {
    for (const error of ['Timeout of 10000ms', 'connect ECONNREFUSED 10.0.0.1:443', 'read ECONNRESET', 'ETIMEDOUT', '502 Bad Gateway', '503 Service Unavailable', 'provider_unavailable', '429 rate limited', 'socket hang up']) {
      expect(isRoutingFailure(error)).toBe(true);
    }
    for (const decline of ['card_declined', 'insufficient_funds', 'do_not_honor', 'incorrect_cvc', 'expired_card', 'authentication_required', 'invalid_request', '']) {
      expect(isRoutingFailure(decline)).toBe(false);
    }
  });

  it('walks HEALTHY → DEGRADED → DOWN on hard failures only', () => {
    const step = (failures: number) => recordOutcome({
      route: route({ healthStatus: failures ? 'DEGRADED' : 'HEALTHY', consecutiveFailures: failures }),
      success: false,
      error: 'connect ETIMEDOUT',
      now: NOW,
    });
    expect(step(0)).toMatchObject({ healthStatus: 'DEGRADED', consecutiveFailures: 1, shouldProbe: false, acquirerCode: 'STRIPE' });
    expect(step(1).message).toContain('2/3');
    const down = step(FAILURE_THRESHOLD - 1);
    expect(down).toMatchObject({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, shouldProbe: true });
    expect(down.failedOverAt?.toISOString()).toBe(NOW.toISOString());
    expect(down.message).toContain('route marked DOWN');
  });

  it('leaves a customer decline untouched, including an already-tripped route', () => {
    const view = recordOutcome({ route: route({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD }), success: false, customerDecline: true, error: 'card_declined', now: NOW });
    expect(view).toMatchObject({ healthStatus: 'DOWN', consecutiveFailures: FAILURE_THRESHOLD, shouldProbe: true });
    expect(view.message).toBe('Customer-side decline; route health unchanged.');
  });

  it('clears the counter on success and reports recovery', () => {
    const recovered = recordOutcome({ route: route({ healthStatus: 'DEGRADED', consecutiveFailures: 2, lastError: 'timeout' }), success: true, now: NOW });
    expect(recovered).toMatchObject({ healthStatus: 'HEALTHY', consecutiveFailures: 0, lastError: null, shouldProbe: false });
    expect(recovered.message).toBe('Route recovered after a successful attempt.');
    expect(recordOutcome({ route: route(), success: true, now: NOW }).message).toBe('Route healthy.');
  });

  it('degrades a route whose approval rate collapses', () => {
    const view = recordOutcome({ route: route(), success: true, approvalRate: 0.6, now: NOW });
    expect(view.healthStatus).toBe('DEGRADED');
    expect(view.message).toContain('60% is under 75%');
    expect(recordOutcome({ route: route(), success: true, approvalRate: DEGRADED_APPROVAL_RATE, now: NOW }).healthStatus).toBe('HEALTHY');
    expect(recordOutcome({ route: route(), success: true, approvalRate: 0.4, degradedApprovalRate: 0.3, now: NOW }).healthStatus).toBe('HEALTHY');
  });

  it('does not read a missing measurement as a 0% approval rate', () => {
    for (const value of [null, undefined, '']) {
      expect(recordOutcome({ route: route(), success: true, approvalRate: value as any, now: NOW })).toMatchObject({ healthStatus: 'HEALTHY' });
    }
  });

  it('keeps a non-infrastructure failure out of the health score but records it', () => {
    const view = recordOutcome({ route: route({ consecutiveFailures: 2, healthStatus: 'DEGRADED' }), success: false, error: 'invalid_request', now: NOW });
    expect(view).toMatchObject({ healthStatus: 'HEALTHY', consecutiveFailures: 0 });
    expect(view.message).toContain('not an infrastructure error');
    expect(view.lastError).toBe('invalid_request');
  });

  it('caps the stored error text', () => {
    const view = recordOutcome({ route: route(), success: false, error: `timeout ${'x'.repeat(600)}`, now: NOW });
    expect(view.lastError).toHaveLength(400);
    expect(view.lastError).toMatch(/^timeout xxx/);
    expect(recordOutcome({ route: route(), success: false, now: NOW }).lastError).toBe('unknown error');
  });
});

describe('compareAcquirers', () => {
  const ctx = { amount: 1000, brand: 'VISA', country: 'US', cardCountry: 'US', entry: 'ECOMMERCE', cardType: 'CREDIT' } as any;

  it('ranks the real directory by cost on the same sale', () => {
    const rows = compareAcquirers({ codes: ['ADYEN', 'STRIPE', 'WORLDPAY', 'GHOST'], plan, context: ctx });
    expect(rows.map((r) => r.code)).toEqual(['STRIPE', 'WORLDPAY', 'ADYEN']);
    expect(rows[0].delta).toBe(0);
    expect(rows[1].delta!).toBeGreaterThan(0);
    expect(rows[2].delta!).toBeGreaterThan(rows[1].delta!);
    expect(rows[0].connector).toBe('stripe');
    expect(rows.map((r) => r.settledInDays)).toEqual([2, 2, 3]);
    expect(compareAcquirers({ codes: ['GHOST'], plan, context: ctx })).toEqual([]);
  });

  it('lets a per-acquirer markup override flip the ranking', () => {
    const rows = compareAcquirers({ codes: ['STRIPE', 'ADYEN'], plan, context: { ...ctx, markups: { STRIPE: 500, ADYEN: 0 } } });
    expect(rows.map((r) => r.code)).toEqual(['ADYEN', 'STRIPE']);
    expect(rows[1].delta).toBeGreaterThan(0);
  });
});

describe('failoverReport', () => {
  const routes: RouteLike[] = [
    route({ acquirerCode: 'STRIPE', healthStatus: 'DOWN', lastError: 'timeout', failedOverAt: minutesBefore(60) }),
    route({ acquirerCode: 'ADYEN', priority: 2, healthStatus: 'DEGRADED', consecutiveFailures: 2 }),
    route({ acquirerCode: 'WORLDPAY', priority: 3 }),
    route({ acquirerCode: 'ELAVON', priority: 4, enabled: false, failedOverAt: minutesBefore(30 * 60) }),
  ];

  it('summarises who tripped and who is at risk', () => {
    const report = failoverReport(routes, { now: NOW });
    expect(report).toMatchObject({ total: 4, healthy: 2, singlePointOfFailure: false, atRisk: 1 });
    expect(report.down).toEqual([{ code: 'STRIPE', lastError: 'timeout', since: minutesBefore(60) }]);
    expect(report.degraded).toEqual([{ code: 'ADYEN', failures: 2, lastError: null }]);
    expect(report.recentlyFailedOver).toEqual(['STRIPE']);
    expect(failoverReport(routes, { now: NOW, windowHours: 0.5 }).recentlyFailedOver).toEqual([]);
  });

  it('flags an account with nowhere to fail over to', () => {
    expect(failoverReport([route()], { now: NOW }).singlePointOfFailure).toBe(true);
    expect(failoverReport([route(), route({ acquirerCode: 'ADYEN', enabled: false })], { now: NOW }).singlePointOfFailure).toBe(true);
    expect(failoverReport([], { now: NOW })).toMatchObject({ total: 0, healthy: 0, down: [], degraded: [], atRisk: 0, singlePointOfFailure: true });
  });
});

describe('validateRoute', () => {
  it('accepts a live acquirer and warns about a directory-only one', () => {
    expect(validateRoute({ acquirerCode: 'STRIPE', priority: 1 })).toEqual({ valid: true, errors: [], warnings: [] });
    const intent = validateRoute({ acquirerCode: 'WORLDPAY' });
    expect(intent.valid).toBe(true);
    expect(intent.warnings[0]).toContain('no live connector');
  });

  it('rejects junk before it can reach the router', () => {
    expect(validateRoute({}, { existing: [] }).errors).toContain('acquirerCode is required.');
    expect(validateRoute({ acquirerCode: 'GHOST' }).errors[0]).toContain('is not in the catalogue');
    expect(validateRoute({ acquirerCode: 'STRIPE' }, { existing: ['stripe'] }).errors).toContain('This acquirer already has a route for the tenant.');
    expect(validateRoute({ acquirerCode: 'STRIPE', priority: 0 }).errors).toContain('priority must be between 1 and 100.');
    expect(validateRoute({ acquirerCode: 'STRIPE', priority: 101 }).errors).toHaveLength(1);
    expect(validateRoute({ acquirerCode: 'STRIPE', weight: 2000 }).errors).toContain('weight must be between 0 and 1000.');
    expect(validateRoute({ acquirerCode: 'STRIPE', monthlyVolumeCap: -1 }).errors).toContain('monthlyVolumeCap cannot be negative.');
    expect(validateRoute({ acquirerCode: 'STRIPE', markupBpsOverride: -5 }).errors).toContain('markupBpsOverride cannot be negative.');
    expect(validateRoute({ acquirerCode: 'STRIPE', weight: 0, monthlyVolumeCap: 0 }).valid).toBe(true);
    expect(validateRoute({ acquirerCode: 'ALPHA' }, { catalogue: miniCatalog() }).valid).toBe(true);
    expect(validateRoute({ acquirerCode: 'STRIPE' }, { catalogue: seedCatalogue() }).valid).toBe(true);
  });
});
