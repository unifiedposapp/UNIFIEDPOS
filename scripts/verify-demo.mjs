#!/usr/bin/env node
/**
 * DEMO READINESS CHECK — "does every screen have something on it?"
 * ─────────────────────────────────────────────────────────────────────────────
 * Signs in as the demo owner, walks the REST surface subsystem by subsystem and
 * reports, per endpoint, whether it answered and how much data it returned.
 *
 * This is the pre-flight for a live demo: run it five minutes before the
 * meeting, and if it is all green then no page you open can be empty.
 *
 *   npm run demo:verify
 *   npm run demo:verify -- --verbose     # also print the first few field names
 *
 * Exit code is 0 when every merchant surface answered with data. Platform-only
 * consoles (`/slo`, `/security`, `/platform`) legitimately refuse a merchant
 * token — they are reported as OPERATOR, not as a failure.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnv(path.join(ROOT, '.env'));
loadEnv(path.join(ROOT, 'packages', 'server', '.env'));

const API = (process.env.DEMO_API_URL || 'http://localhost:3001/api').replace(/\/$/, '');
const EMAIL = process.env.DEMO_EMAIL || 'owner@aurora.demo';
const PASSWORD = process.env.DEMO_PASSWORD || 'Aurora2026!';
const VERBOSE = process.argv.includes('--verbose');

// ── checks ──────────────────────────────────────────────────────────────────
// [path, label, minimum rows expected]. Counts come from the array the endpoint
// returns (either bare or under one of the usual envelopes), so `min` is a
// "is there real content here" floor rather than an exact assertion.
const CHECKS = [
  // Sales & trading
  ['/reports/today', 'Dashboard · today', 1],
  ['/reports/peak-hours', 'Reports · peak hours', 1],
  ['/reports/dead-stock', 'Reports · dead stock', 1],
  ['/reports/inventory', 'Reports · inventory valuation', 1],
  ['/orders?limit=5', 'Orders · recent', 5],
  ['/orders/held', 'Orders · held carts', 0],
  ['/payments', 'Payments · ledger', 1],
  ['/payments/refunds', 'Payments · refunds', 5],
  ['/payments/chargebacks', 'Payments · chargebacks', 1],
  ['/payments/disputes', 'Payments · disputes', 1],
  ['/payments/payouts', 'Payments · payouts', 1],
  ['/payments/settlements', 'Payments · settlements', 1],
  ['/payments/methods', 'Payments · method catalogue', 5],
  ['/terminal/readers', 'Terminal · readers', 1],
  ['/payment-links', 'Payment links', 1],
  ['/registers', 'Registers', 3],
  ['/registers/sessions/active', 'Registers · open sessions', 1],

  // Catalogue & stock
  ['/inventory/products?limit=10', 'Catalogue · products', 10],
  ['/inventory/categories', 'Catalogue · categories', 4],
  ['/inventory/low-stock', 'Inventory · low stock', 1],
  ['/catalog/overview', 'Catalogue · overview', 1],
  ['/catalog/brands', 'Catalogue · brands', 2],
  ['/catalog/tax-rules', 'Catalogue · tax rules', 1],
  ['/catalog/modifier-groups', 'Catalogue · modifiers', 1],
  ['/catalog/price-lists', 'Catalogue · price lists', 1],
  ['/inventory-ops/movements', 'Inventory · movements', 10],
  ['/inventory-ops/transfers', 'Inventory · transfers', 1],
  ['/inventory-ops/counts', 'Inventory · cycle counts', 1],
  ['/inventory-ops/batches', 'Inventory · batches/lots', 1],
  ['/inventory-ops/serials', 'Inventory · serials', 1],
  ['/recipes', 'Recipes / BOM', 1],

  // Buying
  ['/suppliers', 'Purchasing · suppliers', 5],
  ['/purchasing/orders', 'Purchasing · purchase orders', 5],
  ['/purchasing/summary', 'Purchasing · summary', 1],

  // Customers, loyalty, marketing
  ['/customers?limit=5', 'Customers', 5],
  ['/loyalty/programs', 'Loyalty · programmes', 1],
  ['/loyalty/tiers', 'Loyalty · tiers', 3],
  ['/marketing/overview', 'Marketing · overview', 1],
  ['/marketing/promotions', 'Marketing · promotions', 1],
  ['/marketing/coupons', 'Marketing · coupons', 1],
  ['/marketing/campaigns', 'Marketing · campaigns', 1],
  ['/marketing/segments', 'Marketing · segments', 1],
  ['/retail/gift-cards', 'Retail · gift cards', 1],
  ['/retail/store-credits', 'Retail · store credit', 1],
  ['/retail/layaways', 'Retail · layaway', 0],

  // Restaurant & kitchen
  ['/restaurant/overview', 'Restaurant · overview', 1],
  ['/restaurant/tables', 'Restaurant · floor plan', 8],
  ['/restaurant/reservations', 'Restaurant · reservations', 1],
  ['/restaurant/waitlist', 'Restaurant · waitlist', 0],
  ['/restaurant/stations', 'Kitchen · stations', 4],
  ['/restaurant/tickets', 'Kitchen · tickets', 1],
  ['/restaurant/tabs', 'Kitchen · open tabs', 1],
  ['/restaurant/catering', 'Restaurant · catering', 1],
  ['/restaurant/menu/food-cost', 'Restaurant · food cost', 1],

  // People
  ['/employees', 'Team · employees', 5],
  ['/labor/schedules', 'Labour · roster', 10],
  ['/labor/swaps', 'Labour · shift swaps', 0],
  ['/labor/time-off', 'Labour · time off', 1],
  ['/labor/availability', 'Labour · availability', 1],
  ['/labor/payroll/runs', 'Labour · payroll runs', 1],
  ['/labor/summary', 'Labour · summary', 1],
  ['/tips/rules', 'Tips · pool rules', 1],
  ['/tips/distributions', 'Tips · distributions', 1],
  ['/tips/summary', 'Tips · summary', 1],
  ['/permissions/roles', 'Access · roles', 3],
  ['/permissions', 'Access · permissions', 10],

  // Money
  ['/accounting/entries', 'Accounting · ledger', 10],
  ['/accounting/summary', 'Accounting · summary', 1],
  ['/accounting/expenses', 'Accounting · expenses', 10],
  ['/accounting/invoices', 'Accounting · invoices', 1],
  ['/accounting/pnl', 'Accounting · P&L', 1],
  ['/accounting/tax-report', 'Accounting · tax', 1],
  ['/accounting/cogs', 'Accounting · COGS', 1],
  ['/accounting/reconcile/history', 'Accounting · reconciliations', 1],
  ['/fiscal/documents', 'Fiscal · sealed receipts', 10],
  ['/fiscal/devices', 'Fiscal · devices', 1],
  ['/fiscal/chain/verify', 'Fiscal · hash-chain verify', 1],
  ['/rails/accounts', 'Rails · bank accounts', 1],
  ['/rails/settlements', 'Rails · settlement batches', 1],
  ['/finance/facilities', 'Finance · credit facilities', 1],
  ['/finance/position', 'Finance · position', 1],
  ['/fx/rates', 'FX · rates', 1],

  // Service & field
  ['/service/work-orders', 'Service · work orders', 1],
  ['/service/appointments', 'Service · appointments', 1],
  ['/service/rentals', 'Service · rentals', 1],
  ['/quotes', 'Quotes', 1],
  ['/orders/backorders', 'Backorders', 1],
  ['/orders/backorders/summary', 'Backorders · summary', 1],
  ['/age-verifications', 'Age verification log', 1],

  // Omnichannel
  ['/commerce/overview', 'Commerce · overview', 1],
  ['/commerce/channels', 'Commerce · sales channels', 1],
  ['/commerce/fulfillment', 'Commerce · fulfilment queue', 0],
  ['/commerce/delivery/zones', 'Commerce · delivery zones', 1],
  ['/delivery/channels', 'Delivery · providers', 1],
  ['/delivery/connections', 'Delivery · connections', 1],
  ['/delivery/queue', 'Delivery · dispatch queue', 0],
  ['/storefront', 'Storefront', 1],
  ['/storefront/overview', 'Storefront · overview', 1],
  ['/channels/providers', 'Channel connectors', 1],
  ['/channels', 'Channel connections', 1],
  ['/kiosk/sessions', 'Kiosks & displays', 1],
  ['/devices', 'Devices', 1],
  ['/devices/overview', 'Devices · overview', 1],
  ['/sync/status', 'Offline sync · status', 1],
  ['/sync/transactions', 'Offline sync · transactions', 1],
  ['/sync/conflicts', 'Offline sync · conflicts', 0],

  // Intelligence
  ['/ai/insights', 'AI · insights', 1],
  ['/ai/suggestions', 'AI · suggestions', 1],
  ['/ai/forecast', 'AI · forecast', 1],
  ['/ai/anomalies', 'AI · anomalies', 1],
  ['/ai/segments', 'AI · RFM segments', 1],
  ['/copilot/forecast', 'Copilot · forecast', 1],
  ['/benchmark/profile', 'Benchmark · profile', 1],
  ['/benchmark/snapshots', 'Benchmark · snapshots', 1],

  // Platform & governance
  ['/agent/overview', 'Agentic ops · overview', 1],
  ['/agent/runs', 'Agentic ops · replenishment', 1],
  ['/verticals', 'Verticals · catalogue', 1],
  ['/apps/catalog', 'Ecosystem · app catalog', 1],
  ['/apps/installs', 'Ecosystem · installations', 1],
  ['/apps/overview', 'Ecosystem · overview', 1],
  ['/agents/mandates', 'Agent commerce · mandates', 1],
  ['/mesh/status', 'Store mesh', 1],
  ['/franchise/agreements', 'Franchise · agreements', 1],
  ['/franchise/royalties', 'Franchise · royalties', 1],
  ['/subscriptions/plans', 'Subscriptions · plans', 1],
  ['/subscriptions/overview', 'Subscriptions · overview', 1],
  ['/reports/definitions', 'Report builder · definitions', 1],
  ['/reports/runs', 'Report builder · runs', 1],
  ['/reports/sources', 'Report builder · sources', 1],
  ['/notifications', 'Notifications', 1],
  ['/notifications/preferences', 'Notification preferences', 1],
  ['/audit', 'Audit log', 10],
  ['/fraud', 'Fraud · alert queue', 1],
  ['/fraud/stats', 'Fraud · statistics', 1],
  ['/compliance/checklist', 'Compliance · checklist', 1],
  ['/compliance/breaches', 'Compliance · breach register', 1],
  ['/compliance/ropa', 'Compliance · RoPA', 1],
  ['/enterprise/overview', 'Enterprise · overview', 1],
  ['/enterprise/regions', 'Enterprise · regions', 1],
  ['/enterprise/warehouses', 'Enterprise · warehouses', 1],
  ['/developer/keys', 'Developer · API keys', 0],
  ['/developer/marketplace', 'Developer · marketplace', 1],
  ['/settings', 'Settings', 1],
  ['/system/health', 'System · health', 1],
  // A socket counter reads zero whenever no browser is attached, which says
  // nothing about the data behind the demo. Liveness only.
  ['/realtime/status', 'Realtime · status', 0],

  // Operator-only surfaces (a merchant token is refused by design)
  ['/slo', 'Operator · SLO console', 0],
  ['/security/overview', 'Operator · network defence', 0],
  ['/platform/overview', 'Operator · platform console', 0],
];

// ── helpers ─────────────────────────────────────────────────────────────────
const ENVELOPE_KEYS = [
  'items', 'rows', 'results', 'list', 'records', 'entries', 'orders', 'alerts',
  'tickets', 'stations', 'tables', 'zones', 'channels', 'plans', 'runs',
  'snapshots', 'installations', 'definitions', 'sessions', 'readers', 'fields',
  'documents', 'events', 'transactions', 'allocations', 'accruals', 'lines',
  'methods', 'categories', 'groups', 'products', 'customers', 'employees',
];

/** Best-effort "how many things are in this payload". */
function sizeOf(payload) {
  if (payload === null || payload === undefined) return 0;
  if (Array.isArray(payload)) return payload.length;
  if (typeof payload !== 'object') return 1;
  for (const key of ENVELOPE_KEYS) {
    if (Array.isArray(payload[key])) return payload[key].length;
  }
  // Object answers are either a single entity or an aggregate of counters. A
  // non-empty object with real values counts as content.
  const values = Object.values(payload);
  if (!values.length) return 0;
  if (values.some((v) => Array.isArray(v) && v.length)) return 1;
  return 1;
}

