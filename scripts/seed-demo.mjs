#!/usr/bin/env node
/**
 * INVESTOR / PARTNER DEMO SEEDER — "Aurora & Co."
 * ─────────────────────────────────────────────────────────────────────────────
 * Creates one self-contained demo tenant with 90 days of believable trading
 * history so every screen in the product has something real on it: sales,
 * customers, loyalty, inventory, purchasing, labour, tips, finance, restaurant
 * service, fiscal records, the platform/agentic surfaces, and the security and
 * compliance logs.
 *
 * Design rules
 * ────────────
 * 1. ISOLATED. Everything is written under one fixed organization id
 *    (`DEMO_ORG_ID`). Other tenants in the same database are never touched, so
 *    this is safe to run against a database that also holds a real account.
 * 2. DETERMINISTIC. All randomness comes from a seeded mulberry32 PRNG, so two
 *    runs produce the same revenue, the same declines, the same low-stock list.
 *    A demo that changes numbers between rehearsals is a demo you cannot
 *    rehearse.
 * 3. IDEMPOTENT. The script wipes its own tenant (children first) and rebuilds
 *    it, so "reset before the meeting" is the same command as "seed".
 * 4. HONEST. This is demonstration data, not a claim about real customers.
 *    Emails use the reserved `.demo` TLD, phone numbers use the 555 range.
 *
 * Usage
 * ─────
 *   npm run demo:seed              # wipe the demo tenant and rebuild it
 *   npm run demo:verify            # sign in and confirm every screen has data
 *   npm run demo:seed -- --wipe    # remove the demo tenant only, write nothing
 *
 * Dates are anchored to the day you run it: "today" is today, and the 90 days
 * of history sit behind it. Re-run before a meeting and the numbers are fresh.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── env ─────────────────────────────────────────────────────────────────────
// Plain `node` does not read .env, and this script must be runnable with
// `node scripts/seed-demo.mjs` in environments without dotenv installed. Load
// the two files the server itself reads, never overriding what is already set
// (so `DATABASE_URL=... npm run demo:seed` still wins).
function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnv(path.join(ROOT, '.env'));
loadEnv(path.join(ROOT, 'packages', 'server', '.env'));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add it to .env or export it before running.');
  process.exit(1);
}

const prisma = new PrismaClient();

// ── identity ────────────────────────────────────────────────────────────────
// A fixed, UUID-shaped tenant id: the API validates ids as UUIDs in places, so
// it must look like one, but it is stable so re-runs address the same tenant.
const DEMO_ORG_ID = 'a0da0000-0000-4000-8000-000000000001';
const DEMO_PASSWORD = 'Aurora2026!';
const DEMO_DOMAIN = 'aurora.demo';

const USERS = [
  { email: `owner@${DEMO_DOMAIN}`, name: 'Marisol Vega', role: 'OWNER', position: 'Owner', department: 'Leadership', pin: '8642', rate: 48, commission: 0, number: 'AUR-001' },
  { email: `manager@${DEMO_DOMAIN}`, name: 'Devon Park', role: 'MANAGER', position: 'Store Manager', department: 'Operations', pin: '1357', rate: 32, commission: 0.5, number: 'AUR-002' },
  { email: `cashier@${DEMO_DOMAIN}`, name: 'Priya Raman', role: 'CASHIER', position: 'Senior Cashier', department: 'Retail', pin: '2468', rate: 21, commission: 1.5, number: 'AUR-003' },
  { email: `barista@${DEMO_DOMAIN}`, name: 'Luca Moretti', role: 'CASHIER', position: 'Barista', department: 'Café', pin: '3691', rate: 19.5, commission: 0.75, number: 'AUR-004' },
  { email: `tech@${DEMO_DOMAIN}`, name: 'Sam Okafor', role: 'MANAGER', position: 'Service Lead', department: 'Service', pin: '4826', rate: 27, commission: 0, number: 'AUR-005' },
];
const DEMO_EMAILS = USERS.map((u) => u.email);

// ── deterministic randomness ────────────────────────────────────────────────
// mulberry32: small, fast, and identical across platforms. The whole dataset
// hangs off this one constant.
const SEED = 20261111;
let rngState = SEED;

function rand() {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p) => rand() < p;
const int = (min, max) => Math.floor(rand() * (max - min + 1)) + min;
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

/** Pick from `[[value, weight], ...]` proportions. */
function weighted(entries) {
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let roll = rand() * total;
  for (const [value, weight] of entries) {
    roll -= weight;
    if (roll <= 0) return value;
  }
  return entries[entries.length - 1][0];
}

/** Money must land on exactly two decimals — Prisma rejects float noise on Decimal(10,2). */
const money = (n) => Math.round(n * 100) / 100;
const d = (n) => money(n).toFixed(2);
/** Quantities are Float in the schema; three decimals matches the weighed-goods rule. */
const qty = (n) => Math.round(n * 1000) / 1000;

// ── time ────────────────────────────────────────────────────────────────────
const NOW = new Date();
const HISTORY_DAYS = 90;

function dayStart(daysAgo) {
  const dt = new Date(NOW);
  dt.setHours(0, 0, 0, 0);
  dt.setDate(dt.getDate() - daysAgo);
  return dt;
}
/** A timestamp `daysAgo` days back at a given local hour/minute. */
function at(daysAgo, hour, minute = 0) {
  const dt = dayStart(daysAgo);
  dt.setHours(hour, minute, 0, 0);
  return dt;
}
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600 * 1000);
const daysFromNow = (n) => new Date(NOW.getTime() + n * 86400 * 1000);

// ── presentation ────────────────────────────────────────────────────────────
const BRAND = {
  primary: '#7a4a2b',
  secondary: '#4e7a4e',
  accent: '#c2703f',
};

/**
 * Product thumbnails as inline SVG data URLs. The demo must survive a
 * conference wifi failure, so nothing is fetched from the network — a
 * monogram card is enough for the catalogue to look designed.
 */
function monogram(label, color) {
  const initials = label
    .replace(/[^A-Za-z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="#241a14"/>` +
    `</linearGradient></defs>` +
    `<rect width="240" height="240" fill="url(#g)"/>` +
    `<text x="120" y="146" font-family="Georgia,serif" font-size="78" fill="#fdf8f3" text-anchor="middle">${initials}</text>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// ── bulk insert ─────────────────────────────────────────────────────────────
// Postgres parameter limits (32,767 bind vars) make one createMany per ten
// thousand rows unsafe once the row is wide. Chunking keeps every statement
// well inside the limit.
async function bulk(delegate, rows, chunk = 400) {
  for (let i = 0; i < rows.length; i += chunk) {
    await delegate.createMany({ data: rows.slice(i, i + chunk) });
  }
  return rows.length;
}

// ════════════════════════════════════════════════════════════════════════════
// WIPE — remove ONLY this tenant, children before parents
// ════════════════════════════════════════════════════════════════════════════
async function wipe() {
  const orgFilter = { organizationId: DEMO_ORG_ID };

  // Collect the ids that non-org-scoped children hang off.
  const [orders, registers, employees, kitchenOrders, workOrders, quotes, purchaseOrders, balances, stockTransfers, stockCounts, rentalAgreements, roles] =
    await Promise.all([
      prisma.order.findMany({ where: orgFilter, select: { id: true } }),
      prisma.register.findMany({ where: orgFilter, select: { id: true } }),
      prisma.employee.findMany({ where: orgFilter, select: { id: true } }),
      prisma.kitchenOrder.findMany({ where: orgFilter, select: { id: true } }),
      prisma.workOrder.findMany({ where: orgFilter, select: { id: true } }),
      prisma.quote.findMany({ where: orgFilter, select: { id: true } }),
      prisma.purchaseOrder.findMany({ where: orgFilter, select: { id: true } }),
      prisma.inventoryBalance.findMany({ where: { location: { organizationId: DEMO_ORG_ID } }, select: { id: true } }),
      prisma.stockTransfer.findMany({ where: orgFilter, select: { id: true } }),
      prisma.stockCount.findMany({ where: orgFilter, select: { id: true } }),
      prisma.rentalAgreement.findMany({ where: orgFilter, select: { id: true } }),
      prisma.role.findMany({ where: orgFilter, select: { id: true } }),
    ]);

  const orderIds = orders.map((r) => r.id);
  const registerIds = registers.map((r) => r.id);
  const employeeIds = employees.map((r) => r.id);
  const kitchenIds = kitchenOrders.map((r) => r.id);
  const workOrderIds = workOrders.map((r) => r.id);
  const quoteIds = quotes.map((r) => r.id);
  const poIds = purchaseOrders.map((r) => r.id);
  const balanceIds = balances.map((r) => r.id);
  const transferIds = stockTransfers.map((r) => r.id);
  const countIds = stockCounts.map((r) => r.id);
  const rentalIds = rentalAgreements.map((r) => r.id);
  const roleIds = roles.map((r) => r.id);

  const payments = orderIds.length
    ? await prisma.payment.findMany({ where: { orderId: { in: orderIds } }, select: { id: true } })
    : [];
  const paymentIds = payments.map((r) => r.id);

  // Children with no organizationId column.
  await prisma.refund.deleteMany({ where: orgFilter });
  await prisma.paymentTransaction.deleteMany({ where: orgFilter });
  await prisma.settlementLine.deleteMany({ where: orgFilter });
  if (paymentIds.length) await prisma.payment.deleteMany({ where: { id: { in: paymentIds } } });
  if (kitchenIds.length) await prisma.kitchenOrderItem.deleteMany({ where: { kitchenOrderId: { in: kitchenIds } } });
  if (orderIds.length) {
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderTax.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderDiscount.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderFulfillment.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  }
  if (workOrderIds.length) await prisma.workOrderLine.deleteMany({ where: { workOrderId: { in: workOrderIds } } });
  if (quoteIds.length) await prisma.quoteLine.deleteMany({ where: { quoteId: { in: quoteIds } } });
  if (poIds.length) await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: { in: poIds } } });
  if (balanceIds.length) await prisma.inventoryMovement.deleteMany({ where: { balanceId: { in: balanceIds } } });
  if (transferIds.length) await prisma.stockTransferItem.deleteMany({ where: { transferId: { in: transferIds } } });
  if (countIds.length) await prisma.stockCountItem.deleteMany({ where: { countId: { in: countIds } } });
  if (rentalIds.length) await prisma.rentalLine.deleteMany({ where: { agreementId: { in: rentalIds } } });
  if (registerIds.length) await prisma.registerSession.deleteMany({ where: { registerId: { in: registerIds } } });
  if (employeeIds.length) await prisma.timeEntry.deleteMany({ where: { employeeId: { in: employeeIds } } });
  // EmployeeLocation points at both Employee and Location, so it has to go
  // before either of them is removed. It carries no organizationId, so the
  // employee ids are the handle.
  if (employeeIds.length) await prisma.employeeLocation.deleteMany({ where: { employeeId: { in: employeeIds } } });
  if (roleIds.length) await prisma.rolePermission.deleteMany({ where: { roleId: { in: roleIds } } });

  // Everything else carries organizationId. Ordered so no FK is pointing at a
  // row we are about to remove.
  const orgScoped = [
    'settlementBatch', 'settlement', 'payout', 'chargeback', 'dispute',
    'kitchenOrder', 'workOrder', 'quote', 'purchaseOrder', 'replenishmentRun',
    'inventoryBatch', 'serialNumber', 'stockTransfer', 'stockCount',
    'loyaltyTransaction', 'loyaltyTier', 'loyaltyProgram',
    'customerProfile', 'customerPreference', 'customerEvent',
    'storeCredit', 'giftCard', 'customer',
    'shift', 'tip', 'commission', 'shiftSchedule', 'shiftSwapRequest',
    'timeOffRequest', 'employeeAvailability', 'tipPoolRule', 'tipDistribution', 'payrollRun',
    'expense', 'reconciliation', 'invoice', 'accountingEntry', 'businessEvent',
    'auditEvent', 'layaway', 'pushSubscription', 'reportDefinition', 'reportRun', 'securityEvent',
    'notification', 'notificationPreference', 'marketingEvent', 'campaign', 'coupon', 'promotion', 'reward',
    'restaurantTable', 'reservation', 'waitlistEntry', 'cateringOrder',
    'menuCategory', 'kitchenStation', 'recipe',
    'bundle', 'kit', 'compositeProduct', 'priceList',
    'product', 'category', 'brand', 'taxRule', 'supplier',
    'storeSettings', 'role', 'device', 'terminalReader', 'kioskSession',
    // Channel-mapping children point at a ChannelConnection, so they go first.
    'externalProductMapping', 'channelSyncLog', 'channelConnection',
    'integrationConnection', 'webhook', 'salesChannel', 'deliveryZone', 'storefront',
    'syncTransaction', 'paymentLink', 'fraudAlert', 'backorder', 'appointment',
    'rentalAgreement', 'fiscalDocument', 'fiscalDevice', 'railAccount',
    'agentMandate', 'meshFence', 'franchiseAgreement', 'royaltyAccrual',
    'appInstallation', 'benchmarkSnapshot', 'currencyRate',
    'subscriptionInvoice', 'subscription', 'subscriptionPlan',
    'customFieldValue', 'customFieldDefinition', 'verticalInstallation',
    'creditFacility', 'loanRepayment', 'breachIncident', 'complianceRecord', 'mediaAsset',
    'register', 'location', 'region', 'warehouse',
  ];

  // InventoryBalance is org-scoped through Location (no organizationId column),
  // and Product cannot be removed while a balance still points at it.
  await prisma.inventoryBalance.deleteMany({ where: { location: { organizationId: DEMO_ORG_ID } } });

  for (const model of orgScoped) {
    if (typeof prisma[model]?.deleteMany !== 'function') continue; // additive-schema guard
    await prisma[model].deleteMany({ where: orgFilter });
  }
  // Three tables hold inventory/catalogue children but carry no organizationId
  // of their own, so they are addressed through their parent relation. Deleting
  // them directly must happen before Product disappears.
  await prisma.modifier.deleteMany({
    where: { OR: [{ product: { organizationId: DEMO_ORG_ID } }, { modifierGroup: { organizationId: DEMO_ORG_ID } }] },
  });
  await prisma.modifierGroup.deleteMany({ where: orgFilter });
  await prisma.productVariant.deleteMany({ where: { product: { organizationId: DEMO_ORG_ID } } });
  await prisma.product.deleteMany({ where: orgFilter });
  await prisma.category.deleteMany({ where: orgFilter });
  await prisma.brand.deleteMany({ where: orgFilter });
  await prisma.taxRule.deleteMany({ where: orgFilter });
  await prisma.supplier.deleteMany({ where: orgFilter });

  // Employees → users → tenant.
  await prisma.employee.deleteMany({ where: orgFilter });
  await prisma.user.deleteMany({ where: { email: { in: DEMO_EMAILS } } });
  await prisma.organization.deleteMany({ where: { id: DEMO_ORG_ID } });
}

// ════════════════════════════════════════════════════════════════════════════
// CATALOGUE
// ════════════════════════════════════════════════════════════════════════════
const CATEGORIES = [
  { key: 'home', name: 'Home & Ceramics', description: 'Hand-thrown stoneware and small-batch textiles', color: '#c2703f', sortOrder: 1 },
  { key: 'pantry', name: 'Pantry', description: 'Single-origin, small-producer staples', color: '#8a6d3b', sortOrder: 2 },
  { key: 'garden', name: 'Garden', description: 'Tools and living things for small spaces', color: '#4e7a4e', sortOrder: 3 },
  { key: 'cafe', name: 'Café', description: 'Counter service, pastries and all-day plates', color: '#b5651d', sortOrder: 4 },
  { key: 'services', name: 'Services', description: 'Workshops, wrapping and private events', color: '#3f5d8a', sortOrder: 5 },
];

/**
 * `[name, sku, price, cost, categoryKey, style, extra]`
 * style picks the swatch colour of the generated thumbnail.
 */
const CATALOG = [
  ['Hand-thrown Mug', 'AUR-HM-01', 28.0, 9.5, 'home', '#c2703f'],
  ['Speckled Bowl', 'AUR-HM-02', 34.0, 12.0, 'home', '#a8571f'],
  ['Stoneware Vase', 'AUR-HM-03', 62.0, 21.0, 'home', '#8d5b3a'],
  ['Linen Table Runner', 'AUR-HM-04', 48.0, 17.0, 'home', '#b08a5e'],
  ['Amber Soy Candle', 'AUR-HM-05', 26.0, 8.0, 'home', '#b5892f'],
  ['Oat Wool Throw', 'AUR-HM-06', 128.0, 46.0, 'home', '#8a7a63'],
  ['Oak Serving Board', 'AUR-HM-07', 74.0, 26.0, 'home', '#9a6a3d'],
  ['Ceramic Butter Keeper', 'AUR-HM-08', 42.0, 14.0, 'home', '#c98f5a'],

  ['Cold-Pressed Olive Oil 500ml', 'AUR-PN-01', 24.0, 9.0, 'pantry', '#6f7a3a'],
  ['Wildflower Honey 12oz', 'AUR-PN-02', 18.0, 6.5, 'pantry', '#c99a2e'],
  ['Fig & Rosemary Preserve', 'AUR-PN-03', 14.0, 4.8, 'pantry', '#7a3f4a'],
  ['Single-Origin Coffee 12oz', 'AUR-PN-04', 22.0, 8.2, 'pantry', '#5a3b28'],
  ['Herbal Tea Sampler', 'AUR-PN-05', 19.0, 6.0, 'pantry', '#4e7a4e'],
  ['Sea Salt Chocolate Bar', 'AUR-PN-06', 9.5, 3.2, 'pantry', '#4a2f22'],
  ['Aged Cheddar', 'AUR-PN-07', 32.0, 18.0, 'pantry', '#d3a03c', { uom: 'KG', weighed: true, plu: '2107' }],
  ['Heirloom Tomatoes', 'AUR-PN-08', 9.5, 5.2, 'pantry', '#a83a2a', { uom: 'KG', weighed: true, plu: '2108' }],
  ['House Blend Beans', 'AUR-PN-09', 14.0, 6.4, 'pantry', '#3f2a1d', { uom: 'KG', weighed: true, plu: '2109' }],
  ['Whole Milk', 'AUR-PN-10', 2.4, 1.1, 'pantry', '#c9c3b4', { uom: 'KG', weighed: true, plu: '2110' }],

  ['Terracotta Pot 8in', 'AUR-GD-01', 22.0, 7.0, 'garden', '#b05e35'],
  ['Herb Seed Kit', 'AUR-GD-02', 16.0, 5.0, 'garden', '#4e7a4e'],
  ['Copper Trowel', 'AUR-GD-03', 38.0, 13.0, 'garden', '#a4622f'],
  ['Galvanized Watering Can', 'AUR-GD-04', 54.0, 19.0, 'garden', '#6b7276'],
  ['Olive Tree Sapling', 'AUR-GD-05', 89.0, 34.0, 'garden', '#5c7a44'],
  ['Bonsai Starter', 'AUR-GD-06', 46.0, 16.0, 'garden', '#456b45'],

  ['Espresso', 'AUR-CF-01', 3.5, 0.7, 'cafe', '#4a2f22'],
  ['Flat White', 'AUR-CF-02', 4.75, 1.0, 'cafe', '#8a6a4f'],
  ['Cold Brew', 'AUR-CF-03', 5.25, 1.1, 'cafe', '#3b2a1e'],
  ['Matcha Latte', 'AUR-CF-04', 5.5, 1.4, 'cafe', '#5f7d3a'],
  ['Butter Croissant', 'AUR-CF-05', 4.5, 1.3, 'cafe', '#c9962f'],
  ['Sourdough Loaf', 'AUR-CF-06', 8.5, 2.4, 'cafe', '#a9743a'],
  ['Avocado Toast', 'AUR-CF-07', 12.5, 3.6, 'cafe', '#6e8f3f'],
  ['Seasonal Grain Bowl', 'AUR-CF-08', 15.5, 4.8, 'cafe', '#8a7a3a'],
  ['Tomato Soup', 'AUR-CF-09', 9.5, 2.9, 'cafe', '#a83a2a'],
  ['Lemon Olive Oil Cake', 'AUR-CF-10', 6.5, 1.9, 'cafe', '#c9b24a'],

  ['Gift Wrapping', 'AUR-SV-01', 5.0, 0.5, 'services', '#3f5d8a', { type: 'SERVICE' }],
  ['Pottery Workshop (2h)', 'AUR-SV-02', 65.0, 15.0, 'services', '#3f5d8a', { type: 'SERVICE' }],
  ['Private Event Catering', 'AUR-SV-03', 45.0, 18.0, 'services', '#3f5d8a', { type: 'SERVICE' }],

  ['Sonoma Pinot Noir 750ml', 'AUR-WN-01', 42.0, 19.0, 'pantry', '#5a1f2e', { ageRestricted: true, minAge: 21 }],

  // Deliberately slow movers: on the shelf, never in a basket. A dead-stock
  // report with nothing in it cannot demonstrate why you would buy one.
  ['Yuzu Marmalade 8oz', 'AUR-PN-11', 16.5, 6.9, 'pantry', '#b8912f', { dormant: true }],
  ['Ceramic Incense Holder', 'AUR-HM-09', 22.0, 7.5, 'home', '#8f7f6e', { dormant: true }],
  ['Heirloom Seed Tin', 'AUR-GD-07', 28.0, 10.0, 'garden', '#6b7f4e', { dormant: true }],
];

