// ─── CARD-ON-FILE VAULT + CIT/MIT MANDATE RULES ─────────────────────────────
// Storing a card is not a technical convenience, it is a legal permission with a
// paper trail. The networks split every charge into a Cardholder-Initiated
// Transaction (the customer is present and agreeing) and a Merchant-Initiated
// Transaction (we are charging them because a subscription came round, or a
// hotel incident landed later). An MIT with no preceding stored mandate is a
// rules violation even when the issuer approves it — which is exactly why the
// chargeback arrives three months later, with no liability shift.
//
// We store only the provider token and a display fragment. No PAN, ever: that is
// what keeps the platform in SAQ-A/SAQ-A-EP territory and lets a merchant renew
// a subscription without us re-entering PCI DSS.
import { round2 } from './moneyMath.js';
import { normalizeBrand, type CardBrand } from './processingPricing.js';

export type MandateType = 'RECURRING' | 'UNSPECIFIED' | 'UNACCOUNTPROMISSORY';
export const MANDATE_TYPES: MandateType[] = ['RECURRING', 'UNSPECIFIED', 'UNACCOUNTPROMISSORY'];

export type Initiation = 'CIT' | 'MIT';
export type ChargeOrigin =
  | 'CUSTOMER_PRESENT'            // CIT: terminal, checkout, pay-by-link the customer opens
  | 'RECURRING_SUBSCRIPTION'      // MIT, scheduled
  | 'UNSCHEDULED_CONSENT'         // MIT, agreed amount but irregular timing (utilities)
  | 'DELAYED_CHARGE'              // MIT, minibus / toll / tip adjust
  | 'NO_SHOW';                    // MIT, hotel/penalty — the one the networks police hardest

/** How long a stored card may go unused before the mandate is stale (network guidance). */
export const MANDATE_STALE_MONTHS = 36;
/** Cards are refused this many months before expiry: renewals fail silently otherwise. */
export const EXPIRY_WARNING_MONTHS = 2;
/** Minimum advance notice a renewal must be announced by (merchant-side policy). */
export const MIN_ADVANCE_NOTICE_DAYS = 1;

export interface StoredMethodLike {
  id: string;
  /** The person the card belongs to — cross-customer reuse is a violation. */
  customerId?: string | null;
  provider?: string | null;
  providerToken?: string | null;
  providerCustomerId?: string | null;
  expiryMonth?: number | string | null;
  expiryYear?: number | string | null;
  status?: string | null;
  isDefault?: boolean | null;
  lastUsedAt?: Date | string | null;
  addedAt?: Date | string | null;
  funding?: string | null;
  displayBrand?: string | null;
  networkTokenised?: boolean | null;
}

export interface MandateLike {
  id: string;
  cardMethodId?: string | null;
  type?: string | null;
  interval?: string | null;
  amountCap?: number | string | null;
  firstAmount?: number | string | null;
  notificationDays?: number | string | null;
  status?: string | null;
  consentAt?: Date | string | null;
  revokedAt?: Date | string | null;
  /** The PSP's own mandate id (`md_...`): what an MIT quotes at charge time. */
  mandateReference?: string | null;
}

export type DeclineCode =
  | 'NO_TOKEN'
  | 'METHOD_NOT_ACTIVE'
  | 'METHOD_EXPIRED'
  | 'METHOD_STALE'
  | 'NO_MANDATE'
  | 'MANDATE_REVOKED'
  | 'MANDATE_EXPIRED'
  | 'MANDATE_MISMATCH'
  | 'CAP_EXCEEDED'
  | 'TOO_EARLY'
  | 'CUSTOMER_MISMATCH';

export interface VaultVerdict {
  ok: boolean;
  code?: DeclineCode;
  reason?: string;
  /** Only ever the four digits + brand — safe to show a cashier. */
  display?: string;
  requiresCustomerPresent?: boolean;
  retryable?: boolean;
}

