// ─── PLATFORM SUBSCRIPTION CHECKOUT (tenant self-serve SaaS tiers) ───────────
// Turns a "Subscribe" click on the Plans & Billing page into a real Stripe
// Checkout Session using the platform's OWN STRIPE_SECRET_KEY. When that key is
// absent it degrades to a hosted Stripe Payment Link (buy.stripe.com/…), which
// needs no server secret at all — so signup can take live money TODAY, before the
// Step-2 keys are installed. Once the keys land, the SAME button transparently
// switches to a programmatic Checkout Session (org metadata + dynamic trial),
// and the platform Stripe webhook (checkout.session.completed) flips the tenant
// onto the plan and records a PlatformPayment. This mirrors the app-wide rule:
// real when the key is present, graceful fallback when it is not.

import { prisma } from '../db/client.js';
import { createAuditEvent } from '../utils/audit.js';
import { isStripeConfigured, platformStripeForm } from './addonBilling.js';
import { round2 } from './moneyMath.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

// Canonical SaaS tiers. Operator-edited PlatformPlan rows override price/trial at
// checkout time; `paymentLink` is the keyless Stripe fallback (source: the
// "UNIFIED POS SUBSCRIPTION STRIPE CHECKOUT LINKS" file, 2026-12-04).
export interface PlatformTier {
  code: string;
  name: string;
  priceMonthly: number;
  trialDays: number;
  paymentLink: string;
}

export const PLATFORM_TIERS: Record<string, PlatformTier> = {
  starter: { code: 'starter', name: 'Starter', priceMonthly: 39, trialDays: 14, paymentLink: 'https://buy.stripe.com/aFa00i9rGbwu7Dycb12kw0h' },
  growth: { code: 'growth', name: 'Growth', priceMonthly: 119, trialDays: 14, paymentLink: 'https://buy.stripe.com/28E14mbzObwu7Dygrh2kw0i' },
  scale: { code: 'scale', name: 'Scale', priceMonthly: 299, trialDays: 14, paymentLink: 'https://buy.stripe.com/00wbJ0fQ46caga43Ev2kw0j' },
  enterprise: { code: 'enterprise', name: 'Enterprise', priceMonthly: 499, trialDays: 30, paymentLink: 'https://buy.stripe.com/4gM28q0Vabwu4rmcb12kw0k' },
};

/** Collapse a plan name/code to the canonical tier key (drops "-annual"/spacing). */
export function normalizeTierCode(code?: string | null): string | undefined {
  if (!code) return undefined;
  const key = String(code).toLowerCase().replace(/[\s_-]+/g, '').replace(/annual$/, '');
  return PLATFORM_TIERS[key] ? key : undefined;
}

/** The keyless Payment Link for a tier, resolved by any name/code variant. */
export function tierPaymentLink(code?: string | null): string | undefined {
  const key = normalizeTierCode(code);
  return key ? PLATFORM_TIERS[key].paymentLink : undefined;
}

function baseWebUrl(): string {
  return (process.env.APP_BASE_URL && process.env.APP_BASE_URL.trim()) || 'http://localhost:5173';
}

export interface CheckoutOutcome {
  url: string;
  mode: 'session' | 'payment_link';
  sessionId?: string;
}

/**
 * Begin subscribing the tenant to a platform tier. Live Stripe Checkout Session
 * when STRIPE_SECRET_KEY is configured; otherwise the self-contained Payment Link.
 */
export async function createPlatformCheckout(
  organizationId: string,
  planCode: string,
  opts: { interval?: 'MONTH' | 'YEAR'; startTrial?: boolean; actorId?: string | null } = {},
): Promise<CheckoutOutcome> {
  const key = normalizeTierCode(planCode);
  const tier = key ? PLATFORM_TIERS[key] : undefined;
  if (!tier) throw new Error(`Unknown plan code: ${planCode}`);

  // Prefer operator-edited DB values for price/trial; fall back to defaults.
  const dbPlan = await prisma.platformPlan.findUnique({ where: { code: tier.code } });
  const priceMonthly = dbPlan ? Number(dbPlan.priceMonthly) : tier.priceMonthly;
  const trialDays = dbPlan ? dbPlan.trialDays : tier.trialDays;
  const interval = opts.interval === 'YEAR' ? 'YEAR' : 'MONTH';
  // Annual = 10x monthly (2 months free), matching the marketing tiers.
  const amount = interval === 'YEAR' ? round2(priceMonthly * 10) : priceMonthly;

  // No platform Stripe secret → the self-contained Payment Link (live, keyless).
  if (!isStripeConfigured()) {
    return { url: tier.paymentLink, mode: 'payment_link' };
  }

  const web = baseWebUrl();
  const startTrial = opts.startTrial !== false && trialDays > 0; // include trial unless explicitly declined
  const session = await platformStripeForm('/checkout/sessions', {
    mode: 'subscription',
    client_reference_id: organizationId,
    success_url: `${web}/pricing?checkout=success&plan=${tier.code}`,
    cancel_url: `${web}/pricing?checkout=cancelled&plan=${tier.code}`,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'usd',
          product_data: { name: `Unified POS \u2014 ${tier.name}` },
          unit_amount: Math.round(amount * 100),
          recurring: { interval: interval === 'YEAR' ? 'year' : 'month' },
        },
      },
    ],
    subscription_data: {
      ...(startTrial ? { trial_period_days: trialDays } : {}),
      metadata: { purpose: 'platform_subscription', organizationId, planCode: tier.code, interval },
    },
    metadata: { purpose: 'platform_subscription', organizationId, planCode: tier.code, interval },
  });
  return { url: session.url, mode: 'session', sessionId: session.id };
}