const CAFE_SKUS = new Set(CATALOG.filter((p) => p[4] === 'cafe').map((p) => p[1]));

// ════════════════════════════════════════════════════════════════════════════
// SEED
// ════════════════════════════════════════════════════════════════════════════
const args = process.argv.slice(2);
const WIPE_ONLY = args.includes('--wipe');

async function main() {
  const started = Date.now();

  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PROD_DEMO_SEED !== 'true') {
    console.error(
      'Refusing to seed a demo tenant: NODE_ENV=production.\n' +
        'This creates a demo account with a published password.\n' +
        'Re-run with ALLOW_PROD_DEMO_SEED=true only on a deliberate demo deployment.'
    );
    process.exit(1);
  }

  console.log('Aurora & Co. — demo tenant');
  console.log(`  organization  ${DEMO_ORG_ID}`);
  console.log(`  anchor date   ${NOW.toISOString().slice(0, 10)}`);
  console.log(`  history       ${HISTORY_DAYS} days`);
  console.log('');

  await wipe();
  console.log('· removed any previous demo tenant');

  if (WIPE_ONLY) {
    console.log('· --wipe given, nothing written');
    await prisma.$disconnect();
    return;
  }

  // ── tenant ───────────────────────────────────────────────────────────────
  await prisma.organization.create({
    data: {
      id: DEMO_ORG_ID,
      name: 'Aurora & Co.',
      industry: 'RETAIL',
      currency: 'USD',
      taxRate: 8.5,
      phone: '+1 415-555-0142',
      email: `hello@${DEMO_DOMAIN}`,
      address: '418 Hayes Street, San Francisco, CA 94102',
      country: 'United States',
      countryCode: 'US',
      status: 'ACTIVE',
      trialEnd: daysFromNow(180),
      currentPeriodEnd: daysFromNow(21),
    },
  });

  const region = await prisma.region.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Northern California',
      description: 'Bay Area trading region',
      type: 'CUSTOM',
      continent: 'North America',
      subregion: 'Western United States',
      countries: ['US'],
      countryCount: 1,
    },
  });

  const flagship = await prisma.location.create({
    data: {
      organizationId: DEMO_ORG_ID,
      regionId: region.id,
      name: 'Aurora Hayes Valley',
      address: '418 Hayes Street, San Francisco, CA 94102',
      phone: '+1 415-555-0142',
    },
  });
  const harbour = await prisma.location.create({
    data: {
      organizationId: DEMO_ORG_ID,
      regionId: region.id,
      name: 'Aurora Ferry Building',
      address: '1 Ferry Building, San Francisco, CA 94111',
      phone: '+1 415-555-0177',
    },
  });
  const warehouseLoc = await prisma.location.create({
    data: {
      organizationId: DEMO_ORG_ID,
      regionId: region.id,
      name: 'Aurora Central Kitchen',
      address: '2200 Mandela Parkway, Oakland, CA 94607',
      phone: '+1 510-555-0138',
    },
  });

  await prisma.warehouse.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Oakland Distribution',
      address: '2200 Mandela Parkway, Oakland, CA 94607',
      phone: '+1 510-555-0138',
      manager: 'Devon Park',
    },
  });

  await prisma.storeSettings.create({
    data: {
      organizationId: DEMO_ORG_ID,
      storeName: 'Aurora & Co.',
      tagline: 'Objects for a slower table.',
      businessDescription:
        'Aurora & Co. is a neighbourhood housewares studio and café: hand-thrown ceramics, small-producer pantry staples, and a counter that serves the block from morning to close.',
      website: 'https://aurora.example',
      phone: '+1 415-555-0142',
      phoneDialCode: '+1',
      email: `hello@${DEMO_DOMAIN}`,
      receiptFooter: 'Thank you — bring the mug back for a free refill on Mondays.',
      address: '418 Hayes Street',
      city: 'San Francisco',
      state: 'CA',
      postalCode: '94102',
      country: 'United States',
      countryCode: 'US',
      timezone: 'America/Los_Angeles',
      currency: 'USD',
      taxId: 'US-CA-88-4410237',
      logoUrl: monogram('Aurora Co', BRAND.primary),
      coverUrl: monogram('Aurora', BRAND.accent),
      brandPrimaryColor: BRAND.primary,
      brandSecondaryColor: BRAND.secondary,
      socialLinks: { instagram: 'https://instagram.com/aurora.example', tiktok: 'https://tiktok.com/@aurora.example' },
      dataRetentionDays: 730,
      registerIdleLockMinutes: 5,
      ageVerificationEnabled: true,
      ageVerificationMinAge: 21,
      ageVerificationRequireId: true,
    },
  });

  const standardTax = await prisma.taxRule.create({
    data: { organizationId: DEMO_ORG_ID, name: 'CA Sales Tax 8.5%', rate: 8.5 },
  });
  await prisma.taxRule.create({
    data: { organizationId: DEMO_ORG_ID, name: 'Prepared Food 8.5%', rate: 8.5 },
  });
  await prisma.taxRule.create({
    data: { organizationId: DEMO_ORG_ID, name: 'Exempt Services', rate: 0 },
  });

  // ── people & roles ───────────────────────────────────────────────────────
  // One hash for the shared demo password (bcrypt cost 10 matches production
  // hashing); PINs are hashed individually because they differ per person.
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

  const roleRows = await Promise.all(
    ['OWNER', 'MANAGER', 'CASHIER'].map((name) =>
      prisma.role.create({
        data: {
          organizationId: DEMO_ORG_ID,
          name,
          description: `${name.charAt(0)}${name.slice(1).toLowerCase()} role`,
          isSystem: true,
        },
      })
    )
  );
  const roleByName = Object.fromEntries(roleRows.map((r) => [r.name, r]));

  // Permission matrix: the /permissions screen is only convincing when the
  // roles differ, so CASHIER is deliberately narrower than MANAGER.
  const RESOURCES = ['ORDER', 'PAYMENT', 'PRODUCT', 'INVENTORY', 'CUSTOMER', 'EMPLOYEE', 'REPORT', 'SETTINGS', 'AUDIT'];
  const ACTIONS = ['READ', 'CREATE', 'UPDATE', 'DELETE', 'REFUND', 'DISCOUNT'];
  const GRANTS = {
    OWNER: () => true,
    MANAGER: (res, act) => !(res === 'SETTINGS' && act === 'DELETE') && !(res === 'AUDIT' && act !== 'READ'),
    CASHIER: (res, act) =>
      (res === 'ORDER' && ['READ', 'CREATE', 'UPDATE'].includes(act)) ||
      (res === 'PAYMENT' && ['READ', 'CREATE'].includes(act)) ||
      (res === 'PRODUCT' && act === 'READ') ||
      (res === 'CUSTOMER' && ['READ', 'CREATE', 'UPDATE'].includes(act)) ||
      (res === 'INVENTORY' && act === 'READ') ||
      (res === 'REPORT' && act === 'READ'),
  };

  let permissionCount = 0;
  for (const resource of RESOURCES) {
    for (const action of ACTIONS) {
      const permission = await prisma.permission.upsert({
        where: { resource_action: { resource, action } },
        update: {},
        create: { resource, action, description: `${action} ${resource.toLowerCase()}` },
        select: { id: true },
      });
      permissionCount++;
      const links = [];
      for (const [roleName, grant] of Object.entries(GRANTS)) {
        if (grant(resource, action)) links.push({ roleId: roleByName[roleName].id, permissionId: permission.id });
      }
      if (links.length) await prisma.rolePermission.createMany({ data: links, skipDuplicates: true });
    }
  }

  const employees = [];
  for (const u of USERS) {
    const user = await prisma.user.create({
      data: { email: u.email, password: passwordHash, name: u.name, role: u.role, isActive: true },
    });
    const employee = await prisma.employee.create({
      data: {
        organizationId: DEMO_ORG_ID,
        userId: user.id,
        roleId: roleByName[u.role === 'OWNER' ? 'OWNER' : u.role === 'MANAGER' ? 'MANAGER' : 'CASHIER'].id,
        employeeNumber: u.number,
        department: u.department,
        position: u.position,
        hourlyRate: d(u.rate),
        commissionRate: d(u.commission),
        registerPin: await bcrypt.hash(u.pin, 10),
        pinUpdatedAt: daysFromNow(-30),
        isActive: true,
      },
    });
    await prisma.employeeLocation.createMany({
      data: [
        { employeeId: employee.id, locationId: flagship.id },
        ...(u.email.includes('barista') || u.email.includes('manager')
          ? [{ employeeId: employee.id, locationId: harbour.id }]
          : []),
      ],
    });
    employees.push({ ...employee, email: u.email, name: u.name, position: u.position, rate: u.rate });
  }
  const [owner, manager, cashier, barista, tech] = employees;

  // ── registers ────────────────────────────────────────────────────────────
  const tillMain = await prisma.register.create({
    data: { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Front Counter', status: 'OPEN' },
  });
  const tillStudio = await prisma.register.create({
    data: { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Studio Desk', status: 'CLOSED' },
  });
  const tillCafe = await prisma.register.create({
    data: { organizationId: DEMO_ORG_ID, locationId: harbour.id, name: 'Café Bar', status: 'CLOSED' },
  });

  await prisma.device.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, registerId: tillMain.id, name: 'Hayes iPad 1', type: 'POS_TERMINAL', status: 'ONLINE', lastSyncAt: hoursAgo(1), lastHeartbeatAt: hoursAgo(0.1), softwareVersion: '4.8.2', configVersion: '2026.11' },
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Studio Kiosk', type: 'KIOSK', status: 'ONLINE', lastSyncAt: hoursAgo(3), lastHeartbeatAt: hoursAgo(0.2), softwareVersion: '4.8.2' },
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Kitchen Display A', type: 'KITCHEN_DISPLAY', status: 'ONLINE', lastHeartbeatAt: hoursAgo(0.1), softwareVersion: '4.8.2' },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, registerId: tillCafe.id, name: 'Ferry Counter iPad', type: 'POS_TERMINAL', status: 'ONLINE', lastSyncAt: hoursAgo(2), lastHeartbeatAt: hoursAgo(0.1), softwareVersion: '4.8.2' },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, name: 'Bar Handheld', type: 'MOBILE', status: 'ONLINE', lastSyncAt: hoursAgo(0.5), lastHeartbeatAt: hoursAgo(0.1), softwareVersion: '4.8.2' },
      { organizationId: DEMO_ORG_ID, locationId: warehouseLoc.id, name: 'Receiving Scanner', type: 'MOBILE', status: 'MAINTENANCE', lastSyncAt: hoursAgo(52), lastHeartbeatAt: hoursAgo(40), softwareVersion: '4.7.9' },
    ],
  });

  console.log(`· tenant, ${employees.length} staff, 3 locations, ${roleRows.length} roles, ${permissionCount} permissions`);

  // ── catalogue ────────────────────────────────────────────────────────────
  const categories = {};
  for (const c of CATEGORIES) {
    categories[c.key] = await prisma.category.create({
      data: { organizationId: DEMO_ORG_ID, name: c.name, description: c.description, color: c.color, sortOrder: c.sortOrder },
    });
  }

  const brandHouse = await prisma.brand.create({
    data: { organizationId: DEMO_ORG_ID, name: 'Aurora Studio', description: 'Made in-house in the Hayes Valley studio' },
  });
  const brandPantry = await prisma.brand.create({
    data: { organizationId: DEMO_ORG_ID, name: 'Aurora Pantry', description: 'Sourced from small producers within 200 miles' },
  });

  const products = [];
  for (const [name, sku, price, cost, catKey, color, extra = {}] of CATALOG) {
    const product = await prisma.product.create({
      data: {
        organizationId: DEMO_ORG_ID,
        name,
        sku,
        barcode: `00${sku.replace(/[^0-9]/g, '').padEnd(10, '0').slice(0, 10)}`,
        description: `${name} from the ${CATEGORIES.find((c) => c.key === catKey).name.toLowerCase()} range.`,
        type: extra.type || 'PHYSICAL',
        price: d(price),
        costPrice: d(cost),
        categoryId: categories[catKey].id,
        brandId: catKey === 'pantry' ? brandPantry.id : catKey === 'home' ? brandHouse.id : null,
        taxRuleId: standardTax.id,
        imageUrl: monogram(name, color),
        unitOfMeasure: extra.uom || 'EACH',
        isWeighed: Boolean(extra.weighed),
        plu: extra.plu || null,
        ageRestricted: Boolean(extra.ageRestricted),
        minAge: extra.minAge || null,
        isActive: true,
      },
    });
    products.push({ ...product, priceNum: price, costNum: cost, catKey, color, dormant: Boolean(extra.dormant) });
  }
  const bySku = Object.fromEntries(products.map((p) => [p.sku, p]));
  // Dormant lines are stocked but never sold, so the trading history stays
  // honest and the dead-stock report has a real finding.
  const sellable = products.filter((p) => !p.dormant);
  const cafeProducts = sellable.filter((p) => p.catKey === 'cafe');
  const retailProducts = sellable.filter((p) => p.catKey !== 'cafe' && p.type !== 'SERVICE');

  // Café options: sizes, milk and extras drive the modifier pickers in the POS.
  const sizeGroup = await prisma.modifierGroup.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Size',
      minSelect: 1,
      maxSelect: 1,
      modifiers: { create: [{ name: 'Small', priceAdj: d(-0.5) }, { name: 'Regular', priceAdj: d(0) }, { name: 'Large', priceAdj: d(0.9) }] },
    },
  });
  const milkGroup = await prisma.modifierGroup.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Milk',
      minSelect: 0,
      maxSelect: 1,
      modifiers: {
        create: [
          { name: 'Whole', priceAdj: d(0) },
          { name: 'Oat', priceAdj: d(0.75) },
          { name: 'Almond', priceAdj: d(0.75) },
          { name: 'Skim', priceAdj: d(0) },
        ],
      },
    },
  });
  await prisma.modifierGroup.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Extras',
      minSelect: 0,
      maxSelect: 3,
      modifiers: {
        create: [
          { name: 'Extra shot', priceAdj: d(1.0) },
          { name: 'Vanilla syrup', priceAdj: d(0.75) },
          { name: 'Extra avocado', priceAdj: d(2.5) },
        ],
      },
    },
  });
  void sizeGroup;
  void milkGroup;

  // Café modifier attachments (per-product, so the till only offers sane combos).
  const hotDrinks = cafeProducts.filter((p) => ['AUR-CF-01', 'AUR-CF-02', 'AUR-CF-04'].includes(p.sku));
  for (const drink of hotDrinks) {
    await prisma.modifier.createMany({
      data: [
        { productId: drink.id, name: 'Extra shot', priceAdj: d(1.0) },
        { productId: drink.id, name: 'Oat milk', priceAdj: d(0.75) },
      ],
    });
  }

  // Variants for the pieces that genuinely come in sizes.
  const mug = bySku['AUR-HM-01'];
  await prisma.productVariant.createMany({
    data: [
      { productId: mug.id, name: 'Size', value: '8oz', priceAdj: d(-4), sku: 'AUR-HM-01-S' },
      { productId: mug.id, name: 'Size', value: '12oz', priceAdj: d(0), sku: 'AUR-HM-01-M' },
      { productId: mug.id, name: 'Size', value: '16oz', priceAdj: d(6), sku: 'AUR-HM-01-L' },
    ],
  });

  // Price lists: a wholesale table and a members' table give /pricing real rows.
  const wholesale = await prisma.priceList.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Wholesale — Trade',
      description: '40% off retail for stockists ordering 12+ units',
      type: 'WHOLESALE',
      startDate: daysFromNow(-120),
      isActive: true,
    },
  });
  const members = await prisma.priceList.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Studio Members',
      description: '10% off ceramics for workshop members',
      type: 'VIP',
      startDate: daysFromNow(-60),
      isActive: true,
    },
  });
  await prisma.priceListItem.createMany({
    data: products
      .filter((p) => p.catKey === 'home')
      .flatMap((p) => [
        { priceListId: wholesale.id, productId: p.id, price: d(p.priceNum * 0.6) },
        { priceListId: members.id, productId: p.id, price: d(p.priceNum * 0.9) },
      ]),
  });

  // ── inventory ────────────────────────────────────────────────────────────
  // Opening balances: flagship holds the shop floor, harbour the café, the
  // central kitchen the bulk. Six lines are deliberately below their reorder
  // point so /inventory has a live exception list on arrival.
  const LOW_STOCK_SKUS = new Set(['AUR-HM-03', 'AUR-PN-02', 'AUR-GD-05', 'AUR-WN-01', 'AUR-PN-07', 'AUR-CF-06']);
  const balanceRows = [];
  const balanceByKey = new Map();

  for (const product of retailProducts) {
    const base = product.catKey === 'pantry' ? int(18, 90) : int(6, 40);
    const shop = LOW_STOCK_SKUS.has(product.sku) ? int(0, 3) : base;
    const ferry = product.catKey === 'pantry' || product.catKey === 'cafe' ? int(4, 26) : int(0, 8);
    const central = int(30, 180);
    for (const [location, quantity] of [
      [flagship, shop],
      [harbour, ferry],
      [warehouseLoc, central],
    ]) {
      const reorder = location.id === warehouseLoc.id ? Math.round(base * 2) : Math.max(4, Math.round(base * 0.35));
      const row = {
        productId: product.id,
        locationId: location.id,
        quantity: qty(quantity),
        reserved: qty(chance(0.15) ? int(1, 3) : 0),
        damaged: qty(chance(0.08) ? 1 : 0),
        reorderPoint: reorder,
      };
      balanceRows.push(row);
      balanceByKey.set(`${product.id}:${location.id}`, row);
    }
  }
  // Café perishables are held at the harbour counter in kilos.
  for (const product of cafeProducts) {
    balanceRows.push({
      productId: product.id,
      locationId: harbour.id,
      quantity: qty(int(40, 140)),
      reorderPoint: 30,
      reserved: 0,
      damaged: 0,
    });
  }
  // Dormant lines sit in the back warehouse, bought once and never sold. Their
  // only movement is an old receipt, which is what ages them into dead stock.
  const dormantProducts = products.filter((p) => p.dormant);
  const dormantIds = new Set(dormantProducts.map((p) => p.id));
  for (const product of dormantProducts) {
    balanceRows.push({
      productId: product.id,
      locationId: warehouseLoc.id,
      quantity: qty(int(24, 60)),
      reorderPoint: 10,
      reserved: 0,
      damaged: 0,
    });
  }
  await bulk(prisma.inventoryBalance, balanceRows);

  const storedBalances = await prisma.inventoryBalance.findMany({
    where: { location: { organizationId: DEMO_ORG_ID } },
    select: { id: true, productId: true, locationId: true, quantity: true },
  });
  const movementRows = [];
  for (const balance of storedBalances.filter((b) => !dormantIds.has(b.productId)).slice(0, 120)) {
    movementRows.push({
      balanceId: balance.id,
      type: 'PURCHASE',
      quantity: qty(int(10, 60)),
      reference: 'PO-OPENING',
      notes: 'Opening balance at tenant setup',
      performedBy: manager.id,
      createdAt: at(HISTORY_DAYS, 9, 30),
    });
    if (chance(0.5)) {
      movementRows.push({
        balanceId: balance.id,
        type: 'COUNT',
        quantity: qty(-int(1, 3)),
        reference: 'CYCLE-COUNT',
        notes: 'Quarterly cycle count adjustment',
        performedBy: cashier.id,
        createdAt: at(int(5, 40), 19, 15),
      });
    }
  }
  // The dormant lines get one receipt, 155 days back, and nothing since.
  for (const balance of storedBalances.filter((b) => dormantIds.has(b.productId))) {
    movementRows.push({
      balanceId: balance.id,
      type: 'PURCHASE',
      quantity: qty(int(24, 60)),
      reference: 'PO-OPENING',
      notes: 'Seasonal buy that never found its customer',
      performedBy: manager.id,
      createdAt: at(155, 10, 15),
    });
  }
  await bulk(prisma.inventoryMovement, movementRows);

  // Batches + serials for the perishables and the high-value pieces.
  const batchTargets = [
    bySku['AUR-PN-07'],
    bySku['AUR-PN-08'],
    bySku['AUR-PN-09'],
    bySku['AUR-WN-01'],
  ].filter(Boolean);
  const batches = [];
  for (const [i, product] of batchTargets.entries()) {
    batches.push({
      organizationId: DEMO_ORG_ID,
      productId: product.id,
      locationId: i === 3 ? flagship.id : harbour.id,
      batchNumber: `LOT-${2026}${String(10 + i).padStart(2, '0')}`,
      expirationDate: daysFromNow(i === 3 ? 400 : int(6, 45)),
      quantity: int(12, 40),
      remaining: int(4, 20),
      unitCost: d(product.costNum),
      receivedAt: at(int(3, 25), 8, 45),
      status: 'ACTIVE',
    });
  }
  await prisma.inventoryBatch.createMany({ data: batches });

  const serialTargets = retailProducts.filter((p) => p.priceNum >= 60).slice(0, 2);
  const serialRows = [];
  for (const product of serialTargets) {
    for (let i = 0; i < 4; i++) {
      serialRows.push({
        organizationId: DEMO_ORG_ID,
        productId: product.id,
        serial: `${product.sku}-SN${String(1001 + i)}`,
        status: i === 0 ? 'SOLD' : 'IN_STOCK',
        locationId: flagship.id,
      });
    }
  }
  await prisma.serialNumber.createMany({ data: serialRows });

  console.log(`· catalogue: ${products.length} products, ${balanceRows.length} stock balances, ${movementRows.length} movements`);

  // ── recipes (food cost) ──────────────────────────────────────────────────
  const beanProduct = bySku['AUR-PN-09'];
  const milkProduct = bySku['AUR-PN-10'];
  const recipeSpecs = [
    { sku: 'AUR-CF-02', yield: 1, lines: [[beanProduct, 0.018], [milkProduct, 0.16]] },
    { sku: 'AUR-CF-01', yield: 1, lines: [[beanProduct, 0.02]] },
    { sku: 'AUR-CF-04', yield: 1, lines: [[milkProduct, 0.18]] },
  ];
  for (const spec of recipeSpecs) {
    const product = bySku[spec.sku];
    if (!product) continue;
    await prisma.recipe.create({
      data: {
        organizationId: DEMO_ORG_ID,
        productId: product.id,
        name: `${product.name} build`,
        yieldQty: spec.yield,
        yieldUnit: 'EACH',
        targetFoodCostPct: d(18),
        lines: {
          create: spec.lines.map(([component, quantity], idx) => ({
            componentProductId: component.id,
            quantity: qty(quantity),
            unit: component.unitOfMeasure,
            wastePct: d(idx === 0 ? 3 : 1),
            sortOrder: idx,
          })),
        },
      },
    });
  }

  await seedSales({ flagship, harbour, warehouseLoc, tillMain, tillStudio, tillCafe, owner, manager, cashier, barista, tech, products, cafeProducts, retailProducts, categories });

  console.log(`\nDone in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`Sign in at http://localhost:5173 with owner@${DEMO_DOMAIN} / ${DEMO_PASSWORD}`);
  await prisma.$disconnect();
}

