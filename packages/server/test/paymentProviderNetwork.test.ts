import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCharge,
  refundCharge,
  captureCharge,
  ensureCustomer,
  attachPaymentMethod,
  detachPaymentMethod,
  createSetupIntent,
  retrievePaymentIntent,
  listStoredMethods,
} from '../src/services/paymentProvider';

// ─── paymentProvider network orchestration (fetch-mocked) ─────────────────────
// The pure helpers (HMAC, SCA, level builder) are pinned in
// paymentsOpsFollowup.test.ts; payments.test.ts covers the simulator and the
// Stripe decline/failure classifier. What those leave dark is the ~500 lines of
// real provider plumbing this build added: the Adyen charge/capture/refund
// mapping, the native Level 2/3 lineItems assembly, and the customer / mandate /
// card-on-file vault calls across all three connectors. Every one of those
// speaks HTTP, so the honest way to test it is to stub `fetch` and assert both
// the request we would send and the response we map back — no live credentials,
// no database.

interface Call { url: string; init: any; body?: any }

function stubFetch(responder: (url: string, init: any) => any) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    let parsedBody: any;
    try { parsedBody = init?.body ? JSON.parse(init.body) : init?.body; } catch { parsedBody = init?.body; }
    calls.push({ url, init, body: parsedBody });
    const r = responder(url, init);
    return {
      ok: r.ok ?? true,
      status: r.status ?? 200,
      json: async () => r.json ?? {},
      text: async () => JSON.stringify(r.json ?? {}),
    };
  }));
  return calls;
}

const ok = (json: any) => ({ ok: true, json });
const fail = (status: number, json: any) => ({ ok: false, status, json });

beforeEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.ADYEN_API_KEY;
  delete process.env.ADYEN_MERCHANT_ACCOUNT;
  delete process.env.ADYEN_WEBHOOK_SECRET;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.ADYEN_API_KEY;
  delete process.env.ADYEN_MERCHANT_ACCOUNT;
});

function configureAdyen() {
  process.env.ADYEN_API_KEY = 'adyen_test_key';
  process.env.ADYEN_MERCHANT_ACCOUNT = 'TestMerchant';
}

