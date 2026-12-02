import { describe, it, expect } from 'vitest';
import {
  canonicalIp,
  isPrivateOrLoopback,
  matchesAny,
  matchesCidr,
  mergeBlocklist,
  normalizeIp,
  parseCidr,
  parseCidrList,
  parseIp,
} from '../src/services/ipRanges';

// ─── IP / CIDR primitives (§37 network defence) ─────────────────────────────
// These functions decide who gets an allow-list pass and who gets a ban, so the
// two failure modes are a self-inflicted outage and an attacker walking past a
// block. Both are silent in production, which is why every form a proxy or Node
// can hand us is pinned here rather than trusted.

describe('parseIp', () => {
  it('reads a dotted quad into its bytes', () => {
    expect(parseIp('203.0.113.7')).toEqual({ bytes: [203, 0, 113, 7], bits: 32, address: '203.0.113.7' });
    expect(parseIp('0.0.0.0')).toEqual({ bytes: [0, 0, 0, 0], bits: 32, address: '0.0.0.0' });
    expect(parseIp('255.255.255.255')!.bytes).toEqual([255, 255, 255, 255]);
  });

  it('expands, compresses and lowercases IPv6 the way RFC 5952 says to', () => {
    expect(parseIp('2001:0db8:0000:0000:0000:ff00:0042:8329')!.address).toBe('2001:db8::ff00:42:8329');
    expect(parseIp('2001:DB8::66')!.address).toBe('2001:db8::66');
    expect(parseIp('fe80:0:0:0:0:0:0:1')!.address).toBe('fe80::1');
    expect(parseIp('::')!.address).toBe('::');
    expect(parseIp('::1')!.address).toBe('::1');
  });

  it('collapses the longest run of zero groups, and never a single group', () => {
    // RFC 5952: "::" only for a run of two or more 16-bit groups.
    expect(parseIp('2001:db8:0:1:2:3:4:5')!.address).toBe('2001:db8:0:1:2:3:4:5');
    expect(parseIp('2001:db8:0:0:2:3:4:5')!.address).toBe('2001:db8::2:3:4:5');
  });

  it('keeps the address space a v6 address lives in', () => {
    const parsed = parseIp('2001:db8::1')!;
    expect(parsed.bits).toBe(128);
    expect(parsed.bytes).toHaveLength(16);
    expect(parsed.bytes.slice(0, 2)).toEqual([0x20, 0x01]);
    expect(parsed.bytes[15]).toBe(1);
  });

  it('unwraps a v4-mapped address to its dotted quad, which is what an operator expects to read', () => {
    const parsed = parseIp('::ffff:203.0.113.7')!;
    expect(parsed.address).toBe('203.0.113.7');
    // The bytes stay the full 128-bit form, with the "ffff" marker exactly where
    // the standard puts it, so a v6 entry can still match the address.
    expect(parsed.bits).toBe(128);
    expect(parsed.bytes).toHaveLength(16);
    expect(parsed.bytes.slice(0, 10)).toEqual(new Array(10).fill(0));
    expect(parsed.bytes.slice(10, 16)).toEqual([0xff, 0xff, 203, 0, 113, 7]);
  });

  it('recognises the deprecated ::a.b.c.d spelling from its dots, without mangling ::1', () => {
    expect(parseIp('::1.2.3.4')!.address).toBe('1.2.3.4');
    // "::1" has no dots: it is loopback, and a byte-only rule would have called
    // it 0.0.0.1 and handed it to a different address family entirely.
    expect(parseIp('::1')!.address).toBe('::1');
  });

  it('refuses anything that is not an address, rather than guessing', () => {
    expect(parseIp('')).toBeNull();
    expect(parseIp('   ')).toBeNull();
    expect(parseIp('localhost')).toBeNull();
    expect(parseIp('203.0.113')).toBeNull();
    expect(parseIp('203.0.113.7.1')).toBeNull();
    // A fifth dotted part looks like "address.port" but is genuinely ambiguous
    // with a fifth octet, so it is refused instead of silently becoming a real
    // address that could match an allow-list entry.
    expect(parseIp('203.0.113.7.56780')).toBeNull();
    expect(parseIp('256.0.113.7')).toBeNull();
    expect(parseIp('203.0.113.-1')).toBeNull();
    expect(parseIp('2001:db8::1::2')).toBeNull();
    expect(parseIp('2001:db8:1:2:3:4:5')).toBeNull(); // seven groups, no "::"
    expect(parseIp('12345::1')).toBeNull(); // a group longer than four hex digits
    expect(parseIp(null as unknown as string)).toBeNull();
  });
});

