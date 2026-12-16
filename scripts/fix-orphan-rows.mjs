#!/usr/bin/env node
// ─── Referential-integrity audit + orphan cleanup for Unified POS ────────────
// Some bulk wipe/seed operations delete parent rows with FK enforcement bypassed
// (session_replication_role=replica), which leaves "orphan" child rows whose
// parent no longer exists. A valid FK constraint does not re-scan existing data,
// so those orphans sit silently until a pg_dump/restore (or a JOIN) trips over
// them - which is exactly what made the restore-drill report FK violations.
//
// This script is DATA-DRIVEN: it discovers EVERY foreign key in the public
// schema from pg_constraint, counts orphan rows for each, and reports whether
// the constraint is validated. It never hardcodes table names, so it stays
// correct as the schema grows.
//
// Usage:
//   node scripts/fix-orphan-rows.mjs            # dry-run: report only, no writes
//   node scripts/fix-orphan-rows.mjs --apply    # delete orphans + validate FKs
//   node scripts/fix-orphan-rows.mjs --env=.env.production --max-passes=10
//
// Env: BACKUP_ENV / --env  = env file holding DATABASE_URL (default packages/server/.env)
// Exit: 0 ok, 1 config/connection error, 3 orphans remain after --apply.

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// ── arg parsing ──────────────────────────────────────────────────────────────
const flags = {};
for (const a of process.argv.slice(2)) {
  const eq = /^--([^=]+)=(.*)$/.exec(a);
  if (eq) flags[eq[1]] = eq[2];
  else if (a.startsWith('--')) flags[a.slice(2)] = true;
}
const APPLY = Boolean(flags.apply);
const VERBOSE = Boolean(flags.verbose);
const MAX_PASSES = Number.isFinite(Number(flags['max-passes'])) ? Number(flags['max-passes']) : 8;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = flags.env ? resolve(repoRoot, String(flags.env))
  : process.env.BACKUP_ENV ? resolve(repoRoot, process.env.BACKUP_ENV)
  : resolve(repoRoot, 'packages/server/.env');

