import { describe, it, expect } from 'vitest';
import {
  EXPIRY_WARNING_MONTHS,
  MANDATE_STALE_MONTHS,
  authorizeCharge,
  brandOf,
  consentTextFor,
  isExpired,
  isTerminalFailure,
  maskPan,
  mandateTypeFor,
  methodDisplay,
  monthsToExpiry,
  needsUpdator,
  luhnValid,
  reusableWithoutConsent,
  selectDefaultMethod,
  TERMINAL_VAULT_CODES,
  type MandateLike,
  type StoredMethodLike,
} from '../src/services/cardVault';

// ─── Card-on-file vault + CIT/MIT mandate rules ─────────────────────────────
// Charging a stored card without a live mandate is a network violation that the
// issuer still approves — the chargeback simply arrives later, with no liability
// shift. So `authorizeCharge` is the gate, and these tests are the proof that the
// gate is shut for each of the ways a real integration gets it wrong.

const NOW = new Date('2026-01-15T12:00:00Z');

const method = (over: Partial<StoredMethodLike> = {}): StoredMethodLike => ({
  id: 'cm_1',
  providerToken: 'pm_1',
  providerCustomerId: 'cus_1',
  displayBrand: 'VISA',
  last4: '4242',
  expiryMonth: 4,
  expiryYear: 2029,
  status: 'ACTIVE',
  lastUsedAt: '2026-01-10T00:00:00Z',
  addedAt: '2024-01-01T00:00:00Z',
  ...over,
});

const mandate = (over: Partial<MandateLike> = {}): MandateLike => ({
  id: 'md_1',
  cardMethodId: 'cm_1',
  type: 'RECURRING',
  status: 'ACTIVE',
  interval: 'MONTHLY',
  amountCap: 50,
  firstAmount: 12,
  notificationDays: 3,
  consentAt: '2025-06-01T00:00:00Z',
  mandateReference: 'md_stripe_1',
  ...over,
});

const mit = (over: Record<string, unknown> = {}) =>
  authorizeCharge({ method: method(), mandate: mandate(), origin: 'MIT', amount: 12, now: NOW, ...over } as never);

describe('no PAN leaves the vault', () => {
  it('reduces a plausible card number to its last four and nothing else', () => {
    expect(maskPan('4111 1111 1111 1111')).toBe('1111');
    expect(maskPan('4012888888881881')).toBe('1881');
  });

  it('refuses anything that is not PAN-shaped rather than echoing it back', () => {
    expect(maskPan('4242')).toBeNull();          // too short: a last4, not a PAN
    expect(maskPan('41111111111111111111')).toBeNull(); // 20 digits: not a card
    expect(maskPan(null)).toBeNull();
    expect(maskPan(undefined)).toBeNull();
  });

  it('keeps the cashier-facing string free of the stored token', () => {
    const line = methodDisplay(method());
    expect(line).toContain('Visa');
    expect(line).toContain('•••• 4242');
    expect(line).toContain('exp 04/29');
    expect(line).not.toContain('pm_1');
    expect(methodDisplay({ id: 'x' })).toBe('');
  });

  it('reads the brand back off the stored method', () => {
    expect(brandOf(method({ displayBrand: 'mastercard' }))).toBe('MASTERCARD');
    expect(brandOf(method({ displayBrand: null }))).toBe('OTHER');
  });
});

describe('luhnValid', () => {
  it('accepts a check-digit-correct number and rejects a mistyped one', () => {
    expect(luhnValid('4242424242424242')).toBe(true);
    expect(luhnValid('4242 4242 4242 4242')).toBe(true);
    expect(luhnValid('4242424242424243')).toBe(false);
    expect(luhnValid('1234')).toBe(false);
  });
});

