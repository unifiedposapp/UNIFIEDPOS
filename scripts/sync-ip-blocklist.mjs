#!/usr/bin/env node
// ─── Edge blocklist synchroniser (§37 → AWS WAF / any file-based edge) ───────
// The application decides *who* is blocked: ipTelemetry escalates a per-address
// verdict (LOW → SUSPECT → THROTTLE → BLOCKED) from anomaly findings, and an
// operator can pin a verdict by hand. That verdict only protects traffic that
// reaches Node. This script pushes the same decision to the edge, so a hostile
// address is refused before it consumes a socket, a DB connection or an SLI
// sample — which is the difference between "rate limited" and "not our problem".
//
// It is deliberately a *one-way mirror* with no clever reconciliation:
//   database (ip_verdicts)  →  desired CIDR set  →  edge object (replace)
// The app's own deny/allow lists are folded in so the edge and the process
// cannot disagree, and allow-listed addresses are removed from the block set
// even if a stale verdict says otherwise.
//
// Usage:
//   node scripts/sync-ip-blocklist.mjs                      # print the list (no writes)
//   node scripts/sync-ip-blocklist.mjs --target=file --out deploy/edge/blocklist.txt
//   node scripts/sync-ip-blocklist.mjs --target=waf         # update both AWS WAF IP sets
//   node scripts/sync-ip-blocklist.mjs --target=waf --dry-run
//   node scripts/sync-ip-blocklist.mjs --target=waf --scope REGIONAL --region eu-central-1
//
// Flags:
//   --target stdout|file|waf   where to publish (default: stdout; nothing mutates)
//   --out <path>               file target path (default: deploy/edge/blocklist.txt)
//   --scope CLOUDFRONT|REGIONAL  WAF scope (default CLOUDFRONT, which lives in us-east-1)
//   --region <aws-region>    required for --scope REGIONAL
//   --limit <n>              max addresses per family (default 100, the AWS WAF quota)
//   --dry-run               show the diff, change nothing
//   --v4-name / --v6-name    IP set names (defaults match deploy/aws/waf-ip-set-*.json)
//
// Schedule it: a host cron / Task Scheduler entry, or an ECS scheduled task or
// EventBridge-driven run of this same command (see deploy/aws/README.md).
// Exit code 0 = published (or nothing to do), 1 = failed to publish.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
};
const has = (name) => argv.includes(`--${name}`);

const TARGET = String(flag('target', 'stdout')).toLowerCase();
const OUT_PATH = resolve(repoRoot, String(flag('out', 'deploy/edge/blocklist.txt')));
const SCOPE = String(flag('scope', 'CLOUDFRONT')).toUpperCase();
const AWS_REGION = flag('region', SCOPE === 'CLOUDFRONT' ? 'us-east-1' : undefined);
const LIMIT = Math.min(100, Math.max(1, Number(flag('limit', 100)) || 100));
const DRY = has('dry-run');
const V4_NAME = String(flag('v4-name', 'unified-pos-blocked-ipv4'));
const V6_NAME = String(flag('v6-name', 'unified-pos-blocked-ipv6'));

if (!['stdout', 'file', 'waf'].includes(TARGET)) {
  console.error(`unknown --target ${TARGET} (expected stdout | file | waf)`);
  process.exit(1);
}
if (TARGET === 'waf' && SCOPE === 'REGIONAL' && !AWS_REGION) {
  console.error('a regional web ACL needs --region (WAF resources are regional)');
  process.exit(1);
}

// ─── Environment: DATABASE_URL + the operator-pinned IP lists ────────────────
// Same three sources the server itself reads, so a scheduled runner on the host
// needs no wrapper script.
function loadEnvFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
const envText = [process.env.DATABASE_URL && `DATABASE_URL=${process.env.DATABASE_URL}`, loadEnvFile(resolve(repoRoot, '.env')), loadEnvFile(resolve(repoRoot, 'packages/server/.env'))].filter(Boolean).join('\n');
const envValue = (name) => {
  const m = new RegExp(`^${name}="?([^"\\r\\n]+)"?`, 'm').exec(envText);
  return m ? m[1] : (process.env[name] || '');
};
const DATABASE_URL = envValue('DATABASE_URL').split('?')[0];
if (!DATABASE_URL) {
  console.error('DATABASE_URL not found in the environment or .env files');
  process.exit(1);
}