describe('normalizeIp', () => {
  it('strips the wrapping proxies and Node add around an address', () => {
    expect(normalizeIp('  203.0.113.7 ')).toBe('203.0.113.7');
    expect(normalizeIp('203.0.113.7:56780')).toBe('203.0.113.7');
    expect(normalizeIp('[2001:db8::1]:8443')).toBe('2001:db8::1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIp('IPv4=192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeIp('IPv6=[2001:db8::1]:443')).toBe('2001:db8::1');
  });

  it('never treats the tail of an IPv6 address as a port', () => {
    // The bug this pins: "2001:db8::1" reads as though ":1" were a port, and the
    // truncated remainder is not even a valid address - so the operator's v6
    // allow-list entry silently stopped matching.
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normalizeIp('fe80::2')).toBe('fe80::2');
    expect(normalizeIp('::1')).toBe('::1');
    expect(normalizeIp('2001:db8::ff00:42:8329')).toBe('2001:db8::ff00:42:8329');
  });

  it('lowercases v6 and leaves v4 alone', () => {
    expect(normalizeIp('2001:DB8::AB')).toBe('2001:db8::ab');
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
  });

  it('is empty-safe', () => {
    expect(normalizeIp('')).toBe('');
    expect(normalizeIp(undefined as unknown as string)).toBe('');
  });
});

describe('canonicalIp', () => {
  it('is the parseable form when there is one, and the cleaned input when there is not', () => {
    expect(canonicalIp('203.0.113.7:443')).toBe('203.0.113.7');
    expect(canonicalIp('FE80::0001')).toBe('fe80::1');
    expect(canonicalIp('not-an-ip')).toBe('not-an-ip');
    expect(canonicalIp('')).toBe('');
  });
});

describe('parseCidr', () => {
  it('defaults a bare address to a full-length prefix', () => {
    expect(parseCidr('203.0.113.7')).toMatchObject({ raw: '203.0.113.7', network: '203.0.113.7', prefix: 32, bits: 32 });
    expect(parseCidr('2001:db8::1')!.prefix).toBe(128);
  });

  it('keeps the operator\'s text for echo-back but stores the parsed form', () => {
    const entry = parseCidr(' 2001:0DB8::1/32 ')!;
    expect(entry.raw).toBe('2001:0DB8::1/32');
    expect(entry.network).toBe('2001:db8::1');
    expect(entry.prefix).toBe(32);
    expect(entry.bits).toBe(128);
  });

  it('refuses a prefix outside its own address space', () => {
    expect(parseCidr('203.0.113.0/33')).toBeNull();
    expect(parseCidr('203.0.113.0/-1')).toBeNull();
    expect(parseCidr('203.0.113.0/abc')).toBeNull();
    expect(parseCidr('::/129')).toBeNull();
    expect(parseCidr('/24')).toBeNull();
    expect(parseCidr('')).toBeNull();
  });

  it('accepts the edges of both spaces', () => {
    expect(parseCidr('0.0.0.0/0')).toMatchObject({ network: '0.0.0.0', prefix: 0, bits: 32 });
    expect(parseCidr('::/0')).toMatchObject({ network: '::', prefix: 0, bits: 128 });
    expect(parseCidr('203.0.113.7/32')!.prefix).toBe(32);
  });
});

