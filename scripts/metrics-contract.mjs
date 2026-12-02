#!/usr/bin/env node
// ─── Prometheus metric-name contract ─────────────────────────────────────────
// An alert expression that mentions a metric the server never exports does NOT
// fail: rate()/sum() over an absent series yields an empty result, so the alert
// silently never fires. The paging path then looks configured and is dead, which
// is the worst possible failure mode for the machinery that is supposed to tell
// you the SLA is being missed.
//
// So: every pos_* name used by the alert rules must be exported by the server,
// and every pos_* name used by an alert must be either exported or defined as a
// recording rule in the same file.
//
// Usage: node scripts/metrics-contract.mjs     (exit 1 on any break)
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

// ── What the server exports ─────────────────────────────────────────────────
// Metric names appear in observability.ts as `# HELP <name>`, `# TYPE <name> …`
// and as the leading identifier of a sample line inside a template string.
// Histogram exposition also produces <name>_bucket/_sum/_count from the base
// name, so the bucket suffix is derived rather than required separately.
const exporter = read('packages/server/src/services/observability.ts');
const exported = new Set();
for (const m of exporter.matchAll(/^#\s*(?:HELP|TYPE)\s+(pos_[a-z0-9_]+)/gm)) exported.add(m[1]);
for (const m of exporter.matchAll(/`(pos_[a-z0-9_]+)(?:\{[^`]*)?\s+\$\{/g)) exported.add(m[1]);

// Histograms: the app emits `pos_http_request_duration_seconds` buckets; confirm
// the _bucket child series name is reachable for histogram_quantile().
const histogramBase = [...exported].filter((n) => exporter.includes(`${n}_bucket`) || /_seconds$|_bytes$/.test(n));
for (const base of histogramBase) {
  if (exporter.includes(`${base}_bucket`)) exported.add(`${base}_bucket`);
}

if (exported.size === 0) {
  console.error('metrics contract FAILED:\n  - could not find any exported pos_* metric names');
  process.exit(1);
}

// ── What the rules reference ────────────────────────────────────────────────
// Only `expr:` blocks are expressions. Annotations, descriptions and comments
// mention metric names in prose all the time ("pos_security_* series are
// absent"), and scanning them would report a false break every time someone
// explained a decision well.
const rulesText = read('deploy/observability/prometheus-rules.yml');
const problems = [];

const defined = new Map(); // recording rule name -> line
const alerts = []; // {name, start, hasFor, hasAnnotations}
const lines = rulesText.split(/\r?\n/);

let current = null;
lines.forEach((line, i) => {
  const rec = /^\s*-\s+record:\s+(\S+)\s*$/.exec(line);
  const alert = /^\s*-\s+alert:\s+(\S+)\s*$/.exec(line);
  if (rec) {
    if (defined.has(rec[1])) problems.push(`duplicate recording rule "${rec[1]}" at L${i + 1}`);
    defined.set(rec[1], i + 1);
    current = { kind: 'record', name: rec[1], start: i + 1, hasFor: true, hasAnnotations: true };
  } else if (alert) {
    current = { kind: 'alert', name: alert[1], start: i + 1, hasFor: false, hasAnnotations: false };
    alerts.push(current);
  } else if (current) {
    if (/^\s*for:\s+\S+/.test(line)) current.hasFor = true;
    if (/^\s*annotations:/.test(line)) current.hasAnnotations = true;
    // A new group or a sibling rule at the item indent ends the current item.
    if (/^\s*(groups|rules|-\s+name):/.test(line) || /^\s{2}-\s+name:/.test(line)) current = null;
  }
});

/** Every `expr:` value in the file, with the line it started on. */
function expressions() {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)expr:\s*(\||>|-|)?\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const baseIndent = m[1].length;
    let text = m[3];
    if (m[2] === '|' || m[2] === '>' || text === '') {
      // Block scalar: consume everything more indented than the `expr:` key.
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === '') continue;
        if (l.match(/^ */)[0].length <= baseIndent) break;
        text += ' ' + l.trim();
      }
    }
    out.push({ text, line: i + 1 });
  }
  return out;
}

