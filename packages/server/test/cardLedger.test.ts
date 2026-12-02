import { vi, describe, it, expect, beforeEach } from 'vitest';

// ─── CARD CHARGE EVIDENCE & COST LEDGER (DB leg) ────────────────────────────
// recordCardCharge writes the two rows that are impossible to recover later — the
// network's EMV evidence and the cost that was in force at the moment of sale —
// idempotently on paymentId, and reads them back as printable receipt blocks. The
// cost model and the receipt shaper are the real processingPricing /
// receiptCardData services; only Prisma is stubbed here.

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    processingPlan: { findFirst: vi.fn() },
    merchantApplication: { findFirst: vi.fn() },
    cardChargeDetail: { upsert: vi.fn(), findMany: vi.fn() },
    cardCostLine: { upsert: vi.fn(), findMany: vi.fn() },
  },
}));

vi.mock('../src/db/client.js', () => ({ prisma: prismaMock }));

import {
  cardViewsForPayments,
  detailFromEvidence,
  feeLinesFromCost,
  recordCardCharge,
} from '../src/services/cardLedger';

const NOW = new Date('2026-03-13T12:00:00Z');
const cardEvidence = (over = {}) => ({
  brand: 'VISA',
  last4: '4242',
  funding: 'CREDIT',
  entryMode: 'CHIP',
  authCode: 'A1B2C3',
  applicationLabel: 'VISA CREDIT',
  applicationCryptogram: '04A1',
  tvr: '8000000000',
  acquirerRef: '7499123456789012',
  ...over,
});
const baseInput = (over = {}) => ({
  organizationId: 'org1',
  paymentId: 'pay1',
  amount: 40,
  currency: 'USD',
  provider: 'stripe',
  mid: 'M1',
  terminalId: 'TERM-1',
  statementDescriptor: 'Corner Cafe',
  capturedAt: NOW,
  at: NOW,
  ...over,
});
const storedDetail = (over = {}) => ({
  paymentId: 'pay1',
  cardBrand: 'VISA',
  cardLast4: '4242',
  entryMode: 'CONTACTLESS',
  authCode: 'A1B2',
  acquirerRef: '7499123456789012',
  mid: 'M1',
  terminalId: 'TERM-1',
  statementDescriptor: 'Corner Cafe',
  capturedAt: NOW,
  cvvResult: 'M',
  ...over,
});
const storedCost = (over = {}) => ({
  paymentId: 'pay1',
  surcharge: 3,
  cashDiscount: 0,
  interchange: 1,
  scheme: 0.5,
  acquirerFee: 0.3,
  platformFee: 0.2,
  totalCost: 2,
  effectiveBps: 250,
  estimated: true,
  ...over,
});

beforeEach(() => {
  for (const group of Object.values(prismaMock)) for (const fn of Object.values(group)) (fn as any).mockReset();
  prismaMock.processingPlan.findFirst.mockResolvedValue(null);
  prismaMock.merchantApplication.findFirst.mockResolvedValue(null);
  prismaMock.cardChargeDetail.upsert.mockResolvedValue({ id: 'detail1' });
  prismaMock.cardCostLine.upsert.mockResolvedValue({ id: 'cost1' });
  prismaMock.cardChargeDetail.findMany.mockResolvedValue([]);
  prismaMock.cardCostLine.findMany.mockResolvedValue([]);
});

describe('detailFromEvidence', () => {
  it('maps reported EMV evidence onto the stored shape', () => {
    const d = detailFromEvidence(baseInput({ card: cardEvidence(), level: 2 }));
    expect(d).toMatchObject({
      cardBrand: 'VISA',
      cardLast4: '4242',
      cardFunding: 'CREDIT',
      entryMode: 'CHIP',
      authCode: 'A1B2C3',
      aid: 'VISA CREDIT',
      applicationCryptogram: '04A1',
      tvr: '8000000000',
      acquirerRef: '7499123456789012',
      mid: 'M1',
      terminalId: 'TERM-1',
      amount: 40,
      currency: 'USD',
      level: 2,
    });
    expect(d.tipAmount).toBeNull();
  });

  it('infers a contactless entry from a terminal id when the card is silent', () => {
    expect(detailFromEvidence(baseInput({ card: { brand: 'VISA' } })).entryMode).toBe('CONTACTLESS');
    expect(detailFromEvidence(baseInput({ terminalId: null, card: { brand: 'VISA' } })).entryMode).toBeNull();
  });

  it('never invents values for a card-not-present sale', () => {
    const d = detailFromEvidence(baseInput({ terminalId: null, card: null }));
    expect(d).toMatchObject({ cardBrand: null, cardLast4: null, entryMode: null, authCode: null, liabilityShift: false, networkToken: false, level: 1 });
  });

  it('falls back to the network for the MID and the reader serial for the terminal', () => {
    const d = detailFromEvidence({ organizationId: 'org1', paymentId: 'pay1', amount: 10, card: { network: 'NET-7', readerSerial: 'RDR-9' } });
    expect(d.mid).toBe('NET-7');
    expect(d.terminalId).toBe('RDR-9');
  });
});