describe('Adyen charge path', () => {
  it('sends native Level 2/3 line items, SCA and recurring contract on a qualifiable CIT', async () => {
    configureAdyen();
    const calls = stubFetch(() => ok({
      resultCode: 'AUTHORISED',
      pspReference: 'PSP_AUTH_1',
      amount: { value: 10000, currency: 'USD' },
      additionalData: { recurringProcessingModel: 'CardOnFile', authCode: '061234' },
    }));
    const r = await createCharge({
      amount: 100,
      currency: 'USD',
      connector: 'adyen',
      requireThreeDS: true,
      storeForLater: true,
      levelData: {
        level: 3,
        cardBrand: 'VISA',
        taxId: '123456789',
        customerCode: 'CUST-42',
        invoiceNumber: 'INV-2026-001',
        taxAmount: 10,
        items: [{ name: 'coffee beans', quantity: 2, unitPrice: 50, taxAmount: 10 }],
      },
    });
    expect(r.status).toBe('SUCCEEDED');
    expect(r.provider).toBe('adyen');
    expect(r.reference).toBe('PSP_AUTH_1');
    expect(r.level?.qualifiable).toBe(true);
    expect(r.level?.level).toBe(3);

    const body = calls[0].body;
    // Adyen-specific Level 3 assembly: one line, minor-unit money, a product code.
    expect(Array.isArray(body.lineItems)).toBe(true);
    expect(body.lineItems).toHaveLength(1);
    expect(body.lineItems[0].amountExclTax).toBe(10000); // 2 × $50 = $100 net
    expect(body.lineItems[0].productCode).toBe('50240000'); // beverages hint
    // SCA challenge forced on the mandate-raising CIT, and the commercial summary fields.
    expect(body.additionalData.executeThreeD).toBe('true');
    expect(body.additionalData.taxId).toBe('123456789');
    expect(body.additionalData.invoiceNumber).toBe('INV-2026-001');
    expect(body.additionalData.customerReference).toBe('CUST-42');
    // The RECURRING contract is what legitimises a later MIT.
    expect(body.recurring).toEqual({ contract: 'RECURRING' });
    expect(body.storePaymentMethod).toBe(true);
  });

  it('maps an Adyen refusal to a decline code', async () => {
    configureAdyen();
    stubFetch(() => ok({
      resultCode: 'REFUSED',
      pspReference: 'PSP_REF',
      refusalReason: 'Insufficient funds',
      refusalReasonCode: '51',
    }));
    const r = await createCharge({ amount: 12, currency: 'USD', connector: 'adyen' });
    expect(r.status).toBe('FAILED');
    expect(r.declineCode).toBe('51');
    expect(r.message).toBe('Insufficient funds');
  });

  it('surfaces a redirect action for a shopper challenge', async () => {
    configureAdyen();
    stubFetch(() => ok({
      resultCode: 'RedirectShopper',
      pspReference: 'PSP_3DS',
      action: { type: 'redirect', url: 'https://test.adyen.com/redirect' },
    }));
    const r = await createCharge({ amount: 30, currency: 'USD', connector: 'adyen' });
    expect(r.status).toBe('REQUIRES_ACTION');
    expect(r.action).toBeTruthy();
  });

  it('reports a transport failure as an un-answered failure, not a decline', async () => {
    configureAdyen();
    stubFetch(() => { throw new Error('ECONNRESET'); });
    const r = await createCharge({ amount: 5, currency: 'USD', connector: 'adyen' });
    expect(r.status).toBe('FAILED');
    expect(r.declineCode).toBeUndefined();
  });

  it('captures and refunds against the Adyen pspReference', async () => {
    configureAdyen();
    stubFetch((url) => ok(url.includes('/captures')
      ? { status: 'received', captures: [{ id: 'cap_1', status: 'Success' }], pspReference: 'PSP_CAP' }
      : { status: 'received', pspReference: 'PSP_REFUND' }));
    const cap = await captureCharge({ reference: 'PSP_AUTH_1', amount: 100, currency: 'USD', connector: 'adyen' });
    expect(cap.status).toBe('SUCCEEDED');
    expect(cap.reference).toBe('cap_1');
    const ref = await refundCharge({ reference: 'PSP_AUTH_1', amount: 40, currency: 'USD', connector: 'adyen' });
    expect(ref.status).toBe('PENDING');
    expect(ref.reference).toBe('PSP_REFUND');
  });
});

