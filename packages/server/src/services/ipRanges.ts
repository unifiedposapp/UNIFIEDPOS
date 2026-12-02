// ─── IP address + CIDR primitives (pure, §37 network defence) ───────────────
// No dependencies and no I/O: everything the network-defence tier needs to
// decide "is this address inside this range". Kept separate from the DB-touching
// modules so the matching rules are unit-testable (an IPv6 parsing bug that
// silently fails to match an allow-list entry would lock out the monitoring
// probes, and an entry that over-matches would let an attacker walk past a ban).
//
// Deliberate behaviours:
//  - IPv4-mapped IPv6 (::ffff:a.b.c.d) is unwrapped, because Node reports a
//    v4 client connected to a v6 socket that way and an operator writing
//    "203.0.113.0/24" expects it to match.
//  - A prefix that covers one family never accidentally covers the other, so a
//    v4 ban cannot block "::1" and vice versa.
//  - Anything unparseable is treated as NOT matching, so a malformed header can
//    never earn its way onto an allow-list.

/** Byte length of an address family. */
const V4_BYTES = 4;
const V6_BYTES = 16;

export interface ParsedIp {
  bytes: number[];
  /** 32 or 128 — the address space the bytes belong to. */
  bits: number;
  /** Canonical text form (v4 dotted quad, or compressed lowercase v6). */
  address: string;
}

export interface CidrEntry {
  /** Exactly as written by the operator, for echo-back in the UI. */
  raw: string;
  /** Network address in canonical form. */
  network: string;
  /** Significant prefix length (32 for a bare IPv4 address). */
  prefix: number;
  bytes: number[];
  bits: number;
}

function bytesToV4(b: number[]): string {
  return b.join('.');
}

function bytesToV6(b: number[]): string {
  // 8 groups of 4 hex digits, then collapse the longest run of zero groups.
  const groups: string[] = [];
  for (let i = 0; i < V6_BYTES; i += 2) groups.push(((b[i] << 8) | b[i + 1]).toString(16));
  const parts = groups.map((g) => g.replace(/^0+/, '') || '0');
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '0') {
      if (runStart === -1) runStart = i;
      const len = i - runStart + 1;
      if (len > bestLen) {
        bestStart = runStart;
        bestLen = len;
      }
    } else {
      runStart = -1;
    }
  }
  // RFC 5952: only "::" for a run of two or more groups.
  if (bestLen >= 2) {
    const head = parts.slice(0, bestStart).join(':');
    const tail = parts.slice(bestStart + bestLen).join(':');
    return `${head}::${tail}`;
  }
  return parts.join(':');
}

/**
 * Byte offset of the embedded IPv4 address in a v4-mapped address
 * (::ffff:a.b.c.d), or -1. The deprecated "::a.b.c.d" form is deliberately NOT
 * recognised here: on bytes alone it is indistinguishable from "::1", so a
 * byte-only rule would report the loopback address as "0.0.0.1". That form is
 * detected from the text instead, in parseIp.
 */
function v4MappedOffset(bytes: number[]): number {
  const isAllZero = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (bytes[i] !== 0) return false;
    return true;
  };
  if (isAllZero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return 12;
  return -1;
}