describe('expiry arithmetic', () => {
  it('is valid through the last day of the stated month', () => {
    expect(isExpired({ expiryMonth: 4, expiryYear: 2026 }, new Date('2026-04-30T23:00:00Z'))).toBe(false);
    expect(isExpired({ expiryMonth: 4, expiryYear: 2026 }, new Date('2026-05-01T00:00:00Z'))).toBe(true);
  });

  it('understands a two-digit year as this century', () => {
    // "04/29" is April 2029, not April 1929: reading it literally declines a live card.
    expect(isExpired({ expiryMonth: 4, expiryYear: 29 }, NOW)).toBe(false);
    expect(monthsToExpiry({ expiryMonth: 4, expiryYear: 29 }, NOW)).toBe(39);
  });

  it('treats an unknown expiry as usable but not countable', () => {
    expect(isExpired({ expiryMonth: null, expiryYear: null }, NOW)).toBe(false);
    expect(monthsToExpiry({ expiryMonth: 0, expiryYear: 0 }, NOW)).toBeNull();
  });

  it('counts down and warns before the card actually dies', () => {
    expect(monthsToExpiry({ expiryMonth: 12, expiryYear: 2026 }, NOW)).toBe(11);
    expect(monthsToExpiry({ expiryMonth: 1, expiryYear: 2026 }, NOW)).toBe(0);
    expect(needsUpdator(method({ expiryMonth: 2, expiryYear: 2026 }), NOW)).toBe(true);
    expect(needsUpdator(method({ expiryMonth: 12, expiryYear: 2026 }), NOW)).toBe(false);
    // A card whose expiry was never captured cannot be judged — and is not chased.
    expect(needsUpdator(method({ expiryMonth: null, expiryYear: null }), NOW)).toBe(false);
    expect(EXPIRY_WARNING_MONTHS).toBe(2);
  });
});

describe('selectDefaultMethod', () => {
  it('ignores tokens that cannot be charged', () => {
    expect(selectDefaultMethod([method({ providerToken: null }), method({ status: 'CANCELLED' })], { at: NOW })).toBeNull();
    expect(selectDefaultMethod([], { at: NOW })).toBeNull();
    expect(selectDefaultMethod([method({ expiryMonth: 1, expiryYear: 2025 })], { at: NOW })).toBeNull();
  });

  it('prefers the flagged default over a more recent card', () => {
    const flagged = method({ id: 'cm_default', isDefault: true, lastUsedAt: '2025-01-01T00:00:00Z' });
    const recent = method({ id: 'cm_recent', lastUsedAt: '2026-01-14T00:00:00Z' });
    expect(selectDefaultMethod([recent, flagged], { at: NOW })?.id).toBe('cm_default');
  });

  it('otherwise takes the most recently used card', () => {
    const older = method({ id: 'cm_old', lastUsedAt: '2025-05-05T00:00:00Z' });
    const newer = method({ id: 'cm_new', lastUsedAt: '2026-01-12T00:00:00Z' });
    expect(selectDefaultMethod([older, newer], { at: NOW })?.id).toBe('cm_new');
  });

  it('favours a network token when the caller asks for one', () => {
    const plain = method({ id: 'cm_plain', lastUsedAt: '2026-01-14T00:00:00Z' });
    const tokenised = method({ id: 'cm_token', networkTokenised: true, lastUsedAt: '2025-09-01T00:00:00Z' });
    expect(selectDefaultMethod([plain, tokenised], { at: NOW })?.id).toBe('cm_plain');
    expect(selectDefaultMethod([plain, tokenised], { at: NOW, preferNetworkToken: true })?.id).toBe('cm_token');
  });
});

