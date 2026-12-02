#!/usr/bin/env node
// ─── Migration / schema drift gate ──────────────────────────────────────────
// Local development uses `prisma db push`, which changes the database but writes
// no migration file. A schema edited that way looks flawless on the developer's
// machine and then ships a container whose `migrate deploy` builds a *different*
// schema — the first query touching a missing column throws P2022 in production,
// not in dev. This happened twice during the build-out, so the assertion CI makes
// is made available locally, in seconds, against a scratch database.
//
// Two checks, and they catch different mistakes:
//   1. migrations -> empty database -> schema.prisma
//      fails when a model was added but no migration was created (`migrate dev`
//      forgotten); this is the one that breaks a fresh deploy
//   2. the live DATABASE_URL -> schema.prisma
//      fails when the dev database was db-pushed ahead of the migration chain
//
// Usage: node scripts/db-drift.mjs            (exit 1 on any drift)
//        node scripts/db-drift.mjs --keep     (leave the scratch databases)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = resolve_root();
const keep = process.argv.includes('--keep');

function resolve_root() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..');
}

function readEnv(name) {
  for (const rel of ['.env', path.join('packages', 'server', '.env')]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const m = new RegExp(`^${name}="?([^"\\r\\n]+)"?`, 'm').exec(fs.readFileSync(file, 'utf8'));
    if (m) return m[1];
  }
  return process.env[name];
}

const DATABASE_URL = process.env.DATABASE_URL || readEnv('DATABASE_URL');
if (!DATABASE_URL) throw new Error('DATABASE_URL not found (checked env and packages/server/.env)');

const base = new URL(DATABASE_URL);
const adminConn = {
  host: base.hostname,
  port: Number(base.port || 5432),
  user: base.username,
  password: decodeURIComponent(base.password),
  database: 'postgres',
};
const urlFor = (dbName) =>
  `${base.protocol}//${base.username}:${base.password}@${base.hostname}:${base.port || 5432}/${dbName}?schema=public`;

const FRESH = 'unified_pos_drift';
const SHADOW = 'unified_pos_drift_shadow';
const SCHEMA = path.join('prisma', 'schema.prisma');
const SERVER_DIR = path.join(root, 'packages', 'server');
// Invoked through node rather than `npx prisma`: the .cmd shim needs a shell on
// Windows, and a shell would reinterpret the `?`/`&` in a connection URL.
const PRISMA_CLI = path.join(root, 'node_modules', 'prisma', 'build', 'index.js');

function prisma(args, extraEnv = {}) {
  if (!fs.existsSync(PRISMA_CLI)) throw new Error(`prisma CLI not found at ${PRISMA_CLI} - run npm install`);
  const r = spawnSync(process.execPath, [PRISMA_CLI, ...args], {
    cwd: SERVER_DIR,
    encoding: 'utf8',
    // Prisma loads packages/server/.env itself; an explicit DATABASE_URL here wins,
    // which is how the chain is replayed onto the scratch database.
    env: { ...process.env, ...extraEnv },
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function recreate(client, dbName) {
  // FORCE so an open dev connection does not block the rebuild of a scratch db.
  await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await client.query(`CREATE DATABASE ${dbName}`);
}

const problems = [];
const admin = new pg.Client(adminConn);
await admin.connect();
try {
  await recreate(admin, FRESH);
  await recreate(admin, SHADOW);

  // ── 1. the committed chain must replay onto an empty database ──────────────
  const deploy = prisma(['migrate', 'deploy', `--schema=${SCHEMA}`], { DATABASE_URL: urlFor(FRESH) });
  const applied = (deploy.out.match(/Applying migration/g) || []).length;
  if (deploy.code !== 0) {
    problems.push(`migrate deploy failed against an empty database:\n${deploy.out.trim().split('\n').slice(-12).join('\n')}`);
    console.log('migrations replay: FAILED to apply');
  } else {
    console.log(`migrations replay: ${applied} migration(s) applied to an empty database`);
  }

  const diffAgainst = async (label, from) => {
    const d = prisma([
      'migrate', 'diff',
      '--from-url', from,
      '--to-schema-datamodel', SCHEMA,
      '--shadow-database-url', urlFor(SHADOW),
      '--exit-code', '--script',
    ]);
    const sql = d.out.replace(/^-- This is an empty migration\.\s*$/gm, '').trim();
    if (d.code === 0 && !sql) {
      console.log(`drift ${label}: clean`);
      return;
    }
    // Any non-zero exit means the two sides differ (prisma returns 2 for a
    // datamodel diff, 1 for a database diff). The generated body is what matters:
    // it names the exact columns or tables the migration chain is missing.
    const summary = sql
      .split('\n')
      .filter((l) => /^\s*(CREATE TABLE|ALTER TABLE|DROP|CREATE (UNIQUE )?INDEX)/i.test(l))
      .slice(0, 15)
      .map((l) => '      ' + l.trim())
      .join('\n');
    problems.push(
      `${label} differs from schema.prisma (prisma exit ${d.code}):\n${summary || sql.slice(0, 800) || d.out.trim().slice(-600)}`,
    );
    console.log(`drift ${label}: DIFFERENT`);
  };

  await diffAgainst('migrations vs schema', urlFor(FRESH));

  // ── 2. the database the developer is actually pointing at ──────────────────
  await diffAgainst('live DATABASE_URL vs schema', DATABASE_URL);
} finally {
  if (!keep) {
    for (const dbName of [FRESH, SHADOW]) {
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } catch {
        // a locked scratch db is not worth failing the gate over
      }
    }
  }
  await admin.end();
}

if (problems.length) {
  console.error('\nschema drift FAILED:');
  for (const p of problems) console.error('  - ' + p);
  console.error(
    '\n  Fix: create the missing migration with `npx prisma migrate dev --name <slug>`\n' +
      '  (from packages/server) rather than relying on db:push, then re-run this gate.',
  );
  process.exit(1);
}
console.log('\nOK: migrations, live database and schema.prisma all agree.');
