// ─── MULTI-ACQUIRER ROUTING + FAILOVER ──────────────────────────────────────
// Payment Depot's whole pitch is "connect the processor you already have"; Helcim's
// is a rate that never silently rises; Stax and Merchant One will move a merchant
// between acquirers when pricing or underwriting changes. None of that is possible
// with one hard-coded provider, which is what the platform had: `paymentProvider.ts`
// speaks Stripe or the simulator and nothing else.
//
// This module is the decision layer. It never calls a network — it says which
// connector should be used, why, and what the fallback is. Health state comes from
// real outcomes recorded by the charge path, so failover is evidence-driven rather
// than a hunch.
import { round2 } from './moneyMath.js';
import { costBreakdown, normalizeBrand, type CardBrand, type CardType, type EntryClass, type PlanInput } from './processingPricing.js';

export type ConnectorKind = 'stripe' | 'adyen' | 'none';
export const CONNECTOR_KINDS: ConnectorKind[] = ['stripe', 'adyen', 'none'];

export type AcquirerCapability = 'ECOMMERCE' | 'CARD_PRESENT' | 'LEVEL3' | 'ACH' | 'DCC' | 'VAULT' | 'INSTALLMENTS' | 'TOKENISATION' | '3DS2' | 'BNPL' | 'WALLETS';
export const ACQUIRER_CAPABILITIES: AcquirerCapability[] = ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'ACH', 'DCC', 'VAULT', 'INSTALLMENTS', 'TOKENISATION', '3DS2', 'BNPL', 'WALLETS'];

export type HealthStatus = 'HEALTHY' | 'DEGRADED' | 'DOWN';
export const HEALTH_STATUSES: HealthStatus[] = ['HEALTHY', 'DEGRADED', 'DOWN'];

/** Consecutive hard failures before a route is taken out of rotation. */
export const FAILURE_THRESHOLD = 3;
/** How long a DOWN route stays out before a probe is allowed, in minutes. */
export const COOLDOWN_MINUTES = 10;
/** Approval rate below which a route is DEGRADED even without hard errors. */
export const DEGRADED_APPROVAL_RATE = 0.75;

export interface CatalogEntry {
  code: string;
  name: string;
  connector: ConnectorKind;
  countries: string[];
  cardBrands: CardBrand[];
  supports: AcquirerCapability[];
  markupBps: number;
  settledInDays: number;
  riskTiers: string[];
  monthlyMinimum?: number | null;
  status?: string;
}

/**
 * The directory the platform ships with. Only `stripe` and `adyen` have a code path
 * in paymentProvider.ts — the rest are honest catalogue entries so a merchant can
 * see what routing *could* cover once a connector exists, and the router refuses
 * to send live traffic to `connector: "none"`.
 */