describe('authorizeCharge: card-initiated', () => {
  it('needs a live token and nothing more', () => {
    const verdict = authorizeCharge({ method: method(), origin: 'CIT', amount: 40, now: NOW });
    expect(verdict.ok).toBe(true);
    expect(verdict.display).toContain('4242');
  });

  it('refuses a charge against a method that is not usable at all', () => {
    expect(authorizeCharge({ method: null, origin: 'CIT', amount: 10, now: NOW }).code).toBe('NO_TOKEN');
    expect(authorizeCharge({ method: method({ providerToken: '' }), origin: 'CIT', amount: 10, now: NOW }).code).toBe('NO_TOKEN');
    expect(authorizeCharge({ method: method({ status: 'CANCELLED' }), origin: 'CIT', amount: 10, now: NOW }).code).toBe('METHOD_NOT_ACTIVE');
    expect(authorizeCharge({ method: method({ expiryMonth: 1, expiryYear: 2025 }), origin: 'CIT', amount: 10, now: NOW }).code).toBe('METHOD_EXPIRED');
  });

  it('tells the register to bring the customer back for those failures', () => {
    expect(authorizeCharge({ method: null, origin: 'CIT', amount: 10, now: NOW }).requiresCustomerPresent).toBe(true);
    expect(authorizeCharge({ method: method({ status: 'CANCELLED' }), origin: 'CIT', amount: 10, now: NOW }).retryable).toBe(false);
  });

  it('will not charge one customer with another customer card', () => {
    const verdict = authorizeCharge({
      method: method(),
      origin: 'CIT',
      amount: 10,
      now: NOW,
      expectedCustomerId: 'cus_2',
      methodCustomerId: 'cus_1',
    });
    expect(verdict.code).toBe('CUSTOMER_MISMATCH');
  });
});

describe('authorizeCharge: merchant-initiated', () => {
  it('allows a renewal inside every rule at once', () => {
    expect(mit()).toEqual({ ok: true, display: expect.stringContaining('4242') });
  });

  it('refuses an MIT with no mandate — the violation the whole module exists for', () => {
    const verdict = authorizeCharge({ method: method(), origin: 'MIT', amount: 12, now: NOW });
    expect(verdict.code).toBe('NO_MANDATE');
    expect(verdict.requiresCustomerPresent).toBe(true);
  });

  it('refuses a revoked mandate whether the status says so or the timestamp does', () => {
    expect(mit({ mandate: mandate({ status: 'REVOKED' }) }).code).toBe('MANDATE_REVOKED');
    expect(mit({ mandate: mandate({ revokedAt: '2026-01-01T00:00:00Z' }) }).code).toBe('MANDATE_REVOKED');
    // A revocation dated in the future has not happened yet.
    expect(mit({ mandate: mandate({ revokedAt: '2026-06-01T00:00:00Z' }) }).ok).toBe(true);
  });

  it('refuses a mandate that is not active', () => {
    expect(mit({ mandate: mandate({ status: 'PENDING' }) }).code).toBe('MANDATE_MISMATCH');
  });

  it('refuses a mandate bound to a different card', () => {
    expect(mit({ mandate: mandate({ cardMethodId: 'cm_other' }) }).code).toBe('MANDATE_MISMATCH');
  });

  it('declares a mandate stale after the network window of silence', () => {
    const silent = method({ lastUsedAt: '2020-01-01T00:00:00Z' });
    const verdict = mit({ method: silent, mandate: mandate({ consentAt: '2020-01-01T00:00:00Z' }) });
    expect(verdict.code).toBe('METHOD_STALE');
    expect(verdict.reason).toContain(String(MANDATE_STALE_MONTHS));
    expect(mit({ method: silent }).ok).toBe(true); // consent is more recent: not stale
  });

  it.each(['RECURRING', 'UNSPECIFIED', null, 'UNKNOWN'])('refuses a no-show penalty with mandate type %s', (type) => {
    const verdict = mit({ chargeOrigin: 'NO_SHOW', mandate: mandate({ type }) });
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('MANDATE_MISMATCH');
    expect(verdict.reason).toContain('UNACCOUNTPROMISSORY');
  });

  it('allows a no-show penalty with valid UNACCOUNTPROMISSORY consent', () => {
    expect(mit({ chargeOrigin: 'NO_SHOW', mandate: mandate({ type: 'UNACCOUNTPROMISSORY' }) }).ok).toBe(true);
  });

  it('will not run a scheduled subscription on an unspecified mandate', () => {
    expect(mit({ mandate: mandate({ type: 'UNSPECIFIED' }), chargeOrigin: 'RECURRING_SUBSCRIPTION' }).code).toBe('MANDATE_MISMATCH');
    expect(mit({ mandate: mandate({ type: 'UNSPECIFIED' }), chargeOrigin: 'UNSCHEDULED_CONSENT' }).ok).toBe(true);
  });

  it('stops a charge above the amount the customer agreed to', () => {
    const verdict = mit({ amount: 60 });
    expect(verdict.code).toBe('CAP_EXCEEDED');
    expect(verdict.reason).toContain('50 USD');
    expect(mit({ amount: 50 }).ok).toBe(true);
    // No cap configured means no cap enforced — the consent text is the limit.
    expect(mit({ amount: 900, mandate: mandate({ amountCap: null }) }).ok).toBe(true);
  });

  it('refuses to collect a renewal early enough to draw a complaint', () => {
    const verdict = mit({ periodStart: '2026-03-01T00:00:00Z' });
    expect(verdict.code).toBe('TOO_EARLY');
    expect(verdict.reason).toContain('3 day');
    expect(mit({ periodStart: '2026-01-16T00:00:00Z' }).ok).toBe(true);
  });
});

