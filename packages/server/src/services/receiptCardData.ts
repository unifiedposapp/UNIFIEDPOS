// ─── PROCESSOR-GRADE RECEIPT CARD DATA ──────────────────────────────────────
// A card-present receipt is a legal artifact, not a nice-to-have. Visa's
// card-present rules require the merchant and cardholder copies to carry the
// masked account number, the approval code, the entry mode, the AID that was
// selected, the TVR, the merchant name/address and the terminal id — precisely the
// fields that let a cardholder recognise a transaction and a dispute examiner
// reconstruct it. A Square or Clover slip prints them because the terminal reports
// them; ours had nowhere to put them, so an EBT/PIN debit sale printed "CARD
// $40.00" and the customer's "I don't recognise this" dispute started at a
// disadvantage.
//
// This module turns a stored CardChargeDetail into the printable block. It never
// accepts a PAN: the four-digit fragment is the widest thing it will render.
import { round2 } from './moneyMath.js';
import { normalizeBrand } from './processingPricing.js';

export interface CardDetailLike {
  cardBrand?: string | null;
  cardLast4?: string | null;
  cardFunding?: string | null;
  expiryMonth?: number | string | null;
  expiryYear?: number | string | null;
  entryMode?: string | null;
  authCode?: string | null;
  aid?: string | null;
  /** EMV transaction cryptogram: never printed, but stored as dispute evidence. */
  applicationCryptogram?: string | null;
  tvr?: string | null;
  acquirerRef?: string | null;
  mid?: string | null;
  terminalId?: string | null;
  statementDescriptor?: string | null;
  cvvResult?: string | null;
  avsResult?: string | null;
  threeDSResult?: string | null;
  liabilityShift?: boolean | null;
  networkToken?: boolean | null;
  level?: number | string | null;
  amount?: number | string | null;
  tipAmount?: number | string | null;
  currency?: string | null;
  capturedAt?: Date | string | null;
}

export interface ReceiptLine {
  label: string;
  value: string;
  /** Fields the networks mandate on a card-present slip. */
  required?: boolean;
}

export interface CardReceiptBlock {
  /** e.g. "VISA BUSINESS •••• 4242" */
  headline: string;
  display: string | null;
  lines: ReceiptLine[];
  /** Ready-to-print plain text, one `label: value` per line. */
  text: string;
  missing: string[];
  complete: boolean;
  cardPresent: boolean;
  entryMode: string | null;
  authCode: string | null;
  approvalLabel: string | null;
  signatureLine: string | null;
  retainLine: string | null;
  acquirerRef: string | null;
  terminalId: string | null;
  descriptor: string | null;
}

const ENTRY_LABELS: Record<string, string> = {
  CONTACTLESS: 'Contactless',
  CHIP: 'Chip (EMV)',
  IC: 'Chip (EMV)',
  SWIPE: 'Swipe (magnetic stripe)',
  MAGSTRIPE: 'Swipe (magnetic stripe)',
  MANUAL: 'Keyed / card not present',
  ECOMMERCE: 'Card not present',
  TOKEN: 'Stored card (card-on-file)',
  FEDERATED_TOKEN: 'Wallet token',
  APPLE_PAY: 'Apple Pay',
  GOOGLE_PAY: 'Google Pay',
};

export function entryModeLabel(entry?: string | null): string | null {
  if (!entry) return null;
  const key = String(entry).toUpperCase().replace(/[^A-Z]/g, '');
  return ENTRY_LABELS[key] || String(entry);
}

export function isCardPresentEntry(entry?: string | null): boolean {
  const key = String(entry || '').toUpperCase();
  return key === 'CHIP' || key === 'CONTACTLESS' || key === 'SWIPE' || key === 'IC' || key === 'MAGSTRIPE';
}