describe('matchesCidr', () => {
  const entry = (text: string) => parseCidr(text)!;

  it('matches inside a v4 network and outside it', () => {
    const block = entry('203.0.113.0/24');
    expect(matchesCidr('203.0.113.1', block)).toBe(true);
    expect(matchesCidr('203.0.113.255', block)).toBe(true);
    expect(matchesCidr('203.0.112.255', block)).toBe(false);
    expect(matchesCidr('203.0.114.0', block)).toBe(false);
  });

  it('honours a prefix that ends mid-byte', () => {
    expect(matchesCidr('198.51.100.130', entry('198.51.100.128/26'))).toBe(true);
    expect(matchesCidr('198.51.100.191', entry('198.51.100.128/26'))).toBe(true);
    expect(matchesCidr('198.51.100.192', entry('198.51.100.128/26'))).toBe(false);
    expect(matchesCidr('10.0.0.1', entry('10.0.0.0/31'))).toBe(true);
    expect(matchesCidr('10.0.0.2', entry('10.0.0.0/31'))).toBe(false);
  });

  it('normalizes the entry network so a host address in a ban still covers its block', () => {
    // An operator who bans "203.0.113.57/24" means the /24, not one address.
    expect(matchesCidr('203.0.113.9', entry('203.0.113.57/24'))).toBe(true);
  });

  it('matches a v4-mapped v6 client against the v4 ban the operator wrote', () => {
    expect(matchesCidr('::ffff:203.0.113.7', entry('203.0.113.0/24'))).toBe(true);
    expect(matchesCidr('::1.2.3.4', entry('1.2.3.0/24'))).toBe(true);
  });

  it('never lets a v4 ban reach a v6 address, or the other way round', () => {
    // Over-matching across families would let a /0-sized v4 rule swallow the
    // whole v6 space, which is how an adaptive limiter locks out real customers.
    expect(matchesCidr('2001:db8::1', entry('203.0.113.0/24'))).toBe(false);
    expect(matchesCidr('203.0.113.7', entry('2001:db8::/32'))).toBe(false);
    expect(matchesCidr('::1', entry('127.0.0.0/8'))).toBe(false);
    expect(matchesCidr('127.0.0.1', entry('::1/128'))).toBe(false);
  });

  it('matches v6 against v6', () => {
    expect(matchesCidr('2001:db8::abcd', entry('2001:db8::/32'))).toBe(true);
    expect(matchesCidr('2001:db9::1', entry('2001:db8::/32'))).toBe(false);
    expect(matchesCidr('2001:db8:0:1::5', entry('2001:db8:0:1::/64'))).toBe(true);
    expect(matchesCidr('2001:db8:0:2::5', entry('2001:db8:0:1::/64'))).toBe(false);
  });

  it('treats /0 as everything in its own family only', () => {
    expect(matchesCidr('203.0.113.7', entry('0.0.0.0/0'))).toBe(true);
    expect(matchesCidr('2001:db8::1', entry('::/0'))).toBe(true);
    expect(matchesCidr('2001:db8::1', entry('0.0.0.0/0'))).toBe(false);
  });

  it('never matches junk, so a forged header cannot earn its way through an allow-list', () => {
    expect(matchesCidr('', entry('203.0.113.0/24'))).toBe(false);
    expect(matchesCidr('203.0.113.0/24', entry('203.0.113.0/24'))).toBe(false);
    expect(matchesCidr('256.0.0.1', entry('0.0.0.0/0'))).toBe(false);
    expect(matchesCidr('undefined', entry('0.0.0.0/0'))).toBe(false);
    expect(matchesCidr('203.0.113.7.56780', entry('203.0.113.0/24'))).toBe(false);
  });
});

describe('parseCidrList / matchesAny', () => {
  it('splits on commas, whitespace, semicolons and newlines', () => {
    const entries = parseCidrList('203.0.113.0/24, 198.51.100.7 ;\n2001:db8::/32\t');
    expect(entries.map((e) => e.raw)).toEqual(['203.0.113.0/24', '198.51.100.7', '2001:db8::/32']);
  });

  it('drops blanks and unparseable items instead of failing the whole list', () => {
    // A single typo in an env var must not silently disable every ban.
    expect(parseCidrList('203.0.113.7, , nonsense, 198.51.100.0/24')).toHaveLength(2);
    expect(parseCidrList('')).toEqual([]);
    expect(parseCidrList(undefined as unknown as string)).toEqual([]);
  });

  it('answers true when any entry matches', () => {
    const entries = parseCidrList('198.51.100.0/24 203.0.113.7');
    expect(matchesAny('198.51.100.44', entries)).toBe(true);
    expect(matchesAny('203.0.113.7', entries)).toBe(true);
    expect(matchesAny('203.0.113.8', entries)).toBe(false);
    expect(matchesAny('203.0.113.8', [])).toBe(false);
  });
});