// ════════════════════════════════════════════════════════════════════════════
// SALES — customers, loyalty, promotions, floor plan, 90 days of trade
// ════════════════════════════════════════════════════════════════════════════
const FIRST = ['Amara', 'Ben', 'Camila', 'Dmitri', 'Elena', 'Femi', 'Grace', 'Hugo', 'Imani', 'Jonah', 'Keiko', 'Liam', 'Maya', 'Noor', 'Oscar', 'Priya', 'Quinn', 'Rosa', 'Sofia', 'Tariq', 'Uma', 'Viktor', 'Wren', 'Ximena', 'Yusuf', 'Zoe', 'Alice', 'Bruno', 'Clara', 'Diego', 'Esme', 'Felix', 'Greta', 'Hana', 'Iris', 'Jamal', 'Klara', 'Luis', 'Mira', 'Nate'];
const LAST = ['Okafor', 'Hollis', 'Reyes', 'Petrov', 'Marchetti', 'Adeyemi', 'Lin', 'Duarte', 'Bennett', 'Aoki', 'Novak', 'Fischer', 'Moreau', 'Haddad', 'Lindqvist', 'Raman', 'Doyle', 'Alvarez', 'Costa', 'Rahman', 'Mbeki', 'Sokolov', 'Berger', 'Nakamura', 'Demir', 'Kaur', 'Whitfield', 'Silva', 'Kowalski', 'Mendes', 'Tran', 'Bauer', 'Ibrahim', 'Sato', 'Olsen', 'Boateng', 'Varga', 'Ortega', 'Sundar', 'Keller'];

const CHANNEL_WEIGHTS = [['IN_STORE', 60], ['WEBSITE', 20], ['MOBILE_APP', 12], ['PHONE', 4], ['MARKETPLACE', 2], ['SOCIAL', 2]];
const PAYMENT_WEIGHTS = [['CARD', 38], ['TAP', 26], ['CASH', 15], ['APPLE_PAY', 11], ['GIFT_CARD', 5], ['STORE_CREDIT', 2], ['GOOGLE_PAY', 2], ['QR', 1]];

