// ─── LEVEL 2 / LEVEL 3 DATA ASSEMBLY ────────────────────────────────────────
// A card swipe carries one number: the amount. Business-to-business cards
// (Visa Business, Mastercard World Elite, corporate purchasing cards) are priced
// higher precisely because the acquirer cannot tell a $4,000 office-supply
// purchase from a $4,000 personal splurge. Sending the tax, invoice, customer and
// line-item detail — Level 2, and Level 3 when the lines go too — moves the
// transaction into a lower interchange band. Every B2B-capable processor on our
// benchmark list (Merchant One, Leaders, Payment Depot, Helcim, Stax, Chase
// Paymentech) sells this, and none of them can do it if the POS never captured
// the fields in the first place.
//
// Pure module: a cart goes in, a validated acquirer payload comes out.
import { round2 } from './moneyMath.js';
import { normalizeBrand, type CardBrand } from './processingPricing.js';

export type DataLevel = 1 | 2 | 3;
export const DATA_LEVELS: DataLevel[] = [1, 2, 3];

/** Which field set each level requires, and which it merely likes. */
export const LEVEL_REQUIREMENTS: Record<DataLevel, { required: string[]; optional: string[] }> = {
  1: { required: [], optional: [] },
  2: {
    required: ['taxId', 'customerCode', 'invoiceNumber', 'taxAmount'],
    optional: ['freightAmount', 'dutyAmount', 'shipFromZip', 'shipToZip', 'summaryCommodityCode', 'dateServiceEnded'],
  },
  3: {
    required: ['taxId', 'customerCode', 'invoiceNumber', 'taxAmount', 'lines'],
    optional: ['freightAmount', 'dutyAmount', 'shipFromZip', 'shipToZip', 'discountAmount'],
  },
};

export interface LevelItemInput {
  name?: string | null;
  sku?: string | null;
  quantity?: number | null;
  unitPrice?: number | null;
  lineTotal?: number | null;
  discountAmount?: number | null;
  taxAmount?: number | null;
  commodityCode?: string | null;
  unitOfMeasure?: string | null;
  productCode?: string | null;
  /** True when the line is freight, duty or a service with no commodity code. */
  isFreight?: boolean | null;
}

export interface LevelBuildInput {
  level?: number | null;
  orderId?: string | null;
  orderNumber?: string | null;
  invoiceNumber?: string | null;
  purchaseOrderNumber?: string | null;
  taxId?: string | null;
  taxIdType?: string | null;
  customerCode?: string | null;
  customerTaxId?: string | null;
  taxAmount?: number | null;
  freightAmount?: number | null;
  dutyAmount?: number | null;
  discountAmount?: number | null;
  shipFromPostal?: string | null;
  shipToPostal?: string | null;
  shipToCountry?: string | null;
  merchantCountry?: string | null;
  dateServiceEnded?: string | Date | null;
  summaryCommodityCode?: string | null;
  items?: LevelItemInput[] | null;
  cardBrand?: string | null;
  cardPresent?: boolean | null;
}

export interface LevelLine {
  lineNumber: number;
  description: string;
  commodityCode: string;
  quantity: number;
  unitOfMeasure: string;
  unitPrice: number;
  discountAmount: number;
  taxAmount: number;
  netAmount: number;
  productCode?: string;
}

export interface LevelPayload {
  level: DataLevel;
  taxId?: string;
  taxIdType?: string;
  customerCode?: string;
  invoiceNumber?: string;
  purchaseOrderNumber?: string;
  summaryCommodityCode?: string;
  taxAmount?: number;
  freightAmount?: number;
  dutyAmount?: number;
  discountAmount?: number;
  shipFromPostal?: string;
  shipToPostal?: string;
  shipToCountry?: string;
  dateServiceEnded?: string;
  lines?: LevelLine[];
}

export interface LevelAssessment {
  level: DataLevel;
  payload: LevelPayload;
  missing: string[];
  errors: string[];
  /** Present when the payload is worth sending: required fields, sane lines. */
  qualifiable: boolean;
  /** True when the merchant can drop to a cheaper level that still qualifies. */
  downgradeTo?: DataLevel;
  brand: CardBrand;
  lineCount: number;
  /** Modelled interchange reduction, basis points on the transaction amount. */
  savingsBps: number;
  /** Field-name → reason, for the POS prompt that has to collect it. */
  prompts: { field: string; label: string; why: string }[];
}