export function seedCatalogue(): CatalogEntry[] {
  return [
    {
      code: 'STRIPE', name: 'Stripe', connector: 'stripe', countries: ['US', 'GB', 'IE', 'CA', 'AU', 'NZ', 'JP', 'SG', 'HK', 'AE', 'DE', 'FR', 'ES', 'IT', 'NL', 'PL', 'PT', 'AT', 'BE', 'CH', 'SE', 'DK', 'FI', 'NO'],
      cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'ACH', 'VAULT', 'INSTALLMENTS', 'TOKENISATION', '3DS2', 'BNPL', 'WALLETS'],
      markupBps: 0, settledInDays: 2, riskTiers: ['LOW', 'MEDIUM', 'HIGH'], status: 'AVAILABLE',
    },
    {
      code: 'ADYEN', name: 'Adyen', connector: 'adyen', countries: ['US', 'GB', 'NL', 'DE', 'FR', 'ES', 'IT', 'AU', 'SG', 'HK', 'JP', 'AE', 'BR', 'IN'],
      cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY', 'OTHER'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'ACH', 'DCC', 'VAULT', 'TOKENISATION', '3DS2', 'BNPL', 'WALLETS'],
      markupBps: 40, settledInDays: 3, riskTiers: ['LOW', 'MEDIUM'], status: 'AVAILABLE',
    },
    {
      code: 'WORLDPAY', name: 'Worldpay', connector: 'none', countries: ['US', 'GB', 'CA', 'AU', 'DE'], cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'DCC', 'INSTALLMENTS'],
      markupBps: 30, settledInDays: 2, riskTiers: ['LOW', 'MEDIUM', 'HIGH'], status: 'DIRECTORY_ONLY',
    },
    {
      code: 'ELAVON', name: 'Elavon', connector: 'none', countries: ['US', 'CA', 'GB', 'DE'], cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'ACH'],
      markupBps: 25, settledInDays: 2, riskTiers: ['LOW', 'MEDIUM', 'HIGH'], status: 'DIRECTORY_ONLY',
    },
    {
      code: 'CHECKOUT', name: 'Checkout.com', connector: 'none', countries: ['GB', 'FR', 'DE', 'AE', 'SG', 'HK', 'US'], cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY'], supports: ['ECOMMERCE', 'LEVEL3', 'DCC', 'TOKENISATION', '3DS2', 'BNPL', 'WALLETS'],
      markupBps: 35, settledInDays: 3, riskTiers: ['LOW', 'MEDIUM'], status: 'DIRECTORY_ONLY',
    },
    {
      code: 'NUVEI', name: 'Nuvei', connector: 'none', countries: ['US', 'CA', 'GB', 'DE', 'AU', 'SG'], cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB'], supports: ['ECOMMERCE', 'CARD_PRESENT', 'LEVEL3', 'ACH', 'INSTALLMENTS', 'BNPL'],
      markupBps: 30, settledInDays: 2, riskTiers: ['LOW', 'MEDIUM', 'HIGH'], status: 'DIRECTORY_ONLY',
    },
    {
      code: 'AUTHORIZE_NET', name: 'Authorize.net', connector: 'none', countries: ['US', 'CA', 'GB', 'AU', 'NZ'], cardBrands: ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB'], supports: ['ECOMMERCE', 'TOKENISATION', 'VAULT'],
      markupBps: 45, settledInDays: 2, riskTiers: ['LOW'], status: 'DIRECTORY_ONLY',
    },
  ];
}

export interface RouteLike {
  id?: string;
  acquirerCode: string;
  priority?: number | string | null;
  enabled?: boolean | null;
  weight?: number | null;
  mccAllow?: string[] | null;
  brandAllow?: string[] | null;
  countryAllow?: string[] | null;
  monthlyVolumeCap?: number | string | null;
  markupBpsOverride?: number | string | null;
  healthStatus?: string | null;
  consecutiveFailures?: number | null;
  lastError?: string | null;
  lastProbedAt?: Date | string | null;
  failedOverAt?: Date | string | null;
}

export interface RoutingContext {
  amount: number;
  currency?: string | null;
  brand?: unknown;
  cardType?: CardType | string | null;
  entry?: EntryClass | string | null;
  country?: string | null;
  /** Issuer country from the BIN; differs from `country` on a cross-border charge. */
  cardCountry?: string | null;
  mcc?: string | null;
  riskTier?: string | null;
  capabilities?: AcquirerCapability[] | null;
  requiresLevel3?: boolean | null;
  cardOnFile?: boolean | null;
  monthlyVolumeToDate?: number | null;
  plan?: PlanInput | null;
  now?: Date;
}

export interface RouteCandidate {
  acquirerCode: string;
  connector: ConnectorKind;
  selected: boolean;
  eligible: boolean;
  reason: string;
  priority: number;
  estimatedCost: number | null;
  estimatedBps: number | null;
  settledInDays: number;
  healthStatus: HealthStatus;
  blockers: string[];
}