async function seedSales(ctx) {
  const { flagship, harbour, tillMain, tillStudio, tillCafe, owner, manager, cashier, barista, tech, products, cafeProducts, retailProducts, categories } = ctx;

  // ── customers ─────────────────────────────────────────────────────────────
  const customers = [];
  for (let i = 0; i < 40; i++) {
    const first = FIRST[i];
    const last = LAST[i];
    const wholesale = i < 4;
    const vip = !wholesale && i % 7 === 0;
    customers.push({
      id: globalThis.crypto.randomUUID(),
      organizationId: DEMO_ORG_ID,
      name: wholesale ? `${last} ${pick(['Studio', 'Hospitality', 'Interiors', 'Group'])}` : `${first} ${last}`,
      email: wholesale ? `orders@${last.toLowerCase()}-${pick(['studio', 'group', 'co'])}.example` : `${first.toLowerCase()}.${last.toLowerCase()}@example.com`,
      phone: `+1 415-555-${String(1000 + i).slice(-4)}`,
      address: `${100 + i * 7} ${pick(['Hayes', 'Fell', 'Oak', 'Linden', 'Valencia', 'Divisadero'])} St, San Francisco, CA`,
      preferredLocationId: chance(0.7) ? flagship.id : harbour.id,
      birthday: new Date(1975 + int(0, 28), int(0, 11), int(1, 28)),
      marketingOptIn: chance(0.72),
      tags: wholesale ? ['WHOLESALE', 'ACCOUNT'] : vip ? ['VIP', 'CERAMICS'] : chance(0.3) ? ['CAFE_REGULAR'] : [],
      notes: wholesale ? 'Net 30 terms, consolidated monthly invoice.' : null,
      isActive: true,
      createdAt: at(int(HISTORY_DAYS, HISTORY_DAYS + 200), 11, 0),
      totalSpent: '0.00',
      totalOrders: 0,
      averageOrderValue: '0.00',
      visitFrequency: '0.00',
      loyaltyPoints: 0,
    });
  }
  await bulk(prisma.customer, customers.map(({ id, ...rest }) => ({ id, ...rest })));

  // ── loyalty ───────────────────────────────────────────────────────────────
  const program = await prisma.loyaltyProgram.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Aurora Circle',
      description: 'One point per dollar. 200 points is $20 back, any day of the week.',
      pointsPerDollar: d(1),
      pointsPerVisit: 5,
      rewardThreshold: 200,
      rewardValue: d(20),
      pointsExpiryDays: 730,
      isActive: true,
    },
  });
  const tierRows = [
    { name: 'Bronze', minLifetimePoints: 0, pointsMultiplier: 1.0, sortOrder: 1, perks: ['Birthday treat', 'Early access to kiln drops'] },
    { name: 'Silver', minLifetimePoints: 500, pointsMultiplier: 1.25, sortOrder: 2, perks: ['1.25x points', 'Free workshop seat twice a year'] },
    { name: 'Gold', minLifetimePoints: 2000, pointsMultiplier: 1.5, sortOrder: 3, perks: ['1.5x points', 'Private kiln access', 'First refusal on limited glazes'] },
  ];
  const tiers = [];
  for (const t of tierRows) {
    tiers.push(await prisma.loyaltyTier.create({ data: { organizationId: DEMO_ORG_ID, programId: program.id, ...t } }));
  }
  const tierByPoints = (points) => (points >= 2000 ? tiers[2] : points >= 500 ? tiers[1] : tiers[0]);

  await prisma.reward.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, name: '$20 off any basket', description: 'Redeem at the counter or online', pointsRequired: 200, value: d(20), type: 'DISCOUNT' },
      { organizationId: DEMO_ORG_ID, name: 'Free espresso', pointsRequired: 60, value: d(3.5), type: 'FREE_PRODUCT' },
      { organizationId: DEMO_ORG_ID, name: 'Two free workshop hours', pointsRequired: 900, value: d(65), type: 'CUSTOM' },
    ],
  });

  // ── promotions, coupons, campaigns ────────────────────────────────────────
  const memberPromo = await prisma.promotion.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Studio Members — 10% off ceramics',
      description: 'Automatic for anyone on the workshop list',
      type: 'PERCENTAGE',
      value: d(10),
      autoApply: true,
      priority: 10,
      daysOfWeek: [],
      channels: [],
      applicableProducts: products.filter((p) => p.catKey === 'home' && !p.dormant).map((p) => p.id),
      minPurchase: d(0),
      startDate: daysFromNow(-60),
      isActive: true,
    },
  });
  await prisma.promotion.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Happy hour — 20% off espresso drinks',
      description: 'Weekdays 14:00–16:00',
      type: 'PERCENTAGE',
      value: d(20),
      autoApply: true,
      priority: 5,
      daysOfWeek: [1, 2, 3, 4, 5],
      startMinute: 14 * 60,
      endMinute: 16 * 60,
      channels: ['IN_STORE'],
      applicableProducts: cafeProducts.map((p) => p.id),
      startDate: daysFromNow(-45),
      isActive: true,
    },
  });
  await prisma.promotion.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Buy 2 mugs, save 15%',
      description: 'Mix and match across all stoneware mugs',
      type: 'QTY_BREAK',
      value: d(15),
      rule: { tiers: [{ minQty: 2, value: 15 }] },
      autoApply: true,
      priority: 3,
      daysOfWeek: [],
      channels: [],
      applicableProducts: [products.find((p) => p.sku === 'AUR-HM-01')?.id].filter(Boolean),
      startDate: daysFromNow(-30),
      isActive: true,
    },
  });

  await prisma.coupon.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, code: 'AURORA15', description: '15% off a first online order', type: 'PERCENTAGE', value: d(15), minPurchase: d(40), usageLimit: 500, usedCount: 87, perCustomerLimit: 1, startDate: daysFromNow(-90), endDate: daysFromNow(30), isActive: true },
      { organizationId: DEMO_ORG_ID, code: 'FREESHIP', description: 'Free delivery over $60', type: 'FREE_SHIPPING', value: d(0), minPurchase: d(60), usedCount: 143, startDate: daysFromNow(-120), isActive: true },
    ],
  });

  await prisma.campaign.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, name: 'Kiln Drop — Autumn Glaze', type: 'EMAIL', audience: 'SEGMENT', segmentFilter: { tags: ['CERAMICS'] }, subject: 'The autumn glaze is out of the kiln', message: 'Forty pieces, one firing, first come.', status: 'COMPLETED', scheduledAt: daysFromNow(-21), sentCount: 812, openedCount: 471, convertedCount: 63 },
      { organizationId: DEMO_ORG_ID, name: 'Weekend Café — free pastry', type: 'SMS', audience: 'SEGMENT', segmentFilter: { tags: ['CAFE_REGULAR'] }, message: 'Coffee before 10am this weekend comes with a pastry on us.', status: 'RUNNING', scheduledAt: daysFromNow(-3), sentCount: 240, openedCount: 198, convertedCount: 74 },
    ],
  });

  // ── restaurant floor ──────────────────────────────────────────────────────
  const tables = [];
  for (let n = 1; n <= 8; n++) {
    tables.push(
      await prisma.restaurantTable.create({
        data: {
          organizationId: DEMO_ORG_ID,
          number: n,
          name: n <= 4 ? `Window ${n}` : `Communal ${n - 4}`,
          capacity: n <= 4 ? 2 : n <= 6 ? 4 : 6,
          section: n <= 4 ? 'WINDOW' : 'FLOOR',
          status: 'AVAILABLE',
          qrToken: globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        },
      })
    );
  }

  const stationSpecs = [
    { name: 'Pass / Expo', kind: 'PASS', categories: ['cafe'], targetPrepMinutes: 4 },
    { name: 'Hot Line', kind: 'HOT', categories: ['cafe'], targetPrepMinutes: 9 },
    { name: 'Cold & Pastry', kind: 'COLD', categories: ['cafe'], targetPrepMinutes: 3 },
    { name: 'Bar', kind: 'BAR', categories: ['cafe'], targetPrepMinutes: 5 },
  ];
  const stations = [];
  for (const s of stationSpecs) {
    stations.push(
      await prisma.kitchenStation.create({
        data: {
          organizationId: DEMO_ORG_ID,
          name: s.name,
          kind: s.kind,
          categoryIds: s.categories.map((k) => categories[k].id),
          targetPrepMinutes: s.targetPrepMinutes,
          printerTarget: s.kind === 'BAR' ? 'PRINTER-BAR' : 'PRINTER-KITCHEN',
          isActive: true,
        },
      })
    );
  }

  const menuSpecs = [
    { name: 'Espresso Bar', displayTime: 'ALL_DAY', skus: ['AUR-CF-01', 'AUR-CF-02', 'AUR-CF-03', 'AUR-CF-04'] },
    { name: 'Pastry Case', displayTime: 'ALL_DAY', skus: ['AUR-CF-05', 'AUR-CF-06', 'AUR-CF-10'] },
    { name: 'All-Day Kitchen', displayTime: 'LUNCH', skus: ['AUR-CF-07', 'AUR-CF-08', 'AUR-CF-09'] },
    { name: 'Bottle Shop', displayTime: 'ALL_DAY', skus: ['AUR-WN-01'] },
  ];
  for (const [idx, m] of menuSpecs.entries()) {
    const category = await prisma.menuCategory.create({
      data: { organizationId: DEMO_ORG_ID, name: m.name, sortOrder: idx + 1, displayTime: m.displayTime, isActive: true },
    });
    const items = m.skus
      .map((sku, i) => ({ sku, i }))
      .filter(({ sku }) => products.some((p) => p.sku === sku))
      .map(({ sku, i }) => ({
        categoryId: category.id,
        productId: products.find((p) => p.sku === sku).id,
        sortOrder: i,
        isAvailable: true,
      }));
    if (items.length) await prisma.menuCategoryItem.createMany({ data: items });
  }

  // ── register sessions ─────────────────────────────────────────────────────
  // Ten days of closed drawers (so /register and the cash reports have history)
  // plus two open sessions today. Without an open session the POS refuses to
  // sell — the demo must be able to take a payment on the first click.
  const sessionRows = [];
  const registers = [
    { register: tillMain, employee: cashier },
    { register: tillCafe, employee: barista },
    { register: tillStudio, employee: manager },
  ];
  for (let day = 10; day >= 1; day--) {
    for (const { register, employee } of registers) {
      if (register.id === tillStudio.id && day % 3 !== 0) continue;
      const opening = 200;
      const expected = money(opening + int(400, 1600));
      const variance = money(chance(0.35) ? (chance(0.5) ? -1 : 1) * (int(1, 9) + 0.5) : 0);
      sessionRows.push({
        registerId: register.id,
        employeeId: employee.id,
        openingCash: d(opening),
        expectedCash: d(expected),
        closingCash: d(expected + variance),
        variance: d(variance),
        status: 'CLOSED',
        openedAt: at(day, 8, 55),
        closedAt: at(day, 21, 10),
        notes: variance === 0 ? 'Balanced' : variance < 0 ? 'Short — recounted twice' : 'Over — unrecorded cash sale suspected',
        lockedCount: int(0, 3),
      });
    }
  }
  const openMain = await prisma.registerSession.create({
    data: {
      registerId: tillMain.id,
      employeeId: cashier.id,
      openingCash: d(250),
      status: 'OPEN',
      openedAt: at(0, 8, 55),
      lockedCount: 1,
      notes: 'Opened on time',
    },
  });
  await prisma.registerSession.create({
    data: {
      registerId: tillCafe.id,
      employeeId: barista.id,
      openingCash: d(180),
      status: 'OPEN',
      openedAt: at(0, 7, 30),
      notes: 'Café open before the market rush',
    },
  });
  await bulk(prisma.registerSession, sessionRows);

  // ── orders ────────────────────────────────────────────────────────────────
  const orderRows = [];
  const itemRows = [];
  const taxRows = [];
  const discountRows = [];
  const paymentRows = [];
  const fulfillmentRows = [];
  const refundRows = [];
  const tipRows = [];
  const commissionRows = [];
  const loyaltyRows = [];
  const customerStats = new Map(customers.map((c) => [c.id, { spent: 0, orders: 0, points: 0, lastVisitAt: null }]));
  let sequence = 0;

  const retailByCat = {
    home: retailProducts.filter((p) => p.catKey === 'home'),
    pantry: retailProducts.filter((p) => p.catKey === 'pantry'),
    garden: retailProducts.filter((p) => p.catKey === 'garden'),
  };
  const serviceItems = products.filter((p) => p.catKey === 'services');
  const staffOnTill = [cashier, cashier, cashier, barista, manager];

  for (let daysAgo = HISTORY_DAYS - 1; daysAgo >= 0; daysAgo--) {
    const date = dayStart(daysAgo);
    const weekday = date.getDay();

    // Trading pattern: weekends and market days run hot, Monday is quiet, and a
    // gentle upward trend gives the dashboard a growth story that is real data
    // rather than a mocked line.
    let base = 21;
    if (weekday === 5 || weekday === 6) base += 9;
    if (weekday === 0) base += 4;
    if (weekday === 1) base -= 5;
    const growth = Math.round(((HISTORY_DAYS - daysAgo) / HISTORY_DAYS) * 5);
    let count = base + growth + int(-3, 3);

    // Today only has the hours that have already happened.
    if (daysAgo === 0) {
      const elapsed = Math.min(1, Math.max(0.12, (NOW.getHours() + NOW.getMinutes() / 60 - 8) / 12));
      count = Math.max(4, Math.round(count * elapsed));
    }

    for (let n = 0; n < count; n++) {
      const channel = weighted(CHANNEL_WEIGHTS);
      const inStore = channel === 'IN_STORE';
      const location = inStore ? (chance(0.78) ? flagship : harbour) : chance(0.8) ? flagship : harbour;
      const isHarbour = location.id === harbour.id;
      const register = location.id === flagship.id ? (inStore && chance(0.92) ? tillMain : tillStudio) : tillCafe;
      const employee = inStore ? pick(staffOnTill) : chance(0.6) ? cashier : manager;

      // Hour of trade: retail peaks late morning, café peaks 8–10 and 12–14.
      const hour = isHarbour
        ? weighted([[8, 3], [9, 4], [10, 4], [11, 2], [12, 4], [13, 3], [14, 2], [15, 2], [16, 2], [17, 1]])
        : weighted([[10, 2], [11, 3], [12, 3], [13, 3], [14, 3], [15, 3], [16, 3], [17, 3], [18, 2], [19, 1]]);
      const createdAt = at(daysAgo, hour, int(0, 59));

      const lines = [];
      const cafeLed = isHarbour && chance(0.62);
      const lineCount = cafeLed ? int(1, 3) : int(1, 4);

      for (let li = 0; li < lineCount; li++) {
        let pool;
        if (cafeLed) {
          pool = cafeProducts;
        } else {
          const catKey = weighted([['home', 44], ['pantry', 34], ['garden', 16]]);
          pool = retailByCat[catKey];
        }
        const product = pick(pool);
        if (!product) continue;
        if (lines.some((l) => l.product.id === product.id)) continue;

        const weighed = product.isWeighed;
        const quantity = weighed ? qty(0.2 + rand() * 1.0) : weighted([[1, 62], [2, 28], [3, 10]]);
        const unitPrice = product.priceNum;
        lines.push({ product, quantity, unitPrice, weighed, uom: product.unitOfMeasure });
      }
      // Gift wrapping rides along with a fair share of retail baskets.
      if (!cafeLed && serviceItems.length && chance(0.14)) {
        const wrap = serviceItems[0];
        lines.push({ product: wrap, quantity: 1, unitPrice: wrap.priceNum, weighed: false, uom: 'EACH' });
      }
      if (!lines.length) continue;

      let subtotal = 0;
      for (const line of lines) {
        line.lineTotal = money(line.quantity * line.unitPrice);
        subtotal = money(subtotal + line.lineTotal);
      }

      // Discount: an explicit coupon on some online orders, otherwise the
      // automatic member promo on ceramics.
      let discountAmount = 0;
      let couponCode = null;
      let appliedPromotions = null;
      if (!isHarbour && chance(0.11)) {
        discountAmount = money(subtotal * 0.1);
        appliedPromotions = [{ id: memberPromo.id, name: memberPromo.name, type: 'PERCENTAGE', value: 10, amount: discountAmount }];
      } else if (!inStore && chance(0.05)) {
        discountAmount = money(subtotal * 0.15);
        couponCode = 'AURORA15';
        appliedPromotions = [{ code: 'AURORA15', name: 'First online order', type: 'PERCENTAGE', value: 15, amount: discountAmount }];
      }

      const discountRatio = subtotal > 0 ? discountAmount / subtotal : 0;
      let taxAmount = 0;
      for (const line of lines) {
        line.discountAmt = money(line.lineTotal * discountRatio);
        line.taxAmt = money((line.lineTotal - line.discountAmt) * 0.085);
        taxAmount = money(taxAmount + line.taxAmt);
      }

      const totalAmount = money(subtotal - discountAmount + taxAmount);
      const tipAmount = cafeLed && chance(0.46) ? money(totalAmount * (0.15 + rand() * 0.07)) : 0;

      const canAttachCustomer = chance(cafeLed ? 0.42 : 0.36);
      const customer = canAttachCustomer ? pick(customers) : null;
      const orderId = globalThis.crypto.randomUUID();
      sequence += 1;
      const orderNumber = `AUR-${String(date.getFullYear()).slice(2)}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}-${String(sequence).padStart(4, '0')}`;

      // A small, believable refund tail: ~1.2% of orders.
      const refundRoll = rand();
      const refunded = refundRoll < 0.012;
      const partialRefund = refunded && refundRoll < 0.009;
      const status = refunded ? (partialRefund ? 'PARTIALLY_REFUNDED' : 'REFUNDED') : 'COMPLETED';

      const isDineIn = isHarbour && inStore && chance(0.35);
      const table = isDineIn ? pick(tables) : null;

      orderRows.push({
        id: orderId,
        orderNumber,
        organizationId: DEMO_ORG_ID,
        locationId: location.id,
        registerId: inStore ? register.id : null,
        sessionId: inStore && register.id === tillMain.id && daysAgo === 0 ? openMain.id : null,
        employeeId: employee.id,
        customerId: customer ? customer.id : null,
        channel,
        status,
        currency: 'USD',
        subtotal: d(subtotal),
        discountAmount: d(discountAmount),
        taxAmount: d(taxAmount),
        totalAmount: d(totalAmount),
        tipAmount: d(tipAmount),
        couponCode,
        appliedPromotions,
        fulfillmentType: isDineIn ? 'DINE_IN' : channel === 'IN_STORE' ? 'TAKEOUT' : weighted([['PICKUP', 55], ['DELIVERY', 28], ['SHIP', 17]]),
        tableId: table ? table.id : null,
        notes: isDineIn ? pick(['Window seat', 'Allergic to nuts', 'Birthday — candle in the cake', null]) : null,
        createdAt,
        completedAt: new Date(createdAt.getTime() + int(3, 28) * 60000),
      });

      for (const line of lines) {
        itemRows.push({
          orderId,
          productId: line.product.id,
          productName: line.product.name,
          quantity: line.quantity,
          uom: line.uom,
          weighed: line.weighed,
          unitPrice: d(line.unitPrice),
          discountAmt: d(line.discountAmt),
          taxAmt: d(line.taxAmt),
          totalAmount: d(line.lineTotal - line.discountAmt),
        });
      }

      taxRows.push({ orderId, name: 'CA Sales Tax', rate: d(8.5), amount: d(taxAmount) });
      if (discountAmount > 0) {
        discountRows.push({
          orderId,
          type: couponCode ? 'COUPON' : 'PERCENTAGE',
          value: d(couponCode ? 15 : 10),
          reason: couponCode ? 'AURORA15 first online order' : 'Studio member discount',
        });
      }

      const method = weighted(PAYMENT_WEIGHTS);
      const paymentId = globalThis.crypto.randomUUID();
      const paymentStatus = refunded ? (partialRefund ? 'PARTIALLY_REFUNDED' : 'REFUNDED') : 'COMPLETED';
      paymentRows.push({
        id: paymentId,
        orderId,
        method,
        provider: method === 'CASH' ? null : pick(['stripe', 'stripe', 'adyen']),
        amount: d(totalAmount + tipAmount),
        currency: 'USD',
        status: paymentStatus,
        reference: method === 'CASH' ? null : `pi_${Math.floor(rand() * 1e12).toString(36)}`,
        tipAmount: d(tipAmount),
        captureMethod: 'automatic',
        terminalReaderId: method === 'TAP' ? 'tmr_aurora_front' : null,
        createdAt,
        updatedAt: createdAt,
      });

      if (refunded) {
        refundRows.push({
          organizationId: DEMO_ORG_ID,
          orderId,
          paymentId,
          customerId: customer ? customer.id : null,
          amount: d(partialRefund ? money(totalAmount * 0.3) : totalAmount),
          reason: pick(['Changed mind', 'Chipped in transit', 'Wrong size', 'Duplicate charge']),
          status: 'PROCESSED',
          method: 'ORIGINAL',
          processedAt: new Date(createdAt.getTime() + 86400000),
          processedBy: manager.id,
          createdAt: new Date(createdAt.getTime() + 86400000),
        });
      }

      if (tipAmount > 0) {
        tipRows.push({
          organizationId: DEMO_ORG_ID,
          employeeId: barista.id,
          orderId,
          amount: d(tipAmount),
          type: method === 'CASH' ? 'CASH' : 'CARD',
          createdAt,
        });
      }

      if (!isHarbour && !refunded && chance(0.55)) {
        commissionRows.push({
          organizationId: DEMO_ORG_ID,
          employeeId: employee.id,
          orderId,
          amount: d(totalAmount * 0.015),
          rate: d(1.5),
          status: daysAgo > 14 ? 'PAID' : 'APPROVED',
          createdAt,
        });
      }

      if (!inStore) {
        const fulfillmentType = orderRows[orderRows.length - 1].fulfillmentType;
        fulfillmentRows.push({
          orderId,
          type: fulfillmentType,
          status: 'COMPLETED',
          scheduledAt: createdAt,
          readyAt: new Date(createdAt.getTime() + int(20, 90) * 60000),
          pickedUpAt: new Date(createdAt.getTime() + int(40, 240) * 60000),
          recipientName: customer ? customer.name : 'Walk-in web order',
          addressLine1: customer ? customer.address : null,
          city: 'San Francisco',
          state: 'CA',
          postalCode: '94102',
          country: 'United States',
          deliveryFee: fulfillmentType === 'DELIVERY' ? d(6.5) : d(0),
          courier: fulfillmentType === 'DELIVERY' ? pick(['DoorDash', 'Local courier', 'Uber Direct']) : null,
          carrier: fulfillmentType === 'SHIP' ? pick(['UPS', 'USPS', 'FedEx']) : null,
          trackingNumber: fulfillmentType === 'SHIP' ? `1Z${Math.floor(rand() * 1e10)}` : null,
          createdAt,
          updatedAt: createdAt,
        });
      }

      if (customer) {
        const stats = customerStats.get(customer.id);
        stats.spent = money(stats.spent + totalAmount);
        stats.orders += 1;
        stats.lastVisitAt = !stats.lastVisitAt || createdAt > stats.lastVisitAt ? createdAt : stats.lastVisitAt;
        const earned = Math.max(1, Math.floor(totalAmount));
        stats.points += earned;
        loyaltyRows.push({
          organizationId: DEMO_ORG_ID,
          customerId: customer.id,
          programId: program.id,
          points: earned,
          reason: 'EARNED_FROM_PURCHASE',
          referenceType: 'ORDER',
          referenceId: orderId,
          balanceAfter: stats.points,
          createdAt,
        });
      }
    }
  }

  await bulk(prisma.order, orderRows);
  await bulk(prisma.orderItem, itemRows, 500);
  await bulk(prisma.orderTax, taxRows);
  if (discountRows.length) await bulk(prisma.orderDiscount, discountRows);
  await bulk(prisma.payment, paymentRows);
  if (fulfillmentRows.length) await bulk(prisma.orderFulfillment, fulfillmentRows);
  if (refundRows.length) await bulk(prisma.refund, refundRows);
  if (tipRows.length) await bulk(prisma.tip, tipRows);
  if (commissionRows.length) await bulk(prisma.commission, commissionRows);
  if (loyaltyRows.length) await bulk(prisma.loyaltyTransaction, loyaltyRows);

  // ── customer rollups + loyalty tiers ─────────────────────────────────────
  for (const customer of customers) {
    const stats = customerStats.get(customer.id);
    const visitsPerMonth = stats.orders / 3;
    await prisma.customer.update({
      where: { id: customer.id },
      data: {
        totalSpent: d(stats.spent),
        totalOrders: stats.orders,
        averageOrderValue: d(stats.orders ? stats.spent / stats.orders : 0),
        visitFrequency: d(visitsPerMonth),
        loyaltyPoints: stats.points,
        lastVisitAt: stats.lastVisitAt,
      },
    });
    if (stats.orders > 0) {
      const tier = tierByPoints(stats.points);
      await prisma.customerProfile.create({
        data: {
          organizationId: DEMO_ORG_ID,
          customerId: customer.id,
          favoriteProducts: products.filter((p) => p.catKey === 'home').slice(0, 2).map((p) => p.id),
          dietaryNotes: chance(0.15) ? 'Oat milk in coffee' : null,
          allergies: chance(0.1) ? ['nuts'] : [],
          preferredContact: pick(['EMAIL', 'SMS']),
          preferredLanguage: 'en',
          tierId: tier.id,
          tierSince: at(int(10, 200), 12, 0),
          lifetimePoints: stats.points,
        },
      });
    }
  }

  // Stored value: gift cards sold over the counter, credits issued on refunds.
  const giftCardRows = [];
  for (let i = 0; i < 12; i++) {
    const original = pick([25, 50, 50, 75, 100, 150]);
    const used = chance(0.45) ? money(original * (0.2 + rand() * 0.6)) : 0;
    giftCardRows.push({
      organizationId: DEMO_ORG_ID,
      cardNumber: `AUR-GC-${String(400000 + i)}`,
      customerId: chance(0.5) ? pick(customers).id : null,
      balance: d(original - used),
      originalAmount: d(original),
      status: original - used <= 0.01 ? 'DEPLETED' : 'ACTIVE',
      expiresAt: daysFromNow(365),
      activatedAt: at(int(1, 120), 13, 0),
      lastUsedAt: used ? at(int(0, 30), 15, 0) : null,
      notes: chance(0.2) ? 'Corporate thank-you order' : null,
    });
  }
  await bulk(prisma.giftCard, giftCardRows);

  const creditCustomers = customers.slice(0, 5);
  await prisma.storeCredit.createMany({
    data: creditCustomers.map((c, i) => ({
      organizationId: DEMO_ORG_ID,
      customerId: c.id,
      balance: d([45, 22.5, 80, 12, 130][i]),
      originalAmount: d([45, 22.5, 80, 12, 130][i]),
      reason: pick(['RETURN', 'EXCHANGE', 'COMPENSATION']),
      status: 'ACTIVE',
      expiresAt: daysFromNow(180),
      notes: i === 4 ? 'Damaged in transit — full value held' : null,
    })),
  });

  // Tips already declared today. The tips ledger defaults to "today" when no
  // period is supplied, so without these the Tips screen opens on $0.00.
  await prisma.tip.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, employeeId: barista.id, amount: d(6.4), type: 'CARD', createdAt: hoursAgo(4.5) },
      { organizationId: DEMO_ORG_ID, employeeId: cashier.id, amount: d(3.75), type: 'CASH', createdAt: hoursAgo(3.2) },
      { organizationId: DEMO_ORG_ID, employeeId: barista.id, amount: d(9.2), type: 'CARD', createdAt: hoursAgo(2.4) },
      { organizationId: DEMO_ORG_ID, employeeId: cashier.id, amount: d(2.8), type: 'CASH', createdAt: hoursAgo(1.1) },
    ],
  });

  // ── tonight's service: seated tables, open tabs, live kitchen tickets ─────
  // Built explicitly rather than fished out of the generated history. A demo
  // that opens the kitchen display on an empty board, or the tabs screen with
  // nothing on it, reads as a broken product rather than a quiet evening.
  const serviceTables = [tables[0], tables[1], tables[2], tables[3], tables[7]];
  const banquet = [
    { items: [['AUR-CF-02', 1], ['AUR-CF-05', 2]], status: 'PREPARING', minutesAgo: 14, priority: 2, note: 'Fire immediately — guest has a train', deposit: 0 },
    { items: [['AUR-CF-07', 2], ['AUR-CF-01', 2], ['AUR-CF-09', 1]], status: 'PREPARING', minutesAgo: 9, priority: 0, note: null, deposit: 20 },
    { items: [['AUR-CF-08', 3], ['AUR-CF-03', 3]], status: 'READY', minutesAgo: 6, priority: 0, note: null, deposit: 0 },
    { items: [['AUR-CF-04', 2], ['AUR-CF-10', 2]], status: 'RECEIVED', minutesAgo: 3, priority: 0, note: 'Birthday — candle on the cake', deposit: 0 },
    { items: [['AUR-CF-06', 1], ['AUR-CF-09', 2], ['AUR-SV-01', 1]], status: 'READY', minutesAgo: 18, priority: 1, note: 'Split bill three ways', deposit: 50 },
  ];

  for (const [idx, spec] of banquet.entries()) {
    const table = serviceTables[idx];
    const openedAt = new Date(NOW.getTime() - (spec.minutesAgo + 24) * 60000);
    const lines = spec.items.map(([sku, quantity]) => {
      const product = products.find((p) => p.sku === sku);
      return { product, quantity, lineTotal: money(product.priceNum * quantity) };
    });
    const tabSubtotal = money(lines.reduce((sum, l) => sum + l.lineTotal, 0));
    const tabTax = money(tabSubtotal * 0.085);
    const tabTotal = money(tabSubtotal + tabTax);
    const orderId = globalThis.crypto.randomUUID();
    sequence += 1;

    await prisma.order.create({
      data: {
        id: orderId,
        orderNumber: `AUR-TAB-${String(sequence).padStart(4, '0')}`,
        organizationId: DEMO_ORG_ID,
        locationId: harbour.id,
        registerId: tillCafe.id,
        employeeId: cashier.id,
        customerId: chance(0.5) ? pick(customers).id : null,
        channel: 'IN_STORE',
        status: 'DRAFT',
        currency: 'USD',
        subtotal: d(tabSubtotal),
        taxAmount: d(tabTax),
        totalAmount: d(tabTotal),
        // An open tab: the basket stays live until the guest settles up.
        isTab: true,
        tabClosedAt: null,
        fulfillmentType: 'DINE_IN',
        tableId: table.id,
        notes: spec.note,
        createdAt: openedAt,
      },
    });
    await prisma.orderItem.createMany({
      data: lines.map((l) => ({
        orderId,
        productId: l.product.id,
        productName: l.product.name,
        quantity: l.quantity,
        uom: 'EACH',
        weighed: false,
        unitPrice: d(l.product.priceNum),
        discountAmt: d(0),
        taxAmt: d(l.lineTotal * 0.085),
        totalAmount: d(l.lineTotal),
      })),
    });
    await prisma.orderTax.create({ data: { orderId, name: 'CA Sales Tax', rate: d(8.5), amount: d(tabTax) } });
    if (spec.deposit > 0) {
      await prisma.payment.create({
        data: {
          orderId,
          method: 'CARD',
          provider: 'stripe',
          amount: d(spec.deposit),
          currency: 'USD',
          status: 'COMPLETED',
          reference: `pi_dep_${orderId.slice(0, 8)}`,
          tipAmount: d(0),
          captureMethod: 'automatic',
          createdAt: openedAt,
          updatedAt: openedAt,
        },
      });
    }

    const ticket = await prisma.kitchenOrder.create({
      data: {
        organizationId: DEMO_ORG_ID,
        orderId,
        tableId: table.id,
        status: spec.status,
        course: 1,
        priority: spec.priority,
        firedAt: new Date(NOW.getTime() - spec.minutesAgo * 60000),
        notes: spec.note,
        createdAt: new Date(NOW.getTime() - (spec.minutesAgo + 2) * 60000),
        readyAt: spec.status === 'READY' ? new Date(NOW.getTime() - 2 * 60000) : null,
      },
    });
    await prisma.kitchenOrderItem.createMany({
      data: lines.map((l, i) => {
        const station = stations[i % stations.length];
        return {
          kitchenOrderId: ticket.id,
          productId: l.product.id,
          productName: l.product.name,
          quantity: l.quantity,
          status:
            spec.status === 'RECEIVED' ? 'PENDING' : spec.status === 'READY' ? 'READY' : i === 0 ? 'PREPARING' : 'PENDING',
          stationId: station.id,
          stationName: station.name,
          startedAt: spec.status === 'RECEIVED' ? null : new Date(NOW.getTime() - Math.max(1, spec.minutesAgo - 4) * 60000),
          readyAt: spec.status === 'READY' ? new Date(NOW.getTime() - 2 * 60000) : null,
          targetPrepMinutes: station.targetPrepMinutes,
        };
      }),
    });

    // Anchor the tab to its table on the floor plan.
    await prisma.restaurantTable.update({ where: { id: table.id }, data: { status: 'OCCUPIED' } });
  }
  // Tables held for tonight's confirmed bookings.
  await prisma.restaurantTable.updateMany({ where: { id: { in: [tables[4].id, tables[5].id] } }, data: { status: 'RESERVED' } });

  // Reservations and the waitlist for tonight's service.
  await prisma.reservation.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, tableId: tables[4].id, customerName: 'The Ibarra party', customerPhone: '+1 415-555-2211', customerEmail: 'ibarra@example.com', partySize: 4, status: 'CONFIRMED', reservationTime: new Date(NOW.getTime() + 3 * 3600 * 1000), durationMinutes: 90, notes: 'Anniversary — quiet corner if possible' },
      { organizationId: DEMO_ORG_ID, tableId: tables[5].id, customerName: 'Dana Whitfield', customerPhone: '+1 415-555-8890', partySize: 2, status: 'CONFIRMED', reservationTime: new Date(NOW.getTime() + 5 * 3600 * 1000), durationMinutes: 75 },
      { organizationId: DEMO_ORG_ID, tableId: null, customerName: 'Northline Design (team lunch)', customerEmail: 'ops@northline.example', partySize: 6, status: 'PENDING', reservationTime: daysFromNow(2), durationMinutes: 120, notes: 'Requested set menu' },
    ],
  });
  await prisma.waitlistEntry.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, customerName: 'Walk-in — party of 2', partySize: 2, status: 'WAITING', estimatedWait: 15 },
      { organizationId: DEMO_ORG_ID, customerName: 'Walk-in — party of 3', partySize: 3, status: 'NOTIFIED', estimatedWait: 5, notifiedAt: hoursAgo(0.2) },
    ],
  });

  console.log(
    `· trade: ${orderRows.length} orders, ${itemRows.length} lines, ${paymentRows.length} payments, ${refundRows.length} refunds`
  );

  const state = {
    ...ctx,
    customers,
    program,
    tiers,
    tables,
    stations,
    orders: orderRows,
    payments: paymentRows,
    openMain,
  };

  await seedOperations(state);
  await seedPlatform(state);
  return state;
}