/** Per-country tax-identifier label the networks expect. */
const TAX_ID_TYPE: Record<string, string> = {
  US: 'EIN', CA: 'BN', GB: 'VAT', IE: 'VAT', DE: 'STID', FR: 'SIRET', IT: 'VAT', ES: 'CIF',
  NL: 'BTW', AU: 'ABN', NZ: 'GST', IN: 'GSTIN', BR: 'CNPJ', MX: 'RFC', NG: 'TIN', KE: 'KRA_PIN',
  ZA: 'VAT', AE: 'TRN', SA: 'VAT', JP: 'TIN', SG: 'GST', HK: 'BR', PH: 'TIN', ID: 'NPWP', MY: 'SST',
  TR: 'VKN', PK: 'NTN', EG: 'TIN', CO: 'NIT', AR: 'CUIT', CL: 'RUT', PE: 'RUC',
};

export function taxIdTypeFor(country: unknown, fallback = 'EIN'): string {
  const code = String(country || '').toUpperCase().replace(/[^A-Z]/g, '');
  return TAX_ID_TYPE[code] || fallback;
}

/**
 * Coarse commodity-code suggestion. Level 3 wants a code per line; a merchant
 * with no catalogue mapping still benefits from a best guess, and the guess is
 * marked so nobody mistakes it for a certified classification.
 */
const COMMODITY_HINTS: { match: RegExp; code: string; label: string }[] = [
  { match: /coffee|tea|beverage|juice|soda|water/i, code: '50240000', label: 'Beverages' },
  { match: /bread|bakery|pastry|cake|cookie/i, code: '50160000', label: 'Baked goods' },
  { match: /sandwich|burger|pizza|hot|prepared|meal|entree/i, code: '55000000', label: 'Prepared food' },
  { match: /milk|cheese|egg|dairy/i, code: '50320000', label: 'Dairy' },
  { match: /meat|beef|chicken|pork|fish|seafood/i, code: '50280000', label: 'Meat & seafood' },
  { match: /fruit|vegetable|produce|salad/i, code: '50300000', label: 'Produce' },
  { match: /shampoo|soap|tooth|personal|hygiene/i, code: '51440000', label: 'Personal care' },
  { match: /paper|tissue|towel|napkin/i, code: '51180000', label: 'Paper products' },
  { match: /medicine|pharma|tablet|capsule|prescription|ibs|paracetamol/i, code: '51100000', label: 'Pharmaceuticals' },
  { match: /t-shirt|shirt|jeans|apparel|clothing|shoes|sock/i, code: '52000000', label: 'Apparel' },
  { match: /cable|charger|adapter|router|mouse|keyboard|monitor|phone|laptop/i, code: '43210000', label: 'Electronics' },
  { match: /tool|drill|wrench|screw|bolt|hardware/i, code: '31000000', label: 'Hardware & tools' },
  { match: /paint|varnish|adhesive|glue/i, code: '31250000', label: 'Coatings & adhesives' },
  { match: /labour|labor|service|repair|install|consult|hour/i, code: '80000000', label: 'Professional services' },
  { match: /shipping|delivery|freight|postage|courier/i, code: '78000000', label: 'Shipping & transport' },
  { match: /gift|card|voucher/i, code: '54000000', label: 'Gift cards & vouchers' },
];

const DEFAULT_COMMODITY = '99990000';

export function suggestCommodityCode(name: unknown, sku?: unknown): { code: string; label: string; guessed: boolean } {
  const hay = `${String(name || '')} ${String(sku || '')}`;
  for (const hint of COMMODITY_HINTS) {
    if (hint.match.test(hay)) return { code: hint.code, label: hint.label, guessed: true };
  }
  return { code: DEFAULT_COMMODITY, label: 'Unclassified', guessed: true };
}

const UOM_PATTERN = /^[A-Z0-9]{1,8}$/;

/** Unit-of-measure codes the networks accept (ANSI X9.4 subset). */
export function normalizeUnitOfMeasure(value: unknown, quantity = 1): string {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (UOM_PATTERN.test(raw) && raw !== 'EA') return raw;
  if (raw === 'EA') return 'EA';
  const q = Number(quantity);
  if (Number.isFinite(q) && q > 0 && q !== Math.trunc(q)) return 'PM'; // partial measure
  return 'EA';
}

function isoDate(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return undefined;
  return d.toISOString().slice(0, 10);
}

function cleanZip(value: unknown): string | undefined {
  const raw = String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return undefined;
  return /^[A-Z0-9-]{3,10}$/.test(raw) ? raw.slice(0, 10) : undefined;
}

/**
 * Assemble and assess the payload for a charge.
 *
 * The rule the acquirers apply: partial data is worse than none, because a
 * Level-2 submission missing `taxId` still bills at the Level-1 commercial rate
 * and burns the submission slot. So `qualifiable` is only true when every
 * required field for the chosen level is present and the line maths reconciles.
 */