function asTime(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/**
 * Expiry years arrive both as "2029" from a PSP and as "29" from anything a human
 * typed. Read literally, 29 is the year 1929 — the card would look long expired
 * and every renewal would be declined before it was attempted.
 */
function fullExpiryYear(year: number): number {
  return year < 100 ? 2000 + year : year;
}

/** Masked display string, e.g. "Visa •••• 4242  (exp 04/29)". */
export function methodDisplay(method: StoredMethodLike): string {
  const brand = method.displayBrand ? normalizeBrand(method.displayBrand) : null;
  const token = String((method as any).last4 || '').replace(/\D/g, '').slice(-4);
  const month = Number(method.expiryMonth) || 0;
  const year = Number(method.expiryYear) || 0;
  const parts: string[] = [];
  if (brand && brand !== 'OTHER') parts.push(brand.charAt(0) + brand.slice(1).toLowerCase());
  if (token) parts.push(`•••• ${token}`);
  if (month && year) parts.push(`exp ${String(month).padStart(2, '0')}/${String(year).slice(-2)}`);
  return parts.join('  ');
}

/**
 * The only PAN-shaped thing this codebase should ever see: a 13-19 digit string
 * that we reduce to last four. It refuses to return anything longer, so a caller
 * that accidentally forwards a full number cannot leak it into a receipt.
 */
export function maskPan(pan: unknown): string | null {
  const digits = String(pan ?? '').replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return null;
  return digits.slice(-4);
}

/** Luhn check — used to reject a mistyped number before it ever reaches a vault. */
export function luhnValid(pan: unknown): boolean {
  const digits = String(pan ?? '').replace(/\D/g, '');
  if (digits.length < 12) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Card expiry is valid through the LAST day of the stated month. */
export function isExpired(method: Pick<StoredMethodLike, 'expiryMonth' | 'expiryYear'>, at: Date = new Date()): boolean {
  const month = Number(method?.expiryMonth);
  const year = Number(method?.expiryYear);
  if (!month || !year) return false; // unknown expiry is not "expired"
  const lastDay = new Date(Date.UTC(fullExpiryYear(year), month, 0, 23, 59, 59));
  return lastDay.getTime() < (at instanceof Date ? at.getTime() : new Date(at).getTime());
}

/** Months until a card expires; negative once it has. */
export function monthsToExpiry(method: Pick<StoredMethodLike, 'expiryMonth' | 'expiryYear'>, at: Date = new Date()): number | null {
  const month = Number(method?.expiryMonth);
  const year = Number(method?.expiryYear);
  if (!month || !year) return null;
  const base = at instanceof Date ? at : new Date(at);
  return (fullExpiryYear(year) - base.getUTCFullYear()) * 12 + (month - (base.getUTCMonth() + 1));
}

/** Should the merchant chase an updater / card-on-file renewal for this method? */
export function needsUpdator(method: StoredMethodLike, at: Date = new Date()): boolean {
  const months = monthsToExpiry(method, at);
  if (months == null) return false;
  return months <= EXPIRY_WARNING_MONTHS;
}

/** The stored card to charge: explicit id, else the default, else the newest active. */
export function selectDefaultMethod(methods: StoredMethodLike[], opts: { at?: Date; preferNetworkToken?: boolean } = {}): StoredMethodLike | null {
  const at = opts.at || new Date();
  const usable = (methods || []).filter((m) => {
    if (!m?.providerToken) return false;
    if (String(m.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return false;
    return !isExpired(m, at);
  });
  if (!usable.length) return null;
  const flagged = usable.filter((m) => m.isDefault);
  const pool = flagged.length ? flagged : usable;
  return [...pool].sort((a, b) => {
    if (opts.preferNetworkToken) {
      const tokenDelta = Number(Boolean(b.networkTokenised)) - Number(Boolean(a.networkTokenised));
      if (tokenDelta !== 0) return tokenDelta;
    }
    const recency = asTime(b.lastUsedAt) || asTime(b.addedAt);
    const other = asTime(a.lastUsedAt) || asTime(a.addedAt);
    return recency - other;
  })[0];
}

/**
 * May this charge be made?
 *
 * CIT needs only a live token. MIT needs a live token, an ACTIVE mandate bound to
 * that token, a type that covers the origin, a cap that is not breached, and —
 * because a mandate goes stale — usage inside the staleness window. Each answer
 * carries whether the fix is "ask the customer to come back" or "re-run the
 * consent", because the POS behaves differently for the two.
 */
export function authorizeCharge(input: {
  method?: StoredMethodLike | null;
  mandate?: MandateLike | null;
  origin: Initiation;
  chargeOrigin?: ChargeOrigin;
  amount: number;
  currency?: string;
  now?: Date;
  /** Subscription/customer the mandate was raised for; guards cross-customer reuse. */
  expectedCustomerId?: string | null;
  methodCustomerId?: string | null;
  /** Billing period start: a renewal collected long before it is a complaint. */
  periodStart?: Date | string | null;
}): VaultVerdict {
  const now = input.now || new Date();
  const amount = round2(Number(input.amount) || 0);
  const method = input.method;

  if (!method?.providerToken) return { ok: false, code: 'NO_TOKEN', reason: 'No stored payment method on this record.', requiresCustomerPresent: true };
  if (String(method.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
    return { ok: false, code: 'METHOD_NOT_ACTIVE', reason: `Stored method is ${String(method.status || 'UNKNOWN').toUpperCase()}.`, retryable: false };
  }
  if (isExpired(method, now)) {
    return { ok: false, code: 'METHOD_EXPIRED', reason: 'The stored card has expired; the customer must re-supply one.', requiresCustomerPresent: true };
  }
  if (input.expectedCustomerId && input.methodCustomerId && input.expectedCustomerId !== input.methodCustomerId) {
    return { ok: false, code: 'CUSTOMER_MISMATCH', reason: 'The stored card belongs to a different customer.' };
  }

  const display = methodDisplay(method) || undefined;

  if (input.origin === 'CIT') return { ok: true, display };

  const mandate = input.mandate;
  if (!mandate) {
    return { ok: false, code: 'NO_MANDATE', display, reason: 'A merchant-initiated charge needs a stored mandate.', requiresCustomerPresent: true };
  }
  if (String(mandate.status || 'ACTIVE').toUpperCase() === 'REVOKED') {
    return { ok: false, code: 'MANDATE_REVOKED', display, reason: 'The customer revoked their consent.' };
  }
  // Revocation is also recorded as a timestamp alone — a row that is still marked
  // ACTIVE but carries a revokedAt has been revoked, and honouring it is the
  // chargeback the mandate system exists to prevent.
  const revokedAt = asTime(mandate.revokedAt);
  if (revokedAt && revokedAt <= now.getTime()) {
    return { ok: false, code: 'MANDATE_REVOKED', display, reason: 'The customer revoked their consent.' };
  }
  if (String(mandate.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
    return { ok: false, code: 'MANDATE_MISMATCH', display, reason: `Mandate is ${String(mandate.status).toUpperCase()}.` };
  }
  if (mandate.cardMethodId && method.id && mandate.cardMethodId !== method.id) {
    return { ok: false, code: 'MANDATE_MISMATCH', display, reason: 'The mandate belongs to a different stored card.' };
  }

  const consent = asTime(mandate.consentAt);
  const stalenessMs = MANDATE_STALE_MONTHS * 30.44 * 24 * 3600 * 1000;
  const lastActivity = Math.max(asTime(method.lastUsedAt), consent);
  if (lastActivity && now.getTime() - lastActivity > stalenessMs) {
    return { ok: false, code: 'METHOD_STALE', display, reason: `No activity for over ${MANDATE_STALE_MONTHS} months — fresh consent is required.`, requiresCustomerPresent: true };
  }

  const type = String(mandate.type || 'RECURRING').toUpperCase();
  const origin = String(input.chargeOrigin || 'RECURRING_SUBSCRIPTION').toUpperCase();
  if (origin === 'NO_SHOW') {
    const requiredType = mandateTypeFor(origin);
    if (type !== requiredType) {
      return { ok: false, code: 'MANDATE_MISMATCH', display, reason: `A no-show penalty needs an ${requiredType} mandate.` };
    }
  }
  if (type === 'UNSPECIFIED' && origin === 'RECURRING_SUBSCRIPTION') {
    return { ok: false, code: 'MANDATE_MISMATCH', display, reason: 'A scheduled subscription needs a RECURRING mandate, not an unspecific one.' };
  }

  const cap = Number(mandate.amountCap);
  if (Number.isFinite(cap) && cap > 0 && amount > round2(cap) + 0.001) {
    return { ok: false, code: 'CAP_EXCEEDED', display, reason: `Charge exceeds the ${round2(cap)} ${input.currency || 'USD'} the customer authorised.` };
  }

  // A renewal pulled forward inside the notice window is a complaint generator,
  // not a payment: the interval rule says charge no earlier than the period start.
  const notice = Math.max(MIN_ADVANCE_NOTICE_DAYS, Number(mandate.notificationDays) || MIN_ADVANCE_NOTICE_DAYS);
  const scheduledFor = asTime(input.periodStart);
  if (scheduledFor && now.getTime() < scheduledFor - notice * 24 * 3600 * 1000) {
    return { ok: false, code: 'TOO_EARLY', display, reason: `Renewal may only be collected within ${notice} day(s) of the period start.` };
  }

  return { ok: true, display };
}

/** The consent sentence a merchant must have shown. Baked in: free text here is how disputes are lost. */
export function consentTextFor(input: { merchantName: string; amount?: number | null; interval?: string | null; cancelUrl?: string | null; type?: MandateType | string | null }): string {
  const amount = Number(input.amount);
  const price = Number.isFinite(amount) && amount > 0 ? `${round2(amount)}` : 'the agreed';
  const cadence = String(input.interval || 'RECURRING').toUpperCase().replace('_', ' ').toLowerCase();
  const cancel = input.cancelUrl ? ` Cancel any time at ${input.cancelUrl}.` : ' Cancel any time.';
  return `I authorise ${String(input.merchantName || 'the merchant')} to charge ${price} per ${cadence} to this card until I revoke this authorisation.${cancel}`;
}

/** Which mandate type a given charge origin requires, for the checkout prompt. */
export function mandateTypeFor(origin: ChargeOrigin): MandateType {
  switch (origin) {
    case 'RECURRING_SUBSCRIPTION':
      return 'RECURRING';
    case 'UNSCHEDULED_CONSENT':
      return 'UNSPECIFIED';
    case 'NO_SHOW':
    case 'DELAYED_CHARGE':
      return 'UNACCOUNTPROMISSORY';
    default:
      return 'RECURRING';
  }
}

/** Brand + funding a vault screen shows next to the "charge again" button. */
export function brandOf(method: StoredMethodLike): CardBrand {
  return normalizeBrand(method?.displayBrand);
}

/**
 * Verdicts from our own vault that a retry cannot fix. The dunning ladder has to
 * know these as well as the PSP's codes: `authorizeCharge` answers METHOD_EXPIRED
 * before a request is ever sent, and a caller that only recognised `expired_card`
 * would keep re-running a charge against a dead card forever.
 */
export const TERMINAL_VAULT_CODES: DeclineCode[] = [
  'NO_TOKEN',
  'METHOD_NOT_ACTIVE',
  'METHOD_EXPIRED',
  'METHOD_STALE',
  'NO_MANDATE',
  'MANDATE_REVOKED',
  'MANDATE_EXPIRED',
  'MANDATE_MISMATCH',
  'CAP_EXCEEDED',
  'CUSTOMER_MISMATCH',
];

/**
 * Reason a renewal failure should NOT be retried against the same token, used by
 * the dunning ladder: a hard expiry or revoked consent will never succeed, so
 * calling it again only burns attempts.
 */
export function isTerminalFailure(declineCode?: string | null): boolean {
  const code = String(declineCode || '').toUpperCase();
  if (!code) return false;
  if ((TERMINAL_VAULT_CODES as string[]).includes(code)) return true;
  return ['EXPIRED_CARD', 'CARD_DECLINED', 'PERMISSION_REQUIRED', 'INVALID_PAYMENT_METHOD', 'PAYMENT_METHOD_UNREACHABLE', 'GENERIC_DECLINE'].includes(code);
}

/** True when the vault entry can be reused for a later MIT without new consent. */
export function reusableWithoutConsent(method: StoredMethodLike, mandate: MandateLike | null | undefined, at: Date = new Date()): boolean {
  const verdict = authorizeCharge({
    method,
    mandate,
    origin: 'MIT',
    chargeOrigin: 'RECURRING_SUBSCRIPTION',
    amount: Number((mandate as any)?.firstAmount) || 0,
    now: at,
  });
  return verdict.ok;
}