// ════════════════════════════════════════════════════════════════════════════
// OPERATIONS — buying, labour, money, fiscal, service
// ════════════════════════════════════════════════════════════════════════════
async function seedOperations(state) {
  const { flagship, harbour, warehouseLoc, owner, manager, cashier, barista, tech, products, retailProducts, customers, tables, orders, payments } = state;
  const { createHash } = await import('node:crypto');

  // ── suppliers & purchase orders ───────────────────────────────────────────
  const supplierSpecs = [
    { name: 'Sonoma Clay & Glaze', contactName: 'Ruth Alvarez', email: 'orders@sonomclay.example', phone: '+1 707-555-0110', address: 'Vallejo, CA' },
    { name: 'Pacific Pantry Distributors', contactName: 'Kenji Sato', email: 'trade@pacificpantry.example', phone: '+1 510-555-0145', address: 'Oakland, CA' },
    { name: 'Greenline Horticulture', contactName: 'Marta Silva', email: 'wholesale@greenline.example', phone: '+1 408-555-0192', address: 'San Jose, CA' },
    { name: 'Bay Area Paper & Packaging', contactName: 'Chris Doyle', email: 'sales@baypaper.example', phone: '+1 415-555-0163', address: 'South San Francisco, CA' },
    { name: 'Golden Gate Beverage Co.', contactName: 'Nina Haddad', email: 'accounts@ggbeverage.example', phone: '+1 415-555-0188', address: 'Richmond, CA' },
  ];
  const suppliers = [];
  for (const s of supplierSpecs) {
    suppliers.push(await prisma.supplier.create({ data: { organizationId: DEMO_ORG_ID, ...s, isActive: true } }));
  }

  const poSpecs = [
    { supplier: 0, status: 'RECEIVED', daysAgo: 34, location: warehouseLoc, skus: ['AUR-HM-01', 'AUR-HM-02', 'AUR-HM-03', 'AUR-HM-08'] },
    { supplier: 1, status: 'RECEIVED', daysAgo: 21, location: warehouseLoc, skus: ['AUR-PN-01', 'AUR-PN-02', 'AUR-PN-04', 'AUR-PN-09'] },
    { supplier: 2, status: 'PARTIAL', daysAgo: 9, location: flagship, skus: ['AUR-GD-01', 'AUR-GD-02', 'AUR-GD-05'] },
    { supplier: 4, status: 'SENT', daysAgo: 4, location: harbour, skus: ['AUR-WN-01', 'AUR-CF-06'] },
    { supplier: 3, status: 'DRAFT', daysAgo: 1, location: flagship, skus: ['AUR-HM-04', 'AUR-HM-06'] },
    { supplier: 0, status: 'SENT', daysAgo: 2, location: warehouseLoc, skus: ['AUR-HM-05', 'AUR-HM-07'] },
  ];

  for (const spec of poSpecs) {
    const lines = spec.skus
      .map((sku) => products.find((p) => p.sku === sku))
      .filter(Boolean)
      .map((p) => ({ product: p, quantity: p.catKey === 'home' ? int(12, 40) : int(20, 80) }));
    if (!lines.length) continue;
    const total = money(lines.reduce((sum, l) => sum + l.quantity * l.product.costNum, 0));
    const received = spec.status === 'RECEIVED';
    const po = await prisma.purchaseOrder.create({
      data: {
        organizationId: DEMO_ORG_ID,
        supplierId: suppliers[spec.supplier].id,
        locationId: spec.location.id,
        status: spec.status,
        orderDate: at(spec.daysAgo, 9, 15),
        expectedDate: at(spec.daysAgo - 5, 12, 0),
        receivedDate: received ? at(spec.daysAgo - 4, 10, 30) : null,
        totalAmount: d(total),
        notes: spec.status === 'PARTIAL' ? 'Two lines short-shipped; balance backordered.' : null,
      },
    });
    await prisma.purchaseOrderItem.createMany({
      data: lines.map((l) => ({
        purchaseOrderId: po.id,
        productId: l.product.id,
        quantity: l.quantity,
        unitCost: d(l.product.costNum),
        receivedQty: received ? l.quantity : spec.status === 'PARTIAL' ? Math.floor(l.quantity * 0.6) : 0,
        backorderedQty: spec.status === 'PARTIAL' ? Math.ceil(l.quantity * 0.4) : 0,
        backorderedAt: spec.status === 'PARTIAL' ? at(spec.daysAgo - 4, 10, 30) : null,
      })),
    });
  }

  // Inter-location replenishment and a completed cycle count.
  const transfer = await prisma.stockTransfer.create({
    data: {
      organizationId: DEMO_ORG_ID,
      fromLocationId: warehouseLoc.id,
      toLocationId: flagship.id,
      status: 'RECEIVED',
      notes: 'Weekly floor replenishment',
      transferredBy: manager.id,
      receivedBy: cashier.id,
      transferredAt: at(6, 7, 40),
      receivedAt: at(6, 9, 10),
    },
  });
  await prisma.stockTransferItem.createMany({
    data: retailProducts.slice(0, 6).map((p) => ({ transferId: transfer.id, productId: p.id, quantity: int(6, 20), receivedQty: int(6, 20) })),
  });
  await prisma.stockTransfer.create({
    data: {
      organizationId: DEMO_ORG_ID,
      fromLocationId: warehouseLoc.id,
      toLocationId: harbour.id,
      status: 'IN_TRANSIT',
      notes: 'Café restock — arriving with the 6am van',
      transferredBy: manager.id,
      transferredAt: hoursAgo(6),
    },
  });

  const count = await prisma.stockCount.create({
    data: { organizationId: DEMO_ORG_ID, locationId: flagship.id, status: 'COMPLETED', countedBy: cashier.id, countedAt: at(8, 20, 0), notes: 'Monthly floor count' },
  });
  await prisma.stockCountItem.createMany({
    data: retailProducts.slice(0, 10).map((p) => {
      const expected = int(10, 40);
      const counted = Math.max(0, expected + int(-3, 2));
      return { countId: count.id, productId: p.id, expected, counted, variance: counted - expected };
    }),
  });

  console.log(`· buying: ${suppliers.length} suppliers, ${poSpecs.length} purchase orders, transfers + cycle count`);

  // ── labour ────────────────────────────────────────────────────────────────
  // Clock history runs six weeks back so "Previous" in the labour view keeps
  // showing a full week of real hours however far a presenter pages backwards.
  const staff = [owner, manager, cashier, barista, tech];
  // Shifts, clock-ins and the published roster all read from this one rule, so
  // nobody is ever scheduled on a day they did not work. It follows the trading
  // pattern: the shop trades seven days, Monday runs on a skeleton crew, and the
  // owner covers the counter Tuesday to Friday.
  const worksOn = (weekday, idx) => {
    if (weekday === 1) return idx === 1 || idx === 4; // Monday: manager + service lead
    if (idx === 0) return weekday >= 2 && weekday <= 5; // owner: Tue–Fri
    if (idx === 2) return weekday !== 3; // senior cashier is off Wednesdays
    return true;
  };
  const shiftRows = [];
  const timeRows = [];
  for (let day = 42; day >= 0; day--) {
    const date = dayStart(day);
    const weekday = date.getDay();
    for (const [idx, person] of staff.entries()) {
      if (!worksOn(weekday, idx)) continue;
      const startHour = idx === 3 ? 7 : 8;
      const start = at(day, startHour, idx === 3 ? 30 : 45);
      const end = new Date(start.getTime() + (idx === 0 ? 9 : 8) * 3600 * 1000);
      shiftRows.push({
        organizationId: DEMO_ORG_ID,
        employeeId: person.id,
        locationId: idx === 3 ? harbour.id : flagship.id,
        startTime: start,
        endTime: end,
        breakStart: at(day, 12, 30),
        breakEnd: at(day, 13, 0),
        status: day === 0 ? 'ACTIVE' : 'COMPLETED',
        notes: idx === 0 ? 'Owner coverage' : null,
        createdAt: start,
      });
      timeRows.push({
        employeeId: person.id,
        clockIn: start,
        clockOut: day === 0 ? null : end,
        breakStart: at(day, 12, 30),
        breakEnd: at(day, 13, 0),
        notes: null,
      });
    }
  }
  await bulk(prisma.shift, shiftRows);
  await bulk(prisma.timeEntry, timeRows);

  const scheduleRows = [];
  // The roster covers the last two weeks, this week and next week, so paging
  // through the picker never lands on an empty grid. Next week is DRAFT: that
  // is the state a manager publishes on a Monday, and it keeps hours nobody has
  // worked yet out of the payroll preview.
  for (let day = 14; day >= -7; day--) {
    const date = dayStart(day);
    const weekday = date.getDay();
    for (const [idx, person] of staff.entries()) {
      if (!worksOn(weekday, idx)) continue;
      scheduleRows.push({
        organizationId: DEMO_ORG_ID,
        locationId: idx === 3 ? harbour.id : flagship.id,
        employeeId: person.id,
        position: person.position,
        startAt: at(day, idx === 3 ? 7 : 9, 0),
        endAt: at(day, idx === 3 ? 15 : 17, 0),
        breakMinutes: 30,
        status: day > 0 ? 'DRAFT' : 'PUBLISHED',
        publishedAt: hoursAgo(20),
        createdByEmployeeId: manager.id,
      });
    }
  }
  await bulk(prisma.shiftSchedule, scheduleRows);

  await prisma.timeOffRequest.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, employeeId: cashier.id, startDate: daysFromNow(12), endDate: daysFromNow(16), type: 'VACATION', status: 'PENDING', reason: 'Family trip' },
      { organizationId: DEMO_ORG_ID, employeeId: barista.id, startDate: daysFromNow(-4), endDate: daysFromNow(-3), type: 'SICK', status: 'APPROVED', reason: 'Flu', decidedByEmployeeId: manager.id, decidedAt: daysFromNow(-5) },
    ],
  });

  await prisma.employeeAvailability.createMany({
    data: staff.flatMap((person, i) =>
      [1, 2, 3, 4, 5].map((weekday) => ({
        organizationId: DEMO_ORG_ID,
        employeeId: person.id,
        weekday,
        startMinute: (7 + (i % 2)) * 60,
        endMinute: (17 + (i % 3)) * 60,
      }))
    ),
  });

  const tipRule = await prisma.tipPoolRule.create({
    data: {
      organizationId: DEMO_ORG_ID,
      name: 'Café counter pool — by hours',
      method: 'HOURS',
      roles: ['Barista', 'Senior Cashier'],
      rolePoints: { Barista: 10, 'Senior Cashier': 6 },
      includeCashTips: true,
      includeCardTips: true,
      minHoursPerShift: d(3),
      isActive: true,
    },
  });

  const poolTotal = money(state.orders.filter((o) => o.tipAmount && Number(o.tipAmount) > 0).reduce((s, o) => s + Number(o.tipAmount), 0) / 6);
  const tipPeople = [cashier, barista, manager, tech];
  const hoursWeights = [32, 38, 30, 26];
  const hoursTotal = hoursWeights.reduce((a, b) => a + b, 0);
  await prisma.tipDistribution.createMany({
    data: tipPeople.map((person, i) => ({
      organizationId: DEMO_ORG_ID,
      ruleId: tipRule.id,
      periodStart: at(7, 0, 0),
      periodEnd: at(0, 23, 59),
      employeeId: person.id,
      method: 'HOURS',
      hours: d(hoursWeights[i]),
      points: d(0),
      sales: d(0),
      tips: d(poolTotal * (hoursWeights[i] / hoursTotal)),
      computedAt: hoursAgo(2),
    })),
  });

  // Today's pool, so the Tips screen opens on the current day: the distributions
  // endpoint defaults to "today" when no period is supplied.
  await prisma.tipDistribution.createMany({
    data: tipPeople.map((person, i) => ({
      organizationId: DEMO_ORG_ID,
      ruleId: tipRule.id,
      periodStart: dayStart(0),
      periodEnd: new Date(NOW.getTime() + 6 * 3600 * 1000),
      employeeId: person.id,
      method: 'HOURS',
      hours: d(hoursWeights[i] / 6),
      points: d(0),
      sales: d(0),
      tips: d(money(poolTotal / 6) * (hoursWeights[i] / hoursTotal)),
      computedAt: hoursAgo(1),
    })),
  });

  await prisma.payrollRun.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, periodStart: at(21, 0, 0), periodEnd: at(7, 23, 59), status: 'EXPORTED', totalHours: d(604.5), totalOvertimeHours: d(11.5), totalTips: d(poolTotal), totalGross: d(18420.75), createdByEmployeeId: manager.id, createdAt: hoursAgo(150) },
      { organizationId: DEMO_ORG_ID, periodStart: at(7, 0, 0), periodEnd: at(-6, 23, 59), status: 'DRAFT', totalHours: d(318.25), totalOvertimeHours: d(4), totalTips: d(poolTotal), totalGross: d(9615.4), createdByEmployeeId: manager.id, createdAt: hoursAgo(10) },
    ],
  });

  console.log(`· labour: ${shiftRows.length} shifts, ${timeRows.length} time entries, ${scheduleRows.length} rostered shifts`);

  // ── finance ───────────────────────────────────────────────────────────────
  const expenseSpecs = [
    { category: 'RENT', vendor: 'Hayes Street Properties', amount: 8500, description: 'Monthly retail + studio lease' },
    { category: 'UTILITIES', vendor: 'PG&E', amount: 940, description: 'Power and gas' },
    { category: 'PAYROLL', vendor: 'Gusto', amount: 48200, description: 'Semi-monthly payroll' },
    { category: 'SUPPLIES', vendor: 'Bay Area Paper & Packaging', amount: 2180, description: 'Bags, tissue, boxes' },
    { category: 'MARKETING', vendor: 'Neighbourhood Press', amount: 1350, description: 'Local print + newsletter' },
    { category: 'MAINTENANCE', vendor: 'Kiln Services Co.', amount: 620, description: 'Kiln element service' },
  ];
  const expenseRows = [];
  for (let month = 0; month < 6; month++) {
    for (const [i, spec] of expenseSpecs.entries()) {
      if (i === 5 && month % 2 === 1) continue;
      expenseRows.push({
        organizationId: DEMO_ORG_ID,
        category: spec.category,
        vendor: spec.vendor,
        amount: d(spec.amount * (0.94 + rand() * 0.12)),
        currency: 'USD',
        description: spec.description,
        approvedBy: owner.id,
        status: month === 0 ? 'PENDING' : 'PAID',
        incurredAt: at(month * 30 + 3, 10, 0),
      });
    }
  }
  await bulk(prisma.expense, expenseRows);

  const reconRows = [];
  for (let day = 14; day >= 1; day--) {
    const dayOrders = orders.filter((o) => o.createdAt >= dayStart(day) && o.createdAt < dayStart(day - 1));
    const salesTotal = money(dayOrders.reduce((s, o) => s + Number(o.totalAmount), 0));
    const refundTotal = money(dayOrders.filter((o) => o.status !== 'COMPLETED').reduce((s, o) => s + Number(o.totalAmount) * 0.3, 0));
    const expected = money(salesTotal - refundTotal);
    const actual = money(expected + (chance(0.3) ? (chance(0.5) ? -1 : 1) * (int(1, 12) + 0.4) : 0));
    reconRows.push({
      organizationId: DEMO_ORG_ID,
      date: dayStart(day),
      totalSales: d(salesTotal),
      totalPayments: d(salesTotal),
      totalRefunds: d(refundTotal),
      expectedBalance: d(expected),
      actualBalance: d(actual),
      variance: d(actual - expected),
      status: actual === expected ? 'RECONCILED' : 'DISCREPANCY',
      reconciledBy: manager.id,
      reconciledAt: at(day - 1, 8, 30),
      notes: actual === expected ? null : 'Card batch settled a day late',
    });
  }
  await bulk(prisma.reconciliation, reconRows);

  const payoutRows = [];
  for (let week = 12; week >= 0; week--) {
    payoutRows.push({
      organizationId: DEMO_ORG_ID,
      paymentId: null,
      amount: d(int(7800, 16400) + rand()),
      currency: 'USD',
      status: week === 0 ? 'PROCESSING' : 'COMPLETED',
      scheduledAt: at(week * 7, 6, 0),
      completedAt: week === 0 ? null : at(week * 7, 7, 15),
      createdAt: at(week * 7, 5, 30),
    });
  }
  await bulk(prisma.payout, payoutRows);

  const paidPayments = payments.filter((p) => p.status === 'COMPLETED');
  const batchSpecs = [
    { daysAgo: 1, status: 'RECONCILED' },
    { daysAgo: 2, status: 'SIGNED_OFF' },
    { daysAgo: 0, status: 'OPEN' },
  ];
  for (const [i, spec] of batchSpecs.entries()) {
    const slice = paidPayments.slice(i * 40, i * 40 + 40);
    const gross = money(slice.reduce((s, p) => s + Number(p.amount), 0));
    const fees = money(gross * 0.029);
    const batch = await prisma.settlementBatch.create({
      data: {
        organizationId: DEMO_ORG_ID,
        countryCode: 'US',
        railCode: i === 2 ? 'FEDWIRE' : 'ACH',
        provider: 'stripe',
        batchDate: dayStart(spec.daysAgo),
        currency: 'USD',
        grossAmount: d(gross),
        feeAmount: d(fees),
        expectedNet: d(gross - fees),
        matchedNet: d(spec.status === 'OPEN' ? 0 : gross - fees),
        variance: d(0),
        lineCount: slice.length,
        matchedCount: spec.status === 'OPEN' ? 0 : slice.length,
        status: spec.status,
        signedOffBy: spec.status === 'SIGNED_OFF' ? manager.id : null,
        signedOffAt: spec.status === 'SIGNED_OFF' ? hoursAgo(6) : null,
      },
    });
    await prisma.settlementLine.createMany({
      data: slice.map((p) => ({
        batchId: batch.id,
        organizationId: DEMO_ORG_ID,
        externalReference: p.reference || null,
        paymentId: p.id,
        orderId: p.orderId,
        amount: d(Number(p.amount)),
        fee: d(Number(p.amount) * 0.029),
        valueDate: dayStart(spec.daysAgo - 1),
        status: spec.status === 'OPEN' ? 'UNMATCHED_PROVIDER' : 'MATCHED',
      })),
    });
    await prisma.settlement.create({
      data: {
        organizationId: DEMO_ORG_ID,
        batchId: batch.id,
        totalAmount: d(gross - fees),
        transactionCount: slice.length,
        status: spec.status === 'OPEN' ? 'PENDING' : 'SETTLED',
        settledAt: spec.status === 'OPEN' ? null : dayStart(spec.daysAgo - 1),
        createdAt: dayStart(spec.daysAgo),
      },
    });
  }

  await prisma.railAccount.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, countryCode: 'US', railCode: 'ACH', label: 'Operating account', identifier: '•••• 4471', holderName: 'Aurora & Co. LLC', verification: 'VERIFIED', isPrimary: true, status: 'ACTIVE' },
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, countryCode: 'US', railCode: 'FEDWIRE', label: 'Reserve account', identifier: '•••• 9902', holderName: 'Aurora & Co. LLC', verification: 'VERIFIED', status: 'ACTIVE' },
    ],
  });

  // B2B invoices: wholesale accounts on net-30 terms, one overdue.
  const invoiceSpecs = [
    { customer: 0, amount: 1840, status: 'PAID', daysAgo: 40, due: 20 },
    { customer: 1, amount: 620, status: 'PAID', daysAgo: 18, due: 12 },
    { customer: 2, amount: 2450, status: 'OVERDUE', daysAgo: 46, due: -16 },
    { customer: 3, amount: 980, status: 'SENT', daysAgo: 6, due: 24 },
    { customer: 0, amount: 1320, status: 'SENT', daysAgo: 2, due: 28 },
    { customer: 1, amount: 415, status: 'DRAFT', daysAgo: 0, due: 30 },
  ];
  await prisma.invoice.createMany({
    data: invoiceSpecs.map((spec, i) => {
      const tax = money(spec.amount * 0.085);
      return {
        organizationId: DEMO_ORG_ID,
        invoiceNumber: `AUR-INV-${2026}${String(101 + i)}`,
        customerId: customers[spec.customer].id,
        amount: d(spec.amount),
        taxAmount: d(tax),
        totalAmount: d(spec.amount + tax),
        status: spec.status,
        dueDate: at(spec.daysAgo - spec.due, 12, 0),
        paidAt: spec.status === 'PAID' ? at(spec.daysAgo - spec.due - 2, 10, 0) : null,
        notes: spec.status === 'OVERDUE' ? 'Second reminder sent' : null,
        createdAt: at(spec.daysAgo, 11, 0),
      };
    }),
  });

  const accountingRows = [];
  for (const payment of paidPayments.slice(0, 60)) {
    const order = orders.find((o) => o.id === payment.orderId);
    accountingRows.push({
      organizationId: DEMO_ORG_ID,
      type: 'PAYMENT',
      referenceType: 'ORDER',
      referenceId: payment.orderId,
      amount: d(Number(payment.amount)),
      currency: 'USD',
      description: `Sale ${order ? order.orderNumber : ''}`.trim(),
      status: 'RECONCILED',
      postedAt: order ? order.createdAt : hoursAgo(20),
      reconciledAt: hoursAgo(12),
    });
  }
  for (const expense of expenseRows.slice(0, 12)) {
    accountingRows.push({
      organizationId: DEMO_ORG_ID,
      type: 'EXPENSE',
      referenceType: 'EXPENSE',
      amount: d(-Number(expense.amount)),
      currency: 'USD',
      description: `${expense.category} — ${expense.vendor}`,
      status: 'POSTED',
      postedAt: expense.incurredAt,
    });
  }
  await bulk(prisma.accountingEntry, accountingRows, 300);

  // Working-capital facility underwritten from the settlement history.
  const facility = await prisma.creditFacility.create({
    data: {
      organizationId: DEMO_ORG_ID,
      status: 'ACTIVE',
      requestedAmount: d(75000),
      approvedLimit: d(60000),
      drawnAmount: d(42000),
      outstanding: d(31450),
      rate: d(11.4),
      termMonths: 9,
      installmentAmount: d(4980),
      sweepPercent: d(12),
      score: 742,
      scoreBand: 'B',
      underwriting: { settlementConsistency: 0.94, seasonality: 0.81, chargebackRate: 0.004, tenureMonths: 26 },
      eligibility: { minMonthlySettlement: 40000, observedMonthlySettlement: 61240 },
      nextDueDate: daysFromNow(9),
      lastSweepAt: hoursAgo(14),
      openedAt: daysFromNow(-150),
      decidedBy: owner.id,
    },
  });
  const repaymentRows = [];
  for (let period = 1; period <= 9; period++) {
    const due = daysFromNow(-150 + period * 30);
    const paid = due < NOW;
    repaymentRows.push({
      facilityId: facility.id,
      organizationId: DEMO_ORG_ID,
      period,
      dueDate: due,
      principal: d(42000 / 9),
      interest: d((42000 * 0.114) / 12),
      total: d(42000 / 9 + (42000 * 0.114) / 12),
      paidAmount: paid ? d(42000 / 9 + (42000 * 0.114) / 12) : d(0),
      status: paid ? 'PAID' : 'DUE',
      paidAt: paid ? new Date(due.getTime() - 86400000 * 2) : null,
    });
  }
  await bulk(prisma.loanRepayment, repaymentRows);

  console.log(`· finance: ${expenseRows.length} expenses, ${reconRows.length} reconciliations, ${accountingRows.length} ledger entries`);

  // ── fiscalisation ─────────────────────────────────────────────────────────
  // A SIMPLE-profile device seals a hash-chained receipt per sale. The chain is
  // what makes the screen credible: editing any receipt breaks verification.
  const fiscalDevice = await prisma.fiscalDevice.create({
    data: {
      organizationId: DEMO_ORG_ID,
      locationId: flagship.id,
      profileCode: 'SIMPLE',
      serialNumber: 'AUR-SIMPLE-0001',
      publicKeyRef: 'demo-key-2026',
      lastSequence: 0,
      status: 'ACTIVE',
    },
  });

  const recent = [...orders].sort((a, b) => a.createdAt - b.createdAt).slice(-45);
  let previousHash = null;
  let sequenceNo = 0;
  const fiscalRows = [];
  for (const order of recent) {
    sequenceNo += 1;
    const receiptNumber = `AUR-${String(sequenceNo).padStart(6, '0')}`;
    const payload = JSON.stringify({ n: receiptNumber, o: order.orderNumber, t: order.totalAmount, v: order.taxAmount });
    const payloadHash = createHash('sha256').update(payload).digest('hex');
    const signedHash = createHash('sha256').update(`${previousHash || 'genesis'}:${payloadHash}`).digest('hex');
    fiscalRows.push({
      organizationId: DEMO_ORG_ID,
      orderId: order.id,
      deviceId: fiscalDevice.id,
      profileCode: 'SIMPLE',
      documentType: 'RECEIPT',
      receiptNumber,
      sequenceNumber: sequenceNo,
      total: d(Number(order.totalAmount)),
      vatTotal: d(Number(order.taxAmount)),
      currency: 'USD',
      payloadHash,
      previousHash,
      signedHash,
      qrPayload: `aurora://receipt/${receiptNumber}`,
      status: 'SEALED',
      sealedAt: order.createdAt,
      transmittedAt: new Date(order.createdAt.getTime() + 60000),
      externalRef: `SIMPLE-${receiptNumber}`,
    });
    previousHash = signedHash;
  }
  await prisma.fiscalDocument.createMany({ data: fiscalRows });
  await prisma.fiscalDevice.update({ where: { id: fiscalDevice.id }, data: { lastSequence: sequenceNo, lastSignedAt: hoursAgo(1) } });

  // ── service verticals ─────────────────────────────────────────────────────
  const workSpecs = [
    { customer: 3, device: 'Aurora mug — handle repair', problem: 'Handle snapped in the dishwasher', status: 'IN_PROGRESS', type: 'REPAIR', daysAgo: 3, labor: 28, parts: 0 },
    { customer: 6, device: 'Stoneware vase — chip', problem: 'Chip on the rim from shipping', status: 'READY', type: 'SERVICE', daysAgo: 6, labor: 18, parts: 0 },
    { customer: 9, device: 'Olive tree — repot', problem: 'Root-bound, needs larger pot and fresh soil', status: 'WAITING_PARTS', type: 'SERVICE', daysAgo: 9, labor: 45, parts: 22 },
    { customer: 12, device: 'Bonsai — wiring', problem: 'Requested seasonal rewire and trim', status: 'OPEN', type: 'SERVICE', daysAgo: 1, labor: 60, parts: 0 },
    { customer: 2, device: 'Kiln shelf — replace', problem: 'Shelf warped after firing', status: 'COMPLETED', type: 'REPAIR', daysAgo: 24, labor: 90, parts: 46 },
    { customer: 17, device: 'Watering can — solder seam', problem: 'Seam leak', status: 'COMPLETED', type: 'REPAIR', daysAgo: 33, labor: 25, parts: 0 },
  ];
  for (const [i, spec] of workSpecs.entries()) {
    const wo = await prisma.workOrder.create({
      data: {
        organizationId: DEMO_ORG_ID,
        locationId: flagship.id,
        number: `WO-${2026}${String(401 + i)}`,
        customerId: customers[spec.customer].id,
        assignedEmployeeId: tech.id,
        type: spec.type,
        status: spec.status,
        deviceLabel: spec.device,
        problem: spec.problem,
        diagnosis: spec.status === 'COMPLETED' ? 'Repaired and tested' : null,
        warrantyUntil: spec.status === 'COMPLETED' ? daysFromNow(90) : null,
        laborTotal: d(spec.labor),
        partsTotal: d(spec.parts),
        totalAmount: d(spec.labor + spec.parts),
        currency: 'USD',
        completedAt: spec.status === 'COMPLETED' ? at(spec.daysAgo - 1, 16, 0) : null,
        createdAt: at(spec.daysAgo, 10, 0),
      },
    });
    await prisma.workOrderLine.createMany({
      data: [
        { workOrderId: wo.id, kind: 'LABOR', description: `${spec.type === 'REPAIR' ? 'Repair' : 'Service'} labour`, quantity: 1, unitPrice: d(spec.labor), totalAmount: d(spec.labor) },
        ...(spec.parts > 0 ? [{ workOrderId: wo.id, kind: 'PART', description: 'Materials', quantity: 1, unitPrice: d(spec.parts), totalAmount: d(spec.parts) }] : []),
      ],
    });
  }

  const workshop = products.find((p) => p.sku === 'AUR-SV-02');
  const appointmentRows = [];
  for (let i = 0; i < 6; i++) {
    const start = daysFromNow(i - 1);
    start.setHours(18, 0, 0, 0);
    appointmentRows.push({
      organizationId: DEMO_ORG_ID,
      locationId: flagship.id,
      customerId: customers[(i + 5) % customers.length].id,
      employeeId: owner.id,
      serviceProductId: workshop ? workshop.id : null,
      title: 'Wheel-throwing workshop',
      startAt: start,
      endAt: new Date(start.getTime() + 2 * 3600 * 1000),
      status: i < 2 ? 'COMPLETED' : i === 2 ? 'CONFIRMED' : 'BOOKED',
      notes: i === 2 ? 'Bring an apron' : null,
    });
  }
  await prisma.appointment.createMany({ data: appointmentRows });

  const rentalProducts = retailProducts.filter((p) => p.catKey === 'home').slice(0, 3);
  const rentalSpecs = [
    { customer: 4, status: 'OUT', days: 2 },
    { customer: 8, status: 'RETURNED', days: -3 },
    { customer: 11, status: 'OVERDUE', days: 5 },
  ];
  for (const [i, spec] of rentalSpecs.entries()) {
    const product = rentalProducts[i % rentalProducts.length];
    const agreement = await prisma.rentalAgreement.create({
      data: {
        organizationId: DEMO_ORG_ID,
        locationId: flagship.id,
        number: `RNT-${2026}${String(71 + i)}`,
        customerId: customers[spec.customer].id,
        status: spec.status,
        startAt: daysFromNow(spec.days),
        dueAt: daysFromNow(spec.days + 3),
        returnedAt: spec.status === 'RETURNED' ? daysFromNow(spec.days + 2) : null,
        currency: 'USD',
        depositAmount: d(60),
        rateAmount: d(18),
        lateFeeAmount: spec.status === 'OVERDUE' ? d(9) : d(0),
        totalAmount: d(spec.status === 'OVERDUE' ? 81 : 60),
        notes: 'Table styling set for a private dinner',
      },
    });
    await prisma.rentalLine.create({
      data: { agreementId: agreement.id, productId: product.id, productName: product.name, quantity: 6, rateUnit: 'DAY', rate: d(3), returnedQty: spec.status === 'RETURNED' ? 6 : 0, condition: spec.status === 'RETURNED' ? 'OK' : null },
    });
  }

  const cateringSpecs = [
    { contact: 'Northline Design', email: 'ops@northline.example', guests: 24, total: 1080, deposit: 324, status: 'CONFIRMED', days: 6, packageName: 'Market lunch' },
    { contact: 'Hayes Street Neighbours', email: 'hello@hayesneighbours.example', guests: 40, total: 1800, deposit: 540, status: 'PREPARING', days: 1, packageName: 'Block party spread' },
    { contact: 'Fell Street Gallery', email: 'events@fellgallery.example', guests: 16, total: 720, deposit: 216, status: 'DELIVERED', days: -4, packageName: 'Opening night canapés' },
  ];
  await prisma.cateringOrder.createMany({
    data: cateringSpecs.map((c, i) => ({
      organizationId: DEMO_ORG_ID,
      customerId: customers[i].id,
      locationId: harbour.id,
      contactName: c.contact,
      contactEmail: c.email,
      contactPhone: '+1 415-555-0199',
      eventDate: daysFromNow(c.days),
      guests: c.guests,
      menuPackage: c.packageName,
      items: [{ name: c.packageName, quantity: c.guests, price: money(c.total / c.guests) }],
      total: d(c.total),
      deposit: d(c.deposit),
      status: c.status,
      deliveryAddress: 'On site — client address',
      notes: 'Deposit invoiced separately',
    })),
  });

  // Backorders: promises the store owes a customer.
  const backorderProducts = retailProducts.slice(0, 3);
  await prisma.backorder.createMany({
    data: backorderProducts.map((p, i) => ({
      organizationId: DEMO_ORG_ID,
      locationId: flagship.id,
      customerId: customers[10 + i].id,
      productId: p.id,
      productName: p.name,
      quantity: int(1, 3),
      uom: p.unitOfMeasure,
      unitPrice: d(p.priceNum),
      depositAmount: d(p.priceNum * 0.25),
      status: i === 0 ? 'OPEN' : i === 1 ? 'PARTIALLY_FULFILLED' : 'OPEN',
      fulfilledQty: i === 1 ? 1 : 0,
      expectedAt: daysFromNow(4 + i * 5),
      notes: 'Customer will collect from the studio desk',
      createdAt: at(3 + i * 2, 14, 0),
    })),
  });

  // Quotes for larger commissions.
  const quoteSpecs = [
    { customer: 0, status: 'SENT', lines: [['AUR-HM-01', 24], ['AUR-HM-02', 24]], valid: 14 },
    { customer: 1, status: 'ACCEPTED', lines: [['AUR-HM-03', 6], ['AUR-HM-07', 4]], valid: 10 },
    { customer: 2, status: 'DRAFT', lines: [['AUR-GD-01', 30]], valid: 30 },
    { customer: 3, status: 'EXPIRED', lines: [['AUR-HM-06', 8]], valid: -2 },
    { customer: 4, status: 'SENT', lines: [['AUR-PN-01', 48], ['AUR-PN-02', 48]], valid: 21 },
  ];
  for (const [i, spec] of quoteSpecs.entries()) {
    const lines = spec.lines
      .map(([sku, quantity]) => ({ product: products.find((p) => p.sku === sku), quantity }))
      .filter((l) => l.product);
    const subtotal = money(lines.reduce((s, l) => s + l.quantity * l.product.priceNum * 0.6, 0));
    const tax = money(subtotal * 0.085);
    const quote = await prisma.quote.create({
      data: {
        organizationId: DEMO_ORG_ID,
        quoteNumber: `Q-${2026}${String(311 + i)}`,
        customerId: customers[spec.customer].id,
        employeeId: manager.id,
        validUntil: daysFromNow(spec.valid),
        status: spec.status,
        currency: 'USD',
        subtotal: d(subtotal),
        discountAmount: d(0),
        taxAmount: d(tax),
        totalAmount: d(subtotal + tax),
        notes: 'Wholesale pricing — 40% off retail',
        createdAt: at(10 - i, 11, 0),
      },
    });
    await prisma.quoteLine.createMany({
      data: lines.map((l) => ({
        quoteId: quote.id,
        productId: l.product.id,
        productName: l.product.name,
        quantity: qty(l.quantity),
        uom: l.product.unitOfMeasure,
        unitPrice: d(l.product.priceNum * 0.6),
        totalAmount: d(l.quantity * l.product.priceNum * 0.6),
      })),
    });
  }

  // Age verification audit trail for the wine sales.
  const wineOrderIds = orders.filter((o) => o.totalAmount && Number(o.totalAmount) > 0).slice(-40).map((o) => o.id).slice(0, 4);
  await prisma.ageVerification.createMany({
    data: wineOrderIds.map((orderId, i) => ({
      organizationId: DEMO_ORG_ID,
      orderId,
      customerId: customers[i].id,
      employeeId: cashier.id,
      method: pick(['ID_SCAN', 'MANUAL_DOB', 'SUPERVISOR_OVERRIDE']),
      minAge: 21,
      birthDate: new Date(1990 + i, 3, 12),
      documentType: 'DRIVING_LICENCE',
      documentLast4: String(4000 + i),
      passed: true,
      verifiedAt: hoursAgo(3 + i * 5),
    })),
  });

  console.log(`· service: ${workSpecs.length} work orders, ${appointmentRows.length} appointments, ${fiscalRows.length} fiscal receipts sealed`);
}