describe('recordCardCharge', () => {
  it('writes both evidence rows idempotently on paymentId and returns a verdict', async () => {
    const res = await recordCardCharge(baseInput({ card: cardEvidence(), planRow: { id: 'plan1', model: 'INTERCHANGE_PLUS', markupBps: 20 } }));
    expect(res).toMatchObject({ detailId: 'detail1', costLineId: 'cost1' });
    expect(Array.isArray(res.gaps)).toBe(true);
    expect(res.breakdown.totalCost).toBeGreaterThanOrEqual(0);
    expect(prismaMock.cardChargeDetail.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: 'pay1' } }));
    expect(prismaMock.cardCostLine.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: 'pay1' } }));
  });

  it('reports the mandated card-present fields the connector omitted', async () => {
    const res = await recordCardCharge(baseInput({ terminalId: null, card: { brand: 'VISA', last4: '4242', entryMode: 'CHIP' } }));
    expect(res.gaps).toEqual(expect.arrayContaining(['Approval Code', 'AID', 'TVR', 'Terminal']));
  });

  it('lets a statement override the model and stop flagging the cost as estimated', async () => {
    await recordCardCharge(baseInput({
      card: cardEvidence(),
      planRow: { id: 'plan1', model: 'FLAT', flatRatePercent: 2.6 },
      statement: { interchange: 1.11, scheme: 0.22, acquirerFee: 0.33, platformFee: 0.44, totalCost: 2.1 },
    }));
    const create = prismaMock.cardCostLine.upsert.mock.calls[0][0].create;
    expect(create).toMatchObject({ interchange: 1.11, scheme: 0.22, acquirerFee: 0.33, platformFee: 0.44, totalCost: 2.1, estimated: false });
  });

  it('keeps the model figures and estimated=true when there is no statement', async () => {
    await recordCardCharge(baseInput({ card: cardEvidence(), planRow: { id: 'plan1', model: 'INTERCHANGE_PLUS', markupBps: 20 } }));
    const create = prismaMock.cardCostLine.upsert.mock.calls[0][0].create;
    expect(create.estimated).toBe(true);
    expect(create.totalCost).toBeGreaterThan(0);
  });

  it('fetches the active plan only when the caller did not pass one', async () => {
    await recordCardCharge(baseInput({ card: cardEvidence(), planRow: { id: 'plan1' } }));
    expect(prismaMock.processingPlan.findFirst).not.toHaveBeenCalled();
    await recordCardCharge(baseInput({ card: cardEvidence() }));
    expect(prismaMock.processingPlan.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org1', status: 'ACTIVE' }) }));
  });

  it('recovers the issued MID and descriptor from underwriting when the register omitted them', async () => {
    prismaMock.merchantApplication.findFirst.mockResolvedValue({ mid: 'M9', tradingName: 'Corner Cafe', legalName: 'Corner LLC' });
    await recordCardCharge({ organizationId: 'org1', paymentId: 'pay1', amount: 40, at: NOW, card: cardEvidence(), planRow: { id: 'plan1' } });
    expect(prismaMock.merchantApplication.findFirst).toHaveBeenCalled();
    expect(prismaMock.cardChargeDetail.upsert.mock.calls[0][0].create).toMatchObject({ mid: 'M9', statementDescriptor: 'Corner Cafe' });
  });
});

describe('cardViewsForPayments', () => {
  it('does no queries for an empty basket', async () => {
    const views = await cardViewsForPayments('org1', []);
    expect(views.size).toBe(0);
    expect(prismaMock.cardChargeDetail.findMany).not.toHaveBeenCalled();
  });

  it('shapes a printable block, fee lines and a cost view per payment', async () => {
    prismaMock.cardChargeDetail.findMany.mockResolvedValue([storedDetail()]);
    prismaMock.cardCostLine.findMany.mockResolvedValue([storedCost()]);
    const views = await cardViewsForPayments(
      'org1',
      [{ id: 'pay1', method: 'CARD', amount: 40, currency: 'USD', createdAt: NOW, tipAmount: 5 }],
      { showMerchantCost: true, includeVerification: true, merchantName: 'Corner Cafe' },
    );
    const view = views.get('pay1');
    expect(view?.card.headline).toContain('VISA');
    expect(view?.feeLines.map((l) => l.label)).toContain('Card surcharge');
    expect(view?.costLines.map((l) => l.label)).toEqual(['Interchange', 'Scheme & assessments', 'Acquirer markup', 'Platform fee']);
    expect(view?.card.lines.some((l) => l.label === 'CVV')).toBe(true);
    expect(view?.cost).toMatchObject({ totalCost: 2, effectiveBps: 250, estimated: true });
  });

  it('omits the cost breakdown and verification for a plain customer copy', async () => {
    prismaMock.cardChargeDetail.findMany.mockResolvedValue([storedDetail()]);
    prismaMock.cardCostLine.findMany.mockResolvedValue([storedCost({ surcharge: 0 })]);
    const views = await cardViewsForPayments('org1', [{ id: 'pay1', method: 'CARD', amount: 40, currency: 'USD' }], {});
    const view = views.get('pay1');
    expect(view?.feeLines).toEqual([]);
    expect(view?.costLines).toEqual([]);
    expect(view?.card.lines.some((l) => l.label === 'CVV')).toBe(false);
  });

  it('leaves a payment with no stored detail out of the map', async () => {
    prismaMock.cardChargeDetail.findMany.mockResolvedValue([storedDetail({ paymentId: 'ghost' })]);
    const views = await cardViewsForPayments('org1', [{ id: 'pay1', method: 'CASH', amount: 10 }], {});
    expect(views.has('pay1')).toBe(false);
  });
});

describe('feeLinesFromCost', () => {
  it('renders surcharge and cash-discount lines and nothing for a missing cost', () => {
    expect(feeLinesFromCost(null)).toEqual([]);
    expect(feeLinesFromCost({ surcharge: 3 })).toEqual([{ label: 'Card surcharge', value: '$3.00', required: true }]);
    expect(feeLinesFromCost({ cashDiscount: 2 }, '€ ')).toEqual([{ label: 'Cash discount', value: '-€ 2.00' }]);
  });
});