/** "VISA •••• 4242" — never anything longer than four digits. */
export function cardDisplay(brand?: string | null, last4?: string | null, funding?: string | null): string | null {
  const digits = String(last4 ?? '').replace(/\D/g, '').slice(-4);
  if (!digits) return null;
  const normalized = normalizeBrand(brand);
  const label = normalized === 'OTHER' ? 'CARD' : normalized;
  const type = String(funding || '').toUpperCase();
  const suffix = type && type !== 'CREDIT' && type !== 'UNKNOWN' ? ` ${type}` : '';
  return `${label}${suffix} •••• ${digits}`;
}

/** The EMV "AID" is unreadable to a customer; print the label when we have one. */
export function aidLabel(aid?: string | null): string | null {
  const raw = String(aid || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (!raw) return null;
  const known: Record<string, string> = {
    'A0000000031010': 'Visa Credit',
    'A0000000032010': 'Visa Debit',
    'A0000000033010': 'Visa Electron',
    'A0000000041010': 'MasterCard',
    'A0000000043010': 'Maestro',
    'A000000025010001': 'Discover',
    'A000000004999998': 'Star',
    'A000000151000000': 'Domestic',
  };
  const padded = raw.startsWith('A0') ? raw : raw.padEnd(16, '0');
  return known[padded] || `AID ${raw.slice(0, 16)}`;
}

/** TVR decoded just enough to be useful on a slip an examiner reads. */
export function tvrSummary(tvr?: string | null): string | null {
  const raw = String(tvr || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (!raw) return null;
  const flags: string[] = [];
  const byte1 = parseInt(raw.slice(0, 2), 16);
  if (Number.isFinite(byte1)) {
    if (byte1 & 0x80) flags.push('offline PIN accepted');
    if (byte1 & 0x40) flags.push('PIN limit exceeded');
  }
  const byte3 = parseInt(raw.slice(4, 6), 16);
  if (Number.isFinite(byte3)) {
    if (byte3 & 0x80) flags.push('application expired');
    if (byte3 & 0x20) flags.push('application not yet effective');
  }
  return flags.length ? `${raw.slice(0, 10)} (${flags.join(', ')})` : raw.slice(0, 10);
}

/**
 * The block itself.
 *
 * `detail` may come from CardChargeDetail, a provider response or a terminal
 * webhook — everything is optional and simply omitted when unknown, while
 * `missing` records which *required* fields were absent so the print path can add
 * the "data not available" line rather than silently printing an incomplete slip.
 */
export function buildCardBlock(detail?: CardDetailLike | null, opts: { currencySymbol?: string; merchantName?: string | null; merchantAddress?: string | null; showExpiry?: boolean; includeVerification?: boolean } = {}): CardReceiptBlock {
  const sym = opts.currencySymbol ?? '$';
  const lines: ReceiptLine[] = [];
  const missing: string[] = [];
  const source = detail || {};

  const brand = normalizeBrand(source.cardBrand);
  const display = cardDisplay(source.cardBrand, source.cardLast4, source.cardFunding);
  const entryMode = source.entryMode ? String(source.entryMode).toUpperCase() : null;
  const cardPresent = isCardPresentEntry(entryMode);

  if (display) lines.push({ label: 'Card', value: display, required: true });
  else if (source.cardLast4 || source.cardBrand) lines.push({ label: 'Card', value: brand === 'OTHER' ? 'CARD' : brand });
  else missing.push('Card');

  if (opts.showExpiry && source.expiryMonth && source.expiryYear) {
    lines.push({ label: 'Expires', value: `${String(source.expiryMonth).padStart(2, '0')}/${String(source.expiryYear).slice(-2)}` });
  }

  const entryLabel = entryModeLabel(entryMode);
  if (entryLabel) lines.push({ label: 'Entry', value: entryLabel, required: cardPresent });
  else if (cardPresent) missing.push('Entry');

  if (source.authCode) lines.push({ label: 'Approval Code', value: String(source.authCode).toUpperCase().slice(0, 12), required: cardPresent });
  else if (cardPresent) missing.push('Approval Code');

  const amount = Number(source.amount);
  if (Number.isFinite(amount) && amount > 0) lines.push({ label: 'Amount', value: `${sym}${round2(amount).toFixed(2)}`, required: true });
  const tip = Number(source.tipAmount);
  if (Number.isFinite(tip) && tip > 0) lines.push({ label: 'Tip', value: `${sym}${round2(tip).toFixed(2)}` });

  if (cardPresent) {
    const aid = aidLabel(source.aid);
    if (aid) lines.push({ label: 'AID', value: aid });
    else missing.push('AID');
    const tvr = tvrSummary(source.tvr);
    if (tvr) lines.push({ label: 'TVR', value: tvr });
    else missing.push('TVR');
  }

  if (source.acquirerRef) lines.push({ label: 'Reference (ARN)', value: String(source.acquirerRef).replace(/\D/g, '').slice(-23) });
  if (source.mid) lines.push({ label: 'Merchant ID', value: String(source.mid).slice(0, 24) });
  if (source.terminalId) lines.push({ label: 'Terminal', value: String(source.terminalId).slice(0, 24), required: cardPresent });
  else if (cardPresent) missing.push('Terminal');
  if (source.statementDescriptor || opts.merchantName) {
    lines.push({ label: 'Descriptor', value: String(source.statementDescriptor || opts.merchantName).toUpperCase().slice(0, 22) });
  }
  if (Number(source.level) >= 2) lines.push({ label: 'Data Level', value: `Level ${Math.round(Number(source.level))}` });
  if (source.networkToken) lines.push({ label: 'Token', value: 'Network token (DPAS)' });

  if (opts.includeVerification) {
    if (source.cvvResult) lines.push({ label: 'CVV', value: String(source.cvvResult).toUpperCase().slice(0, 12) });
    if (source.avsResult) lines.push({ label: 'Address Check', value: String(source.avsResult).toUpperCase().slice(0, 12) });
    if (source.threeDSResult) lines.push({ label: '3-D Secure', value: String(source.threeDSResult).toUpperCase().slice(0, 16) });
  }

  const captured = source.capturedAt ? new Date(source.capturedAt as any) : null;
  if (captured && Number.isFinite(captured.getTime())) lines.push({ label: 'Approval Date', value: captured.toISOString().slice(0, 10), required: cardPresent });
  if (opts.merchantAddress) lines.push({ label: 'Merchant', value: String(opts.merchantAddress).slice(0, 40) });

  const text = lines.map((line) => `${line.label}: ${line.value}`).join('\n');
  const signatureRequired = cardPresent && !source.networkToken;
  return {
    headline: display || (brand === 'OTHER' ? 'CARD' : brand),
    display,
    lines,
    text,
    missing,
    complete: missing.length === 0,
    cardPresent,
    entryMode,
    authCode: source.authCode ? String(source.authCode).toUpperCase().slice(0, 12) : null,
    approvalLabel: source.authCode ? `APPROVED - ${String(source.authCode).toUpperCase().slice(0, 12)}` : 'APPROVED',
    signatureLine: signatureRequired ? 'Cardholder Signature: ________________' : null,
    retainLine: cardPresent ? 'Retain this copy for your records. Disputes must be raised within your issuer\'s time limit.' : null,
    acquirerRef: source.acquirerRef ? String(source.acquirerRef).replace(/\D/g, '').slice(-23) : null,
    terminalId: source.terminalId ? String(source.terminalId).slice(0, 24) : null,
    descriptor: String(source.statementDescriptor || opts.merchantName || '').toUpperCase().slice(0, 22) || null,
  };
}

/**
 * Card-present completeness, stated as a checklist the ops screen can show.
 *
 * We report rather than block: a merchant mid-queue must still be able to print a
 * slip, but they should know that the slip they just printed is missing the field
 * that wins a dispute.
 */
export function receiptCompletenessReport(blocks: CardReceiptBlock[]): { checked: number; complete: number; gaps: Record<string, number>; rate: number } {
  const gaps: Record<string, number> = {};
  let complete = 0;
  for (const block of blocks || []) {
    if (!block?.cardPresent) continue;
    if (block.missing.length === 0) complete += 1;
    for (const field of block.missing) gaps[field] = (gaps[field] || 0) + 1;
  }
  const checked = (blocks || []).filter((b) => b?.cardPresent).length;
  return { checked, complete, gaps, rate: checked ? round2((complete / checked) * 100) : 0 };
}

export interface FeeReceiptInput {
  kind?: string | null;
  fee?: number | null;
  discount?: number | null;
  label?: string | null;
  disclosure?: string | null;
  currencySymbol?: string;
}

/**
 * The surcharge / cash-discount block.
 *
 * Networks require the fee to appear as its own labelled line on the itemised
 * receipt — "Total $103.00" with a hidden 3% does not satisfy a disclosure rule.
 */
export function feeReceiptLines(input: FeeReceiptInput): ReceiptLine[] {
  const sym = input.currencySymbol ?? '$';
  const fee = round2(Number(input.fee) || 0);
  const discount = round2(Number(input.discount) || 0);
  const lines: ReceiptLine[] = [];
  if (fee > 0) {
    lines.push({ label: String(input.label || 'Card surcharge').slice(0, 28), value: `${sym}${fee.toFixed(2)}`, required: true });
    if (input.disclosure) lines.push({ label: 'Notice', value: String(input.disclosure).slice(0, 60) });
  }
  if (discount > 0) {
    lines.push({ label: String(input.label || 'Cash discount').slice(0, 28), value: `-${sym}${discount.toFixed(2)}` });
  }
  return lines;
}

/** Merge card + fee + cost lines into the extras object the receipt consumers read. */
export function receiptExtras(input: {
  detail?: CardDetailLike | null;
  fee?: FeeReceiptInput | null;
  cost?: { platformFee?: number | null; interchange?: number | null; scheme?: number | null; acquirerFee?: number | null } | null;
  merchant?: { name?: string | null; address?: string | null } | null;
  currencySymbol?: string;
  showMerchantCost?: boolean;
}): { card: CardReceiptBlock; feeLines: ReceiptLine[]; costLines: ReceiptLine[] } {
  const card = buildCardBlock(input.detail, { currencySymbol: input.currencySymbol, merchantName: input.merchant?.name, merchantAddress: input.merchant?.address });
  const feeLines = input.fee ? feeReceiptLines({ ...input.fee, currencySymbol: input.currencySymbol }) : [];
  const costLines: ReceiptLine[] = [];
  if (input.showMerchantCost && input.cost) {
    const sym = input.currencySymbol ?? '$';
    for (const [key, label] of [['interchange', 'Interchange'], ['scheme', 'Scheme & assessments'], ['acquirerFee', 'Acquirer markup'], ['platformFee', 'Platform fee']] as const) {
      const value = round2(Number(input.cost[key]) || 0);
      if (value > 0) costLines.push({ label, value: `${sym}${value.toFixed(2)}` });
    }
  }
  return { card, feeLines, costLines };
}

/** Strip the EMV internals for a customer-facing email copy. */
export function customerCopy(block: CardReceiptBlock): { label: string; value: string }[] {
  return (block.lines || [])
    .filter((line) => !['AID', 'TVR', 'CVV', 'Address Check'].includes(line.label))
    .map((line) => ({ label: line.label, value: line.value }));
}

/** Fields a card-present slip must carry; used by the settings screen and tests. */
export const CARD_PRESENT_REQUIRED_FIELDS = ['Card', 'Entry', 'Approval Code', 'Amount', 'Terminal', 'Approval Date'];