export interface RoutingDecision {
  acquirerCode: string | null;
  connector: ConnectorKind | null;
  reason: string;
  candidates: RouteCandidate[];
  fallback: string | null;
  attemptedOrder: string[];
  strategy: 'PRIORITY' | 'COST' | 'WEIGHTED' | 'NONE';
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCode(value: unknown): string {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** Merge a tenant route with its catalogue entry; unknown acquirers are ineligible. */
export function catalogFor(code: unknown, catalogue: CatalogEntry[] = seedCatalogue()): CatalogEntry | null {
  const key = normalizeCode(code);
  return (catalogue || []).find((entry) => normalizeCode(entry.code) === key) || null;
}

/**
 * A charge is cross-border when the issuing bank's country differs from the
 * country it is acquired in; the networks price it above the domestic rate.
 */
export function isCrossBorder(cardCountry: unknown, acquiredIn: unknown): boolean {
  const issuer = String(cardCountry || '').toUpperCase().trim();
  const local = String(acquiredIn || '').toUpperCase().trim();
  return issuer.length === 2 && local.length === 2 && issuer !== local;
}

function estimateCost(entry: CatalogEntry, route: RouteLike, ctx: RoutingContext): { cost: number; bps: number } | null {
  if (!ctx.plan) return null;
  const markup = num(route.markupBpsOverride, entry.markupBps);
  const plan: PlanInput = { ...ctx.plan, markupBps: markup } as PlanInput;
  const breakdown = costBreakdown(plan, {
    amount: num(ctx.amount),
    brand: ctx.brand as CardBrand,
    cardType: (ctx.cardType || 'CREDIT') as CardType,
    entry: (ctx.entry || 'ECOMMERCE') as EntryClass,
    regulated: Boolean((ctx as any).regulated),
    level: ctx.requiresLevel3 ? 3 : num((ctx as any).level, 1),
    // Interchange rises when the issuer sits outside the acquiring country.
    crossBorder: isCrossBorder(ctx.cardCountry, ctx.country),
    monthlyVolume: num(ctx.monthlyVolumeToDate),
  });
  return { cost: round2(Number(breakdown.totalCost) || 0), bps: round2(Number(breakdown.effectiveBps) || 0) };
}

function cooldownElapsed(route: RouteLike, now: Date, cooldownMinutes = COOLDOWN_MINUTES): boolean {
  // `failedOverAt` is the fallback: a route can be tripped by an operator, or by an
  // older build that never wrote a probe timestamp, and reading a missing timestamp
  // as "cooldown finished" would put it straight back into rotation.
  const at = route.lastProbedAt ?? route.failedOverAt;
  const probed = at ? new Date(at as any).getTime() : 0;
  return !probed || now.getTime() - probed >= cooldownMinutes * 60000;
}

/** Deterministic weighted pick so a retry of the same request routes the same way. */
function weightedPick(candidates: { code: string; weight: number; seed?: string }[]): string | null {
  const pool = candidates.filter((c) => c.weight > 0);
  const total = pool.reduce((sum, c) => sum + c.weight, 0);
  if (!total) return null;
  let seedValue = 0;
  for (const candidate of pool) seedValue += (candidate.seed || '').length;
  // Hash on the codes so the split is stable for identical inputs, not random.
  let hash = 0;
  for (const candidate of pool) {
    for (let i = 0; i < candidate.code.length; i++) hash = (hash * 31 + candidate.code.charCodeAt(i)) % 100003;
  }
  let point = (hash % total) + (seedValue % 7);
  for (const candidate of pool) {
    if (point < candidate.weight) return candidate.code;
    point -= candidate.weight;
  }
  return pool[pool.length - 1]?.code ?? null;
}

/**
 * Choose the acquirer for one transaction.
 *
 * Order of precedence: eligibility (connector exists, capabilities, brand,
 * country, MCC, risk tier, volume cap) → health (DOWN routes are skipped until
 * their cooldown expires) → strategy. `PRIORITY` is the default because that is
 * how a merchant's negotiated deal actually works; `COST` needs the plan and
 * amount to be able to compare, and `WEIGHTED` is for a deliberate split test.
 */
export function selectAcquirer(input: {
  routes: RouteLike[];
  catalogue?: CatalogEntry[];
  context: RoutingContext;
  strategy?: 'PRIORITY' | 'COST' | 'WEIGHTED';
  failureThreshold?: number;
  cooldownMinutes?: number;
}): RoutingDecision {
  const catalogue = input.catalogue || seedCatalogue();
  const ctx = input.context || ({} as RoutingContext);
  const now = ctx.now || new Date();
  const strategy = input.strategy || 'PRIORITY';
  const threshold = num(input.failureThreshold, FAILURE_THRESHOLD);
  const wanted = new Set((ctx.capabilities || []).map((c) => String(c).toUpperCase() as AcquirerCapability));
  if (ctx.requiresLevel3) wanted.add('LEVEL3');
  if (ctx.cardOnFile) wanted.add('VAULT');
  if (ctx.entry && ['CHIP', 'CONTACTLESS', 'SWIPE'].includes(String(ctx.entry).toUpperCase())) wanted.add('CARD_PRESENT');
  const brand = normalizeBrand(ctx.brand);
  const cooldown = num(input.cooldownMinutes, COOLDOWN_MINUTES);

  const candidates: RouteCandidate[] = [];
  for (const route of input.routes || []) {
    const entry = catalogFor(route.acquirerCode, catalogue);
    const code = normalizeCode(route.acquirerCode);
    const blockers: string[] = [];
    const isDown = String(route.healthStatus || 'HEALTHY').toUpperCase() === 'DOWN';
    const tripped = isDown || num(route.consecutiveFailures) >= threshold;
    const cooling = tripped && !cooldownElapsed(route, now, cooldown);
    if (!entry) blockers.push(`"${route.acquirerCode}" is not in the acquirer catalogue`);
    if (route.enabled === false) blockers.push('route is disabled');
    // A tripped route stays out only for the length of its cooldown. Once that window
    // expires it has to be selectable again: the success that would clear
    // `consecutiveFailures` can never arrive while the route is ineligible, so keeping
    // the failure count as a permanent blocker turns a five-minute provider blip into
    // a permanent failover to the more expensive acquirer.
    if (cooling) blockers.push(isDown ? `marked DOWN, next probe after ${cooldown}-minute cooldown` : `${route.consecutiveFailures} consecutive failures — route is cooling down`);
    if (entry) {
      if (entry.connector === 'none') blockers.push(`${entry.name} has no live connector in this build (directory entry only)`);
      if (entry.countries.length && ctx.country && !entry.countries.includes(String(ctx.country).toUpperCase())) blockers.push(`${entry.name} does not acquire in ${String(ctx.country).toUpperCase()}`);
      if (entry.cardBrands.length && brand !== 'OTHER' && !entry.cardBrands.includes(brand)) blockers.push(`${entry.name} does not accept ${brand}`);
      for (const capability of wanted) if (!entry.supports.includes(capability)) blockers.push(`${entry.name} lacks ${capability} support`);
      if (ctx.riskTier && entry.riskTiers.length && !entry.riskTiers.map((t) => t.toUpperCase()).includes(String(ctx.riskTier).toUpperCase())) blockers.push(`${entry.name} will not underwrite a ${ctx.riskTier} risk tier`);
    }
    if (route.brandAllow?.length && !route.brandAllow.map((b) => normalizeBrand(b)).includes(brand)) blockers.push('brand is outside this route\'s allow-list');
    if (route.mccAllow?.length && ctx.mcc && !route.mccAllow.map((m) => String(m)).includes(String(ctx.mcc))) blockers.push('MCC is outside this route\'s allow-list');
    if (route.countryAllow?.length && ctx.country && !route.countryAllow.map((c) => String(c).toUpperCase()).includes(String(ctx.country).toUpperCase())) blockers.push('country is outside this route\'s allow-list');
    const cap = num(route.monthlyVolumeCap);
    if (cap > 0 && num(ctx.monthlyVolumeToDate) >= cap) blockers.push(`monthly volume cap (${cap.toFixed(2)}) reached`);

    const cost = blockers.length === 0 ? estimateCost(entry!, route, ctx) : null;
    candidates.push({
      acquirerCode: code,
      connector: entry?.connector || 'none',
      selected: false,
      eligible: blockers.length === 0,
      reason: blockers.length
        ? blockers[0]
        : tripped
          ? 'cooldown expired — probe this route before trusting it'
          : cost
            ? `eligible at ${cost.bps.toFixed(0)} bps`
            : 'eligible',
      priority: num(route.priority, 1),
      estimatedCost: cost?.cost ?? null,
      estimatedBps: cost?.bps ?? null,
      settledInDays: entry?.settledInDays ?? 2,
      healthStatus: (String(route.healthStatus || 'HEALTHY').toUpperCase() as HealthStatus) || 'HEALTHY',
      blockers,
    });
  }

  const eligible = candidates.filter((c) => c.eligible);
  if (!eligible.length) {
    return { acquirerCode: null, connector: null, reason: 'No enabled acquirer route can take this transaction.', candidates, fallback: null, attemptedOrder: [], strategy: 'NONE' };
  }

  // COST can only rank what it can price; without a plan on the context every
  // estimate is null, and the ranking silently becomes priority order instead.
  const costComparable = strategy === 'COST' && eligible.every((c) => c.estimatedBps != null);
  let winner: RouteCandidate;
  let effective: 'PRIORITY' | 'COST' | 'WEIGHTED' = strategy;
  if (costComparable) {
    winner = [...eligible].sort((a, b) => (a.estimatedBps! - b.estimatedBps!) || (a.priority - b.priority))[0];
  } else if (strategy === 'WEIGHTED') {
    const pool = eligible.map((c) => ({ code: c.acquirerCode, weight: num((input.routes.find((r) => normalizeCode(r.acquirerCode) === c.acquirerCode)?.weight) ?? 100, 100), seed: c.acquirerCode }));
    const code = weightedPick(pool);
    winner = eligible.find((c) => c.acquirerCode === code) || eligible[0];
  } else {
    if (strategy === 'COST') effective = 'PRIORITY';
    winner = [...eligible].sort((a, b) => (a.priority - b.priority) || ((a.estimatedBps ?? Infinity) - (b.estimatedBps ?? Infinity)))[0];
  }
  winner.selected = true;

  const ordered = costComparable
    ? [...eligible].sort((a, b) => (a.estimatedBps! - b.estimatedBps!))
    : [...eligible].sort((a, b) => a.priority - b.priority);
  const fallback = ordered.find((c) => c.acquirerCode !== winner!.acquirerCode)?.acquirerCode || null;

  return {
    acquirerCode: winner.acquirerCode,
    connector: winner.connector,
    reason: costComparable
      ? `Cheapest eligible route at ${winner.estimatedBps?.toFixed(0) ?? '?'} bps.`
      : strategy === 'WEIGHTED'
        ? `Selected by volume split across ${eligible.length} healthy route(s).`
        : strategy === 'COST'
          ? `Highest-priority healthy route (${winner.priority}); no processing plan on the request, so routes could not be cost-compared.`
          : `Highest-priority healthy route (${winner.priority}).`,
    candidates,
    fallback,
    attemptedOrder: ordered.map((c) => c.acquirerCode),
    strategy: effective,
  };
}

export interface OutcomeUpdate {
  acquirerCode: string;
  healthStatus: HealthStatus;
  consecutiveFailures: number;
  lastError: string | null;
  lastProbedAt: Date;
  failedOverAt: Date | null;
  shouldProbe: boolean;
  message: string;
}

/** Hard infrastructure failures trip a route; an issuer decline does not. */
export function isRoutingFailure(error: unknown): boolean {
  const raw = String(error ?? '');
  if (!raw.trim()) return false;
  // Everything is matched against the lower-cased text: Node surfaces a dead
  // connector as `connect ECONNREFUSED 10.0.0.1:443` / `ETIMEDOUT`, and testing
  // those tokens case-sensitively against a lower-cased string meant a genuine
  // outage never counted as a routing failure and the route never tripped.
  const lowered = raw.toLowerCase();
  if (/card_declined|insufficient_funds|do_not_honor|incorrect_cvc|expired_card|authentication_required/.test(lowered)) return false;
  return /timeout|etimedout|econnreset|econnrefused|econnaborted|socket hang up|502|503|504|service unavailable|gateway|provider_unavailable|network_error|rate_limited|429/.test(lowered);
}

/**
 * Fold one charge outcome into the route's health.
 *
 * Customer declines are the normal course of business and must not demote a
 * route — otherwise a fraud spike looks like an outage and traffic fails over to
 * a more expensive acquirer for no reason. Only infrastructure errors count, and
 * recovery is automatic after the cooldown so a brief provider blip self-heals.
 */
export function recordOutcome(input: {
  route: RouteLike;
  success: boolean;
  error?: unknown;
  customerDecline?: boolean | null;
  failureThreshold?: number;
  approvalRate?: number | string | null;
  degradedApprovalRate?: number;
  now?: Date;
}): OutcomeUpdate {
  const now = input.now || new Date();
  const threshold = num(input.failureThreshold, FAILURE_THRESHOLD);
  const route = input.route;
  const hardFailure = !input.success && !input.customerDecline && isRoutingFailure(input.error);
  const previous = String(route.healthStatus || 'HEALTHY').toUpperCase() as HealthStatus;

  let consecutiveFailures = hardFailure ? num(route.consecutiveFailures) + 1 : 0;
  let healthStatus: HealthStatus = 'HEALTHY';
  let message: string;

  if (hardFailure && consecutiveFailures >= threshold) {
    healthStatus = 'DOWN';
    message = `${consecutiveFailures} consecutive infrastructure failures: route marked DOWN for ${COOLDOWN_MINUTES} min.`;
  } else if (hardFailure) {
    healthStatus = 'DEGRADED';
    message = `Infrastructure failure ${consecutiveFailures}/${threshold}; route degraded but still in rotation.`;
  } else if (!input.success && input.customerDecline) {
    healthStatus = previous === 'DOWN' ? 'DOWN' : previous === 'DEGRADED' ? 'DEGRADED' : 'HEALTHY';
    message = 'Customer-side decline; route health unchanged.';
    consecutiveFailures = num(route.consecutiveFailures);
  } else {
    // `null`/`''` means the caller has no approval measurement, which is not the same
    // as an approval rate of zero — reading it as 0% demotes a working route.
    const rawRate = input.approvalRate == null || input.approvalRate === '' ? NaN : Number(input.approvalRate);
    const rate = Number.isFinite(rawRate) ? rawRate : NaN;
    const degradedBand = num(input.degradedApprovalRate, DEGRADED_APPROVAL_RATE);
    if (Number.isFinite(rate) && rate < degradedBand) {
      healthStatus = 'DEGRADED';
      message = `Approval rate ${(rate * 100).toFixed(0)}% is under ${(degradedBand * 100).toFixed(0)}%; acquirer may be filtering.`;
    } else if (!input.success) {
      message = 'Failure is not an infrastructure error; route health unchanged.';
    } else {
      message = previous === 'HEALTHY' ? 'Route healthy.' : 'Route recovered after a successful attempt.';
    }
  }

  return {
    acquirerCode: normalizeCode(route.acquirerCode),
    healthStatus,
    consecutiveFailures,
    lastError: input.success ? null : String(input.error ?? 'unknown error').slice(0, 400),
    lastProbedAt: now,
    failedOverAt: healthStatus === 'DOWN' ? now : route.failedOverAt ? new Date(route.failedOverAt as any) : null,
    shouldProbe: healthStatus === 'DOWN',
    message,
  };
}

/** Compare two acquirers on the same transaction so a merchant can price a switch. */
export function compareAcquirers(input: {
  codes: string[];
  catalogue?: CatalogEntry[];
  plan: PlanInput;
  context: Omit<RoutingContext, 'plan'> & { markups?: Record<string, number> };
}): { code: string; name: string; cost: number; bps: number; settledInDays: number; connector: ConnectorKind; delta: number | null }[] {
  const catalogue = input.catalogue || seedCatalogue();
  const rows = input.codes.map((code) => {
    const entry = catalogFor(code, catalogue);
    if (!entry) return null;
    const markup = num(input.context.markups?.[normalizeCode(code)], entry.markupBps);
    const breakdown = costBreakdown({ ...input.plan, markupBps: markup } as PlanInput, {
      amount: num(input.context.amount),
      brand: input.context.brand as CardBrand,
      cardType: (input.context.cardType || 'CREDIT') as CardType,
      entry: (input.context.entry || 'ECOMMERCE') as EntryClass,
      level: num((input.context as any).level, 1),
      crossBorder: isCrossBorder(input.context.cardCountry, input.context.country),
      monthlyVolume: num(input.context.monthlyVolumeToDate),
    } as any);
    return {
      code: normalizeCode(code),
      name: entry.name,
      cost: round2(Number(breakdown.totalCost) || 0),
      bps: round2(Number(breakdown.effectiveBps) || 0),
      settledInDays: entry.settledInDays,
      connector: entry.connector,
      delta: null as number | null,
    };
  }).filter(Boolean) as { code: string; name: string; cost: number; bps: number; settledInDays: number; connector: ConnectorKind; delta: number | null }[];
  const cheapest = rows.length ? Math.min(...rows.map((r) => r.cost)) : 0;
  for (const row of rows) row.delta = round2(row.cost - cheapest);
  return rows.sort((a, b) => a.cost - b.cost);
}

/** Which routes are missing a live connector — surfaced honestly, not hidden. */
export function connectorCoverage(catalogue: CatalogEntry[] = seedCatalogue()) {
  const live = catalogue.filter((entry) => entry.connector !== 'none').map((entry) => ({ code: entry.code, connector: entry.connector, brands: entry.cardBrands.length, countries: entry.countries.length }));
  const directory = catalogue.filter((entry) => entry.connector === 'none').map((entry) => entry.code);
  return { live, directory, liveCount: live.length, directoryCount: directory.length };
}

/** Failover telemetry for the ops screen: who tripped, who absorbed the volume. */
export function failoverReport(routes: RouteLike[], opts: { now?: Date; windowHours?: number; failureThreshold?: number } = {}) {
  const now = opts.now || new Date();
  const windowMs = num(opts.windowHours, 24) * 3600000;
  const threshold = num(opts.failureThreshold, FAILURE_THRESHOLD);
  const down = (routes || []).filter((r) => String(r.healthStatus || '').toUpperCase() === 'DOWN');
  const degraded = (routes || []).filter((r) => String(r.healthStatus || '').toUpperCase() === 'DEGRADED');
  const recentlyFailedOver = (routes || []).filter((r) => {
    const at = r.failedOverAt ? new Date(r.failedOverAt as any).getTime() : 0;
    return at && now.getTime() - at <= windowMs;
  });
  return {
    total: (routes || []).length,
    healthy: (routes || []).filter((r) => !String(r.healthStatus || 'HEALTHY').toUpperCase().match(/DOWN|DEGRADED/)).length,
    down: down.map((r) => ({ code: normalizeCode(r.acquirerCode), lastError: r.lastError ?? null, since: r.failedOverAt ?? null })),
    degraded: degraded.map((r) => ({ code: normalizeCode(r.acquirerCode), failures: num(r.consecutiveFailures), lastError: r.lastError ?? null })),
    recentlyFailedOver: recentlyFailedOver.map((r) => normalizeCode(r.acquirerCode)),
    atRisk: (routes || []).filter((r) => num(r.consecutiveFailures) > 0 && num(r.consecutiveFailures) < threshold).length,
    singlePointOfFailure: (routes || []).filter((r) => r.enabled !== false).length <= 1,
  };
}

/** Guard route saves: no duplicate codes, priority is sane, weight within range. */
export function validateRoute(route: Partial<RouteLike>, opts: { existing?: string[]; catalogue?: CatalogEntry[] } = {}): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const existing = opts?.existing || [];
  const entry = catalogFor(route.acquirerCode, opts?.catalogue);
  if (!normalizeCode(route.acquirerCode)) errors.push('acquirerCode is required.');
  else if (!entry) errors.push(`acquirerCode "${route.acquirerCode}" is not in the catalogue.`);
  // A directory entry without a connector is still a legitimate thing to declare —
  // it records intent for the day the connector lands — so it warns instead of
  // refusing, and the charge path skips it.
  else if (entry.connector === 'none') warnings.push(`${entry.name} has no live connector; the route is saved as intent but cannot take traffic.`);
  if (existing.map((c) => normalizeCode(c)).includes(normalizeCode(route.acquirerCode))) errors.push('This acquirer already has a route for the tenant.');
  const priority = num(route.priority, 1);
  if (priority < 1 || priority > 100) errors.push('priority must be between 1 and 100.');
  const weight = num(route.weight, 100);
  if (weight < 0 || weight > 1000) errors.push('weight must be between 0 and 1000.');
  if (num(route.monthlyVolumeCap) < 0) errors.push('monthlyVolumeCap cannot be negative.');
  if (num(route.markupBpsOverride) < 0) errors.push('markupBpsOverride cannot be negative.');
  return { valid: errors.length === 0, errors, warnings };
}
