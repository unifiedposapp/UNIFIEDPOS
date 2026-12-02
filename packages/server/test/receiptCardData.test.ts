import { describe, it, expect } from 'vitest';
import {
  CARD_PRESENT_REQUIRED_FIELDS,
  aidLabel,
  buildCardBlock,
  cardDisplay,
  customerCopy,
  entryModeLabel,
  feeReceiptLines,
  isCardPresentEntry,
  receiptCompletenessReport,
  receiptExtras,
  tvrSummary,
  type CardDetailLike,
} from '../src/services/receiptCardData';

// ─── PROCESSOR-GRADE RECEIPT CARD DATA ──────────────────────────────────────
// A card-present slip is a legal artifact: the masked PAN, approval code, entry
// mode, AID, TVR, terminal id and merchant descriptor are the fields that let a
// cardholder recognise a charge and an examiner reconstruct it. It must never
// render more than four digits, and the gaps must be reported rather than printed
// as a confident-but-empty line item.

const full: CardDetailLike = {
  cardBrand: 'VISA',
  cardLast4: '4242',
  cardFunding: 'CREDIT',
  entryMode: 'CONTACTLESS',
  authCode: 'abc123',
  aid: 'A0000000031010',
  tvr: '8000000000',
  acquirerRef: '7499123456789012',
  mid: 'MERCH-9',
  terminalId: 'TERM-1',
  statementDescriptor: 'Corner Market',
  amount: 40,
  tipAmount: 5,
  capturedAt: '2026-03-13T12:00:00Z',
  level: 2,
};
const line = (block: ReturnType<typeof buildCardBlock>, label: string) => block.lines.find((l) => l.label === label);

describe('small label helpers', () => {
  it('names entry modes and falls back to the raw string', () => {
    expect(entryModeLabel('CONTACTLESS')).toBe('Contactless');
    expect(entryModeLabel('ic')).toBe('Chip (EMV)');
    expect(entryModeLabel('MAGSTRIPE')).toBe('Swipe (magnetic stripe)');
    expect(entryModeLabel('FOO')).toBe('FOO');
    expect(entryModeLabel(null)).toBeNull();
  });

  it('recognises only counter entries as card-present', () => {
    for (const e of ['CHIP', 'CONTACTLESS', 'SWIPE', 'IC', 'MAGSTRIPE']) expect(isCardPresentEntry(e)).toBe(true);
    for (const e of ['MANUAL', 'ECOMMERCE', 'TOKEN', null]) expect(isCardPresentEntry(e)).toBe(false);
  });

  it('never renders more than four digits in the display', () => {
    expect(cardDisplay('VISA', '4242', 'CREDIT')).toBe('VISA •••• 4242');
    expect(cardDisplay('visa', '123456781234', 'debit')).toBe('VISA DEBIT •••• 1234');
    expect(cardDisplay(null, '99')).toBe('CARD •••• 99');
    expect(cardDisplay('VISA', 'abcd')).toBeNull();
  });

  it('decodes a known AID but keeps an unknown one readable', () => {
    expect(aidLabel('A0000000031010')).toBe('Visa Credit');
    expect(aidLabel('a0-0000 0003 1010!')).toBe('Visa Credit');
    expect(aidLabel('A000009999')).toBe('AID A000009999');
    expect(aidLabel(null)).toBeNull();
  });

  it('summarises the TVR flags a dispute examiner reads', () => {
    expect(tvrSummary('8000000000')).toBe('8000000000 (offline PIN accepted)');
    expect(tvrSummary('4000000000')).toBe('4000000000 (PIN limit exceeded)');
    expect(tvrSummary('0000800000')).toBe('0000800000 (application expired)');
    expect(tvrSummary('0000000000')).toBe('0000000000');
    expect(tvrSummary('')).toBeNull();
  });
});