/**
 * Apply a signature-verified platform Stripe event that concerns a SaaS tier
 * subscription. Returns null when the event is NOT ours (e.g. an add-on session)
 * so the caller can fall through to add-on reconciliation. Every branch is
 * idempotent — a replayed delivery changes nothing.
 */
export async function reconcilePlatformSubscription(event: any): Promise<{ handled: string } | null> {
  const type = String(event?.type || '');
  const obj = event?.data?.object || {};
  const meta = obj?.metadata || {};
  if (meta.purpose !== 'platform_subscription') return null; // not a tier subscription

  if (type === 'checkout.session.completed') {
    const organizationId = String(meta.organizationId || obj.client_reference_id || '');
    const key = normalizeTierCode(meta.planCode);
    if (!organizationId) return { handled: 'checkout.session.completed:platform:no-org' };
    const reference = String(obj.id || '');
    // A paid session is uniquely identified by its id; replay-safe on that.
    const already = reference ? await prisma.platformPayment.findFirst({ where: { reference } }) : null;
    if (already) return { handled: 'checkout.session.completed:platform:replay' };

    const plan = key ? await prisma.platformPlan.findUnique({ where: { code: key } }) : null;
    const interval = String(meta.interval || 'MONTH').toUpperCase() === 'YEAR' ? 'YEAR' : 'MONTH';
    const trialDays = plan ? plan.trialDays : key ? PLATFORM_TIERS[key].trialDays : 0;
    const now = new Date();
    // A session configured with a trial leaves the tenant TRIALING until Stripe's
    // first invoice; otherwise coverage runs one full period from now.
    const amountPaid = Number(obj.amount_total ?? 0) / 100;
    const hadTrial = trialDays > 0 && amountPaid <= 0;
    const status = hadTrial ? 'TRIALING' : 'ACTIVE';
    const coverageEnd = hadTrial ? addDays(now, trialDays) : addDays(now, interval === 'YEAR' ? 365 : 30);

    await prisma.organization.update({
      where: { id: organizationId },
      data: {
        platformPlanId: plan?.id ?? null,
        status,
        isActive: true,
        trialEnd: hadTrial ? coverageEnd : null,
        currentPeriodEnd: hadTrial ? null : coverageEnd,
      },
    });
    if (amountPaid > 0) {
      await prisma.platformPayment.create({
        data: {
          organizationId,
          amount: round2(amountPaid),
          currency: String(obj.currency || 'usd').toUpperCase(),
          method: 'CARD',
          reference,
          periodCoveredUntil: coverageEnd,
        },
      });
    }
    await createAuditEvent({
      organizationId,
      action: 'ACCOUNT_PLAN_ASSIGNED',
      resourceType: 'ORGANIZATION',
      resourceId: organizationId,
      newValue: { source: 'stripe-checkout', planCode: key, interval, status, sessionId: reference },
    });
    return { handled: 'checkout.session.completed:platform' };
  }

  if (type === 'customer.subscription.deleted') {
    const organizationId = String(meta.organizationId || '');
    if (organizationId) {
      await prisma.organization.update({ where: { id: organizationId }, data: { status: 'CANCELLED', canceledAt: new Date() } });
      await createAuditEvent({ organizationId, action: 'ACCOUNT_CANCELLED', resourceType: 'ORGANIZATION', resourceId: organizationId, newValue: { source: 'stripe-webhook', subscriptionId: obj.id } });
    }
    return { handled: 'customer.subscription.deleted:platform' };
  }

  if (type === 'invoice.paid') {
    // Renewal: extend coverage to the invoice's new period end and reactivate.
    const organizationId = String(meta.organizationId || obj.subscription_details?.metadata?.organizationId || '');
    const lines = obj.lines?.data;
    const periodEnd = Array.isArray(lines) && lines.length
      ? lines[lines.length - 1]?.period?.end
      : undefined;
    if (organizationId && periodEnd) {
      await prisma.organization.update({
        where: { id: organizationId },
        data: { status: 'ACTIVE', isActive: true, trialEnd: null, currentPeriodEnd: new Date(Number(periodEnd) * 1000) },
      });
    }
    return { handled: 'invoice.paid:platform' };
  }

  return null;
}
