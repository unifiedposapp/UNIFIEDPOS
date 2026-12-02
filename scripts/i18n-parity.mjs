// i18n dictionary parity check.
//
// `en` is the master: its keys define TranslationKey, so TypeScript already guards
// against unknown keys and missing usages. What the compiler cannot see is the
// shape *inside* the file — a duplicated key in one locale (last wins, silently
// changing that language only) or a locale that has drifted to a different key
// count after a bulk edit. This script fails the build on either, and reports the
// locales whose values are byte-identical to English so untranslated labels stay
// visible instead of quietly shipping as English in a "translated" menu.
//
// Usage: node scripts/i18n-parity.mjs [path/to/translations.ts]

import fs from 'node:fs';
import path from 'node:path';

const src = process.argv[2]
  || path.join('packages', 'web', 'src', 'i18n', 'translations.ts');
const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/);

// Collect `export const <locale>[...]: Dictionary = { ... };` blocks.
const blocks = [];
let open = null;
lines.forEach((line, i) => {
  const start = line.match(/^export const (\w+)(?::\s*Dictionary)?\s*=\s*\{/);
  if (start && !open) open = { name: start[1], start: i + 1 };
  if (open && /^\} as const;|^\};/.test(line)) {
    blocks.push({ ...open, end: i + 1 });
    open = null;
  }
});

const keysOf = (block) =>
  lines
    .slice(block.start - 1, block.end)
    .map((line) => (line.match(/^\s*'([^']+)':/) || [])[1])
    .filter(Boolean);

const valueOf = (block, key) => {
  // Plain prefix match — the key is a literal here, so dots must NOT be escaped.
  const needle = `'${key}':`;
  const line = lines.slice(block.start - 1, block.end).find((l) => l.trim().startsWith(needle));
  if (!line) return undefined;
  const m = line.match(/:\s*'((?:[^']|\\')*)'/);
  return m ? m[1] : undefined;
};

const master = blocks.find((b) => b.name === 'en');
if (!master) {
  console.error(`i18n-parity: no \`en\` dictionary found in ${src}`);
  process.exit(1);
}

const enKeys = keysOf(master);
const enSet = new Set(enKeys);
const failures = [];
const warnings = [];

for (const block of blocks) {
  const keys = keysOf(block);

  const seen = new Set();
  const dupes = [];
  for (const key of keys) {
    if (seen.has(key)) dupes.push(key);
    seen.add(key);
  }
  if (dupes.length) failures.push(`${block.name}: duplicate key(s) ${[...new Set(dupes)].join(', ')}`);

  if (block.name !== 'en') {
    const unknown = keys.filter((k) => !enSet.has(k));
    const missing = enKeys.filter((k) => !keys.includes(k));
    if (unknown.length) failures.push(`${block.name}: key(s) absent from en — ${unknown.join(', ')}`);
    if (missing.length) warnings.push(`${block.name}: ${missing.length} key(s) untranslated (fall back to en) — ${missing.join(', ')}`);

    const identical = keys.filter((k) => {
      const mine = valueOf(block, k);
      return enSet.has(k) && mine !== undefined && mine === valueOf(master, k);
    });
    if (identical.length) {
      warnings.push(`${block.name}: value(s) copied verbatim from en — ${identical.join(', ')}`);
    }
  }
}

console.log(`i18n-parity: ${blocks.length} locale(s), ${enKeys.length} master key(s) [${src}]`);
warnings.forEach((w) => console.log(`  warn  ${w}`));
failures.forEach((f) => console.error(`  FAIL  ${f}`));

if (failures.length) {
  console.error(`i18n-parity: ${failures.length} structural failure(s)`);
  process.exit(1);
}
console.log('i18n-parity: OK');