describe('buildCardBlock: card-present', () => {
  const block = buildCardBlock(full);

  it('carries every mandated field and reports no gaps', () => {
    expect(block).toMatchObject({ cardPresent: true, complete: true, headline: 'VISA •••• 4242' });
    expect(block.missing).toEqual([]);
    expect(line(block, 'Card')?.value).toBe('VISA •••• 4242');
    expect(line(block, 'Entry')?.value).toBe('Contactless');
    expect(line(block, 'Approval Code')?.value).toBe('ABC123');
    expect(line(block, 'Amount')?.value).toBe('$40.00');
    expect(line(block, 'Tip')?.value).toBe('$5.00');
    expect(line(block, 'AID')?.value).toBe('Visa Credit');
    expect(line(block, 'TVR')?.value).toContain('offline PIN');
    expect(line(block, 'Data Level')?.value).toBe('Level 2');
    expect(line(block, 'Approval Date')?.value).toBe('2026-03-13');
  });

  it('prints the approval label, ARN and descriptor a dispute needs', () => {
    expect(block.approvalLabel).toBe('APPROVED - ABC123');
    expect(block.authCode).toBe('ABC123');
    expect(block.acquirerRef).toBe('7499123456789012');
    expect(block.descriptor).toBe('CORNER MARKET');
    expect(block.terminalId).toBe('TERM-1');
    expect(block.signatureLine).toContain('Signature');
    expect(block.retainLine).toContain('Retain');
    expect(block.text).toContain('Card: VISA •••• 4242');
  });

  it('lists every mandated card-present field it could not fill', () => {
    const thin = buildCardBlock({ cardBrand: 'VISA', cardLast4: '4242', entryMode: 'CHIP', amount: 10 });
    expect(thin.cardPresent).toBe(true);
    expect(thin.complete).toBe(false);
    expect(thin.missing).toEqual(['Approval Code', 'AID', 'TVR', 'Terminal']);
  });

  it('drops the signature line for a network-token sale', () => {
    const tokened = buildCardBlock({ ...full, networkToken: true });
    expect(tokened.signatureLine).toBeNull();
    expect(line(tokened, 'Token')?.value).toContain('DPAS');
  });
});

describe('buildCardBlock: card-not-present and bare slips', () => {
  it('does not hold an online sale to the card-present checklist', () => {
    const cnp = buildCardBlock({ cardBrand: 'VISA', cardLast4: '4242', entryMode: 'ECOMMERCE', authCode: 'X1', amount: 20 });
    expect(cnp).toMatchObject({ cardPresent: false, complete: true, signatureLine: null, retainLine: null });
    expect(line(cnp, 'Entry')?.value).toBe('Card not present');
    expect(line(cnp, 'AID')).toBeUndefined();
  });

  it('says CARD and records the gap when nothing was reported', () => {
    const empty = buildCardBlock();
    expect(empty).toMatchObject({ headline: 'CARD', complete: false });
    expect(empty.missing).toEqual(['Card']);
    expect(empty.lines).toHaveLength(0);
  });

  it('falls back to the brand when there is no last4 to mask', () => {
    const branded = buildCardBlock({ cardBrand: 'VISA', entryMode: 'MANUAL', amount: 12 });
    expect(branded.display).toBeNull();
    expect(line(branded, 'Card')?.value).toBe('VISA');
  });

  it('renders expiry, verification and merchant address only when asked', () => {
    const withExpiry = buildCardBlock({ ...full, expiryMonth: 3, expiryYear: 2030 }, { showExpiry: true });
    expect(line(withExpiry, 'Expires')?.value).toBe('03/30');
    const verified = buildCardBlock({ cardBrand: 'VISA', cardLast4: '4242', entryMode: 'MANUAL', amount: 20, cvvResult: 'M', avsResult: 'Y', threeDSResult: 'successful' }, { includeVerification: true });
    expect(line(verified, 'CVV')?.value).toBe('M');
    expect(line(verified, 'Address Check')?.value).toBe('Y');
    expect(line(verified, '3-D Secure')?.value).toBe('SUCCESSFUL');
    const merchant = buildCardBlock({ cardLast4: '4242', entryMode: 'MANUAL', amount: 5 }, { merchantName: 'Cafe 9', merchantAddress: '12 Main St' });
    expect(line(merchant, 'Descriptor')?.value).toBe('CAFE 9');
    expect(line(merchant, 'Merchant')?.value).toBe('12 Main St');
  });
});

