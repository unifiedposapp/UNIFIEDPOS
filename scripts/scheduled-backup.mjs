#!/usr/bin/env node
// ─── Scheduled backup orchestrator for Unified POS ───────────────────────────
// The single entry point a cron job / Windows Scheduled Task should call. It
// runs a pg_dump backup (scripts/backup.mjs, which also prunes old dumps), then
// — when verification is enabled — proves that dump restores (scripts/
// restore-drill.mjs), and appends one audit line to backup.log. Exit is non-zero
// if the backup (or a requested verification) fails, so the scheduler can alert.
//
// Usage: node scripts/scheduled-backup.mjs [--keep=14] [--env=.env.production]
//                                          [--out=<dir>] [--verify]
//   --keep=N   dumps to retain (forwarded to backup.mjs; default 14)
//   --env=F    env file holding DATABASE_URL (forwarded to backup.mjs)
//   --out=DIR  backup directory (default: Desktop\Unified POS Backups)
//   --verify   also run the restore drill after a successful backup
//
// Env equivalents: BACKUP_KEEP, BACKUP_ENV, BACKUP_DIR, BACKUP_VERIFY=true.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = resolve(repoRoot, 'scripts');

const flags = {};
for (const a of process.argv.slice(2)) {
  const eq = /^--([^=]+)=(.*)$/.exec(a);
  if (eq) flags[eq[1]] = eq[2];
  else if (a.startsWith('--')) flags[a.slice(2)] = true;
}

const outDir = flags.out
  ? resolve(String(flags.out))
  : process.env.BACKUP_DIR
    ? resolve(String(process.env.BACKUP_DIR))
    : resolve(homedir(), 'Desktop', 'Unified POS Backups');
const keep = flags.keep !== undefined ? String(flags.keep) : (process.env.BACKUP_KEEP || '14');
const envFile = flags.env || process.env.BACKUP_ENV || '';
const verify = Boolean(flags.verify) || String(process.env.BACKUP_VERIFY || '').toLowerCase() === 'true';

mkdirSync(outDir, { recursive: true });
const logFile = resolve(outDir, 'backup.log');
const started = Date.now();

function log(line) {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(`[scheduled-backup] ${line}`);
  try { appendFileSync(logFile, `${stamped}\n`, 'utf8'); } catch { /* log is best-effort */ }
}

// Run a child script, capturing its output for the log; returns { code, output }.
function run(script, args) {
  try {
    const output = execFileSync(process.execPath, [resolve(scriptsDir, script), ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    process.stdout.write(output || '');
    return { code: 0, output: output || '' };
  } catch (e) {
    const output = `${e.stdout || ''}${e.stderr || ''}`;
    process.stdout.write(output);
    return { code: typeof e.status === 'number' ? e.status : 1, output };
  }
}

// Newest dump in the folder (for logging the artifact we just produced).
function newestDump() {
  if (!existsSync(outDir)) return null;
  const dumps = readdirSync(outDir)
    .filter((f) => f.startsWith('unified_pos_') && f.endsWith('.dump'))
    .map((f) => ({ f, t: statSync(resolve(outDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return dumps[0] || null;
}

const backupArgs = [`--keep=${keep}`];
if (envFile) backupArgs.push(`--env=${envFile}`);
backupArgs.push(outDir);

log(`START backup (keep=${keep}${envFile ? `, env=${envFile}` : ''}, verify=${verify}) -> ${outDir}`);
const backup = run('backup.mjs', backupArgs);

if (backup.code !== 0) {
  log(`FAIL backup exited ${backup.code}`);
  process.exit(1);
}

const dump = newestDump();
const sizeMb = dump ? (statSync(resolve(outDir, dump.f)).size / 1024 / 1024).toFixed(2) : '?';
let verifyNote = 'skipped';

if (verify) {
  const drillArgs = dump ? [resolve(outDir, dump.f)] : [];
  const drill = run('restore-drill.mjs', drillArgs);
  verifyNote = drill.code === 0 ? 'PASS' : `FAIL(exit ${drill.code})`;
  if (drill.code !== 0) {
    log(`FAIL backup ok (${dump?.f || '?'}, ${sizeMb} MB) but restore drill failed (exit ${drill.code})`);
    process.exit(2);
  }
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
log(`OK backup ${dump?.f || '?'} (${sizeMb} MB), verify=${verifyNote}, ${secs}s`);
process.exit(0);
