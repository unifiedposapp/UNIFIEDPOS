import type { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';

// ─── Automatic inventory-availability sync ──────────────────────────────────
// Keeps a product's persisted `availableForSale` flag in sync with live stock so
// the selling surfaces (POS, register scans, online storefront) automatically
// drop out-of-stock items and re-list anything replenished. Availability is
// derived purely from `InventoryBalance` quantities; nothing is ever deleted.

/** Quantity must exceed this to count as in stock (fractional retail guard). */
export const AVAILABILITY_EPSILON = 1e-6;

/** Types that are never stock-tracked, so never auto-hidden (matches globalTasks). */
export const NON_STOCKED_TYPES = new Set(['SERVICE', 'DIGITAL', 'GIFT_CARD', 'NON_INVENTORY']);

/**
 * Whether a product's sellability should follow stock levels.
 * A product is tracked when it is a stock-bearing type and hasn't opted out via
 * `trackInventory = false`.
 */
export function isStockTracked(type: string | null | undefined, trackInventory: boolean): boolean {
  if (!trackInventory) return false;
  return !NON_STOCKED_TYPES.has(String(type || 'PHYSICAL').toUpperCase());
}

/**
 * Pure availability computation: net sellable across all locations.
 * `available` = SUM(quantity - reserved) > epsilon. Non-tracked callers pass a
 * single-item result of `true` from `reconcileProduct*` instead.
 */
export function computeAvailability(balances: Array<{ quantity: number; reserved: number }>): boolean {
  const net = balances.reduce((sum, b) => sum + (Number(b.quantity) || 0) - (Number(b.reserved) || 0), 0);
  return net > AVAILABILITY_EPSILON;
}

interface ReconcileOptions {
  /** Restrict reconciliation to the originating tenant for tenant events. */
  organizationId?: string;
  /** Force recompute even when the org's auto-sync switch is off (admin sweeps). */
  force?: boolean;
  /** Read balances and write the flag on a caller's transaction client. */
  db?: Prisma.TransactionClient;
}

/* v8 ignore start */
// The two functions below are thin database orchestration (read → compute → write)
// around the pure `isStockTracked` / `computeAvailability` logic that carries the
// real decision risk. They are exercised end-to-end by the DB-gated suite rather
// than the coverage-scoped pure suite.
/**
 * Recompute and persist one product's `availableForSale`.
 * Returns true if the flag actually flipped. Honors the org's
 * `autoAvailabilitySync` switch unless `force` is set.
 */
export async function reconcileProductAvailability(productId: string, opts: ReconcileOptions = {}): Promise<boolean> {
  const db = opts.db ?? prisma;
  const product = await db.product.findFirst({
    where: { id: productId, organizationId: opts.organizationId },
    select: { id: true, organizationId: true, type: true, trackInventory: true, availableForSale: true },
  });
  if (!product) return false;

  if (!opts.force) {
    const settings = await db.storeSettings.findUnique({
      where: { organizationId: product.organizationId },
      select: { autoAvailabilitySync: true },
    });
    // Auto-sync off (no settings row defaults to on) → leave the flag untouched.
    if (settings && settings.autoAvailabilitySync === false) return false;
  }

  const tracked = isStockTracked(product.type, product.trackInventory);
  let available = true;
  if (tracked) {
    const balances = await db.inventoryBalance.findMany({
      where: { productId: product.id, location: { organizationId: product.organizationId } },
      select: { quantity: true, reserved: true },
    });
    available = computeAvailability(balances);
  }

  if (available === product.availableForSale) return false;
  await db.product.update({
    where: { id: product.id, organizationId: product.organizationId },
    data: { availableForSale: available },
  });
  return true;
}

interface OrgSweepResult {
  checked: number;
  hidden: number;
  revealed: number;
}

/**
 * Bulk sweep across every product in an org (or all orgs when omitted),
 * recomputing `availableForSale`. Used for one-time backfill and the on-demand
 * "reconcile now across the board" action. Always forces (explicit admin intent).
 */
export async function reconcileOrgAvailability(orgId?: string): Promise<OrgSweepResult> {
  const products = await prisma.product.findMany({
    where: orgId ? { organizationId: orgId } : undefined,
    select: { id: true, organizationId: true, type: true, trackInventory: true, availableForSale: true },
    take: 50_000,
  });

  const result: OrgSweepResult = { checked: 0, hidden: 0, revealed: 0 };

  // Pre-aggregate balances for tracked products in one query per org slice.
  const trackedOrgs = new Map(products.filter((p) => isStockTracked(p.type, p.trackInventory)).map((p) => [p.id, p.organizationId]));
  const netByProduct = new Map<string, number>();
  if (trackedOrgs.size) {
    const balances = await prisma.inventoryBalance.findMany({
      where: { productId: { in: [...trackedOrgs.keys()] } },
      select: { productId: true, quantity: true, reserved: true, location: { select: { organizationId: true } } },
    });
    for (const b of balances) {
      if (b.location.organizationId !== trackedOrgs.get(b.productId)) continue;
      netByProduct.set(b.productId, (netByProduct.get(b.productId) || 0) + (Number(b.quantity) || 0) - (Number(b.reserved) || 0));
    }
  }

  for (const product of products) {
    result.checked += 1;
    const tracked = isStockTracked(product.type, product.trackInventory);
    const available = tracked ? (netByProduct.get(product.id) || 0) > AVAILABILITY_EPSILON : true;
    if (available === product.availableForSale) continue;
    await prisma.product.update({ where: { id: product.id }, data: { availableForSale: available } });
    if (available) result.revealed += 1;
    else result.hidden += 1;
  }

  return result;
}
/* v8 ignore stop */