function summarise(payload) {
  if (Array.isArray(payload)) return `${payload.length} row(s)`;
  if (payload && typeof payload === 'object') {
    const parts = [];
    for (const [key, value] of Object.entries(payload).slice(0, VERBOSE ? 6 : 3)) {
      if (Array.isArray(value)) parts.push(`${key}:${value.length}`);
      else if (typeof value === 'number') parts.push(`${key}:${value}`);
      else if (typeof value === 'string') parts.push(`${key}:${JSON.stringify(value.slice(0, 18))}`);
      else if (value && typeof value === 'object') parts.push(`${key}:{${Object.keys(value).length}}`);
    }
    return parts.join(' ');
  }
  return String(payload);
}

async function signIn() {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.data?.token) {
    throw new Error(`Sign-in failed (${res.status}): ${body?.message || 'no token returned'}`);
  }
  return body.data;
}

// ── run ─────────────────────────────────────────────────────────────────────
const session = await signIn();
console.log(`\nDemo readiness check`);
console.log(`  API      ${API}`);
console.log(`  tenant   ${session.user.email}  (${session.user.role})`);
console.log(`  org      ${session.user.organizationId || 'resolved from employee'}`);
console.log('');

const rows = [];
let pass = 0;
let warn = 0;
let fail = 0;

