// ─── Payment Service Provider (PSP) abstraction ───────────────────────────
// Env-gated gateway integration. When STRIPE_SECRET_KEY is set the app talks to
// the real Stripe REST API; otherwise a deterministic simulator keeps dev/tests
// working with no keys and no network.
//
// SECURITY / PCI: this service NEVER handles raw card numbers. Charges are made
// against a tokenized `payment_method` id (pm_...) collected client-side by
// Stripe Elements / the Payment Element, so card data never touches our servers
// (SAQ-A scope). Webhook authenticity is verified with an HMAC signature check.
//
// Uses Node 20's global fetch — no extra runtime dependency on the Stripe SDK.

import crypto from 'node:crypto';
import { toMinorUnits, fromMinorUnits, normalizeCurrency } from '../data/currencies.js';
import { round2 } from './moneyMath.js';
import { recordPayment } from './observability.js';
import { buildLevelPayload, type LevelBuildInput, type LevelAssessment } from './levelData.js';

const STRIPE_API = 'https://api.stripe.com/v1';

export type ChargeStatus = 'SUCCEEDED' | 'REQUIRES_ACTION' | 'FAILED' | 'SIMULATED';

/**
 * What the PSP tells us about the card behind a payment, and the only thing we
 * ever put on a receipt or into a dispute response. Every field here is a value
 * the processor published; nothing is inferred from the amount. `tvr`/`aid` are
 * present only when the reader/connector actually returns them (Stripe gives an
 * application label and cryptogram, not the full EMV tag list) — a null is an
 * honest "the PSP did not give me that", not a placeholder.
 */
export interface CardEvidence {
  brand?: string | null;
  last4?: string | null;
  funding?: string | null;
  expiryMonth?: number | null;
  expiryYear?: number | null;
  /** CONTACTLESS | CHIP | SWIPE | MANUAL | CARD_ON_FILE | FEDERATED_TOKEN */
  entryMode?: string | null;
  network?: string | null;
  /** Issuer approval code, when the connector surfaces one. */
  authCode?: string | null;
  /** EMV application label (AID). */
  applicationLabel?: string | null;
  /** EMV application cryptogram (TC) — the proof the chip was read. */
  applicationCryptogram?: string | null;
  tvr?: string | null;
  /** Acquirer reference number, when the connector publishes one. */
  acquirerRef?: string | null;
  cvvResult?: string | null;
  avsResult?: string | null;
  threeDSResult?: string | null;
  liabilityShift?: boolean | null;
  networkToken?: boolean | null;
  readerSerial?: string | null;
  paymentMethodId?: string | null;
}

export interface ChargeInput {
  amount: number;                 // major units (e.g. 12.50)
  currency: string;               // ISO 4217
  paymentMethodId?: string;       // tokenized pm_... from Stripe Elements
  idempotencyKey?: string;
  description?: string;
  metadata?: Record<string, string>;
  capture?: boolean;              // false = authorize only (default true)
  // ─── Card-on-file / CIT-MIT mandate plumbing ──────────────────────────────
  // The customer object is what makes a card reusable: a payment method that is
  // only ever used inline cannot be charged again later, and the PSP will not
  // raise a mandate against it. Passing `customerId` puts the charge (and the
  // stored method, when `storeForLater` is set) on that customer.
  customerId?: string | null;
  /** Raise a stored mandate on this customer-initiated charge. */
  storeForLater?: boolean | null;
  /**
   * How the customer is involved. `true` is a merchant-initiated charge (the
   * customer is not there: a renewal, a no-show fee, a minibill), `'on_premise'`
   * is a stored card used while the customer *is* there. Anything else is treated
   * as a normal customer-initiated charge, which is what it used to always be.
   */
  offSession?: boolean | 'on_premise' | null;
  /** PSP mandate id (`md_...`) to quote when the acquirer asks for the consent. */
  mandateReference?: string | null;
  /** Text the cardholder will see on their statement. */
  statementDescriptor?: string | null;
  // ─── Card-present / Terminal (in-person) ────────────────────────────────
  // When cardPresent is true the charge originates from a physical terminal.
  // The reader collects the card and returns a tokenized payment method, so
  // raw PAN/track data still never touches our servers (P2PE / SAQ-A scope).
  cardPresent?: boolean;
  terminalId?: string;            // Stripe Terminal reader id (tmr_...)
  paymentMethodTypes?: string[];  // e.g. ['card_present'] for in-person
  /** Which gateway to use when more than one is configured. */
  connector?: string | null;
  /** ISO country of the shopper/device, used for local routing on Adyen. */
  country?: string | null;
  /** Merchant of record at the acquirer (Adyen account / Stripe sub-account). */
  merchantAccount?: string | null;
  /**
   * Level 2 / Level 3 commercial-card detail collected at the register. When
   * present the provider assembles and validates the payload (see levelData.ts):
   * Adyen takes it as native `lineItems`, Stripe has no PaymentIntent field for
   * it so it is recorded for the acquirer's commercial-card program. Sending
   * partial data is worse than none, so an unqualifiable payload is dropped.
   */
  levelData?: LevelBuildInput | null;
  /**
   * Force an SCA/3-D Secure challenge on this authorisation. Set on the first
   * customer-initiated charge that raises an off-session mandate in an
   * SCA-mandated region (PSD2): a renewal taken against a mandate the cardholder
   * never authenticated is a chargeback the issuer will always win.
   */
  requireThreeDS?: boolean | null;
}

export interface CaptureInput {
  reference: string;              // authorization payment intent id (pi_...)
  amount?: number;                // partial capture; omit to capture the full authorized amount
  currency?: string;
  idempotencyKey?: string;
  connector?: string | null;
}

export interface CaptureResult {
  status: 'SUCCEEDED' | 'FAILED' | 'SIMULATED';
  provider: string;
  reference?: string;
  amount?: number;
  currency?: string;
  message?: string;
  /** Present when the capture was refused by the card's issuer, not by us. */
  declineCode?: string;
}

export interface ChargeResult {
  status: ChargeStatus;
  provider: string;               // 'stripe' | 'simulator'
  reference?: string;             // processor transaction id (pi_...)
  authorizationId?: string;
  clientSecret?: string;          // for client-side 3DS/SCA confirmation
  declineCode?: string;
  message?: string;
  amount: number;                 // echoed, major units
  currency: string;               // normalized, upper-case
  /** Customer the charge was raised against (echoed so the vault can back-fill). */
  customerId?: string | null;
  /** Mandate the PSP recorded, when the charge created one. */
  mandateReference?: string | null;
  /**
   * The token to keep for later charges. On Stripe that is the `pm_...` you
   * already sent; on Adyen it is a `storedPaymentMethodId` the first payment
   * creates, which is why the vault cannot simply reuse the request token.
   */
  storedMethodToken?: string | null;
  /** Card evidence the networks want on a receipt or a dispute response. */
  card?: CardEvidence | null;
  /**
   * Connector-specific challenge payload (Adyen 3DS `action`). Present when the
   * charge cannot finish without the shopper; the client feeds it back.
   */
  action?: Record<string, any> | null;
  /**
   * Echo of the Level 2/3 assessment the charge carried: which data level was
   * actually sent, whether it qualified, and the modelled interchange reduction
   * in basis points. Null when no commercial-card detail was supplied.
   */
  level?: { level: number; qualifiable: boolean; savingsBps: number; missing: string[] } | null;
}

