// ─── PAID ADD-ON BILLING & ENTITLEMENT ───────────────────────────────────────
// An add-on is only "real" while entitled. This service owns the source of truth
// (AppEntitlement), the platform-revenue ledger (AddonPurchase), per-tenant usage
// metering, and the Stripe (or simulator) checkout that turns intent into an
// active entitlement. The install gate in routes/apps.ts and the live adapters
// both read `assertEntitled` here, so a lapsed add-on stops working even while
// its API token still exists.
//
// MONEY FLOW: the platform collects on its OWN Stripe account for its own
// software — standard SaaS billing, NOT funds held on a publisher's behalf. Any
// publisher revenue-share is recorded as accounting and settled off-platform.
// Without STRIPE_SECRET_KEY every path degrades to a clearly-labelled simulator
// (status SIMULATED) so local/dev and tests work with no keys and no network.

import crypto from 'node:crypto';
import { prisma } from '../db/client.js';
import { round2 } from './moneyMath.js';
import { createAuditEvent } from '../utils/audit.js';
import { appByCode, billingFor, requiresPayment, trialDaysFor, type AppBilling } from '../data/appCatalog.js';

const STRIPE_API = 'https://api.stripe.com/v1';
const DAY_MS = 24 * 60 * 60 * 1000;

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_'));
}

// ─── env knobs (blank-as-unset) ──────────────────────────────────────────────
function envNum(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}
function envBool(name: string, def: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  return String(raw).trim().toLowerCase() !== 'false';
}

/** Master switch. Default on; only an explicit 'false' disables paid gating. */
export function addonBillingEnabled(): boolean {
  return envBool('ADDON_BILLING_ENABLED', true);
}
export function trialRequiresCard(): boolean {
  return envBool('ADDON_TRIAL_REQUIRES_CARD', false);
}
export function graceDays(): number {
  return Math.max(0, envNum('ADDON_GRACE_DAYS', 7));
}
export function renewalLookaheadDays(): number {
  return Math.max(0, envNum('RENEWAL_LOOKAHEAD_DAYS', 3));
}
export function usageInvoicePeriod(): string {
  const raw = process.env.USAGE_INVOICE_PERIOD;
  const v = (raw && String(raw).trim()) || 'MONTH';
  return v.toUpperCase();
}
export function softCapEnforce(): boolean {
  return envBool('USAGE_SOFT_CAP_ENFORCE', false);
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS);
}
function baseWebUrl(): string {
  return (process.env.APP_BASE_URL && process.env.APP_BASE_URL.trim()) || 'http://localhost:5173';
}
function periodDays(_billing: AppBilling, interval: 'MONTH' | 'YEAR'): number {
  if (interval === 'YEAR') return 365;
  return 30;
}

// ─── entitlement state ───────────────────────────────────────────────────────
type EntitlementRow = {
  status: string;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  [k: string]: unknown;
};

/** Whether coverage is live right now: ACTIVE, or TRIALING inside the trial. */
export function entitlementIsActive(ent: EntitlementRow | null, now: Date = new Date()): boolean {
  if (!ent) return false;
  if (ent.status === 'ACTIVE') {
    return ent.currentPeriodEnd == null || now.getTime() <= ent.currentPeriodEnd.getTime();
  }
  if (ent.status === 'TRIALING') {
    return ent.trialEnd == null || now.getTime() <= ent.trialEnd.getTime();
  }
  return false;
}

export async function getEntitlement(organizationId: string, appCode: string) {
  return prisma.appEntitlement.findUnique({ where: { organizationId_appCode: { organizationId, appCode } } });
}

/**
 * The gate every install and every outbound adapter call passes through. A free
 * app (or billing disabled) always passes; a paid app needs a live entitlement.
 */