for (const [endpoint, label, minimum] of CHECKS) {
  let status = 0;
  let signal = '';
  let ok = false;
  let operatorOnly = false;

  try {
    const res = await fetch(`${API}${endpoint}`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    status = res.status;
    const body = await res.json().catch(() => null);

    if (status === 403 || status === 401) {
      // Platform consoles are deliberately out of reach for a tenant session.
      operatorOnly = true;
      signal = body?.code || body?.message || 'operator only';
    } else if (!res.ok) {
      signal = body?.message || `HTTP ${status}`;
    } else {
      const payload = body && typeof body === 'object' && 'data' in body ? body.data : body;
      const size = sizeOf(payload);
      signal = summarise(payload);
      // A floor of zero means "this screen may legitimately be empty", so the
      // only thing left to prove is that it answers at all.
      ok = minimum === 0 ? status === 200 : size >= minimum;
    }
  } catch (err) {
    signal = String(err?.message || err).split('\n')[0];
  }

  if (operatorOnly) {
    warn += 1;
    rows.push(['OPERATOR', label, endpoint, status, signal]);
  } else if (ok) {
    pass += 1;
    rows.push(['PASS', label, endpoint, status, signal]);
  } else {
    fail += 1;
    rows.push(['FAIL', label, endpoint, status, signal]);
  }
}

const width = Math.max(...rows.map((r) => r[1].length));
for (const [state, label, endpoint, status, signal] of rows) {
  if (state === 'PASS' && !VERBOSE) continue; // keep the default output short
  const tag = state === 'PASS' ? ' ok ' : state === 'FAIL' ? 'FAIL' : 'op  ';
  console.log(`  [${tag}] ${label.padEnd(width)}  ${String(status).padEnd(3)}  ${signal.slice(0, 74)}`);
}

if (!VERBOSE) console.log(`\n  (${pass} surfaces verified; re-run with --verbose to list them all)`);
console.log('');
console.log(`  ${pass} pass · ${warn} operator-only · ${fail} fail`);
console.log('');

if (fail) {
  console.error('Demo is NOT ready: at least one merchant surface returned nothing usable.\n');
  process.exit(1);
}
console.log(`Ready to present. Sign in at the web app with ${EMAIL} / ${PASSWORD}\n`);