// ════════════════════════════════════════════════════════════════════════════
// PLATFORM — integrations, agentic back-office, governance, billing
// ════════════════════════════════════════════════════════════════════════════
async function seedPlatform(state) {
  const { flagship, harbour, warehouseLoc, owner, manager, cashier, barista, tech, products, orders, payments, customers, program } = state;

  // ── integrations & channels ───────────────────────────────────────────────
  await prisma.integrationConnection.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, provider: 'stripe', type: 'PAYMENT', name: 'Stripe — card present & online', status: 'CONNECTED', lastSyncAt: hoursAgo(0.2), syncStatus: 'IDLE' },
      { organizationId: DEMO_ORG_ID, provider: 'quickbooks', type: 'ACCOUNTING', name: 'QuickBooks Online', status: 'CONNECTED', lastSyncAt: hoursAgo(5), syncStatus: 'IDLE' },
      { organizationId: DEMO_ORG_ID, provider: 'shopify', type: 'ECOMMERCE', name: 'Shopify — aurora storefront', status: 'CONNECTED', lastSyncAt: hoursAgo(1), syncStatus: 'IDLE' },
      { organizationId: DEMO_ORG_ID, provider: 'mailchimp', type: 'MARKETING', name: 'Mailchimp audience sync', status: 'ERROR', lastSyncAt: hoursAgo(28), syncStatus: 'ERROR', errorMessage: 'Audience merge field mismatch (FNAME)' },
      { organizationId: DEMO_ORG_ID, provider: 'xero', type: 'ACCOUNTING', name: 'Xero (backup books)', status: 'DISCONNECTED', syncStatus: 'IDLE' },
      // Delivery-network wiring for the dispatcher, one connection per partner.
      { organizationId: DEMO_ORG_ID, provider: 'doordash', type: 'DELIVERY', name: 'DoorDash Drive — Bay Area', status: 'CONNECTED', lastSyncAt: hoursAgo(0.3), syncStatus: 'IDLE', config: { dispatchUrl: 'https://dispatch.example-door.test/doordash', autoDispatch: true } },
      { organizationId: DEMO_ORG_ID, provider: 'ubereats', type: 'DELIVERY', name: 'Uber Direct — San Francisco', status: 'CONNECTED', lastSyncAt: hoursAgo(2), syncStatus: 'IDLE', config: { dispatchUrl: 'https://dispatch.example-door.test/uber', autoDispatch: false } },
      { organizationId: DEMO_ORG_ID, provider: 'own_fleet', type: 'DELIVERY', name: 'Own fleet — two riders', status: 'CONNECTED', lastSyncAt: hoursAgo(0.8), syncStatus: 'IDLE', config: { autoDispatch: true } },
    ],
  });

  // Marketplace connectors (Shopify / WooCommerce / BigCommerce).
  await prisma.channelConnection.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, provider: 'SHOPIFY', label: 'Shopify — aurora storefront', shopDomain: 'aurora-studio.myshopify.example', apiVersion: '2025-07', scopes: ['read_products', 'write_products', 'read_orders', 'write_inventory'], status: 'CONNECTED', lastSyncAt: hoursAgo(0.6) },
      { organizationId: DEMO_ORG_ID, provider: 'WOOCOMMERCE', label: 'WooCommerce — wholesale', shopDomain: 'wholesale.aurora.example', apiVersion: 'wc/v3', scopes: ['products', 'orders'], status: 'CONNECTED', lastSyncAt: hoursAgo(6) },
      { organizationId: DEMO_ORG_ID, provider: 'BIGCOMMERCE', label: 'BigCommerce — legacy catalogue', shopDomain: 'archive.example-bigcommerce.test', scopes: [], status: 'ERROR', lastError: '401 invalid access token — reauthorise the app' },
    ],
  });

  await prisma.salesChannel.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, key: 'WEBSITE', name: 'aurora.example', channelType: 'ONLINE', platform: 'custom', url: 'https://aurora.example', isActive: true },
      { organizationId: DEMO_ORG_ID, key: 'MOBILE_APP', name: 'Aurora app', channelType: 'MOBILE', platform: 'custom', isActive: true },
      { organizationId: DEMO_ORG_ID, key: 'MARKETPLACE', name: 'Etsy — Aurora Studio', channelType: 'MARKETPLACE', platform: 'etsy', url: 'https://etsy.com/shop/aurorastudio', isActive: true },
      { organizationId: DEMO_ORG_ID, key: 'SOCIAL', name: 'Instagram shop', channelType: 'SOCIAL', platform: 'instagram', isActive: false },
    ],
  });

  await prisma.deliveryZone.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Hayes Valley — 2 mile', radiusMiles: d(2), baseFee: d(4.5), perMileFee: d(1.25), minOrder: d(20), maxDistance: d(2), zipCodes: ['94102', '94103', '94117'], isActive: true },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, name: 'Embarcadero — 3 mile', radiusMiles: d(3), baseFee: d(6.5), perMileFee: d(1.5), minOrder: d(30), maxDistance: d(3), zipCodes: ['94111', '94105', '94133'], isActive: true },
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, name: 'Citywide courier', radiusMiles: d(7), baseFee: d(9), perMileFee: d(1.9), minOrder: d(60), maxDistance: d(7), isActive: true },
    ],
  });

  await prisma.storefront.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, slug: 'aurora-hayes', name: 'Aurora Hayes Valley', isEnabled: true, fulfillmentTypes: ['PICKUP', 'CURBSIDE', 'DELIVERY', 'SHIP'], deliveryFee: d(6.5), minOrderAmount: d(20), payOnPickup: true, headerText: 'Same-day pickup from the Hayes Street counter.', themeColor: BRAND.primary },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, slug: 'aurora-ferry', name: 'Aurora Ferry Building Café', isEnabled: true, fulfillmentTypes: ['PICKUP', 'DELIVERY'], deliveryFee: d(5), minOrderAmount: d(15), payOnPickup: false, headerText: 'Order ahead and skip the market queue.', themeColor: BRAND.accent },
    ],
  });

  const webhook = await prisma.webhook.create({
    data: {
      organizationId: DEMO_ORG_ID,
      url: 'https://ops.aurora.example/hooks/pos',
      secret: `whsec_${Math.floor(rand() * 1e12).toString(36)}`,
      events: ['order.created', 'payment.completed', 'refund.created', 'inventory.changed'],
      description: 'WMS + accounting bridge',
      isActive: true,
      successCount: 4821,
      failureCount: 7,
      lastTriggeredAt: hoursAgo(0.4),
    },
  });
  await prisma.webhook.create({
    data: {
      organizationId: DEMO_ORG_ID,
      url: 'https://hooks.zapier.com/hooks/catch/aurora',
      secret: `whsec_${Math.floor(rand() * 1e12).toString(36)}`,
      events: ['loyalty.points_earned'],
      description: 'Loyalty → email automation',
      isActive: false,
      successCount: 320,
      failureCount: 41,
      lastTriggeredAt: daysFromNow(-6),
    },
  });
  await prisma.webhookDelivery.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({
      webhookId: webhook.id,
      event: pick(['order.created', 'payment.completed', 'inventory.changed']),
      payload: { orderNumber: `AUR-${1000 + i}`, amount: d(int(20, 400)) },
      responseStatus: i === 3 ? 500 : 200,
      success: i !== 3,
      errorMessage: i === 3 ? 'upstream timeout after 10s' : null,
      attempts: i === 3 ? 3 : 1,
      createdAt: hoursAgo(i * 2 + 0.5),
    })),
  });

  // ── notifications & audit ─────────────────────────────────────────────────
  await prisma.notification.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, type: 'LOW_STOCK', severity: 'WARNING', title: '6 items below reorder point', message: 'Stoneware Vase, Wildflower Honey and 4 others need a purchase order.', isRead: false, createdAt: hoursAgo(1) },
      { organizationId: DEMO_ORG_ID, type: 'PAYMENT_FAILED', severity: 'CRITICAL', title: 'Card declined at the counter', message: 'Visa •••• 4242 declined twice on a $184 basket — customer paid by cash.', isRead: false, createdAt: hoursAgo(3) },
      { organizationId: DEMO_ORG_ID, type: 'DEVICE_OFFLINE', severity: 'WARNING', title: 'Receiving scanner offline', message: 'The warehouse scanner has not heartbeated for 40 hours.', isRead: false, createdAt: hoursAgo(5) },
      { organizationId: DEMO_ORG_ID, type: 'CHARGEBACK', severity: 'CRITICAL', title: 'Chargeback received — $96.00', message: 'Order AUR-261021-0088 disputed as “not received”. Evidence due in 5 days.', isRead: false, createdAt: hoursAgo(9) },
      { organizationId: DEMO_ORG_ID, type: 'ORDER_COMPLETED', severity: 'INFO', title: 'Wholesale order shipped', message: 'Northline Design — 48 units left the warehouse this morning.', isRead: true, readAt: hoursAgo(20), createdAt: hoursAgo(22) },
      { organizationId: DEMO_ORG_ID, type: 'SYNC_CONFLICT', severity: 'INFO', title: 'Offline sale reconciled', message: 'A sale captured while the café iPad was offline synced cleanly.', isRead: true, readAt: hoursAgo(30), createdAt: hoursAgo(31) },
      { organizationId: DEMO_ORG_ID, type: 'MARKETING', severity: 'INFO', title: 'Campaign finished — 63 conversions', message: 'Kiln Drop — Autumn Glaze closed with a 13.4% conversion rate.', isRead: true, readAt: daysFromNow(-19), createdAt: daysFromNow(-20) },
      { organizationId: DEMO_ORG_ID, type: 'SYSTEM', severity: 'INFO', title: 'Business plan renewed', message: 'Aurora & Co. is paid through the next billing period.', isRead: true, readAt: hoursAgo(48), createdAt: hoursAgo(49) },
    ],
  });
  await prisma.notificationPreference.createMany({
    data: [owner, manager, cashier, barista, tech].map((p) => ({
      organizationId: DEMO_ORG_ID,
      userId: p.userId,
      email: true,
      sms: p === owner,
      push: true,
      inApp: true,
      lowStock: true,
      paymentIssues: true,
      marketing: p === owner || p === manager,
    })),
  });

  const auditActions = [
    ['REFUND_CREATED', 'ORDER'],
    ['DISCOUNT_APPLIED', 'ORDER'],
    ['PRICE_CHANGED', 'PRODUCT'],
    ['INVENTORY_ADJUSTED', 'INVENTORY'],
    ['EMPLOYEE_UPDATED', 'EMPLOYEE'],
    ['SETTINGS_UPDATED', 'SETTINGS'],
    ['REGISTER_OPENED', 'REGISTER'],
    ['REGISTER_CLOSED', 'REGISTER'],
    ['PRODUCT_CREATED', 'PRODUCT'],
    ['CUSTOMER_MERGED', 'CUSTOMER'],
  ];
  const actors = [owner, manager, cashier, barista, tech];
  await prisma.auditEvent.createMany({
    data: Array.from({ length: 30 }, (_, i) => {
      const [action, resourceType] = auditActions[i % auditActions.length];
      const actor = actors[i % actors.length];
      return {
        organizationId: DEMO_ORG_ID,
        actorId: actor.id,
        action,
        resourceType,
        resourceId: resourceType === 'PRODUCT' ? pick(products).id : resourceType === 'ORDER' ? pick(orders).id : null,
        metadata: { source: pick(['POS', 'BACK_OFFICE', 'MOBILE']), note: action === 'PRICE_CHANGED' ? 'Seasonal price refresh' : null },
        createdAt: hoursAgo(i * 5 + 1),
      };
    }),
  });

  // ── risk & security ───────────────────────────────────────────────────────
  const flaggedPayment = payments[payments.length - 1];
  await prisma.fraudAlert.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, paymentId: flaggedPayment ? flaggedPayment.id : null, rule: 'VELOCITY', severity: 'HIGH', score: 78, status: 'OPEN', message: 'Four card attempts from the same device within 90 seconds', metadata: { device: 'Hayes iPad 1', attempts: 4 } },
      { organizationId: DEMO_ORG_ID, rule: 'RAPID_REFUNDS', severity: 'MEDIUM', score: 54, status: 'REVIEWING', message: 'Three refunds by the same cashier in one shift', metadata: { employee: cashier.name, count: 3 } },
      { organizationId: DEMO_ORG_ID, rule: 'GIFT_CARD_ABUSE', severity: 'LOW', score: 31, status: 'DISMISSED', message: 'Gift card balance queried 12 times from one IP', resolvedAt: hoursAgo(30) },
    ],
  });

  // Network-tier detections and standing verdicts, so /system has live content.
  await prisma.anomalyAlert.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, rule: 'BRUTE_FORCE', severity: 'HIGH', ip: '203.0.113.44', account: `manager@${DEMO_DOMAIN}`, country: 'NL', score: 86, status: 'OPEN', message: '41 failed sign-ins in 12 minutes from a single address', autoAction: 'THROTTLE' },
      { organizationId: DEMO_ORG_ID, rule: 'CREDENTIAL_SPREAD', severity: 'CRITICAL', ip: '198.51.100.17', country: 'BR', score: 94, status: 'RESOLVED', message: '18 distinct accounts attempted from one address in 6 minutes', autoAction: 'BLOCK', resolvedAt: hoursAgo(20) },
      { organizationId: DEMO_ORG_ID, rule: 'SCANNER_PROBE', severity: 'MEDIUM', ip: '192.0.2.201', country: 'SG', score: 62, status: 'REVIEWING', message: 'Repeated requests for /.env, /wp-admin and /phpmyadmin', autoAction: 'NONE' },
    ],
  });
  // IpVerdict and SecurityEvent sit at the network tier, not inside a tenant:
  // the verdicts have no organizationId at all, so they are refreshed by upsert
  // on the IP rather than re-inserted (a re-run must not collide on `ip`).
  const verdicts = [
    { ip: '198.51.100.17', score: 94, level: 'BLOCKED', autoBlocked: true, blockedUntil: daysFromNow(3), ceilingRatio: 0, hits: 214, note: 'Credential spread — edge blocklist applied', reasons: [{ rule: 'CREDENTIAL_SPREAD', weight: 60 }] },
    { ip: '203.0.113.44', score: 86, level: 'THROTTLE', autoBlocked: false, ceilingRatio: 0.25, hits: 118, reasons: [{ rule: 'BRUTE_FORCE', weight: 45 }] },
    { ip: '192.0.2.201', score: 62, level: 'SUSPECT', autoBlocked: false, ceilingRatio: 0.5, hits: 64, reasons: [{ rule: 'SCANNER_PROBE', weight: 30 }] },
  ];
  for (const v of verdicts) {
    await prisma.ipVerdict.upsert({ where: { ip: v.ip }, update: v, create: v });
  }
  await prisma.securityEvent.createMany({
    data: Array.from({ length: 10 }, (_, i) => ({
      organizationId: DEMO_ORG_ID,
      kind: pick(['LOGIN_OK', 'LOGIN_FAIL', 'RATE_LIMIT', 'PAYMENT', 'SCAN_PROBE']),
      ip: pick(['203.0.113.44', '198.51.100.17', '192.0.2.201', '10.0.0.14']),
      country: pick(['US', 'NL', 'BR', 'SG']),
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      path: pick(['/api/auth/login', '/api/orders', '/api/metrics', '/wp-admin']),
      weight: int(1, 5),
      createdAt: hoursAgo(i * 0.7),
    })),
  });

  // ── payment links, disputes, offline sync ─────────────────────────────────
  await prisma.paymentLink.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, token: `plink_${Math.floor(rand() * 1e12).toString(36)}`, amount: d(184), currency: 'USD', description: 'Wholesale invoice part-payment', customerId: customers[2].id, status: 'PAID', maxPayments: 1, paymentCount: 1, paidAt: hoursAgo(40), createdBy: manager.id, createdAt: hoursAgo(44) },
      { organizationId: DEMO_ORG_ID, token: `plink_${Math.floor(rand() * 1e12).toString(36)}`, amount: d(96), currency: 'USD', description: 'Replacement vase — agreed price', customerId: customers[6].id, status: 'ACTIVE', maxPayments: 1, expiresAt: daysFromNow(7), createdBy: cashier.id },
      { organizationId: DEMO_ORG_ID, token: `plink_${Math.floor(rand() * 1e12).toString(36)}`, amount: d(540), currency: 'USD', description: 'Catering deposit — Hayes Street Neighbours', customerId: customers[1].id, status: 'ACTIVE', maxPayments: 2, paymentCount: 1, expiresAt: daysFromNow(3), createdBy: owner.id },
      { organizationId: DEMO_ORG_ID, token: `plink_${Math.floor(rand() * 1e12).toString(36)}`, amount: d(65), currency: 'USD', description: 'Workshop seat', status: 'EXPIRED', maxPayments: 1, expiresAt: daysFromNow(-2), createdBy: cashier.id },
    ],
  });

  const disputedPayment = payments[Math.floor(payments.length / 2)];
  if (disputedPayment) {
    await prisma.chargeback.create({
      data: { organizationId: DEMO_ORG_ID, paymentId: disputedPayment.id, amount: d(Number(disputedPayment.amount)), reason: 'Product not received', status: 'UNDER_REVIEW', filedAt: daysFromNow(-4) },
    });
    await prisma.dispute.create({
      data: { organizationId: DEMO_ORG_ID, paymentId: disputedPayment.id, amount: d(Number(disputedPayment.amount)), reason: 'Customer disputes delivery date', status: 'OPEN', filedAt: daysFromNow(-2) },
    });
  }

  await prisma.syncTransaction.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({
      organizationId: DEMO_ORG_ID,
      deviceId: `device-${1000 + i}`,
      transactionId: globalThis.crypto.randomUUID(),
      sequenceNo: i + 1,
      type: pick(['SALE', 'PAYMENT', 'INVENTORY_ADJUSTMENT']),
      payload: { total: d(int(8, 220)), lines: int(1, 4) },
      status: i === 5 ? 'CONFLICT' : 'SYNCED',
      deviceTimestamp: hoursAgo(i * 1.5),
      syncedAt: hoursAgo(i * 1.4),
      conflictReason: i === 5 ? 'Stock changed on the server while the device was offline' : null,
    })),
  });

  await prisma.marketingEvent.createMany({
    data: Array.from({ length: 12 }, (_, i) => ({
      organizationId: DEMO_ORG_ID,
      customerId: customers[i % customers.length].id,
      event: pick(['EMAIL_SENT', 'EMAIL_OPENED', 'CLICK', 'CONVERSION']),
      data: { campaign: 'Kiln Drop — Autumn Glaze' },
      createdAt: hoursAgo(i * 8),
    })),
  });

  // ── agentic back-office ───────────────────────────────────────────────────
  await prisma.replenishmentRun.create({
    data: {
      organizationId: DEMO_ORG_ID,
      trigger: 'AUTO',
      horizonDays: 14,
      itemCount: 9,
      supplierCount: 4,
      estimatedCost: d(4820.5),
      status: 'DRAFT',
      guardrails: { maxSpend: d(6000), excludedSuppliers: [], minQuantity: 6 },
      plan: products.slice(0, 9).map((p) => ({ productId: p.id, productName: p.name, onHand: int(0, 6), projected: int(4, 20), quantity: int(12, 48), unitCost: d(p.costNum) })),
      createdAt: hoursAgo(3),
    },
  });

  const mandateSpecs = [
    { agentName: 'Pantry replenisher', status: 'FULFILLED', ceiling: 500, amount: 412.4, items: [{ sku: 'AUR-PN-01', quantity: 24, maxUnitPrice: 9.2 }] },
    { agentName: 'Gift concierge', status: 'ACTIVE', ceiling: 250, amount: 0, items: [{ sku: 'AUR-HM-01', quantity: 2, maxUnitPrice: 30 }] },
    { agentName: 'Studio supply runner', status: 'EXPIRED', ceiling: 900, amount: 0, items: [{ sku: 'AUR-HM-02', quantity: 24, maxUnitPrice: 13 }] },
  ];
  await prisma.agentMandate.createMany({
    data: mandateSpecs.map((m) => ({
      organizationId: DEMO_ORG_ID,
      locationId: flagship.id,
      agentId: `agent_${Math.floor(rand() * 1e8).toString(36)}`,
      agentName: m.agentName,
      principalEmail: `owner@${DEMO_DOMAIN}`,
      mandateType: 'PURCHASE',
      items: m.items,
      ceilingAmount: d(m.ceiling),
      amount: d(m.amount),
      currency: 'USD',
      nonce: globalThis.crypto.randomUUID(),
      issuedAt: hoursAgo(30),
      expiresAt: m.status === 'EXPIRED' ? hoursAgo(2) : daysFromNow(2),
      signature: `hmac_${Math.floor(rand() * 1e12).toString(36)}`,
      status: m.status,
      fulfilledAt: m.status === 'FULFILLED' ? hoursAgo(26) : null,
    })),
  });

  // ── store mesh (leader election fencing) ──────────────────────────────────
  await prisma.meshFence.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, epoch: 14, leaderDeviceId: 'hayes-ipad-1', previousLeaderId: 'studio-kiosk', committedSequence: 18422, reason: 'HEARTBEAT_TIMEOUT', lastCommitAt: hoursAgo(0.2) },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, epoch: 9, leaderDeviceId: 'ferry-ipad', previousLeaderId: null, committedSequence: 9120, reason: 'BOOTSTRAP', lastCommitAt: hoursAgo(0.4) },
      { organizationId: DEMO_ORG_ID, locationId: warehouseLoc.id, epoch: 3, leaderDeviceId: null, previousLeaderId: 'receiving-scanner', committedSequence: 640, reason: 'MANUAL_FAILOVER', lastCommitAt: hoursAgo(41) },
    ],
  });

  // ── franchise / multi-entity ──────────────────────────────────────────────
  const agreement = await prisma.franchiseAgreement.create({
    data: {
      organizationId: DEMO_ORG_ID,
      entityCode: 'AUR-FR-01',
      franchiseeName: 'Aurora Marin (partner-operated)',
      locationId: harbour.id,
      royaltyModel: 'PERCENT',
      royaltyPercent: d(6),
      marketingFundPercent: d(2),
      minimumMonthly: d(1500),
      transferMarkupPercent: d(12),
      currency: 'USD',
      status: 'ACTIVE',
      startDate: daysFromNow(-420),
    },
  });
  await prisma.royaltyAccrual.createMany({
    data: [0, 1, 2].map((i) => {
      const gross = money(int(38000, 52000));
      const royalty = money(gross * 0.06);
      return {
        organizationId: DEMO_ORG_ID,
        agreementId: agreement.id,
        locationId: harbour.id,
        periodStart: dayStart(30 * (i + 1)),
        periodEnd: dayStart(30 * i),
        grossSales: d(gross),
        taxableBase: d(gross),
        unitsSold: int(680, 1120),
        royaltyAmount: d(royalty),
        marketingFundAmount: d(gross * 0.02),
        minimumApplied: royalty < 1500,
        calculation: { model: 'PERCENT', rate: 6, gross, royalty },
        status: i === 0 ? 'INVOICED' : 'CALCULATED',
      };
    }),
  });

  // ── ecosystem, benchmark, FX, subscriptions ───────────────────────────────
  await prisma.appInstallation.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, appCode: 'gift-card-pro', appName: 'Gift Card Pro', publisher: 'Aurora Labs', scopes: ['giftcard:read', 'giftcard:write'], status: 'INSTALLED', installedBy: owner.id },
      { organizationId: DEMO_ORG_ID, appCode: 'shift-swap', appName: 'Shift Swap Board', publisher: 'Third Party', scopes: ['schedule:read'], status: 'INSTALLED', installedBy: manager.id },
      { organizationId: DEMO_ORG_ID, appCode: 'label-designer', appName: 'Label Designer', publisher: 'Aurora Labs', scopes: ['product:read'], status: 'DISABLED', installedBy: owner.id },
    ],
  });

  const metricSpecs = [
    { metricKey: 'avg_ticket', median: 42.18, p10: 21.5, p25: 31.2, p75: 58.4, p90: 88.9 },
    { metricKey: 'items_per_sale', median: 2.4, p10: 1, p25: 1, p75: 3.5, p90: 5 },
    { metricKey: 'labor_pct_of_sales', median: 24.6, p10: 18.2, p25: 21.1, p75: 28.9, p90: 34.4 },
    { metricKey: 'gross_margin_pct', median: 58.2, p10: 44.1, p25: 52.3, p75: 64.7, p90: 71.2 },
  ];
  await prisma.benchmarkSnapshot.createMany({
    data: metricSpecs.map((m) => ({
      organizationId: DEMO_ORG_ID,
      countryCode: 'US',
      industry: 'RETAIL',
      metricKey: m.metricKey,
      periodStart: dayStart(30),
      periodEnd: dayStart(0),
      cohortSize: 38,
      kValue: 5,
      publishable: true,
      median: d(m.median),
      p10: d(m.p10),
      p25: d(m.p25),
      p75: d(m.p75),
      p90: d(m.p90),
      noiseApplied: d(0.4),
      distribution: { members: 38, min: d(m.p10), max: d(m.p90) },
    })),
  });

  await prisma.currencyRate.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, from: 'USD', to: 'EUR', rate: 0.9182, source: 'MANUAL', effectiveDate: dayStart(0) },
      { organizationId: DEMO_ORG_ID, from: 'USD', to: 'GBP', rate: 0.7841, source: 'MANUAL', effectiveDate: dayStart(0) },
      { organizationId: DEMO_ORG_ID, from: 'USD', to: 'CAD', rate: 1.3712, source: 'MANUAL', effectiveDate: dayStart(0) },
      { organizationId: DEMO_ORG_ID, from: 'USD', to: 'NGN', rate: 1520.5, source: 'MANUAL', effectiveDate: dayStart(0) },
      { organizationId: DEMO_ORG_ID, from: 'USD', to: 'JPY', rate: 151.42, source: 'MANUAL', effectiveDate: dayStart(0) },
    ],
  });

  const planSpecs = [
    { name: 'Café Club — Monthly', code: 'CAFE_MONTHLY', interval: 'MONTH', amount: 32, trialDays: 7, features: ['One drink per day', '10% off beans'] },
    { name: 'Ceramics Studio — 6 weeks', code: 'STUDIO_6W', interval: 'MONTH', intervalCount: 2, amount: 240, features: ['Weekly wheel session', 'Clay and glaze included'] },
    { name: 'Pantry Box — Monthly', code: 'PANTRY_MONTHLY', interval: 'MONTH', amount: 68, features: ['Six pantry staples', 'Free local delivery'] },
  ];
  const plans = [];
  for (const p of planSpecs) {
    plans.push(await prisma.subscriptionPlan.create({ data: { organizationId: DEMO_ORG_ID, ...p, amount: d(p.amount), currency: 'USD', active: true } }));
  }
  const subRows = [];
  for (let i = 0; i < 12; i++) {
    const plan = plans[i % plans.length];
    subRows.push({
      id: globalThis.crypto.randomUUID(),
      organizationId: DEMO_ORG_ID,
      customerId: customers[i].id,
      planId: plan.id,
      status: i === 4 ? 'PAST_DUE' : i === 9 ? 'CANCELLED' : 'ACTIVE',
      currentPeriodStart: daysFromNow(-14 + i),
      currentPeriodEnd: daysFromNow(16 + i),
      cancelAtPeriodEnd: i === 9,
      canceledAt: i === 9 ? daysFromNow(-2) : null,
    });
  }
  await bulk(prisma.subscription, subRows);
  await prisma.subscriptionInvoice.createMany({
    data: subRows.flatMap((s, i) => [
      { organizationId: DEMO_ORG_ID, subscriptionId: s.id, number: `SUB-${2026}${String(500 + i)}`, amount: d(plans[i % plans.length].amount), currency: 'USD', periodStart: s.currentPeriodStart, periodEnd: s.currentPeriodEnd, dueDate: s.currentPeriodStart, paidAt: i === 4 ? null : s.currentPeriodStart, status: i === 4 ? 'DUNNING' : 'PAID', attemptCount: i === 4 ? 2 : 1 },
    ]),
  });

  await prisma.verticalInstallation.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, solutionCode: 'RESTAURANT', version: '1.4.0', status: 'INSTALLED', features: { tableService: true, kds: true, tips: true, courses: true }, config: { serviceChargePct: 0 } },
      { organizationId: DEMO_ORG_ID, solutionCode: 'SPECIALTY_RETAIL', version: '1.2.1', status: 'INSTALLED', features: { variants: true, serials: true, weighedGoods: true, ageGate: true } },
    ],
  });

  await prisma.kioskSession.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, registerId: null, mode: 'KIOSK', token: `kiosk_${Math.floor(rand() * 1e12).toString(36)}`, label: 'Studio self-serve kiosk', status: 'ACTIVE', lastSeenAt: hoursAgo(0.1) },
      { organizationId: DEMO_ORG_ID, registerId: null, mode: 'CUSTOMER_DISPLAY', token: `disp_${Math.floor(rand() * 1e12).toString(36)}`, label: 'Pole display — Front Counter', status: 'ACTIVE', lastSeenAt: hoursAgo(0.05) },
    ],
  });

  await prisma.terminalReader.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, locationId: flagship.id, label: 'Front counter reader', provider: 'stripe', stripeReaderId: 'tmr_aurora_front', deviceType: 'STRIPE_S700', serialNumber: 'S700-0041', status: 'ONLINE', ipAddress: '10.0.0.41', lastSeenAt: hoursAgo(0.1) },
      { organizationId: DEMO_ORG_ID, locationId: harbour.id, label: 'Café bar reader', provider: 'stripe', stripeReaderId: 'tmr_aurora_bar', deviceType: 'CHIPPER_2X', serialNumber: 'CHP2-7781', status: 'ONLINE', ipAddress: '10.0.1.22', lastSeenAt: hoursAgo(0.2) },
    ],
  });

  await prisma.reportDefinition.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, name: 'Weekly trading summary', source: 'SALES', columns: ['date', 'orders', 'gross', 'discounts', 'tax', 'net'], groupBy: 'date', sortBy: 'date', sortDir: 'asc', scheduleCron: '0 7 * * 1', recipients: [`owner@${DEMO_DOMAIN}`], lastRunAt: hoursAgo(72) },
      { organizationId: DEMO_ORG_ID, name: 'Stock at risk', source: 'INVENTORY', columns: ['sku', 'product', 'onHand', 'reorderPoint', 'daysCover'], sortBy: 'daysCover', sortDir: 'asc', scheduleCron: '0 6 * * *', recipients: [`manager@${DEMO_DOMAIN}`], lastRunAt: hoursAgo(18) },
      { organizationId: DEMO_ORG_ID, name: 'Labour vs sales', source: 'LABOR', columns: ['week', 'hours', 'labourCost', 'sales', 'pct'], groupBy: 'week', sortBy: 'week', sortDir: 'desc', recipients: [`owner@${DEMO_DOMAIN}`] },
    ],
  });
  await prisma.reportRun.createMany({
    data: Array.from({ length: 6 }, (_, i) => ({
      organizationId: DEMO_ORG_ID,
      name: pick(['Weekly trading summary', 'Stock at risk', 'Labour vs sales']),
      rowCount: int(12, 240),
      durationMs: int(120, 2400),
      status: 'OK',
      requestedByEmployeeId: i % 2 === 0 ? owner.id : manager.id,
      createdAt: hoursAgo(i * 9 + 1),
    })),
  });

  await prisma.customFieldDefinition.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, entity: 'ORDER', fieldKey: 'delivery_window', label: 'Delivery window', dataType: 'SELECT', options: ['Morning', 'Afternoon', 'Evening'], sortOrder: 1 },
      { organizationId: DEMO_ORG_ID, entity: 'CUSTOMER', fieldKey: 'studio_member', label: 'Studio member', dataType: 'BOOLEAN', defaultValue: 'false', sortOrder: 1 },
    ],
  });

  await prisma.breachIncident.create({
    data: {
      organizationId: DEMO_ORG_ID,
      title: 'Attempted credential stuffing on staff accounts',
      description: 'A distributed set of sign-in attempts targeted manager and owner accounts. No session was issued; the source addresses were blocked at the edge.',
      severity: 'HIGH',
      status: 'CLOSED',
      affectedRecords: 0,
      detectedAt: daysFromNow(-11),
      assessedAt: daysFromNow(-11),
      regulatorNotifiedAt: null,
      individualsNotifiedAt: null,
    },
  });
  await prisma.complianceRecord.createMany({
    data: [
      { organizationId: DEMO_ORG_ID, type: 'CONSENT', status: 'FULFILLED', payload: { channel: 'POS_ENROLMENT', granted: true }, createdAt: daysFromNow(-40) },
      { organizationId: DEMO_ORG_ID, type: 'DSAR_EXPORT', status: 'FULFILLED', payload: { subject: 'customer', records: 1 }, createdAt: daysFromNow(-9) },
      { organizationId: DEMO_ORG_ID, type: 'DSAR_DELETE', status: 'FULFILLED', payload: { subject: 'customer', records: 1 }, createdAt: daysFromNow(-7) },
      { organizationId: DEMO_ORG_ID, type: 'COOKIE', status: 'RECEIVED', payload: { policy: 'v3' }, createdAt: hoursAgo(30) },
    ],
  });

  await prisma.businessEvent.createMany({
    data: Array.from({ length: 10 }, (_, i) => ({
      organizationId: DEMO_ORG_ID,
      event: pick(['order.created', 'payment.completed', 'inventory.changed', 'loyalty.points_earned', 'refund.created']),
      data: { seq: i, amount: d(int(10, 300)) },
      status: 'PROCESSED',
      processedAt: hoursAgo(i * 1.2 + 0.1),
      createdAt: hoursAgo(i * 1.2 + 0.2),
    })),
  });

  // A redemption so the loyalty ledger shows both directions.
  await prisma.loyaltyTransaction.createMany({
    data: customers.slice(0, 4).map((c, i) => ({
      organizationId: DEMO_ORG_ID,
      customerId: c.id,
      programId: program.id,
      points: -200,
      reason: 'REDEEMED_FOR_REWARD',
      referenceType: 'REWARD',
      balanceAfter: Math.max(0, i * 40),
      createdAt: daysFromNow(-3 - i),
    })),
  });

  console.log('· platform: integrations, channels, agents, franchise, billing, governance');
}

main()
  .catch(async (err) => {
    console.error('\nSeed failed:');
    console.error(err);
    try {
      await prisma.$disconnect();
    } catch {
      /* already gone */
    }
    process.exit(1);
  });