/** `10.0.0.0/8, 203.0.113.5` → CIDR strings, /32 and /128 added where missing. */
function toCidrs(raw) {
  return String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.includes('/') ? s : s.includes(':') ? `${s}/128` : `${s}/32`));
}

// ─── Address classification ─────────────────────────────────────────────────
// Mirrors ipRanges.isPrivateOrLoopback: those addresses can be a load balancer
// health check, a container sidecar or the operator's own laptop behind a VPN
// that happens to present a RFC1918 `X-Forwarded-For`. Blocking one at the edge
// is a self-inflicted outage that no metric will explain.
const V4_PRIVATE = [
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
function v4ToInt(ip) {
  const p = ip.split('.');
  if (p.length !== 4 || p.some((x) => !/^\d+$/.test(x) || Number(x) > 255)) return null;
  return (((+p[0] * 256 + +p[1]) * 256 + +p[2]) * 256 + +p[3]) >>> 0;
}
function isPrivateV4(ip) {
  const n = v4ToInt(ip);
  if (n === null) return false;
  return V4_PRIVATE.some(([base, bits]) => {
    const b = v4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (b & mask) >>> 0;
  });
}
function isPrivateV6(ip) {
  const s = ip.toLowerCase();
  if (s === '::1' || s === '::' || s.startsWith('::ffff:')) return true; // loopback + v4-mapped
  if (/^f[cd][0-9a-f]{2}:/.test(s)) return true;                          // unique-local fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(s)) return true;                           // link-local fe80::/10
  if (/^(2001:db8|3ff|5ff)/.test(s)) return true;                          // docs + v6-compatible + loopback
  return false;
}
function isPrivate(cidr) {
  const ip = cidr.split('/')[0];
  return ip.includes(':') ? isPrivateV6(ip) : isPrivateV4(ip);
}
const family = (cidr) => (cidr.includes(':') ? 'v6' : 'v4');

// ─── Desired state ──────────────────────────────────────────────────────────
const client = new pg.Client(DATABASE_URL);
await client.connect();

const now = new Date();
const { rows } = await client.query(
  `SELECT "ip", "manual", "blockedUntil", "level", "lastSeenAt"
     FROM "ip_verdicts"
    WHERE "level" = 'BLOCKED'
      AND ("manual" = true OR "blockedUntil" > $1)
    ORDER BY "lastSeenAt" DESC`,
  [now]
);
await client.end();

const pinned = [...toCidrs(envValue('IP_BLOCKLIST_CIDRS'))];
const allowed = [...toCidrs(envValue('IP_ALLOWLIST_CIDRS'))];

const dynamic = rows
  .map((r) => (r.ip.includes(':') ? `${r.ip}/128` : `${r.ip}/32`))
  .filter((c) => !isPrivate(c));

// Order matters: pinned ranges first (an operator decision outranks a verdict),
// then the most recently seen verdicts, then subtract anything allow-listed.
const desiredAll = [...new Set([...pinned, ...dynamic])].filter((c) => !allowed.some((a) => a === c));
const droppedPrivate = rows.length - dynamic.length;
const v4All = desiredAll.filter((c) => family(c) === 'v4');
const v6All = desiredAll.filter((c) => family(c) === 'v6');
const v4 = v4All.slice(0, LIMIT);
const v6 = v6All.slice(0, LIMIT);
const overflow = v4All.length - v4.length + (v6All.length - v6.length);

console.log(`sources: ${rows.length} BLOCKED verdicts (${droppedPrivate} private/loopback skipped), ${pinned.length} pinned ranges, ${allowed.length} allow-listed exclusions`);
if (overflow > 0) {
  console.log(`  NOTE: ${overflow} address(es) exceed the ${LIMIT}-per-family limit and were left for the in-process limiter. Raise the WAF quota or shard across more IP sets if this persists.`);
}
console.log(`desired: ${v4.length} IPv4, ${v6.length} IPv6`);

if (TARGET === 'stdout') {
  for (const c of [...v4, ...v6]) console.log(c);
  console.log(`\n(read-only: pass --target=file or --target=waf to publish)`);
  process.exit(0);
}

if (TARGET === 'file') {
  const body = [...v4, ...v6].join('\n') + ([...v4, ...v6].length ? '\n' : '');
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  if (DRY) {
    console.log(`dry run: would write ${body.split('\n').filter(Boolean).length} line(s) to ${OUT_PATH}`);
    process.exit(0);
  }
  writeFileSync(OUT_PATH, body, 'utf8');
  console.log(`wrote ${OUT_PATH}`);
  process.exit(0);
}

// ─── AWS WAF ────────────────────────────────────────────────────────────────
const AWS_BIN = process.platform === 'win32' ? 'aws.exe' : 'aws';
function aws(args) {
  const res = spawnSync(AWS_BIN, [...args, '--no-cli-pager'], { encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    throw new Error(`the AWS CLI is not installed or not on PATH (${AWS_BIN})`);
  }
  const out = res.stdout || '';
  if (res.status !== 0) {
    const err = (res.stderr || out || '').trim();
    const e = new Error(err.split('\n').slice(-2).join(' '));
    e.output = out;
    e.isMissing = /WAFNonexistentItemException|does not exist|not found/i.test(err);
    throw e;
  }
  try {
    return out.trim() ? JSON.parse(out) : {};
  } catch {
    throw new Error(`unparseable AWS CLI output: ${out.slice(0, 200)}`);
  }
}

/** Replace one IP set's addresses, creating the set if it does not exist yet. */
async function publish(name, version, addresses) {
  const base = ['wafv2', '--region', AWS_REGION];
  const scopeArgs = ['--scope', SCOPE];
  const def = { Name: name, Scope: SCOPE, IPAddressVersion: version };
  try {
    const got = aws([...base, 'get-ip-set', ...scopeArgs, '--name', name]);
    const set = got.IPSet || {};
    const current = new Set(set.Addresses || []);
    const wanted = new Set(addresses);
    const adds = [...wanted].filter((a) => !current.has(a));
    const removes = [...current].filter((a) => !wanted.has(a));
    console.log(`${name}: ${current.size} → ${wanted.size} (+${adds.length} / -${removes.length})`);
    if (DRY) {
      for (const a of adds.slice(0, 10)) console.log(`  + ${a}`);
      for (const r of removes.slice(0, 10)) console.log(`  - ${r}`);
      return;
    }
    const updateArgs = [...base, 'update-ip-set', ...scopeArgs, '--id', set.Id, '--name', name];
    if (got.LastModifiedToken) updateArgs.push('--token', got.LastModifiedToken);
    aws([...updateArgs,
      '--ip-set', JSON.stringify({
        Id: set.Id,
        Name: name,
        Description: set.Description || 'Unified POS edge blocklist, maintained by scripts/sync-ip-blocklist.mjs',
        IPAddressVersion: version,
        Addresses: addresses,
      })]);
    console.log(`  updated ${set.Arn || name}`);
  } catch (err) {
    if (!err.isMissing) throw err;
    console.log(`${name}: does not exist yet — creating with ${addresses.length} address(es)`);
    if (DRY) return;
    const created = aws([...base, 'create-ip-set', ...scopeArgs, '--ip-set', JSON.stringify({
      Name: name,
      Scope: SCOPE,
      Description: `Unified POS edge blocklist (${version}), maintained by scripts/sync-ip-blocklist.mjs`,
      IPAddressVersion: version,
      Addresses: addresses,
    })]);
    console.log(`  created ${created.Arn}`);
    const placeholder = version === 'IPV4' ? 'V4' : 'V6';
    console.log(`  next: put the Arn into deploy/aws/waf-web-acl.json (<WAF_IP_SET_${placeholder}_ARN>) and apply the ACL`);
  }
}

try {
  await publish(V4_NAME, 'IPV4', v4);
  await publish(V6_NAME, 'IPV6', v6);
  if (!DRY) console.log('edge blocklist in sync with the platform verdicts');
} catch (err) {
  console.error(`sync failed: ${err.message}`);
  console.error('  the in-process limiter keeps enforcing meanwhile, so this is degraded protection, not an outage');
  process.exit(1);
}