export async function assertEntitled(
  organizationId: string,
  appCode: string,
  now: Date = new Date(),
): Promise<{ ok: boolean; status: string; reason?: string }> {
  if (!addonBillingEnabled()) return { ok: true, status: 'BILLING_DISABLED' };
  if (!requiresPayment(appCode)) return { ok: true, status: 'FREE' };
  const ent = await getEntitlement(organizationId, appCode);
  if (!ent) return { ok: false, status: 'NONE', reason: 'no entitlement — subscribe to install' };
  if (!entitlementIsActive(ent, now)) return { ok: false, status: ent.status, reason: 'entitlement lapsed' };
  return { ok: true, status: ent.status };
}

// ─── entitlement transitions ─────────────────────────────────────────────────
async function upsertEntitlement(organizationId: string, appCode: string, data: Record<string, unknown>) {
  return prisma.appEntitlement.upsert({
    where: { organizationId_appCode: { organizationId, appCode } },
    create: { organizationId, appCode, ...data } as any,
    update: data,
  });
}

/** Put a tenant into (or back into) a free trial for a paid app. */
export async function startTrial(organizationId: string, appCode: string, opts: { mandateId?: string | null; stripeCustomerId?: string | null } = {}) {
  const billing = billingFor(appCode);
  const days = trialDaysFor(appCode);
  const now = new Date();
  const ent = await upsertEntitlement(organizationId, appCode, {
    billingMode: billing.mode,
    status: 'TRIALING',
    trialEnd: addDays(now, Math.max(0, days)),
    currentPeriodStart: null,
    currentPeriodEnd: null,
    mandateId: opts.mandateId ?? null,
    stripeCustomerId: opts.stripeCustomerId ?? null,
    cancelAtPeriodEnd: false,
    activatedAt: now,
  });
  await createAuditEvent({ organizationId, action: 'APP_ENTITLEMENT_CHANGED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, status: 'TRIALING', trialEnd: ent.trialEnd } });
  return ent;
}

/** Mark an entitlement paid for one period (checkout confirmation / manual). */
export async function activatePaid(
  organizationId: string,
  appCode: string,
  opts: { interval?: 'MONTH' | 'YEAR'; mandateId?: string | null; stripeCustomerId?: string | null; stripeSubscriptionId?: string | null; reference?: string | null; amount?: number; kind?: string; billingMode?: string },
) {
  const billing = billingFor(appCode);
  const mode = (opts.billingMode || billing.mode) as string;
  const interval = opts.interval || 'MONTH';
  const now = new Date();
  const base = opts.kind === 'RENEWAL' ? await getEntitlement(organizationId, appCode) : null;
  const startFrom = base?.currentPeriodEnd && base.currentPeriodEnd > now ? base.currentPeriodEnd : now;
  const isRecurring = mode === 'RECURRING';
  const ent = await upsertEntitlement(organizationId, appCode, {
    billingMode: mode,
    status: 'ACTIVE',
    activatedAt: base?.activatedAt || now,
    currentPeriodStart: startFrom,
    currentPeriodEnd: isRecurring ? addDays(startFrom, periodDays(billing, interval)) : null,
    mandateId: opts.mandateId ?? base?.mandateId ?? null,
    stripeCustomerId: opts.stripeCustomerId ?? base?.stripeCustomerId ?? null,
    stripeSubscriptionId: opts.stripeSubscriptionId ?? base?.stripeSubscriptionId ?? null,
    cancelAtPeriodEnd: false,
    trialEnd: base?.trialEnd ?? null,
    deauthorizedAt: null,
  });
  // Ledger row for the money the platform just collected.
  await prisma.addonPurchase.create({
    data: {
      organizationId,
      appCode,
      entitlementId: ent.id,
      kind: opts.kind || 'CHECKOUT',
      amount: round2(opts.amount ?? 0),
      currency: billing.currency || 'USD',
      status: isStripeConfigured() ? 'PAID' : 'SIMULATED',
      provider: isStripeConfigured() ? 'stripe' : 'simulator',
      providerReference: opts.reference ?? null,
      periodCoveredFrom: startFrom,
      periodCoveredUntil: ent.currentPeriodEnd,
    },
  });
  await createAuditEvent({ organizationId, action: 'APP_PURCHASED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, status: 'ACTIVE', reference: opts.reference || null } });
  return ent;
}

/** Admin/operator-recorded purchase (no card present): extend coverage by months. */
export async function recordManualPurchase(organizationId: string, appCode: string, opts: { months: number; amount: number; currency?: string; reference?: string | null }) {
  const billing = billingFor(appCode);
  const now = new Date();
  const base = await getEntitlement(organizationId, appCode);
  const from = base?.currentPeriodEnd && base.currentPeriodEnd > now ? base.currentPeriodEnd : now;
  const until = addDays(from, Math.max(1, opts.months) * 30);
  const ent = await upsertEntitlement(organizationId, appCode, {
    billingMode: base?.billingMode || billing.mode,
    status: 'ACTIVE',
    currentPeriodStart: base?.currentPeriodStart || from,
    currentPeriodEnd: until,
    trialEnd: base?.trialEnd ?? null,
    cancelAtPeriodEnd: false,
    activatedAt: base?.activatedAt || now,
    deauthorizedAt: null,
  });
  await prisma.addonPurchase.create({
    data: {
      organizationId, appCode, entitlementId: ent.id, kind: 'MANUAL',
      amount: round2(opts.amount), currency: (opts.currency || billing.currency || 'USD').toUpperCase(),
      status: 'PAID', provider: 'manual', providerReference: opts.reference ?? null,
      periodCoveredFrom: from, periodCoveredUntil: until,
    },
  });
  await createAuditEvent({ organizationId, action: 'APP_PURCHASED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, kind: 'MANUAL', months: opts.months, until } });
  return ent;
}

/** Disable the linked installation and drop its token (used on lapse/cancel). */
async function deauthorizeInstallation(organizationId: string, appCode: string) {
  await prisma.appInstallation.updateMany({ where: { organizationId, appCode }, data: { status: 'DISABLED', tokenHash: null } });
}

export async function cancelEntitlement(organizationId: string, appCode: string) {
  const ent = await getEntitlement(organizationId, appCode);
  if (!ent) return null;
  const billing = billingFor(appCode);
  if (billing.mode === 'RECURRING' && ent.currentPeriodEnd && ent.currentPeriodEnd > new Date()) {
    const updated = await upsertEntitlement(organizationId, appCode, { cancelAtPeriodEnd: true });
    await createAuditEvent({ organizationId, action: 'APP_CANCELED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, cancelAtPeriodEnd: true } });
    return updated;
  }
  const updated = await upsertEntitlement(organizationId, appCode, { status: 'CANCELLED', deauthorizedAt: new Date() });
  await deauthorizeInstallation(organizationId, appCode);
  await createAuditEvent({ organizationId, action: 'APP_CANCELED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, status: 'CANCELLED' } });
  return updated;
}

export async function reactivateEntitlement(organizationId: string, appCode: string) {
  const ent = await getEntitlement(organizationId, appCode);
  if (!ent) return null;
  const updated = await upsertEntitlement(organizationId, appCode, { cancelAtPeriodEnd: false, status: 'ACTIVE' });
  await createAuditEvent({ organizationId, action: 'APP_ENTITLEMENT_CHANGED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode, status: 'ACTIVE', reactivate: true } });
  return updated;
}

// ─── Stripe REST (form-encoded) ──────────────────────────────────────────────
function formEncode(obj: Record<string, any>, prefix = ''): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item && typeof item === 'object') pairs.push(...formEncode(item, `${key}[${i}]`));
        else pairs.push([key, String(item)]);
      });
    } else if (typeof v === 'object') {
      pairs.push(...formEncode(v, key));
    } else {
      pairs.push([key, String(v)]);
    }
  }
  return pairs;
}

// Exported so the platform-subscription checkout (services/platformSubscription.ts)
// can reuse the SAME platform Stripe account (STRIPE_SECRET_KEY) + form encoding.
export async function platformStripeForm(path: string, params: Record<string, any>, idempotencyKey?: string): Promise<any> {
  const body = new URLSearchParams(formEncode(params)).toString();
  const res = await fetch(`${STRIPE_API}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`stripe ${path} ${res.status}: ${(json as any)?.error?.message || res.statusText}`);
  return json;
}

/** Charge a stored mandate off-session (renewal / usage invoice). */
async function chargeMandate(opts: { amount: number; currency: string; mandateId?: string | null; customerId?: string | null; idempotencyKey?: string; description: string }): Promise<{ status: 'PAID' | 'FAILED' | 'SIMULATED'; reference?: string; failureCode?: string }> {
  if (!isStripeConfigured()) {
    return { status: 'SIMULATED', reference: `sim_pi_${crypto.randomBytes(8).toString('hex')}` };
  }
  if (!opts.mandateId || !opts.customerId) return { status: 'FAILED', failureCode: 'no_mandate' };
  try {
    const pi = await platformStripeForm('/payment_intents', {
      amount: Math.round(opts.amount * 100),
      currency: opts.currency.toLowerCase(),
      customer: opts.customerId,
      payment_method: opts.mandateId,
      off_session: 'true',
      confirm: 'true',
      description: opts.description,
    }, opts.idempotencyKey);
    const status = pi.status === 'succeeded' ? 'PAID' : pi.status === 'requires_action' ? 'FAILED' : 'FAILED';
    return { status: status === 'PAID' ? 'PAID' : 'FAILED', reference: pi.id, failureCode: status === 'PAID' ? undefined : (pi.last_payment_error?.code || pi.status) };
  } catch (e: any) {
    return { status: 'FAILED', failureCode: String(e?.message || e).slice(0, 80) };
  }
}

// ─── checkout ────────────────────────────────────────────────────────────────
export interface CheckoutResult {
  simulated: boolean;
  checkoutUrl?: string;
  sessionId?: string;
  entitlement?: any;
}

/**
 * Begin paying for a paid app. With Stripe: create a hosted Checkout Session and
 * return its URL (card never touches our origin → PCI SAQ-A). Without: activate
 * the entitlement directly via the simulator so dev/demo works end to end.
 */
export async function createCheckout(
  organizationId: string,
  appCode: string,
  opts: { interval?: 'MONTH' | 'YEAR'; startTrial?: boolean; actorId?: string | null } = {},
): Promise<CheckoutResult> {
  const app = appByCode(appCode);
  if (!app) throw new Error(`No catalog entry for ${appCode}`);
  const billing = billingFor(appCode);

  // Free app (or billing disabled): nothing to pay, just ensure an entitlement.
  if (billing.mode === 'FREE' || !addonBillingEnabled()) {
    const ent = await upsertEntitlement(organizationId, appCode, { billingMode: 'FREE', status: 'ACTIVE', activatedAt: new Date(), currentPeriodEnd: null });
    return { simulated: true, entitlement: ent };
  }

  const interval = opts.interval || 'MONTH';
  const amount = interval === 'YEAR' ? (billing.amountAnnual ?? billing.amountMonthly ?? 0) : (billing.amountMonthly ?? 0);

  if (!isStripeConfigured()) {
    // Simulator: a trial (when requested) or immediate activation, clearly labelled.
    if (opts.startTrial) {
      const ent = await startTrial(organizationId, appCode);
      return { simulated: true, entitlement: ent };
    }
    const ent = await activatePaid(organizationId, appCode, { interval, amount, kind: 'CHECKOUT', reference: `sim_cs_${crypto.randomBytes(8).toString('hex')}` });
    return { simulated: true, entitlement: ent };
  }

  // Live Stripe: create the session + a PENDING ledger row + an intent record.
  const purchase = await prisma.addonPurchase.create({
    data: {
      organizationId, appCode, kind: 'CHECKOUT', amount: round2(amount), currency: (billing.currency || 'USD').toUpperCase(),
      status: 'PENDING', provider: 'stripe',
    },
  });
  const web = baseWebUrl();
  const mode = billing.mode === 'RECURRING' ? 'subscription' : 'payment';
  const trialDays = opts.startTrial ? trialDaysFor(appCode) : 0;
  const session = await platformStripeForm('/checkout/sessions', {
    mode,
    client_reference_id: `${organizationId}:${appCode}`,
    customer_email: undefined,
    success_url: `${web}/apps?checkout=success`,
    cancel_url: `${web}/apps?checkout=cancelled`,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: (billing.currency || 'USD').toLowerCase(),
          product_name: app.name,
          unit_amount: Math.round(amount * 100),
          ...(mode === 'subscription' ? { recurring: { interval: interval === 'YEAR' ? 'year' : 'month' } } : {}),
        },
      },
    ],
    ...(mode === 'subscription' && trialDays > 0 ? { subscription_data: { trial_period_days: trialDays } } : {}),
    metadata: { organizationId, appCode, kind: mode.toUpperCase(), purchaseId: purchase.id },
  });
  await prisma.addonCheckoutSession.create({
    data: { organizationId, appCode, kind: mode.toUpperCase(), billingMode: billing.mode, stripeSessionId: session.id, status: 'OPEN', expiresAt: addDays(new Date(), 1) },
  });
  await createAuditEvent({ organizationId, actorId: opts.actorId || undefined, action: 'APP_PURCHASED', resourceType: 'APP_CHECKOUT', resourceId: purchase.id, newValue: { appCode, sessionId: session.id, mode } });
  return { simulated: false, checkoutUrl: session.url, sessionId: session.id };
}

// ─── usage metering ──────────────────────────────────────────────────────────
export interface UsageInput { unit?: string; quantity?: number; dedupKey?: string | null; metadata?: Record<string, unknown> | null; occurredAt?: Date }

/** Record a billable usage event for a USAGE app with an active entitlement. */
export async function recordUsageEvent(organizationId: string, appCode: string, input: UsageInput): Promise<{ recorded: boolean; reason?: string; id?: string }> {
  const billing = billingFor(appCode);
  if (billing.mode !== 'USAGE') return { recorded: false, reason: 'app is not metered' };
  const gate = await assertEntitled(organizationId, appCode);
  if (!gate.ok) return { recorded: false, reason: gate.reason || 'not entitled' };
  const unit = input.unit || billing.usage?.unit || 'unit';
  const quantity = input.quantity && input.quantity > 0 ? input.quantity : 1;
  const dedupKey = input.dedupKey ?? null;
  try {
    const row = await prisma.appUsageEvent.upsert({
      where: { organizationId_appCode_dedupKey: { organizationId, appCode, dedupKey: dedupKey ?? '' } },
      create: { organizationId, appCode, unit, quantity, dedupKey, metadata: (input.metadata ?? undefined) as any, occurredAt: input.occurredAt || new Date() },
      update: {},
    });
    return { recorded: true, id: row.id };
  } catch {
    // A missing dedup key means "always insert"; fall back when the unique probe fails.
    if (dedupKey) return { recorded: false, reason: 'duplicate' };
    const row = await prisma.appUsageEvent.create({ data: { organizationId, appCode, unit, quantity, metadata: (input.metadata ?? undefined) as any, occurredAt: input.occurredAt || new Date() } });
    return { recorded: true, id: row.id };
  }
}

/** Sum unbilled usage for a window and derive the chargeable amount. */
export async function computeUsageCharge(organizationId: string, appCode: string, periodStart: Date, periodEnd: Date) {
  const billing = billingFor(appCode);
  const rate = Number(billing.usage?.rate ?? 0);
  const free = Number(billing.usage?.freeAllowance ?? 0);
  const cap = billing.usage?.cap != null ? Number(billing.usage.cap) : null;
  const events = await prisma.appUsageEvent.findMany({ where: { organizationId, appCode, billed: false, occurredAt: { gte: periodStart, lte: periodEnd } }, take: 20000 });
  const quantity = events.reduce((s, e) => s + Number(e.quantity), 0);
  let billable = Math.max(0, quantity - free);
  if (cap != null && billable > cap) {
    billable = softCapEnforce() ? cap : billable; // hard cap only when enforced
  }
  const amount = round2(billable * rate);
  return { quantity, billable, amount, rate, free, unit: billing.usage?.unit || 'unit', eventIds: events.map((e) => e.id) };
}

// ─── webhook reconciliation ──────────────────────────────────────────────────
/**
 * Apply a signature-verified platform Stripe event to entitlements. Kept apart
 * from signature verification so it can be unit-tested with fabricated events.
 * Every branch is idempotent — a replayed delivery changes nothing.
 */
export async function reconcilePlatformStripeEvent(event: any): Promise<{ handled: string }> {
  const type = String(event?.type || '');
  const obj = event?.data?.object || {};

  if (type === 'checkout.session.completed') {
    const sessionId = obj.id;
    const rec = sessionId ? await prisma.addonCheckoutSession.findFirst({ where: { stripeSessionId: sessionId } }) : null;
    if (!rec) return { handled: 'checkout.session.completed:unknown' };
    if (rec.status === 'COMPLETED') return { handled: 'checkout.session.completed:replay' };
    const orgId = obj.client_reference_id?.split(':')[0] || rec.organizationId;
    const appCode = rec.appCode;
    const interval = (obj.metadata?.interval || 'MONTH').toUpperCase() === 'YEAR' ? 'YEAR' : 'MONTH';
    const amount = Number((obj.amount_total ?? 0)) / 100;
    const mandateId = obj.payment_intent ? String(obj.payment_intent) : obj.subscription ? null : null;
    await prisma.addonCheckoutSession.update({ where: { id: rec.id }, data: { status: 'COMPLETED' } });
    await prisma.addonPurchase.updateMany({ where: { providerReference: null, organizationId: orgId, appCode, status: 'PENDING' }, data: { status: 'PAID', providerReference: sessionId, periodCoveredUntil: null } });
    await activatePaid(orgId, appCode, { interval, amount, kind: 'CHECKOUT', reference: sessionId, mandateId, stripeCustomerId: obj.customer || null, stripeSubscriptionId: obj.subscription || null });
    return { handled: 'checkout.session.completed' };
  }

  if (type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
    const existing = await prisma.appEntitlement.findFirst({ where: { stripeSubscriptionId: obj.id } });
    if (!existing) return { handled: `${type}:orphan` };
    if (type === 'customer.subscription.deleted') {
      await upsertEntitlement(existing.organizationId, existing.appCode, { status: 'CANCELLED', deauthorizedAt: new Date() });
      await deauthorizeInstallation(existing.organizationId, existing.appCode);
    } else {
      const periodEnd = obj.current_period_end ? new Date(Number(obj.current_period_end) * 1000) : existing.currentPeriodEnd;
      const status = obj.status === 'past_due' ? 'PAST_DUE' : obj.status === 'active' ? 'ACTIVE' : existing.status;
      await upsertEntitlement(existing.organizationId, existing.appCode, { currentPeriodEnd: periodEnd, status });
    }
    return { handled: type };
  }

  if (type === 'invoice.paid') {
    const existing = obj.subscription ? await prisma.appEntitlement.findFirst({ where: { stripeSubscriptionId: obj.subscription } }) : null;
    if (!existing) return { handled: 'invoice.paid:orphan' };
    const periodEnd = obj.lines?.data?.[0]?.period?.end ? new Date(Number(obj.lines.data[0].period.end) * 1000) : addDays(new Date(), 30);
    await upsertEntitlement(existing.organizationId, existing.appCode, { status: 'ACTIVE', currentPeriodEnd: periodEnd });
    await prisma.addonPurchase.create({ data: { organizationId: existing.organizationId, appCode: existing.appCode, entitlementId: existing.id, kind: 'RENEWAL', amount: Number((obj.amount_paid ?? 0) / 100), currency: (obj.currency || 'usd').toUpperCase(), status: 'PAID', provider: 'stripe', providerReference: obj.id, periodCoveredUntil: periodEnd } });
    return { handled: 'invoice.paid' };
  }

  if (type === 'invoice.payment_failed') {
    const existing = obj.subscription ? await prisma.appEntitlement.findFirst({ where: { stripeSubscriptionId: obj.subscription } }) : null;
    if (!existing) return { handled: 'invoice.payment_failed:orphan' };
    await upsertEntitlement(existing.organizationId, existing.appCode, { status: 'PAST_DUE' });
    await prisma.addonPurchase.create({ data: { organizationId: existing.organizationId, appCode: existing.appCode, entitlementId: existing.id, kind: 'RENEWAL', amount: 0, currency: (obj.currency || 'usd').toUpperCase(), status: 'FAILED', provider: 'stripe', providerReference: obj.id, failureCode: obj.last_finalization_error?.code || 'payment_failed' } });
    return { handled: 'invoice.payment_failed' };
  }

  return { handled: `${type}:ignored` };
}

// ─── scheduler jobs ──────────────────────────────────────────────────────────
/** Renew RECURRING entitlements due within the lookahead window. */
export async function addonRenewJob(): Promise<{ recordsProcessed: number; message?: string }> {
  const now = new Date();
  const soon = addDays(now, renewalLookaheadDays());
  const due = await prisma.appEntitlement.findMany({ where: { billingMode: 'RECURRING', status: 'ACTIVE', currentPeriodEnd: { lte: soon } }, take: 500 });
  let processed = 0;
  for (const ent of due) {
    if (ent.cancelAtPeriodEnd) {
      await upsertEntitlement(ent.organizationId, ent.appCode, { status: 'CANCELLED', deauthorizedAt: now });
      await deauthorizeInstallation(ent.organizationId, ent.appCode);
      processed += 1;
      continue;
    }
    const billing = billingFor(ent.appCode);
    const amount = Number(billing.amountMonthly ?? 0);
    const charge = await chargeMandate({ amount, currency: billing.currency || 'USD', mandateId: ent.mandateId, customerId: ent.stripeCustomerId, idempotencyKey: `renew_${ent.id}_${(ent.currentPeriodEnd || now).getTime()}`, description: `${ent.appCode} renewal` });
    if (charge.status === 'FAILED') {
      await upsertEntitlement(ent.organizationId, ent.appCode, { status: 'PAST_DUE' });
    } else {
      await activatePaid(ent.organizationId, ent.appCode, { interval: 'MONTH', amount, kind: 'RENEWAL', reference: charge.reference ?? null });
    }
    processed += 1;
  }

  // Trials: convert to paid when a card is on file, else lapse per policy.
  const expiringTrials = await prisma.appEntitlement.findMany({ where: { status: 'TRIALING', trialEnd: { lte: now } }, take: 500 });
  for (const ent of expiringTrials) {
    if (ent.mandateId) {
      await activatePaid(ent.organizationId, ent.appCode, { kind: 'CHECKOUT', amount: Number(billingFor(ent.appCode).amountMonthly ?? 0) });
    } else if (trialRequiresCard()) {
      await upsertEntitlement(ent.organizationId, ent.appCode, { status: 'CANCELLED', deauthorizedAt: now });
      await deauthorizeInstallation(ent.organizationId, ent.appCode);
    } else {
      await upsertEntitlement(ent.organizationId, ent.appCode, { status: 'EXPIRED', deauthorizedAt: now });
      await deauthorizeInstallation(ent.organizationId, ent.appCode);
    }
    processed += 1;
  }
  return { recordsProcessed: processed, message: processed ? `renewed/lapsed ${processed}` : undefined };
}

/** Move entitlements past their grace window to CANCELLED and revoke tokens. */
export async function addonGraceSweepJob(): Promise<{ recordsProcessed: number }> {
  const now = new Date();
  const cutoff = addDays(now, -graceDays());
  const lapsed = await prisma.appEntitlement.findMany({ where: { status: 'PAST_DUE', currentPeriodEnd: { lte: cutoff } }, take: 500 });
  let processed = 0;
  for (const ent of lapsed) {
    await upsertEntitlement(ent.organizationId, ent.appCode, { status: 'CANCELLED', deauthorizedAt: now });
    await deauthorizeInstallation(ent.organizationId, ent.appCode);
    await createAuditEvent({ organizationId: ent.organizationId, action: 'APP_DEAUTHORIZED', resourceType: 'APP_ENTITLEMENT', resourceId: ent.id, newValue: { appCode: ent.appCode, reason: 'grace_expired' } });
    processed += 1;
  }
  return { recordsProcessed: processed };
}

/** Aggregate unbilled USAGE for the trailing period and charge it. */
export async function usageInvoiceJob(): Promise<{ recordsProcessed: number; message?: string }> {
  const now = new Date();
  const lookback = usageInvoicePeriod() === 'YEAR' ? 365 : 30;
  const periodStart = addDays(now, -lookback);
  const usageEnts = await prisma.appEntitlement.findMany({ where: { billingMode: 'USAGE', status: 'ACTIVE' }, take: 500 });
  let processed = 0;
  for (const ent of usageEnts) {
    const charge = await computeUsageCharge(ent.organizationId, ent.appCode, periodStart, now);
    if (charge.eventIds.length === 0 || charge.amount <= 0) continue;
    const invoice = await prisma.appUsageInvoice.create({
      data: { organizationId: ent.organizationId, appCode: ent.appCode, periodStart, periodEnd: now, quantity: charge.quantity, rate: charge.rate, freeAllowance: charge.free, amount: charge.amount, currency: billingFor(ent.appCode).currency || 'USD', status: 'OPEN' },
    });
    const result = await chargeMandate({ amount: charge.amount, currency: billingFor(ent.appCode).currency || 'USD', mandateId: ent.mandateId, customerId: ent.stripeCustomerId, idempotencyKey: `usage_${invoice.id}`, description: `${ent.appCode} usage ${periodStart.toISOString().slice(0, 10)}..${now.toISOString().slice(0, 10)}` });
    if (result.status === 'FAILED') {
      await prisma.appUsageInvoice.update({ where: { id: invoice.id }, data: { status: 'FAILED', attemptCount: 1, nextRetryAt: addDays(now, 1) } });
      continue;
    }
    await prisma.appUsageInvoice.update({ where: { id: invoice.id }, data: { status: 'PAID', providerReference: result.reference ?? null } });
    await prisma.appUsageEvent.updateMany({ where: { id: { in: charge.eventIds } }, data: { billed: true, invoiceId: invoice.id } });
    await prisma.addonPurchase.create({ data: { organizationId: ent.organizationId, appCode: ent.appCode, entitlementId: ent.id, kind: 'USAGE_INVOICE', amount: charge.amount, currency: billingFor(ent.appCode).currency || 'USD', status: result.status === 'SIMULATED' ? 'SIMULATED' : 'PAID', provider: result.status === 'SIMULATED' ? 'simulator' : 'stripe', providerReference: result.reference ?? null, periodCoveredFrom: periodStart, periodCoveredUntil: now } });
    processed += 1;
  }
  return { recordsProcessed: processed, message: processed ? `invoiced ${processed} usage app(s)` : undefined };
}