export interface RefundInput {
  reference: string;              // original processor payment intent id
  amount: number;                 // major units
  currency: string;
  idempotencyKey?: string;
  reason?: string;
  connector?: string | null;
}

export interface RefundResult {
  status: 'SUCCEEDED' | 'PENDING' | 'FAILED' | 'SIMULATED';
  provider: string;
  reference?: string;             // processor refund id (re_...)
  message?: string;
}

/** True when real Stripe credentials are configured. */
export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_'));
}

/** True when Adyen Checkout credentials are configured. */
export function isAdyenConfigured(): boolean {
  return Boolean(process.env.ADYEN_API_KEY && process.env.ADYEN_MERCHANT_ACCOUNT);
}

export type LiveConnector = 'stripe' | 'adyen' | 'simulator';

/**
 * Which gateway takes this charge. A requested connector with no credentials
 * falls back to the simulator rather than silently switching brands: a merchant
 * wiring up Adyen routing must never find Stripe customer ids in their vault.
 */
export function resolveConnector(pref?: string | null): LiveConnector {
  const wanted = String(pref || '').toLowerCase();
  if (wanted === 'adyen') return isAdyenConfigured() ? 'adyen' : 'simulator';
  if (wanted === 'stripe') return isStripeConfigured() ? 'stripe' : 'simulator';
  if (isStripeConfigured()) return 'stripe';
  if (isAdyenConfigured()) return 'adyen';
  return 'simulator';
}

/** The active provider name — handy for receipts/audit and the /payments/config endpoint. */
export function activeProvider(): string {
  return resolveConnector();
}

// PSD2/SSR requires strong customer authentication on the transaction that
// establishes a stored mandate for later merchant-initiated use. The exemption
// list is narrow; the safe default for a card-on-file mandate raised in these
// markets is to challenge. Country codes are ISO-3166 alpha-2 (EEA + UK + the
// adjacent PSD2 adopters); EUR currency catches a merchant whose country is
// unset but settles in euro.
const SCA_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT',
  'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO',
  'GB', 'UK',
]);

/**
 * True when a card-on-file mandate raised on this charge needs an SCA challenge.
 * Pure so it can be unit-tested without a network or a live merchant record.
 */
export function scaRequiredForMandate(input: { country?: string | null; currency?: string | null }): boolean {
  const country = String(input?.country || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (SCA_COUNTRIES.has(country)) return true;
  return String(input?.currency || '').toUpperCase() === 'EUR';
}

// ─── Observability hooks (§39) ────────────────────────────────────────────
// Record every gateway outcome so /api/metrics reflects real money movement
// (authorisations, captures, refunds, settled volume) and alert thresholds fire.
//
// The split between `declined` and `failed` is what the payment SLI is measured
// on, so it is decided here once, from the one signal that distinguishes the two:
// a decline code means a human being at the acquiring bank looked at this
// transaction and answered it, which SLA §1 counts as reaching "a terminal,
// non-infrastructural state". No decline code means nobody answered - a timeout,
// a rejected credential, an API error - and that is our failure to carry.
function observeCharge(result: ChargeResult, input: ChargeInput, currency: string): void {
  const method = input.cardPresent ? 'CARD_PRESENT' : 'CARD';
  if (result.status === 'FAILED') {
    recordPayment(result.declineCode ? 'declined' : 'failed', { method });
    return;
  }
  // REQUIRES_ACTION = authorized but not yet captured => no settled volume yet.
  if (result.status === 'REQUIRES_ACTION') { recordPayment('succeeded', { method }); return; }
  recordPayment('succeeded', { method, amountCents: toMinorUnits(input.amount, currency) });
}

function observeRefund(result: RefundResult, input: RefundInput, currency: string): void {
  if (result.status === 'FAILED') return;
  recordPayment('refunded', { method: 'REFUND', amountCents: toMinorUnits(input.amount, currency) });
}

function observeCapture(result: CaptureResult, input: CaptureInput): void {
  if (result.status === 'FAILED') {
    recordPayment(result.declineCode ? 'declined' : 'failed', { method: 'CAPTURE' });
    return;
  }
  const currency = normalizeCurrency(result.currency || input.currency || 'USD') || 'USD';
  const amount = result.amount ?? input.amount ?? 0;
  recordPayment('captured', { method: 'CAPTURE', amountCents: toMinorUnits(amount, currency) });
}

// Stripe expects form-encoded bodies.
function encodeForm(params: Record<string, unknown>): string {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    usp.append(k, String(v));
  }
  return usp.toString();
}