describe('Stored-card vault across connectors', () => {
  it('lists Adyen recurring contracts for a shopper (and none for a blank reference)', async () => {
    configureAdyen();
    stubFetch(() => ok({
      storedPaymentMethods: [{ id: 'recurring-abc', brand: 'visa', lastFour: '1111', expiryDate: '03/2030' }],
    }));
    const rows = await listStoredMethods('shopper-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'recurring-abc', brand: 'VISA', last4: '1111' });
    // No shopper reference → no request, empty list.
    await expect(listStoredMethods('')).resolves.toEqual([]);
  });

  it('issues an Adyen shopper reference locally (no remote customer object)', async () => {
    configureAdyen();
    const r = await ensureCustomer({ connector: 'adyen', metadata: { customerId: 'MERCH_CUST_9' } });
    expect(r).toMatchObject({ provider: 'adyen', created: true, providerCustomerId: 'MERCH_CUST_9' });
  });

  it('reuses an existing Stripe customer rather than duplicating it', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch(() => ok({ data: [{ id: 'cus_existing' }] }));
    const r = await ensureCustomer({ connector: 'stripe', email: 'a@b.com' });
    expect(r).toMatchObject({ provider: 'stripe', providerCustomerId: 'cus_existing', created: false });
  });

  it('creates a Stripe customer when the search comes back empty', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch((url, init) => (init?.method === 'GET'
      ? ok({ data: [] })
      : ok({ id: 'cus_created' })));
    const r = await ensureCustomer({ connector: 'stripe', email: 'new@b.com', name: 'New Buyer' });
    expect(r).toMatchObject({ provider: 'stripe', providerCustomerId: 'cus_created', created: true });
  });

  it('attaches a Stripe card and treats "already attached" as success', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch(() => ok({ id: 'pm_attached' }));
    const r = await attachPaymentMethod({ connector: 'stripe', providerCustomerId: 'cus_1', paymentMethodId: 'pm_1', setAsDefault: true });
    expect(r).toMatchObject({ status: 'ATTACHED', provider: 'stripe', reference: 'pm_attached' });

    stubFetch(() => fail(400, { error: { message: 'This PaymentMethod object has already been attached to a Customer.' } }));
    const again = await attachPaymentMethod({ connector: 'stripe', providerCustomerId: 'cus_1', paymentMethodId: 'pm_1' });
    expect(again.status).toBe('ATTACHED');
  });

  it('confirms an Adyen card against its recurring list', async () => {
    configureAdyen();
    stubFetch(() => ok({ storedPaymentMethods: [{ id: 're-token', brand: 'mc' }] }));
    const hit = await attachPaymentMethod({ connector: 'adyen', providerCustomerId: 'shopper-1', paymentMethodId: 'recurring:re-token' });
    expect(hit).toMatchObject({ status: 'ATTACHED', provider: 'adyen', reference: 're-token' });
    const miss = await attachPaymentMethod({ connector: 'adyen', providerCustomerId: 'shopper-1', paymentMethodId: 'recurring:other' });
    expect(miss.status).toBe('FAILED');
  });

  it('detaches across connectors, with "already gone" read as detached', async () => {
    configureAdyen();
    // Adyen needs a shopper reference to remove anything.
    await expect(detachPaymentMethod({ connector: 'adyen', paymentMethodId: 're-x' }))
      .resolves.toMatchObject({ status: 'FAILED', provider: 'adyen' });
    stubFetch(() => ok({ storedPaymentMethodId: 're-x' }));
    await expect(detachPaymentMethod({ connector: 'adyen', providerCustomerId: 'shopper-1', paymentMethodId: 're-x' }))
      .resolves.toMatchObject({ status: 'DETACHED', provider: 'adyen' });

    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch(() => fail(400, { error: { message: 'This PaymentMethod could not be detached because it has already been detached.' } }));
    await expect(detachPaymentMethod({ connector: 'stripe', paymentMethodId: 'pm_gone' }))
      .resolves.toMatchObject({ status: 'DETACHED', provider: 'stripe' });
  });

  it('refuses a standalone Adyen setup intent and reports simulator/stripe outcomes', async () => {
    configureAdyen();
    await expect(createSetupIntent({ connector: 'adyen', providerCustomerId: 'shopper-1' }))
      .resolves.toMatchObject({ status: 'FAILED', provider: 'adyen' });

    // No PSP configured → simulator mints a deterministic mandate.
    const sim = await createSetupIntent({ connector: 'simulator', providerCustomerId: 'cus_1', paymentMethodId: 'pm_1' });
    expect(sim).toMatchObject({ status: 'SIMULATED', provider: 'simulator' });
    expect(sim.mandateReference).toBeTruthy();

    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch(() => ok({ id: 'seti_1', status: 'succeeded', client_secret: 'seti_1_secret', mandate: 'md_1' }));
    const st = await createSetupIntent({ connector: 'stripe', providerCustomerId: 'cus_1', paymentMethodId: 'pm_1', consentIp: '1.2.3.4', userAgent: 'ua' });
    expect(st).toMatchObject({ status: 'SUCCEEDED', provider: 'stripe', reference: 'seti_1', mandateReference: 'md_1' });
  });

  it('reads a payment back for reconciliation on every connector', async () => {
    // Simulator holds nothing.
    await expect(retrievePaymentIntent('ref', 'simulator'))
      .resolves.toMatchObject({ status: 'SIMULATED' });
    // Blank reference short-circuits to null.
    await expect(retrievePaymentIntent('', 'simulator')).resolves.toBeNull();

    configureAdyen();
    stubFetch(() => ok({
      resultCode: 'Authorised',
      pspReference: 'PSP_R',
      amount: { value: 5000, currency: 'EUR' },
      additionalData: { recurringProcessingModel: 'CardOnFile' },
    }));
    const adyen = await retrievePaymentIntent('PSP_R', 'adyen');
    expect(adyen).toMatchObject({ status: 'AUTHORISED', amount: 50, currency: 'EUR' });
    expect(adyen?.mandateReference).toBe('RECURRING:PSP_R');

    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    stubFetch(() => ok({ id: 'pi_1', status: 'succeeded', amount: 2500, currency: 'usd', mandate: 'md_9' }));
    const stripe = await retrievePaymentIntent('pi_1', 'stripe');
    expect(stripe).toMatchObject({ status: 'SUCCEEDED', amount: 25, currency: 'USD', mandateReference: 'md_9' });
  });
});