describe('consent wording', () => {
  it('names the merchant, the amount, the cadence and the way out', () => {
    const text = consentTextFor({ merchantName: 'Acme Studio', amount: 9.99, interval: 'MONTHLY', cancelUrl: 'https://acme/cancel' });
    expect(text).toContain('Acme Studio');
    expect(text).toContain('9.99');
    expect(text).toContain('per month');
    expect(text).toContain('until I revoke');
    expect(text).toContain('https://acme/cancel');
  });

  it('still reads as a mandate when the price is not fixed yet', () => {
    const text = consentTextFor({ merchantName: 'Acme Studio' });
    expect(text).toContain('the agreed');
    expect(text).toContain('Cancel any time.');
  });
});

describe('mandate type per origin', () => {
  it('maps each origin to the mandate the networks expect', () => {
    expect(mandateTypeFor('RECURRING_SUBSCRIPTION')).toBe('RECURRING');
    expect(mandateTypeFor('UNSCHEDULED_CONSENT')).toBe('UNSPECIFIED');
    expect(mandateTypeFor('NO_SHOW')).toBe('UNACCOUNTPROMISSORY');
    expect(mandateTypeFor('DELAYED_CHARGE')).toBe('UNACCOUNTPROMISSORY');
    expect(mandateTypeFor('CUSTOMER_PRESENT')).toBe('RECURRING');
  });
});

describe('dunning', () => {
  it('knows which declines must not be retried against the same token', () => {
    for (const code of ['expired_card', 'CARD_DECLINED', 'MANDATE_REVOKED', 'INVALID_PAYMENT_METHOD', 'method_expired', 'mandate_expired', 'permission_required', 'payment_method_unreachable', 'generic_decline']) {
      expect(isTerminalFailure(code), code).toBe(true);
    }
    for (const code of ['do_not_honor', 'processor_failure', 'insufficient_funds', null, undefined]) {
      expect(isTerminalFailure(code as never), String(code)).toBe(false);
    }
  });

  it('recognises its own refusal codes as terminal, so the ladder stops on them', () => {
    // The dunning ladder reads PSP strings; a vault refusal never reached a PSP, so
    // an unrecognised METHOD_EXPIRED would be retried on a dead card until exhausted.
    for (const code of TERMINAL_VAULT_CODES) {
      expect(isTerminalFailure(code), code).toBe(true);
    }
    // Early collection is timing, not a broken token: it has to stay retryable.
    expect(isTerminalFailure('TOO_EARLY')).toBe(false);
    expect(TERMINAL_VAULT_CODES).toContain('METHOD_EXPIRED');
  });

  it('reports the vault entry as reusable only when an MIT would actually pass', () => {
    expect(reusableWithoutConsent(method(), mandate(), NOW)).toBe(true);
    expect(reusableWithoutConsent(method(), mandate({ status: 'REVOKED' }), NOW)).toBe(false);
    expect(reusableWithoutConsent(method({ status: 'ARCHIVED' }), mandate(), NOW)).toBe(false);
    expect(reusableWithoutConsent(method(), null, NOW)).toBe(false);
  });
});
