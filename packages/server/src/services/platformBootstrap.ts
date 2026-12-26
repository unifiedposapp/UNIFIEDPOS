// ─── PLATFORM BOOTSTRAP ──────────────────────────────────────────────────────
// Idempotent startup hooks that make the platform console usable without a
// destructive reseed. The live local database already holds demo data, so we
// cannot simply re-run seed.ts; instead these upsert the minimum platform
// records (a SUPER_ADMIN operator account and the default SaaS tiers) on boot.

import bcrypt from 'bcryptjs';
import { prisma } from '../db/client.js';

const isProduction = process.env.NODE_ENV === 'production';

// Development fallbacks. In production NOTHING is created unless the operator
// explicitly supplies both credentials via env, so we never bake a password
// into a real deployment.
const DEV_EMAIL = 'platform@unifiedpos.com';
const DEV_NAME = 'Platform Administrator';
const DEV_PASSWORD = 'Platform_2025';

// These two strings are public: they live in this file, in git history and in
// every deployment archive. Any account that still authenticates with the
// fallback password is therefore unprotected, whatever environment it runs in.
export const PUBLISHED_DEV_OPERATOR_EMAIL = DEV_EMAIL;
export const PUBLISHED_DEV_OPERATOR_PASSWORD = DEV_PASSWORD;

/** True when `hash` is the password this file publishes as the dev fallback. */
export async function usesPublishedOperatorPassword(hash?: string | null): Promise<boolean> {
  if (!hash) return false;
  try {
    return await bcrypt.compare(PUBLISHED_DEV_OPERATOR_PASSWORD, hash);
  } catch {
    return false;
  }
}

/**
 * Ensure a single SUPER_ADMIN account exists. Upserts by email, so it is safe
 * to call on every boot. Returns the email when an account is present/created,
 * or null when production has no configured credentials (a deliberate no-op).
 *
 * When PLATFORM_ADMIN_PASSWORD *is* supplied it is authoritative: the stored
 * hash is rewritten whenever it no longer matches. That makes rotation a
 * restart rather than a database edit, which is the only path that closes an
 * account left on the published development fallback.
 */
export async function ensurePlatformAdmin(): Promise<string | null> {
  const email = process.env.PLATFORM_ADMIN_EMAIL || (!isProduction ? DEV_EMAIL : undefined);
  const password = process.env.PLATFORM_ADMIN_PASSWORD || (!isProduction ? DEV_PASSWORD : undefined);
  const name = process.env.PLATFORM_ADMIN_NAME || DEV_NAME;
  if (!email || !password) return null;

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    let data: Record<string, unknown> | null = null;
    if (existing.role !== 'SUPER_ADMIN') {
      data = { ...(data || {}), role: 'SUPER_ADMIN' };
      console.log(`[platform] promoted ${email} to SUPER_ADMIN`);
    }
    const matchesEnv = await bcrypt.compare(password, existing.password);
    if (!matchesEnv) {
      // Rotating the operator credential must invalidate the sessions signed
      // with the old one, exactly as a self-serve password change does.
      data = {
        ...(data || {}),
        password: await bcrypt.hash(password, 10),
        authVersion: { increment: 1 },
      };
      console.log(`[platform] reset SUPER_ADMIN password from PLATFORM_ADMIN_PASSWORD: ${email}`);
    }
    if (data) await prisma.user.update({ where: { id: existing.id }, data });
    return email;
  }

  await prisma.user.create({
    data: { email, name, password: await bcrypt.hash(password, 10), role: 'SUPER_ADMIN', isActive: true },
  });
  console.log(`[platform] created SUPER_ADMIN account: ${email}`);
  if (!isProduction) {
    console.log('[platform] (development default credentials — set PLATFORM_ADMIN_EMAIL / _PASSWORD to override)');
  }
  return email;
}

/**
 * Boot-time report on the platform's most privileged accounts. A SUPER_ADMIN
 * still authenticating with the fallback published in this file is a full
 * platform takeover for anyone who has the repository or a deployment archive,
 * so it is called out loudly. Password logins for such an account are refused
 * separately (see routes/auth.ts), which is what actually keeps them out.
 */
export async function auditOperatorCredentials(): Promise<string[]> {
  const operators = await prisma.user.findMany({
    where: { role: 'SUPER_ADMIN' },
    select: { id: true, email: true, password: true },
  });
  const flagged: string[] = [];
  for (const op of operators) {
    if (await usesPublishedOperatorPassword(op.password)) flagged.push(op.email);
  }
  if (flagged.length) {
    console.error(
      `[platform] CRITICAL: SUPER_ADMIN account(s) still use the password published in the repository: ${flagged.join(', ')}. ` +
        'Sign-ins for them are blocked. Set PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD to a private credential and restart.',
    );
  }
  return flagged;
}

// The default tiers the console offers tenants. Inserted only when the table is
// empty, so operator edits are never clobbered on restart.
const DEFAULT_PLANS = [
  { name: 'Starter', code: 'starter', priceMonthly: 39, trialDays: 14, features: ['1 location', 'Up to 2,000 SKUs', 'POS + receipts', 'Email support'] },
  { name: 'Growth', code: 'growth', priceMonthly: 119, trialDays: 14, features: ['3 locations', 'Unlimited SKUs', 'Inventory + purchasing', 'Loyalty & marketing', 'Priority support'] },
  { name: 'Scale', code: 'scale', priceMonthly: 299, trialDays: 14, features: ['Unlimited locations', 'Restaurant & storefront', 'Advanced analytics + AI', 'API & webhooks', 'Phone support'] },
  { name: 'Enterprise', code: 'enterprise', priceMonthly: 499, trialDays: 30, features: ['Everything in Scale', 'SSO / SCIM', 'Fiscalisation & multi-region', 'Dedicated success manager', '99.9% SLA'] },
];

/** Seed the default SaaS tiers if none exist yet. Idempotent. */
export async function ensureDefaultPlatformPlans(): Promise<number> {
  const count = await prisma.platformPlan.count();
  if (count > 0) return 0;
  await prisma.platformPlan.createMany({
    data: DEFAULT_PLANS.map((p) => ({
      name: p.name,
      code: p.code,
      priceMonthly: p.priceMonthly,
      interval: 'MONTH',
      trialDays: p.trialDays,
      features: JSON.stringify(p.features),
      active: true,
    })),
  });
  console.log(`[platform] seeded ${DEFAULT_PLANS.length} default platform plans`);
  return DEFAULT_PLANS.length;
}