// Metric names legally contain colons (recording rules are conventionally
// `level:metric:operations`), so a token must be matched whole. Splitting on
// anything that is not a metric character is what stops `job:pos_http_errors:rate5m`
// from being misread as the non-existent `pos_http_errors`.
const METRIC_TOKEN = /[A-Za-z_:][A-Za-z0-9_:]*/g;
const referenced = new Map(); // name -> [lines]
for (const { text, line } of expressions()) {
  for (const token of text.match(METRIC_TOKEN) || []) {
    if (!token.includes('pos_')) continue;
    // Function names (rate, sum, clamp_min…) never carry a colon and are not
    // lower-case-with-pos_ … but be explicit, because `pos_slo` alone is also a
    // legal prefix of a function-looking name and would otherwise false-positive.
    if (/^(rate|sum|avg|min|max|count|increase|delta|irate|clamp_min|clamp_max|abs|ceil|floor|round|histogram_quantile|vector|scalar|label_replace|label_join|absent|present|time|timestamp|day_of_month|day_of_week|days_in_month|sort|sort_desc|topk|bottomk|quantile|stddev|stdvar|avg_over_time|min_over_time|max_over_time|sum_over_time|count_over_time|last_over_time|present_over_time|changes|resets|anomalies|deriv|predict_linear|double_exponential_smoothing)$/.test(token)) {
      continue;
    }
    if (!referenced.has(token)) referenced.set(token, []);
    referenced.get(token).push(line);
  }
}

// Recording-rule references resolve inside this file; only names that are
// exported by the server or recorded by a rule may appear in an expression.
const unknown = [];
for (const [name, at] of referenced) {
  if (exported.has(name) || defined.has(name)) continue;
  unknown.push({ name, refs: at });
}
for (const { name, refs } of unknown.sort((a, b) => a.name.localeCompare(b.name))) {
  problems.push(
    `"${name}" is used at L${refs.join(', ')} but is never exported by the server and is not a ` +
      `recording rule here — any alert on it silently never fires`,
  );
}

// Structural sanity: an alert without `for:` pages on a single scrape sample;
// one without annotations has nothing to show an on-call engineer.
for (const a of alerts) {
  if (!a.hasFor) problems.push(`alert "${a.name}" (L${a.start}) has no \`for:\` — it fires on one instantaneous sample`);
  if (!a.hasAnnotations) problems.push(`alert "${a.name}" (L${a.start}) has no annotations — nothing for on-call to read`);
}

// PromQL operator precedence: `sum(a) - sum(b) / c` means `a - (b/c)`. Flag any
// subtraction immediately followed by a division at the same nesting level, which
// is the shape that turns an availability ratio into a negative number.
lines.forEach((line, i) => {
  const t = line.trim();
  if (t.startsWith('#')) return;
  if (/^-\s*sum\(/.test(t) && /^\s*\/\s*clamp/.test(lines[i + 1]?.trim() || '')) {
    problems.push(
      `L${i + 1}: "sum(...) - sum(...)" followed by "/ ..." on L${i + 2} divides only the last ` +
        `term (PromQL binds / tighter than -); parenthesise the numerator`,
    );
  }
});

// histogram_quantile() needs a bucket series; catch the classic mistake of
// passing a plain gauge.
for (const m of rulesText.matchAll(/histogram_quantile\([^)]*?pos_[a-z0-9_]+_bucket/gs)) {
  const base = m[0].match(/(pos_[a-z0-9_]+)_bucket/)[1];
  if (!exported.has(base) && !exported.has(`${base}_bucket`)) {
    problems.push(`histogram_quantile() references "${base}_bucket" which the server does not export`);
  }
}

console.log(
  `metrics contract: ${exported.size} exported names, ${defined.size} recording rules, ` +
    `${alerts.length} alerts, ${referenced.size} referenced names`,
);

if (problems.length) {
  console.error('\nmetrics contract FAILED:');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('OK: every metric referenced by the alert rules is actually exported.');