export function buildLevelPayload(input: LevelBuildInput): LevelAssessment {
  const requested = Math.min(3, Math.max(1, Math.round(Number(input?.level) || 2))) as DataLevel;
  const brand = normalizeBrand(input?.cardBrand);
  const items = Array.isArray(input?.items) ? input.items : [];

  const payload: LevelPayload = { level: requested };
  const errors: string[] = [];
  const missing: string[] = [];

  const taxId = String(input?.taxId ?? '').trim();
  if (taxId) {
    payload.taxId = taxId.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 20);
    payload.taxIdType = String(input?.taxIdType || taxIdTypeFor(input?.merchantCountry || input?.shipToCountry)).toUpperCase().slice(0, 6);
  }

  const customerCode = String(input?.customerCode ?? '').trim();
  if (customerCode) payload.customerCode = customerCode.slice(0, 17);

  const invoice = String(input?.invoiceNumber || input?.orderNumber || input?.orderId || '').trim();
  if (invoice) payload.invoiceNumber = invoice.slice(0, 20);

  const po = String(input?.purchaseOrderNumber ?? '').trim();
  if (po) payload.purchaseOrderNumber = po.slice(0, 17);

  const tax = Number(input?.taxAmount);
  if (Number.isFinite(tax) && tax >= 0) payload.taxAmount = round2(tax);

  const freight = Number(input?.freightAmount);
  if (Number.isFinite(freight) && freight > 0) payload.freightAmount = round2(freight);
  const duty = Number(input?.dutyAmount);
  if (Number.isFinite(duty) && duty > 0) payload.dutyAmount = round2(duty);
  const discount = Number(input?.discountAmount);
  if (Number.isFinite(discount) && discount > 0) payload.discountAmount = round2(discount);

  const fromZip = cleanZip(input?.shipFromPostal);
  if (fromZip) payload.shipFromPostal = fromZip;
  const toZip = cleanZip(input?.shipToPostal);
  if (toZip) payload.shipToPostal = toZip;
  const country = String(input?.shipToCountry || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (country.length === 2) payload.shipToCountry = country;
  const served = isoDate(input?.dateServiceEnded);
  if (served) payload.dateServiceEnded = served;

  // ── lines (Level 3) ──────────────────────────────────────────────────────
  const lines: LevelLine[] = [];
  let index = 0;
  for (const raw of items) {
    const quantity = Number(raw?.quantity) || 0;
    const unitPrice = round2(Number(raw?.unitPrice) || 0);
    const stated = raw?.lineTotal != null ? round2(Number(raw.lineTotal) || 0) : round2(quantity * unitPrice);
    const lineDiscount = round2(Number(raw?.discountAmount) || 0);
    const lineTax = round2(Number(raw?.taxAmount) || 0);
    const net = round2(stated - lineDiscount);
    if (quantity <= 0 && net <= 0) continue;
    index++;
    if (!Number.isFinite(net) || net < 0) {
      errors.push(`LINE_${index}_NEGATIVE_NET`);
      continue;
    }
    const suggestion = suggestCommodityCode(raw?.name, raw?.sku);
    lines.push({
      lineNumber: index,
      description: String(raw?.name || `Line ${index}`).slice(0, 40),
      commodityCode: String(raw?.commodityCode || suggestion.code).replace(/[^0-9]/g, '').slice(0, 8) || DEFAULT_COMMODITY,
      quantity: Number(quantity.toFixed(3)),
      unitOfMeasure: normalizeUnitOfMeasure(raw?.unitOfMeasure, quantity),
      unitPrice,
      discountAmount: lineDiscount,
      taxAmount: lineTax,
      netAmount: net,
      ...(raw?.productCode ? { productCode: String(raw.productCode).slice(0, 20) } : {}),
    });
  }
  if (lines.length) payload.lines = lines;

  const summary = String(input?.summaryCommodityCode ?? '').replace(/[^0-9]/g, '').slice(0, 8);
  if (summary) payload.summaryCommodityCode = summary;
  else if (lines.length) payload.summaryCommodityCode = lines[0].commodityCode;

  // ── reconciliation ───────────────────────────────────────────────────────
  const declaredTax = payload.taxAmount ?? 0;
  const lineTax = round2(lines.reduce((s, l) => s + l.taxAmount, 0));
  if (lines.length && lineTax > 0 && declaredTax > 0 && Math.abs(lineTax - declaredTax) > 0.05) {
    errors.push('TAX_TOTAL_MISMATCH');
  }
  const lineNet = round2(lines.reduce((s, l) => s + l.netAmount, 0));
  const freightPart = payload.freightAmount ?? 0;
  const declaredGross = round2(lineNet + freightPart + (payload.dutyAmount ?? 0));
  if (lines.length && declaredGross <= 0) errors.push('NO_LINE_VALUE');

  for (const field of LEVEL_REQUIREMENTS[requested].required) {
    const present = field === 'lines' ? lines.length > 0 : payload[field as keyof LevelPayload] != null;
    if (!present) missing.push(field);
  }

  // A Level-3 attempt that lacks lines is still a valid Level-2 submission, and
  // saying so is what makes the POS prompt useful instead of blocking.
  let level = requested;
  let downgradeTo: DataLevel | undefined;
  if (requested === 3 && !lines.length && !missing.some((m) => m !== 'lines')) {
    level = 2;
    downgradeTo = 2;
  }
  const requiredForLevel = LEVEL_REQUIREMENTS[level].required.filter((f) => (f === 'lines' ? lines.length > 0 : true));
  const unresolved = requiredForLevel.filter((field) => !(field === 'lines' ? lines.length > 0 : payload[field as keyof LevelPayload] != null));
  // Amex only rewards full line-item data: a Level-2 submission on an Amex card
  // is correctly formed but earns no interchange discount.
  const qualifiable = unresolved.length === 0 && errors.length === 0 && (brand !== 'AMEX' || level === 3);

  return {
    level,
    payload: { ...payload, level },
    missing: unresolved,
    errors,
    qualifiable,
    downgradeTo,
    brand,
    lineCount: lines.length,
    savingsBps: qualifiable ? levelSavingsBps({ brand, from: 1, to: level, cardPresent: input?.cardPresent }) : 0,
    prompts: unresolved.map(promptForField),
  };
}