async function stripeRequest(path: string, params: Record<string, unknown>, idempotencyKey?: string, method: 'POST' | 'GET' | 'DELETE' = 'POST'): Promise<any> {
  const query = method === 'POST' ? '' : queryString(params);
  const res = await fetch(`${STRIPE_API}${path}${query}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: method === 'POST' ? encodeForm(params) : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json?.error?.message || `Stripe request failed (${res.status})`) as Error & {
      declineCode?: string;
      type?: string;
      code?: string;
    };
    err.declineCode = json?.error?.decline_code;
    err.type = json?.error?.type;
    err.code = json?.error?.code;
    throw err;
  }
  return json;
}

/** Stripe reads GET/DELETE filters from the query string, not a body. */
function queryString(params: Record<string, unknown>): string {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    usp.append(k, String(v));
  }
  const qs = usp.toString();
  return qs ? `?${qs}` : '';
}

// ─── Simulator (no STRIPE_SECRET_KEY) ───────────────────────────────────────
// Deterministic so tests are stable: a payment method of "pm_decline" fails,
// "pm_auth" authorizes without capture, anything else succeeds.
function simulateCharge(input: ChargeInput): ChargeResult {
  const currency = normalizeCurrency(input.currency) || 'USD';
  const pm = input.paymentMethodId || '';
  if (pm.includes('decline')) {
    return { status: 'FAILED', provider: 'simulator', declineCode: 'card_declined', message: 'Simulated decline', amount: input.amount, currency };
  }
  // A simulated MIT with no mandate is refused for the same reason a real one
  // would be: otherwise the developer-only path trains people to expect money
  // from a charge the networks would reject.
  if (input.offSession === true && !input.customerId) {
    return { status: 'FAILED', provider: 'simulator', declineCode: 'requires_mandate', message: 'Merchant-initiated charge needs a stored customer with a mandate', amount: input.amount, currency };
  }
  const reference = `sim_pi_${crypto.randomBytes(8).toString('hex')}`;
  const card: CardEvidence = {
    brand: 'VISA',
    last4: pm.slice(-4).replace(/\D/g, '') || '4242',
    funding: 'CREDIT',
    entryMode: input.cardPresent ? 'CONTACTLESS' : input.offSession ? 'CARD_ON_FILE' : 'MANUAL',
    paymentMethodId: pm || null,
    authCode: `SIM${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    liabilityShift: !input.offSession,
  };
  if (input.capture === false || pm.includes('auth')) {
    return { status: 'REQUIRES_ACTION', provider: 'simulator', reference, authorizationId: reference, message: 'Simulated authorization (capture later)', amount: input.amount, currency, customerId: input.customerId ?? null, card };
  }
  return {
    status: 'SUCCEEDED',
    provider: 'simulator',
    reference,
    message: 'Simulated approval — set STRIPE_SECRET_KEY to process real payments',
    amount: input.amount,
    currency,
    customerId: input.customerId ?? null,
    mandateReference: input.storeForLater ? `sim_md_${reference.slice(7)}` : null,
    card,
  };
}

function simulateRefund(input: RefundInput): RefundResult {
  return {
    status: 'SIMULATED',
    provider: 'simulator',
    reference: `sim_re_${crypto.randomBytes(8).toString('hex')}`,
    message: `Simulated refund of ${input.amount} ${input.currency} against ${input.reference}`,
  };
}

// ─── Public API ───────────────────────────────────────────────────────────
/**
 * Create (and by default capture) a charge. With Stripe configured and a
 * tokenized payment_method supplied, this confirms a PaymentIntent server-side.
 * Without a payment_method it returns a clientSecret so the browser can confirm
 * via Stripe Elements (keeping card data off our servers).
 */
export async function createCharge(input: ChargeInput): Promise<ChargeResult> {
  const currency = normalizeCurrency(input.currency) || 'USD';
  const connector = resolveConnector(input.connector);
  // Assemble the commercial-card payload once: the same validated assessment
  // decides what goes on the wire (Adyen), what is recorded (Stripe) and the
  // interchange saving echoed back for the pricing screen.
  const level: LevelAssessment | null = input.levelData
    ? buildLevelPayload({ ...input.levelData, cardPresent: input.cardPresent ?? input.levelData.cardPresent })
    : null;
  const levelEcho = level
    ? { level: level.level, qualifiable: level.qualifiable, savingsBps: level.savingsBps, missing: level.missing }
    : null;
  if (connector === 'simulator') {
    const result = simulateCharge({ ...input, currency });
    result.level = levelEcho;
    observeCharge(result, input, currency);
    return result;
  }
  if (connector === 'adyen') return adyenCharge(input, currency, level);

  const amountMinor = toMinorUnits(input.amount, currency);
  try {
    const params: Record<string, unknown> = {
      amount: amountMinor,
      currency: currency.toLowerCase(),
      description: input.description,
      // Automatic payment methods and an explicit payment_method are mutually
      // exclusive at Stripe; sending both used to make every stored-card charge
      // fail. Only an inline checkout with no token gets the dynamic menu.
      'automatic_payment_methods[enabled]': input.paymentMethodId ? 'false' : 'true',
      capture_method: input.capture === false ? 'manual' : 'automatic',
      statement_descriptor: input.statementDescriptor,
    };
    if (input.customerId) params.customer = input.customerId;
    if (input.metadata) {
      for (const [k, v] of Object.entries(input.metadata)) params[`metadata[${k}]`] = v;
    }
    if (input.paymentMethodId) {
      params.payment_method = input.paymentMethodId;
      params.confirm = 'true';
      // The whole recurring-billing defect lived on this line: a stored card was
      // always announced as customer-present, so no MIT could ever be raised.
      params.off_session = input.offSession === 'on_premise' ? 'on_premise' : input.offSession ? 'true' : 'false';
      // A mandate only exists if the CIT asks for it; without this the card is
      // charged once and is unusable for renewals.
      if (input.storeForLater) params.setup_future_usage = 'off_session';
      if (input.mandateReference) params.mandate = input.mandateReference;
      if (!input.cardPresent) params['payment_method_types[0]'] = 'card';
    }
    // Card-present (in-person terminal) charges use the card_present method type.
    if (input.cardPresent) {
      const types = input.paymentMethodTypes?.length ? input.paymentMethodTypes : ['card_present'];
      types.forEach((t, i) => { params[`payment_method_types[${i}]`] = t; });
      // Stripe form-encodes metadata keys; a nested object would serialise as
      // "[object Object]" and the reader id would be lost.
      if (input.terminalId) params['metadata[terminal_id]'] = input.terminalId;
    }
    // SCA/3-D Secure: force a challenge when the caller asks (first CIT that
    // raises an off-session mandate in an SCA-mandated region).
    if (input.requireThreeDS && !input.cardPresent) {
      params['payment_method_options[card][request_three_d_secure]'] = 'any';
    }
    // Stripe PaymentIntents expose no Level 2/3 line-item field, so the validated
    // commercial-card detail is carried in metadata for the acquirer's B2B
    // program and the dispute record rather than dropped. Only a qualifiable
    // payload is written: half a Level-2 submission earns no discount anywhere.
    if (level?.qualifiable) {
      params['metadata[level]'] = String(level.level);
      if (level.payload.invoiceNumber) params['metadata[level_invoice]'] = level.payload.invoiceNumber;
      if (level.payload.customerCode) params['metadata[level_customer]'] = level.payload.customerCode;
      if (level.payload.taxId) params['metadata[level_tax_id]'] = level.payload.taxId;
      if (level.payload.summaryCommodityCode) params['metadata[level_commodity]'] = level.payload.summaryCommodityCode;
    }

    const pi = await stripeRequest('/payment_intents', params, input.idempotencyKey);
    const status: ChargeStatus =
      pi.status === 'succeeded' ? 'SUCCEEDED' :
      pi.status === 'requires_capture' ? 'REQUIRES_ACTION' :
      ['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing'].includes(pi.status) ? 'REQUIRES_ACTION' :
      pi.status === 'canceled' ? 'FAILED' : 'REQUIRES_ACTION';

    const result: ChargeResult = {
      status,
      provider: 'stripe',
      reference: pi.id,
      authorizationId: pi.id,
      clientSecret: pi.client_secret,
      amount: fromMinorUnits(pi.amount ?? amountMinor, currency),
      currency,
      message: pi.last_payment_error?.message,
      declineCode: pi.last_payment_error?.decline_code,
      customerId: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id ?? input.customerId ?? null,
      mandateReference: pi.mandate ?? pi.payment_method?.mandate ?? null,
      card: cardEvidence(pi),
      level: levelEcho,
    };
    observeCharge(result, input, currency);
    return result;
  } catch (err: any) {
    const result: ChargeResult = { status: 'FAILED', provider: 'stripe', declineCode: err.declineCode, message: err.message, amount: input.amount, currency };
    observeCharge(result, input, currency);
    return result;
  }
}

/** Refund (fully or partially) a previously captured charge. */
export async function refundCharge(input: RefundInput): Promise<RefundResult> {
  const currency = normalizeCurrency(input.currency) || 'USD';
  const connector = resolveConnector(input.connector);
  if (connector === 'simulator') {
    const result = simulateRefund({ ...input, currency });
    observeRefund(result, input, currency);
    return result;
  }
  if (connector === 'adyen') return adyenRefund(input, currency);

  try {
    const refund = await stripeRequest(
      '/refunds',
      {
        payment_intent: input.reference,
        amount: toMinorUnits(input.amount, currency),
        reason: input.reason ? 'requested_by_customer' : undefined,
      },
      input.idempotencyKey
    );
    const result: RefundResult = {
      status: refund.status === 'succeeded' ? 'SUCCEEDED' : refund.status === 'failed' ? 'FAILED' : 'PENDING',
      provider: 'stripe',
      reference: refund.id,
      message: refund.failure_reason,
    };
    observeRefund(result, input, currency);
    return result;
  } catch (err: any) {
    const result: RefundResult = { status: 'FAILED', provider: 'stripe', message: err.message };
    observeRefund(result, input, currency);
    return result;
  }
}

/**
 * Capture a previously authorized (manual-capture) charge, optionally for a
 * partial amount (e.g. after a tip adjustment or a partial fulfilment).
 */
export async function captureCharge(input: CaptureInput): Promise<CaptureResult> {
  const connector = resolveConnector(input.connector);
  if (connector === 'simulator') {
    const result: CaptureResult = {
      status: 'SIMULATED',
      provider: 'simulator',
      reference: input.reference,
      amount: input.amount,
      currency: input.currency ? (normalizeCurrency(input.currency) || undefined) : undefined,
      message: `Simulated capture of ${input.reference}`,
    };
    observeCapture(result, input);
    return result;
  }
  if (connector === 'adyen') return adyenCapture(input);

  try {
    const params: Record<string, unknown> = {};
    if (input.amount !== undefined && input.currency) {
      params.amount_to_capture = toMinorUnits(input.amount, normalizeCurrency(input.currency) || 'USD');
    }
    const pi = await stripeRequest(`/payment_intents/${encodeURIComponent(input.reference)}/capture`, params, input.idempotencyKey);
    const currency = normalizeCurrency(String(pi.currency || input.currency || 'USD')) || 'USD';
    const result: CaptureResult = {
      status: pi.status === 'succeeded' ? 'SUCCEEDED' : 'FAILED',
      provider: 'stripe',
      reference: pi.id,
      amount: fromMinorUnits(pi.amount ?? 0, currency),
      currency,
      message: pi.last_payment_error?.message,
      declineCode: pi.last_payment_error?.decline_code,
    };
    observeCapture(result, input);
    return result;
  } catch (err: any) {
    const result: CaptureResult = { status: 'FAILED', provider: 'stripe', reference: input.reference, message: err.message, declineCode: err.declineCode };
    observeCapture(result, input);
    return result;
  }
}

/**
 * Read the card evidence out of a PaymentIntent / Charge payload. Every field is
 * taken from what the connector actually returned; absent means absent, so a
 * receipt never prints an approval code we invented.
 */
export function cardEvidence(source: any): CardEvidence | null {
  if (!source) return null;
  const charge = source?.charges?.data?.[0] ?? source?.latest_charge ?? null;
  const details = charge?.payment_method_details ?? null;
  const present = details?.card_present ?? details?.interac_present ?? null;
  const offline = details?.card ?? source?.payment_method?.card ?? null;
  const checks = offline?.checks ?? source?.payment_method?.card?.checks ?? null;
  const threeDS = offline?.three_d_secure ?? details?.card?.three_d_secure ?? null;
  const receipt = present?.receipt ?? charge?.receipt ?? null;
  const entryMode = present?.presentment_mode
    ? String(present.presentment_mode).toUpperCase()
    : receipt?.pos_entry_mode
      ? String(receipt.pos_entry_mode).toUpperCase()
      : offline?.wallet
        ? 'FEDERATED_TOKEN'
        : source?.payment_method?.type === 'card' || offline
          ? 'CARD_ON_FILE'
          : null;
  const brand = present?.brand || offline?.brand || charge?.brand || null;
  const last4 = present?.last4 || offline?.last4 || receipt?.receipt_account_number_last_4 || null;
  if (!brand && !last4 && !receipt && !threeDS) return null;
  return {
    brand: brand ? String(brand).toUpperCase() : null,
    last4: last4 ? String(last4).slice(-4) : null,
    funding: present?.funding || offline?.funding || source?.payment_method?.card?.funding || null,
    expiryMonth: offline?.exp_month ? Number(offline.exp_month) : null,
    expiryYear: offline?.exp_year ? Number(offline.exp_year) : null,
    entryMode,
    network: offline?.network || present?.network || null,
    authCode: receipt?.authorization_code || receipt?.online_auth_code || null,
    applicationLabel: receipt?.application_label || null,
    applicationCryptogram: receipt?.application_cryptogram || null,
    tvr: receipt?.tvr || null,
    acquirerRef: charge?.acquirer_reference_number || null,
    cvvResult: checks?.cvc_check ? String(checks.cvc_check).toUpperCase() : null,
    avsResult: [checks?.address_line1_check, checks?.address_postal_code_check].filter(Boolean).join('/') || null,
    threeDSResult: threeDS?.result ? String(threeDS.result).toUpperCase() : null,
    liabilityShift: threeDS?.result ? ['AUTHENTICATED', 'SUCCESS', 'ATTEMPTED'].includes(String(threeDS.result).toUpperCase()) : null,
    networkToken: Boolean(offline?.wallet || offline?.network_token) || null,
    readerSerial: receipt?.reader_serial_number || present?.reader_serial_number || null,
    paymentMethodId: typeof charge?.payment_method === 'string' ? charge.payment_method : charge?.payment_method?.id ?? source?.payment_method?.id ?? null,
  };
}

// ─── Adyen Checkout (the second live connector) ─────────────────────────────
// Adyen is what "bring your own processor" needs, and its vocabulary differs
// from Stripe's in exactly the places that matter: the shopper is identified by
// OUR reference (there is no customer object to create), a stored card is a
// RECURRING contract produced by the first payment rather than a standalone
// setup intent, and the receipt evidence arrives in `additionalData` instead of
// on a charge object.

function adyenBase(): string {
  const url = String(process.env.ADYEN_CHECKOUT_URL || 'https://checkout-test.adyen.com').replace(/\/+$/, '');
  const version = String(process.env.ADYEN_API_VERSION || 'v71').replace(/^\/|\/$/g, '');
  return `${url}/${version}`;
}

async function adyenRequest(path: string, body: Record<string, unknown> = {}, idempotencyKey?: string, method: 'POST' | 'GET' | 'DELETE' = 'POST'): Promise<any> {
  const res = await fetch(`${adyenBase()}${path}`, {
    method,
    headers: {
      'X-API-Key': String(process.env.ADYEN_API_KEY || ''),
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json?.message || json?.detail || `Adyen request failed (${res.status})`) as Error & {
      declineCode?: string;
      type?: string;
      code?: string;
    };
    err.declineCode = json?.errorCode ? String(json.errorCode) : undefined;
    err.type = json?.pspReference ? 'adyen_error' : undefined;
    err.code = json?.errorCode ? String(json.errorCode) : undefined;
    throw err;
  }
  return json;
}

/**
 * Adyen's receipt evidence. Everything here is read from the response the
 * connector actually sent; EMV tags (AID/TC/TVR) come from the terminal session
 * and are absent on a card-not-present payment, so they stay null rather than
 * being invented — a dispute packet with a made-up cryptogram is worse than one
 * with a gap.
 */
function adyenCardEvidence(reply: any, input?: ChargeInput): CardEvidence | null {
  const extra = reply?.additionalData ?? {};
  const details = reply?.cardDetails ?? null;
  const expiry = String(details?.expiryDate || extra.cardExpiryDate || extra.expiryDate || '');
  const [mm, yyyy] = expiry.split('/');
  const brand = String(details?.brand || extra.paymentMethodVariant || reply?.paymentMethod?.brand || '').toUpperCase() || null;
  const last4 = String(details?.lastFourDigits || extra.lastFourDigits || '').replace(/\D/g, '').slice(-4) || null;
  const threeDS = extra.threeDAuthenticated;
  if (!brand && !last4 && Object.keys(extra).length === 0) return null;
  const posMode = String(extra.posAuthorizationMethod || '').toLowerCase();
  return {
    brand: brand || null,
    last4,
    funding: details?.fundingAccount ? String(details.fundingAccount).toUpperCase() : null,
    expiryMonth: mm ? Number(mm) : null,
    expiryYear: yyyy ? Number(yyyy) : null,
    entryMode: posMode === 'contactless' || posMode === 'contactlesspin' || posMode === 'contactlesssignature'
      ? 'CONTACTLESS'
      : posMode === 'magstripe' ? 'SWIPE' : posMode === 'manualentry' ? 'MANUAL' : posMode === 'chip' || posMode === 'contact'
        ? 'CHIP'
        : input?.cardPresent ? 'CONTACTLESS' : input?.offSession ? 'CARD_ON_FILE' : null,
    network: extra.acquirerAccountCode ? String(extra.acquirerAccountCode) : null,
    authCode: extra.authCode ? String(extra.authCode) : null,
    applicationLabel: extra.emvAid ? String(extra.emvAid) : null,
    applicationCryptogram: extra.emvTc ? String(extra.emvTc) : null,
    tvr: extra.emvTvr ? String(extra.emvTvr) : null,
    acquirerRef: extra.acquirerReferenceNumber ? String(extra.acquirerReferenceNumber) : null,
    cvvResult: extra.cvcResult ? String(extra.cvcResult) : null,
    avsResult: extra.avsResult ? String(extra.avsResult) : null,
    threeDSResult: threeDS == null ? null : String(threeDS) === 'true' ? 'SUCCESS' : 'FAIL',
    liabilityShift: threeDS == null ? null : String(threeDS) === 'true',
    networkToken: extra.tokenType ? String(extra.tokenType).toUpperCase() !== 'FPAN' : null,
    readerSerial: extra.terminalId ? String(extra.terminalId) : input?.terminalId ?? null,
    paymentMethodId: reply?.storedPaymentMethodId ?? null,
  };
}

const ADYEN_AUTH_OK = ['AUTHORISED', 'CAPTURED', 'PAID', 'PENDING', 'RECEIVED', 'SENTFORAUTHORISATION'];
const ADYEN_NEEDS_SHOPPER = ['REDIRECTSHOPPER', 'IDENTIFYSHOPPER', 'CHALLENGESHOPPER', 'RECEIVED'];
const ADYEN_REFUSED = ['REFUSED', 'CANCELLED', 'ERROR'];

async function adyenCharge(input: ChargeInput, currency: string, level?: LevelAssessment | null): Promise<ChargeResult> {
  const merchantAccount = input.merchantAccount || process.env.ADYEN_MERCHANT_ACCOUNT || '';
  const levelEcho = level
    ? { level: level.level, qualifiable: level.qualifiable, savingsBps: level.savingsBps, missing: level.missing }
    : null;
  const failing = (message: string, declineCode?: string): ChargeResult => {
    const result: ChargeResult = { status: 'FAILED', provider: 'adyen', message, declineCode, amount: input.amount, currency };
    observeCharge(result, input, currency);
    return result;
  };
  if (!merchantAccount) return failing('ADYEN_MERCHANT_ACCOUNT is not configured.');
  try {
    const token = input.paymentMethodId || '';
    // A stored Adyen card is the recurring detail reference; a fresh card is the
    // encrypted payload the Adyen component produced (JSON), never a raw PAN.
    const useStored = Boolean(input.offSession) || token.startsWith('recurring:');
    let paymentMethod: Record<string, unknown> | undefined;
    if (token) {
      if (useStored) paymentMethod = { type: 'scheme', id: token.replace(/^recurring:/, '') };
      else if (token.trim().startsWith('{')) paymentMethod = { type: 'scheme', ...(JSON.parse(token) as Record<string, unknown>) };
      else paymentMethod = { type: 'scheme', id: token };
    }
    const body: Record<string, unknown> = {
      amount: { currency, value: toMinorUnits(input.amount, currency) },
      merchantAccount,
      reference: input.metadata?.orderId || input.description || `pos-${Date.now()}`,
      channel: input.cardPresent ? 'terminal' : 'web',
      countryCode: input.country ?? undefined,
      shopperReference: input.customerId ?? undefined,
      storePaymentMethod: input.storeForLater ? true : undefined,
      // The RECURRING contract is what makes a later MIT legitimate at Adyen.
      recurring: input.offSession || input.storeForLater ? { contract: 'RECURRING' } : undefined,
      capture: input.capture === false ? { mode: 'manual' } : undefined,
      // Adyen takes metadata as an array of key/value pairs, not an object.
      metadata: Object.entries(input.metadata || {}).map(([key, value]) => ({ key, value: String(value) })),
    };
    if (paymentMethod) body.paymentMethod = paymentMethod;
    if (input.cardPresent && input.terminalId) body.agentId = input.terminalId;
    // SCA/3-D Secure: Adyen takes the challenge preference on the request.
    if (input.requireThreeDS && !input.cardPresent) {
      body.additionalData = { ...(body.additionalData as Record<string, unknown> || {}), executeThreeD: 'true' };
    }
    // Adyen supports Level 2/3 natively: line items plus the tax/invoice/commodity
    // summary move the transaction into the lower commercial interchange band.
    // Only a fully qualifiable payload is sent (see the levelData rule).
    if (level?.qualifiable) {
      if (level.payload.lines?.length) {
        body.lineItems = level.payload.lines.map((l) => ({
          id: String(l.lineNumber),
          description: l.description,
          quantity: String(l.quantity),
          amountExclTax: toMinorUnits(l.netAmount, currency),
          amountPerItemExclTax: toMinorUnits(l.unitPrice, currency),
          amountPerItemInclTax: toMinorUnits(round2(l.unitPrice + l.taxAmount / Math.max(1, l.quantity)), currency),
          taxAmount: toMinorUnits(l.taxAmount, currency),
          productCode: l.productCode || l.commodityCode,
        }));
      }
      const ad = (body.additionalData as Record<string, unknown>) || {};
      if (level.payload.taxId) ad.taxId = level.payload.taxId;
      if (level.payload.customerCode) ad.customerReference = level.payload.customerCode;
      if (level.payload.invoiceNumber) ad.invoiceNumber = level.payload.invoiceNumber;
      if (level.payload.purchaseOrderNumber) ad.purchaseNumber = level.payload.purchaseOrderNumber;
      if (level.payload.freightAmount != null) ad.shipCost = toMinorUnits(level.payload.freightAmount, currency);
      if (level.payload.dutyAmount != null) ad.dutyAmount = toMinorUnits(level.payload.dutyAmount, currency);
      if (level.payload.discountAmount != null) ad.discountAmount = toMinorUnits(level.payload.discountAmount, currency);
      if (level.payload.summaryCommodityCode) ad.commodityCode = level.payload.summaryCommodityCode;
      body.additionalData = ad;
    }
    const reply = await adyenRequest('/payments', body, input.idempotencyKey);
    const code = String(reply.resultCode || '').toUpperCase();
    const status: ChargeStatus = ADYEN_AUTH_OK.includes(code)
      ? 'SUCCEEDED'
      : ADYEN_REFUSED.includes(code) ? 'FAILED' : ADYEN_NEEDS_SHOPPER.includes(code) ? 'REQUIRES_ACTION' : 'REQUIRES_ACTION';
    const result: ChargeResult = {
      status,
      provider: 'adyen',
      reference: reply.pspReference,
      authorizationId: reply.pspReference,
      amount: fromMinorUnits(reply.amount?.value ?? toMinorUnits(input.amount, currency), currency),
      currency,
      message: reply.refusalReason || (status === 'REQUIRES_ACTION' ? 'Shopper authentication required' : undefined),
      declineCode: reply.refusalReasonCode
        ? String(reply.refusalReasonCode).toUpperCase()
        : code === 'REFUSED' ? 'card_declined' : undefined,
      customerId: input.customerId ?? null,
      mandateReference: reply.additionalData?.recurringProcessingModel
        ? `RECURRING:${reply.pspReference ?? ''}`
        : null,
      storedMethodToken: reply.storedPaymentMethodId ?? null,
      card: adyenCardEvidence(reply, input),
      action: reply.action ?? null,
      level: levelEcho,
    };
    observeCharge(result, input, currency);
    return result;
  } catch (err: any) {
    return failing(err.message, err.declineCode);
  }
}

async function adyenCapture(input: CaptureInput): Promise<CaptureResult> {
  const currency = normalizeCurrency(input.currency || 'USD') || 'USD';
  try {
    const reply = await adyenRequest(`/payments/${encodeURIComponent(input.reference)}/captures`, {
      merchantAccount: process.env.ADYEN_MERCHANT_ACCOUNT || '',
      capture: true,
      amount: input.amount != null ? { currency, value: toMinorUnits(input.amount, currency) } : undefined,
      reference: `capture-${input.reference}`,
    }, input.idempotencyKey);
    const status = String(reply.status || reply.captures?.[0]?.status || '').toUpperCase();
    const result: CaptureResult = {
      // Adyen confirms asynchronously: "Received" means the capture is queued at
      // the acquirer, which is as far as any POS can honestly claim.
      status: ['RECEIVED', 'SUCCEEDED', 'PENDING', 'CAPTURED', 'COMPLETED'].includes(status) ? 'SUCCEEDED' : 'FAILED',
      provider: 'adyen',
      reference: reply.captures?.[0]?.id || reply.pspReference || input.reference,
      amount: input.amount != null ? input.amount : fromMinorUnits(reply.amount?.value ?? 0, currency) || undefined,
      currency,
      message: status && !['RECEIVED', 'SUCCEEDED', 'PENDING', 'CAPTURED', 'COMPLETED'].includes(status) ? `Adyen capture ${status}` : undefined,
    };
    observeCapture(result, input);
    return result;
  } catch (err: any) {
    const result: CaptureResult = { status: 'FAILED', provider: 'adyen', reference: input.reference, message: err.message, declineCode: err.declineCode };
    observeCapture(result, input);
    return result;
  }
}

async function adyenRefund(input: RefundInput, currency: string): Promise<RefundResult> {
  try {
    const reply = await adyenRequest(`/payments/${encodeURIComponent(input.reference)}/reversals`, {
      merchantAccount: process.env.ADYEN_MERCHANT_ACCOUNT || '',
      paymentAmount: { currency, value: toMinorUnits(input.amount, currency) },
      reference: `refund-${input.reference}`,
      ...(input.reason ? { mutationReference: input.reason.slice(0, 60) } : {}),
    }, input.idempotencyKey);
    const status = String(reply.status || '').toUpperCase();
    const result: RefundResult = {
      status: status === 'FAILED' ? 'FAILED' : 'PENDING',
      provider: 'adyen',
      reference: reply.pspReference,
      message: reply.errorMessage || (status === 'RECEIVED' ? 'Refund accepted; Adyen settles it asynchronously' : undefined),
    };
    observeRefund(result, input, currency);
    return result;
  } catch (err: any) {
    const result: RefundResult = { status: 'FAILED', provider: 'adyen', message: err.message };
    observeRefund(result, input, currency);
    return result;
  }
}

/** Cards Adyen has on file for a shopper: each is a RECURRING contract token. */
export async function listStoredMethods(shopperReference: string): Promise<{ id: string; brand?: string | null; last4?: string | null; expiry?: string | null }[]> {
  if (!isAdyenConfigured() || !shopperReference) return [];
  try {
    const reply = await adyenRequest(
      `/storedPaymentMethods?${queryString({ merchantAccount: process.env.ADYEN_MERCHANT_ACCOUNT || '', shopperReference })}`,
      {},
      undefined,
      'GET',
    );
    return (reply?.storedPaymentMethods ?? []).map((row: any) => ({
      id: String(row.id ?? row.storedPaymentMethodId ?? ''),
      brand: row.brand ? String(row.brand).toUpperCase() : null,
      last4: row.lastFour ? String(row.lastFour) : null,
      expiry: row.expiryDate ? String(row.expiryDate) : null,
    })).filter((row: { id: string }) => row.id);
  } catch {
    return [];
  }
}

// ─── Customer, mandate and card-on-file plumbing ────────────────────────────
// Without a customer object there is no mandate, and without a mandate every
// renewal is a rules violation. These four calls are what turns a one-off token
// into a card the merchant may legitimately charge again.

export interface CustomerInput {
  /** An id we already hold: returned untouched, no duplicate customer is made. */
  providerCustomerId?: string | null;
  email?: string | null;
  name?: string | null;
  phone?: string | null;
  address?: string | null;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
  /** Pin the gateway the card lives on; defaults to the configured connector. */
  connector?: string | null;
}

export interface CustomerResult {
  provider: string;
  providerCustomerId: string | null;
  created: boolean;
  message?: string;
}

/**
 * Which gateway holds the card. `pref` lets a caller pin the connector a token
 * was created with — a Stripe `pm_…` must still be detached at Stripe after the
 * org's default connector has moved to Adyen, or the token keeps working.
 */
function vaultConnector(pref?: string | null): LiveConnector {
  const wanted = String(pref || '').toLowerCase();
  if (wanted === 'simulator') return 'simulator';
  return resolveConnector(wanted || null);
}

/**
 * Adyen has no customer object to create: the shopper is identified by a
 * reference WE issue and must keep forever. Prefer our own customer id so the
 * mapping survives email changes; fall back to a hash of the contact details.
 */
function adyenShopperReference(input: CustomerInput): string | null {
  const mine = String(input.metadata?.customerId || input.metadata?.externalId || '').trim();
  if (mine) return mine.slice(0, 70);
  const seed = String(input.email || input.name || input.phone || '').trim().toLowerCase();
  return seed ? simId('shopper', seed) : null;
}

/** Stable simulator id: the same customer yields the same reference across runs. */
function simId(prefix: string, seed: string): string {
  return `${prefix}_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
}

/**
 * Create (or reuse) the PSP customer a card will be stored against. Returns
 * `null` only when there is genuinely nothing to key a customer on — an
 * anonymous guest checkout has no vault, and pretending otherwise is how cards
 * end up attached to the wrong person.
 */
export async function ensureCustomer(input: CustomerInput): Promise<CustomerResult> {
  const connector = vaultConnector(input.connector);
  if (input.providerCustomerId) {
    return { provider: connector, providerCustomerId: input.providerCustomerId, created: false };
  }
  const seed = String(input.email || input.name || input.phone || '').trim();
  if (connector === 'adyen') {
    const shopper = adyenShopperReference(input);
    return shopper
      ? { provider: 'adyen', providerCustomerId: shopper, created: true, message: 'Adyen shopper reference issued locally — no remote customer object exists' }
      : { provider: 'adyen', providerCustomerId: null, created: false, message: 'No email, name or customer id to key a shopper reference on.' };
  }
  if (!seed) return { provider: connector, providerCustomerId: null, created: false, message: 'No email, name or phone to key a stored customer on.' };
  if (connector !== 'stripe') {
    return {
      provider: 'simulator',
      providerCustomerId: simId('sim_cus', seed.toLowerCase()),
      created: true,
      message: 'Simulated customer — set STRIPE_SECRET_KEY to vault real cards',
    };
  }
  try {
    // Search first: a customer created in a previous run must not be duplicated.
    const found = await stripeRequest('/customers', { email: seed, limit: '1' }, undefined, 'GET');
    const existing = found?.data?.[0];
    if (existing?.id) return { provider: 'stripe', providerCustomerId: existing.id, created: false };
    const params: Record<string, unknown> = { email: input.email ?? undefined, name: input.name ?? undefined, phone: input.phone ?? undefined };
    if (input.address) params['address[line1]'] = input.address;
    if (input.metadata) {
      for (const [k, v] of Object.entries(input.metadata)) params[`metadata[${k}]`] = v;
    }
    const customer = await stripeRequest('/customers', params, input.idempotencyKey);
    return { provider: 'stripe', providerCustomerId: customer.id, created: true };
  } catch (err: any) {
    return { provider: 'stripe', providerCustomerId: null, created: false, message: err.message };
  }
}

export interface AttachResult {
  status: 'ATTACHED' | 'DETACHED' | 'SIMULATED' | 'FAILED';
  provider: string;
  reference?: string;
  message?: string;
}

/** Attach a collected payment method to its customer so it can be reused. */
export async function attachPaymentMethod(input: { providerCustomerId: string; paymentMethodId: string; setAsDefault?: boolean; idempotencyKey?: string; connector?: string | null }): Promise<AttachResult> {
  if (!input.providerCustomerId || !input.paymentMethodId) {
    return { status: 'FAILED', provider: activeProvider(), message: 'Both a customer and a payment method are required to store a card.' };
  }
  const connector = vaultConnector(input.connector);
  // Adyen creates the RECURRING contract during the payment itself
  // (storePaymentMethod=true); there is no standalone attach call. The most we
  // can honestly do afterwards is confirm the token really landed in the
  // shopper's stored list — which is exactly what a retried request needs.
  if (connector === 'adyen') {
    const stored = await listStoredMethods(input.providerCustomerId);
    const clean = input.paymentMethodId.replace(/^recurring:/, '');
    if (stored.some((row) => row.id === clean)) return { status: 'ATTACHED', provider: 'adyen', reference: clean };
    return {
      status: 'FAILED',
      provider: 'adyen',
      reference: clean,
      message: 'Adyen only stores a card as part of a payment (storePaymentMethod=true); this token is not among the recurring contracts for that shopper.',
    };
  }
  if (connector !== 'stripe') {
    return { status: 'SIMULATED', provider: 'simulator', reference: input.paymentMethodId, message: 'Simulated attach — no PSP customer is holding this card' };
  }
  try {
    const pm = await stripeRequest(`/payment_methods/${encodeURIComponent(input.paymentMethodId)}/attach`, { customer: input.providerCustomerId }, input.idempotencyKey);
    if (input.setAsDefault) {
      await stripeRequest(`/customers/${encodeURIComponent(input.providerCustomerId)}`, { 'invoice_settings[default_payment_method]': pm.id }, undefined).catch(() => null);
    }
    return { status: 'ATTACHED', provider: 'stripe', reference: pm.id };
  } catch (err: any) {
    // Already attached is the idempotent answer, not a failure: a retried request
    // after a timeout must not look like a lost card.
    if (/already been attached|already attached/i.test(String(err.message || ''))) {
      return { status: 'ATTACHED', provider: 'stripe', reference: input.paymentMethodId };
    }
    return { status: 'FAILED', provider: 'stripe', message: err.message };
  }
}

/** Detach on revocation: consent withdrawn means the token must stop working. */
export async function detachPaymentMethod(input: { paymentMethodId?: string | null; idempotencyKey?: string; providerCustomerId?: string | null; connector?: string | null }): Promise<AttachResult> {
  if (!input.paymentMethodId) return { status: 'DETACHED', provider: activeProvider() };
  const connector = vaultConnector(input.connector);
  if (connector === 'adyen') {
    if (!input.providerCustomerId) {
      return { status: 'FAILED', provider: 'adyen', reference: input.paymentMethodId, message: 'Adyen needs the shopper reference to remove a stored card.' };
    }
    try {
      const reply = await adyenRequest(`/storedPaymentMethods/${encodeURIComponent(input.paymentMethodId.replace(/^recurring:/, ''))}?${queryString({ shopperReference: input.providerCustomerId })}`, {}, input.idempotencyKey, 'DELETE');
      return { status: 'DETACHED', provider: 'adyen', reference: reply?.storedPaymentMethodId || input.paymentMethodId };
    } catch (err: any) {
      // Already gone is the answer we wanted, not a failure — a retried revocation
      // must not leave the mandate stuck in ACTIVE forever.
      if (/not found|unknown|no such|404/i.test(String(err.message || ''))) {
        return { status: 'DETACHED', provider: 'adyen', reference: input.paymentMethodId };
      }
      return { status: 'FAILED', provider: 'adyen', message: err.message };
    }
  }
  if (connector !== 'stripe') return { status: 'SIMULATED', provider: 'simulator', reference: input.paymentMethodId };
  try {
    const pm = await stripeRequest(`/payment_methods/${encodeURIComponent(input.paymentMethodId)}/detach`, {}, input.idempotencyKey);
    return { status: 'DETACHED', provider: 'stripe', reference: pm.id };
  } catch (err: any) {
    if (/cannot be detached|already been detached|does not belong/i.test(String(err.message || ''))) {
      return { status: 'DETACHED', provider: 'stripe', reference: input.paymentMethodId };
    }
    return { status: 'FAILED', provider: 'stripe', message: err.message };
  }
}

export interface SetupIntentInput {
  providerCustomerId: string;
  paymentMethodId?: string | null;
  /** RECURRING mandates carry an interval; UNSPECIFIED covers irregular billing. */
  mandateType?: 'RECURRING' | 'UNSPECIFIED' | null;
  currency?: string | null;
  /** Where the consent was clicked — the PSP asks for it on an off-session setup. */
  consentIp?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
  connector?: string | null;
}

export interface SetupIntentResult {
  status: 'SUCCEEDED' | 'REQUIRES_ACTION' | 'FAILED' | 'SIMULATED';
  provider: string;
  reference?: string;
  clientSecret?: string;
  mandateReference?: string | null;
  message?: string;
}

/**
 * Store a card without charging it, and collect the mandate at the same time.
 * This is the path for a subscription that starts on a free trial: nothing is
 * captured today, but tomorrow's renewal needs a consent with a paper trail.
 */
export async function createSetupIntent(input: SetupIntentInput): Promise<SetupIntentResult> {
  if (!input.providerCustomerId) {
    return { status: 'FAILED', provider: activeProvider(), message: 'A setup intent needs a stored customer.' };
  }
  const connector = vaultConnector(input.connector);
  // Adyen has no setup intent: the RECURRING contract (its mandate equivalent) is
  // minted by the first payment carrying storePaymentMethod. Saying so beats
  // reporting a mandate the gateway never issued.
  if (connector === 'adyen') {
    return {
      status: 'FAILED',
      provider: 'adyen',
      message: 'Adyen raises the recurring contract on the first payment (storeForLater); it has no standalone setup intent. Charge the first period with storeForLater=true instead.',
    };
  }
  if (connector !== 'stripe') {
    const reference = simId('sim_seti', `${input.providerCustomerId}|${input.paymentMethodId || ''}|${input.idempotencyKey || ''}`);
    return {
      status: 'SIMULATED',
      provider: 'simulator',
      reference,
      mandateReference: simId('sim_md', reference),
      message: 'Simulated setup intent — set STRIPE_SECRET_KEY to store real cards',
    };
  }
  try {
    const params: Record<string, unknown> = {
      customer: input.providerCustomerId,
      usage: 'off_session',
      'payment_method_types[0]': 'card',
      'mandate_data[description]': input.mandateType === 'UNSPECIFIED'
        ? 'Merchant-initiated charges for irregular amounts'
        : 'Recurring subscription charges',
      // Stripe requires the acceptance record when the consent is taken off the
      // browser session; without it a server-side setup is refused.
      'mandate_data[customer_acceptance][type]': 'online',
      'mandate_data[customer_acceptance][online][ip_address]': input.consentIp ?? undefined,
      'mandate_data[customer_acceptance][online][user_agent]': input.userAgent ?? undefined,
    };
    if (input.paymentMethodId) {
      params.payment_method = input.paymentMethodId;
      params.confirm = 'true';
    }
    if (input.metadata) {
      for (const [k, v] of Object.entries(input.metadata)) params[`metadata[${k}]`] = v;
    }
    const si = await stripeRequest('/setup_intents', params, input.idempotencyKey);
    return {
      status: si.status === 'succeeded' ? 'SUCCEEDED' : ['requires_confirmation', 'requires_action', 'processing'].includes(si.status) ? 'REQUIRES_ACTION' : 'FAILED',
      provider: 'stripe',
      reference: si.id,
      clientSecret: si.client_secret,
      mandateReference: si.mandate ?? si.latest_setup_attempt?.mandate ?? null,
      message: si.last_setup_error?.message,
    };
  } catch (err: any) {
    return { status: 'FAILED', provider: 'stripe', message: err.message };
  }
}

/** Read a charge back from the PSP: reconciliation, and webhooks that arrive out of order. */
export async function retrievePaymentIntent(reference: string, connector?: string | null): Promise<{ status: string; amount: number; currency: string; card: CardEvidence | null; mandateReference: string | null; message?: string } | null> {
  if (!reference) return null;
  const kind = vaultConnector(connector);
  // Adyen keeps the original amount on the payment record, so the read-back is
  // authoritative for reconciliation even when our own row was written mid-flight.
  if (kind === 'adyen') {
    if (!isAdyenConfigured()) return { status: 'SIMULATED', amount: 0, currency: 'USD', card: null, mandateReference: null, message: 'Adyen is not configured' };
    try {
      const reply = await adyenRequest(`/payments/${encodeURIComponent(reference)}`, { merchantAccount: process.env.ADYEN_MERCHANT_ACCOUNT || '' }, undefined, 'GET');
      return {
        status: String(reply.resultCode || reply.status || '').toUpperCase() || 'UNKNOWN',
        amount: fromMinorUnits(reply.amount?.value ?? 0, normalizeCurrency(String(reply.amount?.currency || 'USD')) || 'USD'),
        currency: normalizeCurrency(String(reply.amount?.currency || 'USD')) || 'USD',
        card: adyenCardEvidence(reply),
        mandateReference: reply.additionalData?.recurringProcessingModel ? `RECURRING:${reference}` : null,
      };
    } catch (err: any) {
      return { status: 'UNKNOWN', amount: 0, currency: 'USD', card: null, mandateReference: null, message: err.message };
    }
  }
  if (kind !== 'stripe') {
    return { status: 'SIMULATED', amount: 0, currency: 'USD', card: null, mandateReference: null, message: 'Simulated provider holds no payment intents' };
  }
  try {
    const pi = await stripeRequest(`/payment_intents/${encodeURIComponent(reference)}`, { expand: 'charges.data' }, undefined, 'GET');
    return {
      status: String(pi.status || '').toUpperCase(),
      amount: fromMinorUnits(pi.amount ?? 0, normalizeCurrency(String(pi.currency || 'USD')) || 'USD'),
      currency: normalizeCurrency(String(pi.currency || 'USD')) || 'USD',
      card: cardEvidence(pi),
      mandateReference: pi.mandate ?? pi.charges?.data?.[0]?.mandate ?? null,
    };
  } catch (err: any) {
    return { status: 'UNKNOWN', amount: 0, currency: 'USD', card: null, mandateReference: null, message: err.message };
  }
}

/**
 * Verify a Stripe webhook signature (Stripe-Signature header) against the raw
 * request body using the endpoint secret. Implements Stripe's documented
 * `t=timestamp,v1=signature` scheme with a timing-safe compare and a tolerance
 * window to block replay attacks. Returns the parsed event or null if invalid.
 */
export function verifyStripeWebhook(rawBody: string | Buffer, signatureHeader: string | undefined, toleranceSeconds = 300, secretOverride?: string): any | null {
  const secret = secretOverride || process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !signatureHeader) return null;

  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, p) => {
    const [k, v] = p.split('=');
    if (k && v) acc[k.trim()] = v.trim();
    return acc;
  }, {});
  const timestamp = parts.t;
  const expected = parts.v1;
  if (!timestamp || !expected) return null;

  // Reject stale timestamps (replay protection).
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > toleranceSeconds) return null;

  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const computed = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * Adyen's HMAC signing string for a webhook notification.
 *
 * Adyen signs a fixed field list — pspReference, originalReference,
 * merchantAccountCode, merchantReference, then amount.value + amount.currency
 * when an amount is present, then eventCode and success — by escaping ':' and
 * '\\' to '_',' prefixing each field with a NUL byte, and HMAC-SHA256-ing the
 * result with the hex-decoded endpoint key. The base64 output arrives inside the
 * payload at `additionalData.hmacSignature`. No salt is used for webhooks (that
 * is the /payments response variant only).
 *
 * ASCII merchant references byte-encode identically as UTF-8 and Latin-1; for a
 * reference containing bytes above 0x7F verify against a live Adyen test
 * notification before trusting it in production.
 */
export function computeAdyenHmac(payload: any, hexKey: string): string {
  const ad = payload?.additionalData ?? {};
  const amount = payload?.amount ?? {};
  const fields: string[] = [
    String(payload?.pspReference ?? ad.pspReference ?? ''),
    String(payload?.originalReference ?? ''),
    String(payload?.merchantAccountCode ?? ad.merchantAccountCode ?? ''),
    String(payload?.merchantReference ?? ad.merchantReference ?? ''),
  ];
  if (payload?.amount) {
    fields.push(String(amount.value ?? ''));
    fields.push(String(amount.currency ?? ''));
  }
  fields.push(String(payload?.eventCode ?? ''));
  fields.push(String(payload?.success ?? ''));
  let signing = '';
  for (const field of fields) signing += '\u0000' + field.replace(/[\\:]/g, '_');
  const key = Buffer.from(hexKey, 'hex');
  return crypto.createHmac('sha256', key).update(Buffer.from(signing, 'utf8')).digest('base64');
}

/**
 * Verify an Adyen webhook payload against ADYEN_WEBHOOK_SECRET. Fails closed
 * when the secret or the signature is absent — an unsigned notification must
 * never move money state. Accepts both the raw { ... } object and the
 * { notificationItems: [{ ... }] } batch envelope.
 */
export function verifyAdyenWebhook(payload: any): boolean {
  const secret = process.env.ADYEN_WEBHOOK_SECRET;
  if (!secret) return false;
  const items: any[] = Array.isArray(payload?.notificationItems)
    ? payload.notificationItems.map((n: any) => n?.notificationItem ?? n)
    : [payload];
  for (const item of items) {
    const provided = String(item?.additionalData?.hmacSignature ?? '');
    if (!provided) return false;
    const expected = computeAdyenHmac(item, secret);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  }
  return items.length > 0;
}