function parseV4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseV6(text: string): number[] | null {
  let body = text;

  // An embedded IPv4 tail (::1.2.3.4, ::ffff:1.2.3.4) is worth four bytes, which
  // is two 16-bit groups - so rewrite it as those two groups and let the group
  // splitter below do all the work. Substituting a single placeholder group here
  // would shift every preceding group two bytes left and lose the "ffff" marker
  // that identifies a v4-mapped address.
  const lastColon = body.lastIndexOf(':');
  if (lastColon >= 0 && body.slice(lastColon + 1).includes('.')) {
    const tail = parseV4(body.slice(lastColon + 1));
    if (!tail) return null;
    const hi = ((tail[0] << 8) | tail[1]).toString(16);
    const lo = ((tail[2] << 8) | tail[3]).toString(16);
    body = `${body.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColon = body.indexOf('::');
  let head: string[];
  let tail: string[];
  if (doubleColon >= 0) {
    if (body.indexOf('::', doubleColon + 1) >= 0) return null; // two "::" is invalid
    head = body.slice(0, doubleColon).split(':').filter(Boolean);
    tail = body.slice(doubleColon + 2).split(':').filter(Boolean);
  } else {
    const groups = body.split(':');
    if (groups.length !== 8) return null;
    head = groups;
    tail = [];
  }

  const all = [...head, ...tail];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  if (doubleColon >= 0 && head.length + tail.length > 7) return null; // "::" must elide >=1 group
  if (doubleColon < 0 && head.length + tail.length !== 8) return null;

  const toBytes = (groups: string[]): number[] => {
    const out: number[] = [];
    for (const g of groups) {
      const n = parseInt(g, 16);
      out.push((n >> 8) & 0xff, n & 0xff);
    }
    return out;
  };

  const headBytes = toBytes(head);
  const tailBytes = toBytes(tail);
  const padGroups = 8 - head.length - tail.length;
  if (padGroups < 0) return null;
  const bytes = [...headBytes, ...new Array(padGroups * 2).fill(0), ...tailBytes];
  if (bytes.length !== V6_BYTES) return null;
  return bytes;
}

/** Parse a bare address (no prefix). Null when unparseable. */
export function parseIp(raw: string): ParsedIp | null {
  const text = normalizeIp(raw);
  if (!text) return null;
  if (text.includes(':')) {
    const bytes = parseV6(text);
    if (!bytes) return null;
    const offset = v4MappedOffset(bytes);
    // A v4-mapped address (or the deprecated "::1.2.3.4" spelling, recognisable
    // only because the text carries dots) is reported as its dotted quad, while
    // the 128-bit byte form is kept so a v6 entry can still match it. An
    // operator reading a blocklist - or an AWS WAF IP set - must see
    // "203.0.113.7", not the "::cb00:7107" those bytes look like in v6 form.
    const dotted = offset >= 0 || (text.includes('.') && /^::/.test(text));
    if (dotted) return { bytes, bits: 128, address: bytesToV4(bytes.slice(12, 16)) };
    return { bytes, bits: 128, address: bytesToV6(bytes) };
  }
  const bytes = parseV4(text);
  if (!bytes) return null;
  return { bytes, bits: 32, address: bytesToV4(bytes) };
}

/**
 * Trim the things proxies and Node add around an address: brackets, a v4 port
 * suffix, a %zone id, the leading "IPv4=" form some load balancers use, and
 * surrounding whitespace. Lowercases v6.
 *
 * An IPv6 address is deliberately never split on its last colon: a v6 port only
 * ever appears in bracket form (RFC 3986), which the bracket pass above already
 * removed, and guessing on the last group would turn the ordinary "2001:db8::1"
 * into "2001:db8::" - a different, unparseable address. Since this function
 * produces the key every verdict row is stored under, that kind of truncation
 * would silently un-ban attackers and lock out allow-listed v6 probes.
 */
export function normalizeIp(raw: string): string {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  // "IPv4=192.0.2.1" / "IPv6=[2001:db8::1]:443" - an ALB on a dual-stack target.
  if (/^ipv(4|6)=/i.test(s)) s = s.slice(s.indexOf('=') + 1).trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) s = s.slice(1, end);
  }
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (s.includes(':')) {
    // "203.0.113.7:56780": a v4 address with a port glued on, which some proxies
    // put in X-Real-IP. Exactly one colon, a numeric tail and a dotted-quad head
    // are all required, so no IPv6 form can be caught by this (a v6 port only
    // ever appears in brackets, handled above).
    const colon = s.indexOf(':');
    if (colon === s.lastIndexOf(':')) {
      const head = s.slice(0, colon);
      if (/^\d+$/.test(s.slice(colon + 1)) && /^\d{1,3}(\.\d{1,3}){3}$/.test(head)) s = head;
    }
  }
  return s.toLowerCase();
}

/** Parse "a.b.c.d/nn" or a bare address into a CIDR entry. Null if invalid. */
export function parseCidr(raw: string): CidrEntry | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const slash = text.lastIndexOf('/');
  const addrPart = slash >= 0 ? text.slice(0, slash) : text;
  const ip = parseIp(addrPart);
  if (!ip) return null;
  let prefix = ip.bits;
  if (slash >= 0) {
    const n = Number(text.slice(slash + 1));
    if (!Number.isInteger(n) || n < 0 || n > ip.bits) return null;
    prefix = n;
  }
  return { raw: text, network: ip.address, prefix, bytes: ip.bytes, bits: ip.bits };
}

/** Mask the address down to its network, e.g. 203.0.113.57/24 -> 203.0.113.0/24. */
function maskedBytes(bytes: number[], prefix: number): number[] {
  const out = bytes.slice();
  for (let i = prefix; i < out.length * 8; i++) {
    const byteIndex = i >> 3;
    const bitIndex = 7 - (i & 7);
    out[byteIndex] &= ~(1 << bitIndex) & 0xff;
  }
  return out;
}

/**
 * Does `ip` fall inside `entry`? A v4-mapped v6 address is unwrapped first so
 * that "::ffff:203.0.113.7" matches "203.0.113.0/24"; a pure v6 address never
 * matches a v4 entry.
 */
export function matchesCidr(ipRaw: string, entry: CidrEntry): boolean {
  const ip = parseIp(ipRaw);
  if (!ip) return false;
  const candidates: Array<{ bytes: number[]; bits: number }> = [{ bytes: ip.bytes, bits: ip.bits }];
  const offset = ip.bits === 128 ? v4MappedOffset(ip.bytes) : -1;
  if (offset >= 0) {
    candidates.push({ bytes: ip.bytes.slice(offset, offset + V4_BYTES), bits: 32 });
  } else if (ip.bits === 128 && !ip.address.includes(':')) {
    // Canonicalised to a dotted quad by parseIp (the "::1.2.3.4" spelling): match
    // the v4 form it now carries as well, so a v4 ban still reaches the client.
    const v4bytes = parseV4(ip.address);
    if (v4bytes) candidates.push({ bytes: v4bytes, bits: 32 });
  }
  const fullBytes = Math.floor(entry.prefix / 8);
  const remBits = entry.prefix % 8;

  for (const cand of candidates) {
    if (cand.bits !== entry.bits || cand.bytes.length !== entry.bytes.length) continue;
    let ok = true;
    for (let i = 0; i < fullBytes; i++) {
      if (cand.bytes[i] !== entry.bytes[i]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (remBits > 0) {
      const mask = (0xff << (8 - remBits)) & 0xff;
      if ((cand.bytes[fullBytes] & mask) !== (entry.bytes[fullBytes] & mask)) continue;
    }
    return true;
  }
  return false;
}

/** Split an env-style comma/space separated list, dropping blanks and junk. */
export function parseCidrList(value: string): CidrEntry[] {
  return String(value ?? '')
    .split(/[,\s;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseCidr)
    .filter((e): e is CidrEntry => e !== null);
}

/** True when the address matches any entry (bare addresses are /32 or /128). */
export function matchesAny(ipRaw: string, entries: CidrEntry[]): boolean {
  return entries.some((e) => matchesCidr(ipRaw, e));
}

/** Human-readable canonical form for storage/display; falls back to the input. */
export function canonicalIp(raw: string): string {
  const p = parseIp(raw);
  return p ? p.address : normalizeIp(raw);
}

export interface MergedBlocklist {
  cidrs: string[];
  /** Entries dropped because they are already covered by a broader one. */
  redundant: number;
  /** Entries dropped because the edge cap was reached. */
  truncated: number;
  cap: number;
}

/**
 * Merge bare IPs into /32 (or /128) entries, drop anything a broader entry
 * already covers, and cap the result — AWS WAF IP sets have a hard entry limit,
 * so the sync job must know exactly what it left out instead of failing silently.
 */
export function mergeBlocklist(addresses: string[], cap = 1000): MergedBlocklist {
  const entries: CidrEntry[] = [];
  let redundant = 0;
  for (const raw of addresses) {
    const e = parseCidr(raw);
    if (!e) {
      redundant++; // unparseable - counted, never emitted
      continue;
    }
    const networkBytes = maskedBytes(e.bytes, e.prefix);
    const network = e.bits === 32 ? bytesToV4(networkBytes) : bytesToV6(networkBytes);
    const key = `${network}/${e.prefix}`;
    if (entries.some((x) => `${x.network}/${x.prefix}` === key)) {
      redundant++;
      continue;
    }
    entries.push({ ...e, network });
  }

  // Drop entries covered by a broader entry of the same address space. CIDR
  // blocks nest, so once `e`'s own network address falls inside `o`, every
  // address `e` covers is also covered by `o`.
  const kept: CidrEntry[] = [];
  for (const e of entries) {
    const covered = entries.some(
      (o) => o !== e && o.bits === e.bits && o.prefix < e.prefix && matchesCidr(e.network, o),
    );
    if (covered) redundant++;
    else kept.push(e);
  }

  // Most-specific first: the narrow entries an operator just added are the ones
  // that must survive a truncation.
  kept.sort((a, b) => b.prefix - a.prefix || a.network.localeCompare(b.network));
  const cidrs = kept.map((e) => `${e.network}/${e.prefix}`);
  const truncated = Math.max(0, cidrs.length - cap);
  return { cidrs: cidrs.slice(0, cap), redundant, truncated, cap };
}

/** Is the address publicly routable? Loopback/private ranges are never banned. */
export function isPrivateOrLoopback(ipRaw: string): boolean {
  const special = [
    '127.0.0.0/8',
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '169.254.0.0/16',
    '::1/128',
    'fe80::/10',
    'fc00::/7',
    '0.0.0.0/8',
  ].map(parseCidr).filter((c): c is CidrEntry => c !== null);
  return matchesAny(ipRaw, special);
}