const PROMPT_LABELS: Record<string, { label: string; why: string }> = {
  taxId: { label: 'Business tax / VAT number', why: 'Identifies the card as a commercial purchase; without it the network bills the consumer rate.' },
  customerCode: { label: 'Customer account number', why: 'Lets the issuer match the charge to its corporate card programme.' },
  invoiceNumber: { label: 'Invoice number', why: 'Ties the authorisation to a document the buyer can attest to.' },
  taxAmount: { label: 'Sales tax portion', why: 'Must be separated from the total — the discount band keys off it.' },
  lines: { label: 'Itemised lines', why: 'Level 3 needs one row per item with quantity and unit price.' },
};

export function promptForField(field: string): { field: string; label: string; why: string } {
  const known = PROMPT_LABELS[field];
  return { field, label: known?.label || field, why: known?.why || 'Required for this data level.' };
}

/**
 * Modelled interchange reduction for sending richer data. Amex and Discover do
 * not discount on data levels, so the honest answer there is zero — which is
 * itself worth telling a merchant before they build the workflow.
 */
export function levelSavingsBps(input: { brand?: string | null; from?: number; to?: number; cardPresent?: boolean | null; ticket?: number | null }): number {
  const brand = normalizeBrand(input?.brand);
  if (brand === 'AMEX' || brand === 'DINERS') return 0;
  const from = Math.min(3, Math.max(1, Math.round(Number(input?.from) || 1)));
  const to = Math.min(3, Math.max(1, Math.round(Number(input?.to) || 2)));
  if (to <= from) return 0;
  const perLevel = brand === 'DISCOVER' ? 12 : 20;
  let bps = (to - from) * perLevel;
  if (to === 3) bps += 10;
  // Card-present commercial cards are already close to the discounted band.
  if (input?.cardPresent) bps = Math.round(bps * 0.7);
  const ticket = Number(input?.ticket);
  if (Number.isFinite(ticket) && ticket > 0 && ticket < 25) bps = Math.round(bps * 0.5);
  return Math.max(0, bps);
}

/** Savings in money, for the "this screen pays for itself" line. */
export function levelSavingsAmount(amount: number, savingsBps: number): number {
  return round2((Math.max(0, Number(amount) || 0) * (Math.max(0, Number(savingsBps) || 0))) / 10_000);
}

/**
 * Decide the highest level the current data actually supports, so the POS can
 * ask for one specific thing instead of a wall of optional fields.
 */
export function bestEffortLevel(input: LevelBuildInput): { level: DataLevel; need: string[] } {
  for (const candidate of [3, 2, 1] as DataLevel[]) {
    const assessment = buildLevelPayload({ ...input, level: candidate });
    if (assessment.qualifiable) return { level: candidate, need: [] };
    if (candidate === 1) return { level: 1, need: assessment.missing };
  }
  return { level: 1, need: [] };
}

/** True when a card should even be offered the B2B prompt. */
export function levelDataWorthCollecting(input: { brand?: string | null; cardType?: string | null; amount?: number | null; minimum?: number }): boolean {
  const brand = normalizeBrand(input?.brand);
  if (brand === 'AMEX' || brand === 'DINERS') return false;
  const type = String(input?.cardType || '').toUpperCase();
  if (type.includes('DEBIT') || type.includes('PREPAID')) return false;
  const minimum = Number(input?.minimum) || 100;
  return (Number(input?.amount) || 0) >= minimum;
}
