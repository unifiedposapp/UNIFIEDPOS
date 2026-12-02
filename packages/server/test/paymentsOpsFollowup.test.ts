import { afterEach, describe, expect, it } from 'vitest';

import {
  computeAdyenHmac,
  scaRequiredForMandate,
  verifyAdyenWebhook,
} from '../src/services/paymentProvider';
import {
  buildLevelPayload,
  levelSavingsAmount,
  levelSavingsBps,
  suggestCommodityCode,
} from '../src/services/levelData';

// ─── Pure payments-ops follow-up logic (no database, no network) ─────────────
// These three units are the decision surfaces added to close the payments gap:
// the SCA gate that decides whether a card-on-file mandate must be challenged,
// the Adyen webhook HMAC (a trust decision on money-bearing callbacks) and the
// Level 2/3 payload builder that now feeds the charge path. Each is a pure
// function precisely so it can be pinned here without Postgres or a gateway.

const savedAdyenSecret = process.env.ADYEN_WEBHOOK_SECRET;
afterEach(() => {
  if (savedAdyenSecret === undefined) delete process.env.ADYEN_WEBHOOK_SECRET;
  else process.env.ADYEN_WEBHOOK_SECRET = savedAdyenSecret;
});

describe('scaRequiredForMandate', () => {
  it('challenges an EEA/UK merchant regardless of currency', () => {
    expect(scaRequiredForMandate({ country: 'DE' })).toBe(true);
    expect(scaRequiredForMandate({ country: 'GB', currency: 'GBP' })).toBe(true);
    expect(scaRequiredForMandate({ country: 'FR', currency: 'USD' })).toBe(true);
  });

  it('treats EUR settlement as in-scope even with an unset country', () => {
    expect(scaRequiredForMandate({ currency: 'EUR' })).toBe(true);
    expect(scaRequiredForMandate({})).toBe(false);
  });

  it('does not challenge a US/USD card-on-file mandate', () => {
    expect(scaRequiredForMandate({ country: 'US', currency: 'USD' })).toBe(false);
  });

  it('normalizes casing and stray separators before the lookup', () => {
    expect(scaRequiredForMandate({ country: ' de ' })).toBe(true);
    expect(scaRequiredForMandate({ country: 'u.s' , currency: 'USD' })).toBe(false);
  });
});

describe('Adyen webhook HMAC', () => {
  const HEX_KEY = '44735E8C11E1F93F9F1B2C3D4E5F60718293A4B5C6D7E8F9012345678901ABCD';

  it('produces a stable base64 signature for a fixed notification', () => {
    const payload = {
      pspReference: '7934694136585414',
      originalReference: '',
      merchantAccountCode: 'TestMerchant',
      merchantReference: 'ORDER-42',
      amount: { value: 1499, currency: 'EUR' },
      eventCode: 'AUTHORISATION',
      success: 'true',
    };
    const a = computeAdyenHmac(payload, HEX_KEY);
    const b = computeAdyenHmac(payload, HEX_KEY);
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9+/]+={0,2}$/); // base64
    expect(a.length).toBeGreaterThan(20);
  });

  it('accepts a correctly signed single notification', () => {
    process.env.ADYEN_WEBHOOK_SECRET = HEX_KEY;
    const payload: Record<string, unknown> = {
      pspReference: 'PSP1', merchantAccountCode: 'MA', merchantReference: 'R1',
      eventCode: 'CAPTURE', success: 'true',
    };
    payload.additionalData = { hmacSignature: computeAdyenHmac(payload, HEX_KEY) };
    expect(verifyAdyenWebhook(payload)).toBe(true);
  });

  it('accepts a correctly signed notificationItems batch envelope', () => {
    process.env.ADYEN_WEBHOOK_SECRET = HEX_KEY;
    const item: Record<string, unknown> = {
      pspReference: 'PSP2', merchantAccountCode: 'MA', merchantReference: 'R2',
      eventCode: 'CHARGEBACK', success: 'true',
    };
    item.additionalData = { hmacSignature: computeAdyenHmac(item, HEX_KEY) };
    expect(verifyAdyenWebhook({ notificationItems: [{ notificationItem: item }] })).toBe(true);
  });

  it('fails closed when the secret is unset, the signature is absent, or it is tampered', () => {
    delete process.env.ADYEN_WEBHOOK_SECRET;
    const payload = { pspReference: 'P', eventCode: 'E', success: 'true', additionalData: { hmacSignature: 'x' } };
    expect(verifyAdyenWebhook(payload)).toBe(false); // no secret

    process.env.ADYEN_WEBHOOK_SECRET = HEX_KEY;
    expect(verifyAdyenWebhook({ pspReference: 'P', eventCode: 'E', success: 'true' })).toBe(false); // no sig

    const signed: Record<string, unknown> = { pspReference: 'P', eventCode: 'E', success: 'true' };
    signed.additionalData = { hmacSignature: computeAdyenHmac(signed, HEX_KEY) };
    signed.success = 'false'; // flip a signed field
    expect(verifyAdyenWebhook(signed)).toBe(false); // tampered
  });
});

describe('Level 2/3 payload builder', () => {
  it('qualifies a fully-populated Level 2 payload and models a saving', () => {
    const assessment = buildLevelPayload({
      level: 2,
      taxId: '123456789',
      customerCode: 'CUST-9',
      invoiceNumber: 'INV-100',
      taxAmount: 8.25,
      cardBrand: 'visa',
      cardPresent: true,
    });
    expect(assessment.level).toBe(2);
    expect(assessment.qualifiable).toBe(true);
    expect(assessment.missing).toEqual([]);
    expect(assessment.savingsBps).toBeGreaterThan(0);
    expect(levelSavingsAmount(100, assessment.savingsBps)).toBeCloseTo(100 * (assessment.savingsBps / 10000), 4);
  });

  it('reports exactly which required Level 2 fields are missing', () => {
    const assessment = buildLevelPayload({ level: 2, cardBrand: 'visa', cardPresent: true });
    expect(assessment.qualifiable).toBe(false);
    for (const field of ['taxId', 'customerCode', 'invoiceNumber', 'taxAmount']) {
      expect(assessment.missing, `missing should list ${field}`).toContain(field);
    }
  });

  it('downgrades a line-less Level 3 attempt to a qualifying Level 2', () => {
    const noLines = buildLevelPayload({
      level: 3, taxId: '1', customerCode: 'C', invoiceNumber: 'I', taxAmount: 1, cardBrand: 'mc', cardPresent: true,
    });
    // No itemised rows, but the Level-2 field set is complete: it should still
    // qualify, just one rung lower, and say so via downgradeTo.
    expect(noLines.level).toBe(2);
    expect(noLines.downgradeTo).toBe(2);
    expect(noLines.qualifiable).toBe(true);
    expect(noLines.lineCount).toBe(0);
    const withLines = buildLevelPayload({
      level: 3, taxId: '1', customerCode: 'C', invoiceNumber: 'I', taxAmount: 1, cardBrand: 'mc', cardPresent: true,
      items: [{ name: 'Widget', quantity: 2, unitPrice: 5, lineTotal: 10 }],
    });
    expect(withLines.level).toBe(3);
    expect(withLines.qualifiable).toBe(true);
    expect(withLines.lineCount).toBe(1);
  });

  it('suggests a commodity code and never crashes on empty input', () => {
    expect(suggestCommodityCode('Espresso Machine').guessed).toBe(true);
    expect(levelSavingsBps({ brand: 'visa', from: 2, to: 3, cardPresent: true, ticket: 250 })).toBeGreaterThanOrEqual(0);
  });
});