let sourceUrl;
try {
  const envText = readFileSync(envFile, 'utf8');
  const m = /^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m.exec(envText);
  if (!m) throw new Error(`no DATABASE_URL in ${envFile}`);
  sourceUrl = m[1].split('?')[0];
} catch (err) {
  console.error(`[fix-orphan] ${err.message || err}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: sourceUrl });
const q = async (text, params) => (await client.query(text, params)).rows;

// Quote a SQL identifier that came from the catalog.
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function main() {
  await client.connect();
  const dbName = (await q('SELECT current_database() AS d'))[0].d;
  console.log(`[fix-orphan] connected to database "${dbName}" (${APPLY ? 'APPLY' : 'DRY-RUN'})`);

  // 1) Discover every FK in public + the attname maps we need to build predicates.
  const fks = await q(`
    SELECT con.oid, con.conname, con.convalidated,
           cc.relname AS child_table, pc.relname AS parent_table,
           con.conkey, con.confkey
    FROM pg_constraint con
    JOIN pg_class cc ON cc.oid = con.conrelid
    JOIN pg_class pc ON pc.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = cc.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public'
    ORDER BY cc.relname, con.conname`);

  // attnum -> attname per relation, resolved once.
  const attCache = new Map();
  async function attnames(table) {
    if (attCache.has(table)) return attCache.get(table);
    const rows = await q(
      `SELECT attnum, attname FROM pg_attribute
       WHERE attrelid = ('public.' || $1)::regclass AND attnum > 0`, [table]);
    const map = new Map(rows.map((r) => [r.attnum, r.attname]));
    attCache.set(table, map);
    return map;
  }

  // Build a reusable orphan predicate per FK.
  const specs = [];
  for (const fk of fks) {
    const cmap = await attnames(fk.child_table);
    const pmap = await attnames(fk.parent_table);
    const ccols = fk.conkey.map((n) => cmap.get(n));
    const pcols = fk.confkey.map((n) => pmap.get(n));
    if (ccols.some((c) => !c) || pcols.some((p) => !p)) continue; // dropped col; skip
    // All child FK columns must be non-null (a null col is a legitimate "unset"
    // optional relation, not an orphan), and no matching parent row may exist.
    const notNull = ccols.map((c) => `ch.${qi(c)} IS NOT NULL`).join(' AND ');
    const match = ccols.map((c, i) => `pa.${qi(pcols[i])} = ch.${qi(c)}`).join(' AND ');
    const predicate = `(${notNull}) AND NOT EXISTS (
        SELECT 1 FROM public.${qi(fk.parent_table)} pa WHERE ${match})`;
    specs.push({ ...fk, ccols, pcols, predicate });
  }

  async function countOrphans(s) {
    const rows = await q(`SELECT COUNT(*)::bigint AS n FROM public.${qi(s.child_table)} ch WHERE ${s.predicate}`);
    return Number(rows[0].n);
  }

  // 2) Initial audit.
  const audit = [];
  for (const s of specs) audit.push({ spec: s, orphans: await countOrphans(s) });
  const dirty = audit.filter((a) => a.orphans > 0);
  const invalid = audit.filter((a) => !a.spec.convalidated);

  console.log(`[fix-orphan] audited ${specs.length} foreign keys`);
  if (dirty.length === 0 && invalid.length === 0) {
    console.log('[fix-orphan] CLEAN - no orphan rows and every FK constraint is validated. Nothing to do.');
    return 0;
  }
  console.log('[fix-orphan] findings:');
  for (const a of audit) {
    if (a.orphans > 0 || !a.spec.convalidated || VERBOSE) {
      const val = a.spec.convalidated ? 'validated' : 'NOT VALID';
      const orph = a.orphans > 0 ? `${a.orphans} orphan(s)` : 'no orphans';
      console.log(`  - ${a.spec.child_table}.${a.spec.conname} -> ${a.spec.parent_table}  [${val}, ${orph}]`);
    }
  }

  if (!APPLY) {
    const total = dirty.reduce((n, a) => n + a.orphans, 0);
    console.log(`\n[fix-orphan] DRY-RUN: ${total} orphan row(s) across ${dirty.length} relationship(s); ${invalid.length} constraint(s) not validated.`);
    console.log('[fix-orphan] No changes were made. Re-run with --apply to delete orphans and validate constraints.');
    console.log('[fix-orphan] TAKE A BACKUP FIRST:  npm run backup');
    return 0;
  }

  // 3) Apply: delete orphans in iterative passes (deleting a parent-orphan can
  //    expose new orphans in tables that reference it), then validate FKs.
  console.log('\n[fix-orphan] APPLY: starting cleanup transaction');
  const deletedByTable = new Map();
  try {
    await client.query('BEGIN');
    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      let passDeleted = 0;
      for (const s of specs) {
        const n = await countOrphans(s);
        if (n === 0) continue;
        const res = await client.query(`DELETE FROM public.${qi(s.child_table)} ch WHERE ${s.predicate}`);
        const killed = res.rowCount || 0;
        if (killed > 0) {
          passDeleted += killed;
          deletedByTable.set(s.child_table, (deletedByTable.get(s.child_table) || 0) + killed);
          console.log(`  [pass ${pass}] deleted ${killed} orphan(s) from ${s.child_table} (${s.conname})`);
        }
      }
      if (passDeleted === 0) { console.log(`  [pass ${pass}] no further orphans - converged`); break; }
      if (pass === MAX_PASSES) console.warn(`  [pass ${pass}] hit --max-passes=${MAX_PASSES}; re-run to continue`);
    }

    // Re-validate any constraint that was NOT VALID; now that orphans are gone
    // this re-scans the table and marks the FK fully enforced.
    for (const s of specs) {
      if (s.convalidated) continue;
      await client.query(`ALTER TABLE public.${qi(s.child_table)} VALIDATE CONSTRAINT ${qi(s.conname)}`);
      console.log(`  validated ${s.child_table}.${s.conname}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[fix-orphan] APPLY failed, rolled back: ${err.message || err}`);
    return 1;
  }

  // 4) Post-check: recount to prove zero orphans and all validated.
  let remaining = 0;
  let stillInvalid = 0;
  for (const s of specs) {
    remaining += await countOrphans(s);
    const rows = await q('SELECT convalidated AS v FROM pg_constraint WHERE oid = $1', [s.oid]);
    if (rows[0] && !rows[0].v) stillInvalid++;
  }
  const totalDeleted = [...deletedByTable.values()].reduce((a, b) => a + b, 0);
  console.log(`\n[fix-orphan] deleted ${totalDeleted} orphan row(s) across ${deletedByTable.size} table(s):`);
  for (const [t, n] of [...deletedByTable.entries()].sort()) console.log(`  - ${t}: ${n}`);
  if (remaining === 0 && stillInvalid === 0) {
    console.log('[fix-orphan] FIXED - zero orphan rows remain and every FK constraint is validated.');
    return 0;
  }
  console.error(`[fix-orphan] INCOMPLETE - ${remaining} orphan(s) and/or ${stillInvalid} unvalidated constraint(s) remain; re-run --apply.`);
  return 3;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`[fix-orphan] error: ${err.message || err}`);
  code = 1;
} finally {
  await client.end().catch(() => {});
}
process.exit(code);
