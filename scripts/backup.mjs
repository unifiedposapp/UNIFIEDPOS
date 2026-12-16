#!/usr/bin/env node
// ─── Production backup for Unified POS ───────────────────────────────────────
// Runs pg_dump (custom format) against the dev/production database from
// packages/server/.env and writes a timestamped .dump into the backups folder.
// Custom format is what pg_restore drills in scripts/restore-drill.mjs accept,
// and what point-in-time workflows expect. A backup that has never been
// restored is a rumor - run restore-drill.mjs regularly, not just this.
//
// Usage: node scripts/backup.mjs [target-dir]
//   default target: Desktop\Unified POS Backups

import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, existsSync, statSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ─── Args ────────────────────────────────────────────────────────────────────
//   positional     target directory (default: Desktop\Unified POS Backups)
//   --env=<file>   env file to read DATABASE_URL from (default packages/server/.env)
//   --keep=<n>     newest dumps to retain; older ones are pruned so a scheduled
//                  job can never fill the disk (default: BACKUP_KEEP env or 14;
//                  0 disables pruning)
const flags = {};
const positional = [];
for (const a of process.argv.slice(2)) {
  const eq = /^--([^=]+)=(.*)$/.exec(a);
  if (eq) flags[eq[1]] = eq[2];
  else if (a.startsWith('--')) flags[a.slice(2)] = true;
  else positional.push(a);
}
const envFile = flags.env ? resolve(repoRoot, String(flags.env)) : resolve(repoRoot, 'packages/server/.env');

const envText = readFileSync(envFile, 'utf8');
const m = /^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m.exec(envText);
if (!m) {
  console.error(`[backup] ${envFile} has no DATABASE_URL`);
  process.exit(1);
}
// Prisma appends ?schema=public which libpq tools reject - strip it.
const dbUrl = m[1].split('?')[0];
const parsed = new URL(dbUrl);

// Locate a libpq tool: PATH first, then the standard Windows/Linux install layout.
function findTool(name) {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore' });
    return name;
  } catch { /* not on PATH; fall through */ }
  const roots = ['C:/Program Files/PostgreSQL', '/usr/lib/postgresql'];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const v of readdirSync(root)) {
      const candidate = `${root}/${v}/bin/${name}${root.startsWith('C:') ? '.exe' : ''}`;
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const PG_DUMP = findTool('pg_dump');
if (!PG_DUMP) {
  console.error('[backup] pg_dump not found on PATH or in C:/Program Files/PostgreSQL/*/bin');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = positional[0] || resolve(homedir(), 'Desktop', 'Unified POS Backups');
mkdirSync(outDir, { recursive: true });
const outFile = resolve(outDir, `unified_pos_${stamp}.dump`);

console.log(`[backup] dumping ${parsed.pathname.slice(1)}@${parsed.host}:${parsed.port} -> ${outFile}`);
execFileSync(PG_DUMP, ['--format=custom', '--file', outFile, dbUrl], { stdio: 'inherit' });
const size = statSync(outFile).size;
console.log(`[backup] done: ${(size / 1024 / 1024).toFixed(2)} MB. Next: node scripts/restore-drill.mjs`);

// ─── Retention: keep only the N newest dumps so scheduled runs can't fill the disk.
const keepRaw = flags.keep !== undefined ? Number(flags.keep) : Number(process.env.BACKUP_KEEP ?? 14);
const keep = Number.isFinite(keepRaw) ? keepRaw : 14;
if (keep > 0) {
  const dumps = readdirSync(outDir)
    .filter((f) => f.startsWith('unified_pos_') && f.endsWith('.dump'))
    .map((f) => ({ f, t: statSync(resolve(outDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const s of dumps.slice(keep)) {
    try {
      rmSync(resolve(outDir, s.f));
      console.log(`[backup] pruned old dump ${s.f} (keeping newest ${keep})`);
    } catch (e) {
      console.warn(`[backup] could not prune ${s.f}:`, e?.message || e);
    }
  }
}
