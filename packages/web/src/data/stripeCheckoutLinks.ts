// ─── Stripe Checkout Payment Links (Unified POS subscription tiers) ───────────
// Hosted Stripe Payment Links (buy.stripe.com/…) used as the KEYLESS fallback for
// self-serve SaaS signup. With STRIPE_SECRET_KEY set the app instead creates a
// programmatic Checkout Session server-side (POST /api/billing/checkout); these
// links are what that endpoint returns when the key is absent — so a card can be
// collected entirely on Stripe's hosted page with no server secret (PCI SAQ-A).
//
// Source: "UNIFIED POS SUBSCRIPTION STRIPE CHECKOUT LINKS" (Downloads, 2026-12-04).
// Keys are the lowercase plan `code`/name used by ensureDefaultPlatformPlans().
export const STRIPE_CHECKOUT_LINKS: Record<string, string> = {
  starter: 'https://buy.stripe.com/aFa00i9rGbwu7Dycb12kw0h',
  growth: 'https://buy.stripe.com/28E14mbzObwu7Dygrh2kw0i',
  scale: 'https://buy.stripe.com/00wbJ0fQ46caga43Ev2kw0j',
  enterprise: 'https://buy.stripe.com/4gM28q0Vabwu4rmcb12kw0k',
};

/** Collapse a plan name/code to the canonical tier key, or undefined if unknown. */
export function stripePlanCode(nameOrCode?: string | null): string | undefined {
  if (!nameOrCode) return undefined;
  const key = String(nameOrCode).toLowerCase().replace(/[\s_-]+/g, '').replace(/annual$/, '');
  return STRIPE_CHECKOUT_LINKS[key] ? key : undefined;
}

/** Resolve the Stripe checkout URL for a plan by name/code (annual variants included). */
export function stripeCheckoutLink(nameOrCode?: string | null): string | undefined {
  const key = stripePlanCode(nameOrCode);
  return key ? STRIPE_CHECKOUT_LINKS[key] : undefined;
}