describe('fee and cost blocks', () => {
  it('gives a surcharge its own mandated line, plus the disclosure', () => {
    expect(feeReceiptLines({ fee: 3 })).toEqual([{ label: 'Card surcharge', value: '$3.00', required: true }]);
    const disclosed = feeReceiptLines({ fee: 3, disclosure: 'Max 3% permitted by law' });
    expect(disclosed[1]).toMatchObject({ label: 'Notice', value: 'Max 3% permitted by law' });
    expect(feeReceiptLines({ fee: 3, label: 'Convenience fee' })[0].label).toBe('Convenience fee');
  });

  it('shows a cash discount as a negative line and nothing when there is no fee', () => {
    expect(feeReceiptLines({ discount: 2 })).toEqual([{ label: 'Cash discount', value: '-$2.00' }]);
    expect(feeReceiptLines({ fee: 0, discount: 0 })).toEqual([]);
  });

  it('merges card, fee and cost lines and hides zero cost buckets', () => {
    const extras = receiptExtras({
      detail: { cardBrand: 'VISA', cardLast4: '4242', entryMode: 'MANUAL', amount: 20 },
      fee: { fee: 3 },
      cost: { interchange: 1, scheme: 0.5, acquirerFee: 0.3, platformFee: 0.2 },
      showMerchantCost: true,
      currencySymbol: '$',
    });
    expect(extras.feeLines).toHaveLength(1);
    expect(extras.costLines.map((l) => l.label)).toEqual(['Interchange', 'Scheme & assessments', 'Acquirer markup', 'Platform fee']);
    expect(extras.card.headline).toContain('VISA');
    const hidden = receiptExtras({ detail: { cardLast4: '4242', entryMode: 'MANUAL', amount: 20 }, cost: { interchange: 1 }, showMerchantCost: false });
    expect(hidden.costLines).toEqual([]);
    expect(receiptExtras({ detail: null }).card.missing).toEqual(['Card']);
  });
});

describe('reporting + customer copy', () => {
  it('scores completeness across only the card-present slips', () => {
    const present = buildCardBlock(full);
    const thin = buildCardBlock({ cardBrand: 'VISA', cardLast4: '4242', entryMode: 'CHIP', amount: 10 });
    const cnp = buildCardBlock({ cardBrand: 'VISA', cardLast4: '4242', entryMode: 'ECOMMERCE', amount: 20 });
    const report = receiptCompletenessReport([present, thin, cnp]);
    expect(report).toMatchObject({ checked: 2, complete: 1, rate: 50 });
    expect(report.gaps).toEqual({ 'Approval Code': 1, AID: 1, TVR: 1, Terminal: 1 });
    expect(receiptCompletenessReport([]).rate).toBe(0);
  });

  it('strips EMV internals from the customer-facing copy', () => {
    const verified = buildCardBlock({ ...full, entryMode: 'CHIP', cvvResult: 'M', avsResult: 'Y', threeDSResult: 'ok' }, { includeVerification: true });
    const copy = customerCopy(verified);
    const labels = copy.map((c) => c.label);
    expect(labels).not.toContain('AID');
    expect(labels).not.toContain('TVR');
    expect(labels).not.toContain('CVV');
    expect(labels).not.toContain('Address Check');
    expect(labels).toContain('Card');
    expect(labels).toContain('3-D Secure');
  });

  it('declares the mandated field list the settings screen reads', () => {
    expect(CARD_PRESENT_REQUIRED_FIELDS).toEqual(['Card', 'Entry', 'Approval Code', 'Amount', 'Terminal', 'Approval Date']);
  });
});