describe('mergeBlocklist', () => {
  it('turns bare addresses into full-length entries', () => {
    const merged = mergeBlocklist(['203.0.113.7', '2001:db8::1']);
    expect(merged.cidrs).toEqual(['2001:db8::1/128', '203.0.113.7/32']);
    expect(merged.redundant).toBe(0);
    expect(merged.truncated).toBe(0);
  });

  it('counts a duplicate once', () => {
    const merged = mergeBlocklist(['203.0.113.7', '203.0.113.7', '203.0.113.7/32']);
    expect(merged.cidrs).toEqual(['203.0.113.7/32']);
    expect(merged.redundant).toBe(2);
  });

  it('drops what a broader entry already covers', () => {
    const merged = mergeBlocklist(['203.0.113.0/24', '203.0.113.5', '203.0.113.200', '198.51.100.9']);
    expect(merged.cidrs).toEqual(['198.51.100.9/32', '203.0.113.0/24']);
    expect(merged.redundant).toBe(2);
  });

  it('normalizes a network written with host bits set', () => {
    expect(mergeBlocklist(['203.0.113.57/24']).cidrs).toEqual(['203.0.113.0/24']);
    expect(mergeBlocklist(['2001:db8::abcd/32']).cidrs).toEqual(['2001:db8::/32']);
  });

  it('never lets a v4 entry swallow a v6 one of the same prefix length', () => {
    const merged = mergeBlocklist(['0.0.0.0/0', '2001:db8::1/128']);
    expect(merged.cidrs).toContain('2001:db8::1/128');
  });

  it('keeps the narrowest entries when the edge cap forces a cut', () => {
    // The addresses an operator just added are the ones that must survive; a
    // broad range would already have covered them anyway.
    const merged = mergeBlocklist(['203.0.113.1', '203.0.113.2', '203.0.113.3', '198.51.99.0/24'], 2);
    expect(merged.cap).toBe(2);
    expect(merged.truncated).toBe(2);
    expect(merged.cidrs).toEqual(['203.0.113.1/32', '203.0.113.2/32']);
  });

  it('reports an unusable entry instead of emitting it to the edge', () => {
    const merged = mergeBlocklist(['203.0.113.7', 'not-an-ip', '']);
    expect(merged.cidrs).toEqual(['203.0.113.7/32']);
    expect(merged.redundant).toBe(2);
    expect(mergeBlocklist([])).toEqual({ cidrs: [], redundant: 0, truncated: 0, cap: 1000 });
  });

  it('is what the edge will accept: entries that re-parse and still match', () => {
    const merged = mergeBlocklist(['203.0.113.57/24', '198.51.100.7', '2001:db8::1']);
    for (const cidr of merged.cidrs) {
      const entry = parseCidr(cidr);
      expect(entry).not.toBeNull();
      expect(entry!.prefix).toBeGreaterThan(0);
    }
    expect(matchesAny('203.0.113.99', merged.cidrs.map(parseCidr).filter((c) => c !== null))).toBe(true);
    expect(matchesAny('198.51.100.7', merged.cidrs.map(parseCidr).filter((c) => c !== null))).toBe(true);
  });
});

describe('isPrivateOrLoopback', () => {
  it('recognises every range that must never be pushed to an edge blocklist', () => {
    for (const ip of ['127.0.0.1', '127.8.9.10', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '0.0.0.0']) {
      expect(isPrivateOrLoopback(ip)).toBe(true);
    }
    for (const ip of ['::1', 'fe80::1', 'fc00::1', 'fd12:3456::78']) {
      expect(isPrivateOrLoopback(ip)).toBe(true);
    }
  });

  it('lets public addresses through, including the documentation ranges the tests use', () => {
    for (const ip of ['203.0.113.7', '198.51.100.7', '192.0.2.1', '8.8.8.8', '2001:db8::1', '2606:4700:4700::1111']) {
      expect(isPrivateOrLoopback(ip)).toBe(false);
    }
  });

  it('checks the family, not the shape: a private v6 address is not a private v4 one', () => {
    expect(isPrivateOrLoopback('172.15.0.1')).toBe(false); // just outside 172.16/12
    expect(isPrivateOrLoopback('172.32.0.1')).toBe(false);
    expect(isPrivateOrLoopback('191.168.0.1')).toBe(false);
    expect(isPrivateOrLoopback('fe7f::1')).toBe(false);
    expect(isPrivateOrLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopback('::ffff:203.0.113.7')).toBe(false);
  });

  it('is false for unparseable input, so junk is never treated as safely internal', () => {
    expect(isPrivateOrLoopback('')).toBe(false);
    expect(isPrivateOrLoopback('nonsense')).toBe(false);
  });
});
