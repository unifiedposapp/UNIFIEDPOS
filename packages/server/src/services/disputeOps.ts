// ─── DISPUTE REPRESENTMENT OPERATIONS ───────────────────────────────────────
// The bare `Dispute` record in payments.ts only says a chargeback happened. Every
// processor on the benchmark list (Stax StoreGuard, Merchant One, Leaders,
// Payment Depot, Clover, Square, Helcim) sells the other half of the job: an
// evidence packet assembled per reason code, submitted inside the network
// window, and — when the first response is refused — a representment that cites
// the specific condition being rebutted. Missed deadlines and empty packets are
// the two ways a merchant loses money they were going to win.
//
// Pure module: a case plus its evidence goes in, deadlines/coverage/verdicts come
// out. Route handlers persist, this decides.
import { round2 } from './moneyMath.js';
import { normalizeBrand, type CardBrand } from './processingPricing.js';

export type DisputeNetwork = 'VISA' | 'MASTERCARD' | 'AMEX' | 'DISCOVER' | 'JCB' | 'DINERS' | 'UNIONPAY' | 'OTHER';
export const DISPUTE_NETWORKS: DisputeNetwork[] = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY', 'OTHER'];

export type ReasonCategory =
  | 'FRAUD'
  | 'AUTHORIZATION'
  | 'PROCESSING_ERROR'
  | 'CONSUMER'
  | 'COMPLIANCE'
  | 'UNKNOWN';

export type EvidenceKind =
  | 'RECEIPT'
  | 'DELIVERY_PROOF'
  | 'SIGNATURE'
  | 'INVOICE'
  | 'TERM_SHEET'
  | 'IP_DEVICE'
  | 'CUSTOMER_HISTORY'
  | 'AVS_CVV'
  | 'REFUND_PROOF'
  | 'CORRECTION'
  | 'COMMUNICATION'
  | 'PHOTO'
  | 'POLICY_DISCLOSURE'
  | 'REPRESENTMENT_LETTER';

export const EVIDENCE_KINDS: EvidenceKind[] = [
  'RECEIPT', 'DELIVERY_PROOF', 'SIGNATURE', 'INVOICE', 'TERM_SHEET', 'IP_DEVICE', 'CUSTOMER_HISTORY',
  'AVS_CVV', 'REFUND_PROOF', 'CORRECTION', 'COMMUNICATION', 'PHOTO', 'POLICY_DISCLOSURE', 'REPRESENTMENT_LETTER',
];

export const REASON_CATEGORIES: ReasonCategory[] = ['FRAUD', 'AUTHORIZATION', 'PROCESSING_ERROR', 'CONSUMER', 'COMPLIANCE', 'UNKNOWN'];

/** Network response windows, in calendar days, from the date the case was posted. */
export const RESPONSE_DAYS: Record<DisputeNetwork, number> = {
  VISA: 30,
  MASTERCARD: 30,
  AMEX: 20,
  DISCOVER: 30,
  JCB: 25,
  DINERS: 20,
  UNIONPAY: 30,
  OTHER: 30,
};

/** Second presentment / representment windows after a pre-arbitration or provider denial. */
export const REPRESENTMENT_DAYS: Record<DisputeNetwork, number> = {
  VISA: 30,
  MASTERCARD: 45,
  AMEX: 20,
  DISCOVER: 30,
  JCB: 25,
  DINERS: 20,
  UNIONPAY: 30,
  OTHER: 30,
};

interface ReasonSpec {
  label: string;
  category: ReasonCategory;
  /** Evidence that must be present for the response to be considered complete. */
  required: EvidenceKind[];
  /** Evidence that measurably improves the win rate for this condition. */
  recommended: EvidenceKind[];
  /** Surcharging/3DS-style liability shift makes this one winnable outright. */
  shiftable?: boolean;
}

const REASONS: Record<string, Record<string, ReasonSpec>> = {
  VISA: {
    '10.1': { label: 'EMV liability shift — counterfeit', category: 'FRAUD', required: ['RECEIPT'], recommended: ['SIGNATURE', 'IP_DEVICE'], shiftable: true },
    '10.2': { label: 'EMV liability shift — lost or stolen', category: 'FRAUD', required: ['RECEIPT'], recommended: ['SIGNATURE', 'DELIVERY_PROOF', 'IP_DEVICE'], shiftable: true },
    '10.3': { label: 'No cardholder authorisation', category: 'FRAUD', required: ['SIGNATURE'], recommended: ['AVS_CVV', 'IP_DEVICE', 'CUSTOMER_HISTORY'], shiftable: true },
    '10.4': { label: 'Cardholder does not recognise', category: 'FRAUD', required: ['RECEIPT'], recommended: ['POLICY_DISCLOSURE', 'COMMUNICATION', 'CUSTOMER_HISTORY'], shiftable: true },
    '11.1': { label: 'Vault fraud on a card not present', category: 'FRAUD', required: ['AVS_CVV'], recommended: ['IP_DEVICE', 'CUSTOMER_HISTORY', 'DELIVERY_PROOF'], shiftable: true },
    '12.5': { label: 'Late presentment', category: 'PROCESSING_ERROR', required: ['RECEIPT', 'CORRECTION'], recommended: ['COMMUNICATION'] },
    '12.6': { label: 'Duplicate processing', category: 'PROCESSING_ERROR', required: ['RECEIPT'], recommended: ['INVOICE', 'CORRECTION'] },
    '12.7': { label: 'Invalid data', category: 'PROCESSING_ERROR', required: ['CORRECTION'], recommended: ['RECEIPT'] },
    '13.1': { label: 'Services not provided', category: 'CONSUMER', required: ['DELIVERY_PROOF'], recommended: ['COMMUNICATION', 'RECEIPT', 'PHOTO'] },
    '13.2': { label: 'Merchandise not as described', category: 'CONSUMER', required: ['RECEIPT', 'POLICY_DISCLOSURE'], recommended: ['PHOTO', 'COMMUNICATION', 'TERM_SHEET'] },
    '13.3': { label: 'Not cancelled', category: 'CONSUMER', required: ['TERM_SHEET', 'POLICY_DISCLOSURE'], recommended: ['COMMUNICATION', 'REFUND_PROOF', 'CUSTOMER_HISTORY'] },
    '12.4': { label: 'Failed to process credit', category: 'PROCESSING_ERROR', required: ['REFUND_PROOF'], recommended: ['CORRECTION'] },
  },
  MASTERCARD: {
    '4837': { label: 'No cardholder authorisation', category: 'FRAUD', required: ['SIGNATURE'], recommended: ['AVS_CVV', 'IP_DEVICE', 'CUSTOMER_HISTORY'], shiftable: true },
    '4863': { label: 'Cardholder does not participate', category: 'CONSUMER', required: ['TERM_SHEET'], recommended: ['POLICY_DISCLOSURE', 'COMMUNICATION', 'REFUND_PROOF'] },
    '4853': { label: 'Account selection status', category: 'PROCESSING_ERROR', required: ['CORRECTION'], recommended: ['RECEIPT'] },
    '4834': { label: 'Duplicate processing', category: 'PROCESSING_ERROR', required: ['RECEIPT'], recommended: ['CORRECTION', 'INVOICE'] },
    '4849': { label: 'Qualified ATM purchase', category: 'FRAUD', required: ['RECEIPT'], recommended: ['IP_DEVICE'] },
    '4850': { label: 'Requested recall not processed', category: 'PROCESSING_ERROR', required: ['REFUND_PROOF'], recommended: ['COMMUNICATION'] },
    '4860': { label: 'Unauthorised POI purchase', category: 'FRAUD', required: ['RECEIPT'], recommended: ['IP_DEVICE', 'AVS_CVV'], shiftable: true },
    '4870': { label: 'No cardholder authorisation — ATM/no-PIN', category: 'FRAUD', required: ['RECEIPT'], recommended: ['IP_DEVICE'], shiftable: true },
    '37': { label: 'Surcharge amount not permitted', category: 'COMPLIANCE', required: ['POLICY_DISCLOSURE', 'CORRECTION'], recommended: ['RECEIPT'] },
    '67': { label: 'Fraud related — card not present', category: 'FRAUD', required: ['AVS_CVV'], recommended: ['IP_DEVICE', 'CUSTOMER_HISTORY'], shiftable: true },
  },
  AMEX: {
    'F24': { label: 'No cardholder authorisation', category: 'FRAUD', required: ['SIGNATURE'], recommended: ['AVS_CVV', 'IP_DEVICE', 'CUSTOMER_HISTORY'], shiftable: true },
    'FR1': { label: 'Fraud — card not present', category: 'FRAUD', required: ['AVS_CVV'], recommended: ['IP_DEVICE', 'DELIVERY_PROOF'], shiftable: true },
    'M10': { label: 'Card membership — no response', category: 'FRAUD', required: ['RECEIPT'], recommended: ['CUSTOMER_HISTORY'] },
    'A8': { label: 'Service not provided', category: 'CONSUMER', required: ['DELIVERY_PROOF'], recommended: ['COMMUNICATION', 'RECEIPT'] },
    'M15': { label: 'Authorization processing error', category: 'AUTHORIZATION', required: ['CORRECTION'], recommended: ['RECEIPT'] },
    'A11': { label: 'Late presentment', category: 'PROCESSING_ERROR', required: ['RECEIPT', 'CORRECTION'], recommended: [] },
  },
  DISCOVER: {
    'UA01': { label: 'Unauthorised purchase — fraud', category: 'FRAUD', required: ['SIGNATURE'], recommended: ['AVS_CVV', 'IP_DEVICE'], shiftable: true },
    'AA01': { label: 'Unauthorised — account takeover', category: 'FRAUD', required: ['AVS_CVV'], recommended: ['IP_DEVICE', 'CUSTOMER_HISTORY'] },
    'XA13': { label: 'Merchandise/services not as described', category: 'CONSUMER', required: ['RECEIPT', 'POLICY_DISCLOSURE'], recommended: ['PHOTO', 'COMMUNICATION'] },
    'XA12': { label: 'Cancelled recurring transaction', category: 'CONSUMER', required: ['TERM_SHEET', 'POLICY_DISCLOSURE'], recommended: ['COMMUNICATION', 'REFUND_PROOF'] },
    'LA12': { label: 'Credit not processed', category: 'PROCESSING_ERROR', required: ['REFUND_PROOF'], recommended: ['CORRECTION'] },
  },
};

/** Loose aliases so an acquirer export string still resolves to a condition. */
const REASON_ALIASES: Record<string, string> = {
  '10.4.1': '10.4', '10.4.2': '10.4', 'VCR:10.4': '10.4', '4837.1': '4837', '4863.1': '4863',
  'F24-Fraud-Full': 'F24', '4515': '4863', '4554': '4853', '4557': '4834', '4808': '4837', '4803': '4837',
};

// Raw exports arrive in whatever case the acquirer's portal felt like, and the
// lookup below runs on an upper-cased string — so the table is upper-cased once
// at module load. Declaring mixed-case keys without this makes them dead.
const ALIAS_LOOKUP: Record<string, string> = Object.fromEntries(
  Object.entries(REASON_ALIASES).map(([key, value]) => [key.toUpperCase().replace(/\s+/g, ''), value]),
);

/** Stages that need no further work; triage must not offer an action for them. */
export const CLOSED_STAGES = ['WON', 'LOST', 'ACCEPTED', 'EXPIRED', 'RESOLVED'];

export function normalizeNetwork(value: unknown): DisputeNetwork {
  const brand = normalizeBrand(value);
  return (DISPUTE_NETWORKS as string[]).includes(brand) ? (brand as DisputeNetwork) : 'OTHER';
}

export interface ReasonResolution {
  network: DisputeNetwork;
  code: string | null;
  label: string;
  category: ReasonCategory;
  required: EvidenceKind[];
  recommended: EvidenceKind[];
  shiftable: boolean;
  /** True when the code is unknown to us — the packet falls back to generic rules. */
  recognized: boolean;
}

/** Resolve a reason code (any casing/formatting from an acquirer export). */
export function resolveReason(input: { network?: unknown; reasonCode?: unknown; reasonLabel?: unknown }): ReasonResolution {
  const network = normalizeNetwork(input?.network);
  const raw = String(input?.reasonCode ?? '').trim().toUpperCase().replace(/\s+/g, '');
  const alias = ALIAS_LOOKUP[raw];
  const code = alias || (raw || null);
  const spec = code ? REASONS[network]?.[code] : undefined;
  if (spec) {
    return {
      network, code, label: spec.label, category: spec.category, required: spec.required,
      recommended: spec.recommended, shiftable: Boolean(spec.shiftable), recognized: true,
    };
  }
  // Unknown code: guess the category from the text so triage still groups it.
  const text = `${code ?? ''} ${String(input?.reasonLabel ?? '')}`.toLowerCase();
  const category: ReasonCategory = /fraud|unauthor|stolen|counterfeit/.test(text) ? 'FRAUD'
    : /not received|not provided|cancel|described|return/.test(text) ? 'CONSUMER'
    : /duplicate|late|invalid|data|processing|credit/.test(text) ? 'PROCESSING_ERROR'
    : /authoriz/.test(text) ? 'AUTHORIZATION'
    : /surcharge|compliance|qualification/.test(text) ? 'COMPLIANCE'
    : 'UNKNOWN';
  return {
    network, code, label: String(input?.reasonLabel || code || 'Unrecognised condition'), category,
    required: category === 'FRAUD' ? ['RECEIPT'] : ['RECEIPT', 'DELIVERY_PROOF'],
    recommended: ['COMMUNICATION', 'CUSTOMER_HISTORY'],
    shiftable: category === 'FRAUD',
    recognized: false,
  };
}

export interface EvidenceLike {
  kind?: string | null;
  included?: boolean | null;
  title?: string | null;
  detail?: string | null;
  fileRef?: string | null;
  payload?: unknown;
  submittedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface PacketScore {
  coveragePercent: number;
  present: EvidenceKind[];
  missing: EvidenceKind[];
  optional: EvidenceKind[];
  attached: number;
  /** STRONG answers the condition head-on; WEAK should not be sent as-is. */
  grade: 'STRONG' | 'FAIR' | 'WEAK' | 'EMPTY';
  /** Weighted 0-1 estimate used with `expectedValue` — not a promise to a merchant. */
  winProbability: number;
  notes: string[];
}

const KIND_WEIGHTS: Partial<Record<EvidenceKind, number>> = {
  SIGNATURE: 0.18, DELIVERY_PROOF: 0.16, AVS_CVV: 0.12, IP_DEVICE: 0.08, RECEIPT: 0.12,
  TERM_SHEET: 0.10, POLICY_DISCLOSURE: 0.08, COMMUNICATION: 0.06, CUSTOMER_HISTORY: 0.05,
  REFUND_PROOF: 0.05, CORRECTION: 0.06, INVOICE: 0.04, PHOTO: 0.04, REPRESENTMENT_LETTER: 0.06,
};

/**
 * Grade an evidence packet against the reason code.
 *
 * Coverage counts required artifacts; the win-probability estimate is a weighted
 * score capped below 1 so a merchant never sees "certain win". A file reference
 * that is missing is treated as a claim, not an attachment.
 */
export function scoreEvidencePacket(input: {
  network?: unknown;
  reasonCode?: unknown;
  reasonLabel?: unknown;
  evidence?: EvidenceLike[] | null;
  liabilityShifted?: boolean | null;
  threeDSResult?: string | null;
  signedDelivery?: boolean | null;
}): PacketScore & { reason: ReasonResolution } {
  const reason = resolveReason(input);
  const rows = (input?.evidence || []).filter((e) => e && e.included !== false);
  const presentKinds = new Set<EvidenceKind>(rows.map((e) => String(e.kind || '').toUpperCase() as EvidenceKind).filter((k) => EVIDENCE_KINDS.includes(k)));
  const attached = rows.filter((e) => Boolean(e.fileRef || String(e.detail || '').trim() || e.payload)).length;

  const required = [...new Set(reason.required)];
  const missing = required.filter((k) => !presentKinds.has(k));
  const optional = reason.recommended.filter((k) => !presentKinds.has(k));

  const coveragePercent = required.length ? round2(((required.length - missing.length) / required.length) * 100) : (rows.length ? 100 : 0);

  const notes: string[] = [];
  if (!reason.recognized) notes.push(`Reason code "${reason.code ?? '?'}" is not in the ${reason.network} catalogue; generic evidence rules were applied.`);

  let weight = 0;
  for (const kind of presentKinds) weight += KIND_WEIGHTS[kind] ?? 0.03;
  // Artifact weights alone would grade a packet that carries every item the network
  // lists as mandatory as "weak" — a merchant following our own checklist would be
  // told to accept the chargeback. Required completeness is the floor; the optional
  // artifacts then build on top of it.
  const floor = required.length ? 0.35 * ((required.length - missing.length) / required.length) : 0.2;
  let winProbability = Math.min(0.9, weight + floor);
  if (missing.length) {
    winProbability *= 0.6;
    notes.push(`${missing.length} required evidence item(s) missing: ${missing.join(', ')}.`);
  }
  if (attached === 0 && rows.length > 0) {
    winProbability *= 0.7;
    notes.push('Evidence rows carry no file or detail — the network receives nothing to read.');
  }
  const shift = Boolean(input.liabilityShifted) || String(input.threeDSResult || '').toUpperCase() === 'SUCCESS';
  if (shift && reason.shiftable) {
    winProbability = Math.max(winProbability, 0.85);
    notes.push('Liability shifted to the issuer (3-D Secure / token); the response should lead with that.');
  }
  if (input.signedDelivery && reason.category === 'CONSUMER') winProbability = Math.min(0.9, winProbability + 0.15);

  const grade: PacketScore['grade'] = !rows.length ? 'EMPTY' : coveragePercent >= 100 && winProbability >= 0.55 ? 'STRONG' : coveragePercent >= 50 ? 'FAIR' : 'WEAK';

  return { reason, coveragePercent, present: [...presentKinds], missing, optional, attached, grade, winProbability: round2(winProbability), notes };
}

function asDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

export interface DeadlineView {
  network: DisputeNetwork;
  openedAt: Date | null;
  respondBy: Date | null;
  /** `null` when nothing is recorded — a missing deadline is not a negative one. */
  daysRemaining: number | null;
  overdue: boolean;
  /** Inside the "act today" band (DISPUTE_URGENT_DAYS, default 5). */
  urgent: boolean;
  windowDays: number;
  stage: string;
  /** When the stage will expire if nothing is submitted. */
  nextDeadline: Date | null;
  advice: string;
}

export function responseWindowDays(overrides: Record<string, number> = {}): Record<DisputeNetwork, number> {
  const merged = { ...RESPONSE_DAYS } as Record<DisputeNetwork, number>;
  for (const [key, value] of Object.entries(overrides || {})) {
    const net = normalizeNetwork(key);
    const days = Number(value);
    if (Number.isFinite(days) && days > 0) merged[net] = Math.round(days);
  }
  return merged;
}

/**
 * Compute the clock for a case. `respondBy` from the acquirer always wins; we
 * only derive one when the export left it blank, which happens constantly in
 * spreadsheet feeds.
 */
export function deadlinesFor(input: {
  network?: unknown;
  stage?: string | null;
  openedAt?: Date | string | null;
  respondBy?: Date | string | null;
  submittedAt?: Date | string | null;
  now?: Date;
  overrides?: Record<string, number>;
  urgentDays?: number;
}): DeadlineView {
  const now = input.now || new Date();
  const network = normalizeNetwork(input.network);
  const stage = String(input.stage || 'OPEN').toUpperCase();
  const windows = responseWindowDays(input.overrides);
  const representment = REPRESENTMENT_DAYS[network] ?? 30;
  const opened = asDate(input.openedAt);
  const explicit = asDate(input.respondBy);
  const derived = opened ? new Date(opened.getTime() + (stage === 'RESUBMITTED' || stage === 'SUBMITTED' ? representment : windows[network]) * 86400000) : null;
  const respondBy = explicit || derived;
  const daysRemaining = respondBy ? Math.floor((respondBy.getTime() - now.getTime()) / 86400000) : Infinity;
  const urgentBand = Number(input.urgentDays) > 0 ? Number(input.urgentDays) : 5;
  const overdue = respondBy ? respondBy.getTime() < now.getTime() : false;
  const closed = CLOSED_STAGES.includes(stage);

  let advice: string;
  if (closed) advice = 'Case is closed; no action required.';
  else if (!respondBy) advice = 'No deadline recorded. Pull the respond-by date from the acquirer dispute export.';
  else if (overdue) advice = 'Window has passed — file a second presentment or pre-arbitration response if the network still allows it.';
  else if (daysRemaining <= urgentBand) advice = `Submit within ${daysRemaining} day(s); evidence must be attached, not described.`;
  else advice = 'Gather remaining evidence and submit early — acquirer portals reject uploads near the cutoff.';

  return {
    network, openedAt: opened, respondBy, daysRemaining: Number.isFinite(daysRemaining) ? daysRemaining : null,
    overdue, urgent: !closed && !overdue && Number.isFinite(daysRemaining) && daysRemaining <= urgentBand, windowDays: windows[network], stage,
    nextDeadline: closed ? null : respondBy, advice,
  };
}

export interface TriageCase {
  id: string;
  amount: number;
  currency?: string | null;
  fee?: number | null;
  stage?: string | null;
  network?: unknown;
  reasonCode?: unknown;
  reasonLabel?: unknown;
  openedAt?: Date | string | null;
  respondBy?: Date | string | null;
  submittedAt?: Date | string | null;
  evidence?: EvidenceLike[] | null;
  liabilityShifted?: boolean | null;
  threeDSResult?: string | null;
  autoResolved?: boolean | null;
}

export interface TriageRow {
  id: string;
  action: DisputeAction;
  deadline: DeadlineView;
  packet: PacketScore;
  expectedValue: number;
  amount: number;
  reason: ReasonResolution;
  priority: number;
}

export type DisputeAction = 'REPRESENT' | 'ACCEPT' | 'FIX_AND_REPRESENT' | 'ESCALATE' | 'WAIT';

export interface TriagePolicy {
  /** Below this, fighting costs more staff time than the recovery is worth. */
  autoAcceptBelow?: number;
  /** Representment submission cost (staff time + network fee). */
  representCost?: number;
  /** Win-probability floor above which representing is worth it. */
  minWinProbability?: number;
  /** Above this value, never accept without a human review. */
  escalateAbove?: number;
  responseOverrides?: Record<string, number>;
  urgentDays?: number;
  now?: Date;
}

export const DEFAULT_TRIAGE_POLICY: Required<Omit<TriagePolicy, 'responseOverrides' | 'now'>> = {
  autoAcceptBelow: 25,
  representCost: 15,
  minWinProbability: 0.45,
  escalateAbove: 1000,
  urgentDays: 5,
};

/**
 * Expected monetary value of responding, then the action that follows from it.
 *
 * EV = amount × P(win) − representment cost. A shifted-liability case that has
 * nothing to add is `ESCALATE` rather than `ACCEPT`, because the correct answer
 * is a one-line liability-shift rebuttal, not a forfeiture.
 */
export function decideAction(input: {
  case: TriageCase;
  policy?: TriagePolicy;
}): { action: DisputeAction; rationale: string; expectedValue: number; packet: PacketScore; reason: ReasonResolution; deadline: DeadlineView } {
  const policy = { ...DEFAULT_TRIAGE_POLICY, ...(input.policy || {}) };
  const disputeCase = input.case;
  const amount = round2(Math.abs(Number(disputeCase.amount) || 0));
  const deadline = deadlinesFor({ ...disputeCase, now: policy.now, overrides: policy.responseOverrides, urgentDays: policy.urgentDays });
  const packet = scoreEvidencePacket({ ...disputeCase });
  const { reason } = packet;
  // The chargeback fee is already sunk by the time the case is triaged, so it does
  // not belong in the cost of answering; only the representment effort does.
  const cost = round2(Number(policy.representCost) || 0);

  if (deadline.overdue) {
    return { action: 'ESCALATE', rationale: 'Response window already passed — request an extension or file a second presentment; do not mark it lost without asking.', expectedValue: 0, packet, reason, deadline };
  }
  if (CLOSED_STAGES.includes(deadline.stage)) {
    return { action: 'WAIT', rationale: 'Closed case.', expectedValue: 0, packet, reason, deadline };
  }
  const ev = round2(amount * packet.winProbability - cost);

  if (reason.shiftable && (disputeCase.liabilityShifted || String(disputeCase.threeDSResult || '').toUpperCase() === 'SUCCESS')) {
    return { action: 'REPRESENT', rationale: `Liability shifted for a ${reason.label} condition: submit the shift evidence, this is normally recovered in full.`, expectedValue: round2(amount * 0.85 - cost), packet, reason, deadline };
  }
  if (packet.grade === 'EMPTY' || packet.grade === 'WEAK') {
    if (amount >= policy.escalateAbove) {
      return { action: 'ESCALATE', rationale: `High-value ${reason.category} case with a ${packet.grade} packet — collect ${packet.missing.join(', ') || 'primary evidence'} before deciding.`, expectedValue: ev, packet, reason, deadline };
    }
    if (amount < policy.autoAcceptBelow) {
      return { action: 'ACCEPT', rationale: `Below the ${policy.autoAcceptBelow} fight-it floor and no usable evidence on file.`, expectedValue: 0, packet, reason, deadline };
    }
    return { action: 'FIX_AND_REPRESENT', rationale: `Packet is ${packet.grade}; add ${packet.missing.join(', ') || 'the transaction receipt and delivery proof'} then respond.`, expectedValue: ev, packet, reason, deadline };
  }
  if (packet.winProbability < policy.minWinProbability) {
    if (amount >= policy.escalateAbove) {
      return { action: 'ESCALATE', rationale: `High-value ${reason.category} case with a ${packet.grade} packet — collect ${packet.missing.join(', ') || 'primary evidence'} before deciding.`, expectedValue: ev, packet, reason, deadline };
    }
    // A low modelled win rate is only a reason to give up when the recovery does not
    // pay for the work: EV above zero means the response still earns.
    if (ev > 0) {
      return { action: 'FIX_AND_REPRESENT', rationale: `Modelled win rate ${(packet.winProbability * 100).toFixed(0)}% is under the ${policy.minWinProbability * 100}% threshold but the ${ev.toFixed(2)} EV still pays — strengthen ${packet.missing.join(', ') || 'the packet'} and respond.`, expectedValue: ev, packet, reason, deadline };
    }
    return { action: 'ACCEPT', rationale: `Modelled win rate ${(packet.winProbability * 100).toFixed(0)}% is under the ${policy.minWinProbability * 100}% threshold; EV ${ev.toFixed(2)}.`, expectedValue: ev, packet, reason, deadline };
  }
  return { action: 'REPRESENT', rationale: `${packet.grade} packet for ${reason.code ?? reason.label}; EV ${ev.toFixed(2)} on a ${amount.toFixed(2)} dispute.`, expectedValue: ev, packet, reason, deadline };
}

/** Sort by urgency: overdue first, then deadline, then value at stake. */
export function triageQueue(cases: TriageCase[], policy: TriagePolicy = {}): TriageRow[] {
  const merged = { ...DEFAULT_TRIAGE_POLICY, ...(policy || {}) };
  const rows = (cases || []).map((disputeCase) => {
    const decision = decideAction({ case: disputeCase, policy: merged });
    const priority = (decision.deadline.overdue ? 100000 : 0)
      + Math.max(0, 1000 - Math.min(999, decision.deadline.daysRemaining ?? 999))
      + round2(Math.abs(disputeCase.amount) / 1000);
    return {
      id: disputeCase.id, action: decision.action, deadline: decision.deadline, packet: decision.packet,
      expectedValue: decision.expectedValue, amount: round2(Math.abs(Number(disputeCase.amount) || 0)),
      reason: decision.reason, priority: round2(priority),
    } as TriageRow;
  });
  return rows.sort((a, b) => b.priority - a.priority);
}

/** Buckets for the ops screen header (no extra queries needed). */
export function summarizeQueue(rows: TriageRow[]) {
  const by = (fn: (row: TriageRow) => boolean) => rows.filter(fn);
  const money = (list: TriageRow[]) => round2(list.reduce((sum, row) => sum + row.amount, 0));
  const actionable = by((r) => r.action !== 'WAIT');
  return {
    total: rows.length,
    overdue: by((r) => r.deadline.overdue).length,
    urgent: by((r) => r.deadline.urgent).length,
    represent: by((r) => r.action === 'REPRESENT').length,
    fixFirst: by((r) => r.action === 'FIX_AND_REPRESENT').length,
    escalate: by((r) => r.action === 'ESCALATE').length,
    accept: by((r) => r.action === 'ACCEPT').length,
    atRisk: money(actionable),
    recoverable: round2(actionable.reduce((sum, row) => sum + Math.max(0, row.expectedValue), 0)),
    byCategory: rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.reason.category] = (acc[row.reason.category] || 0) + 1;
      return acc;
    }, {}),
  };
}

export interface PacketSection {
  heading: string;
  body: string;
  /** Which network form field this maps to, when the acquirer exposes one. */
  field?: string;
}

/**
 * The representment letter, section by section.
 *
 * Networks refuse responses that narrate instead of rebutting: the body states
 * the condition, the evidence that disproves it, and the transaction facts the
 * issuer should have seen. Attachments are referenced by title so an examiner
 * can match them to the upload list.
 */
export function buildRepresentmentPacket(input: {
  case: TriageCase & { orderId?: string | null; customerName?: string | null; merchantName?: string | null; statementDescriptor?: string | null };
  evidence?: EvidenceLike[] | null;
  transaction?: {
    amount?: number | null;
    currency?: string | null;
    capturedAt?: Date | string | null;
    entryMode?: string | null;
    authCode?: string | null;
    last4?: string | null;
    cardBrand?: unknown;
    deliveryStatus?: string | null;
    deliveredAt?: Date | string | null;
    ip?: string | null;
    device?: string | null;
    avsResult?: string | null;
    cvvResult?: string | null;
    threeDSResult?: string | null;
    statementDescriptor?: string | null;
    subscription?: { interval?: string | null; termsUrl?: string | null; cancelledAt?: Date | string | null } | null;
  } | null;
  refundIssued?: boolean | null;
}): { sections: PacketSection[]; attachments: { kind: string; title: string }[]; complete: boolean; blocking: string[] } {
  const rows = (input.evidence || []).filter((e) => e && e.included !== false);
  const score = scoreEvidencePacket({ ...input.case, evidence: rows });
  const reason = score.reason;
  const txn = input.transaction || {};
  const currency = String(txn.currency || input.case.currency || 'USD').toUpperCase();
  const amount = round2(Math.abs(Number(txn.amount ?? input.case.amount) || 0));
  const captured = asDate(txn.capturedAt);
  const blocking: string[] = [];

  const facts = [
    `Transaction amount: ${amount.toFixed(2)} ${currency}`,
    captured ? `Captured: ${captured.toISOString()}` : 'Captured: (see receipt)',
    txn.authCode ? `Issuer approval code: ${txn.authCode}` : null,
    txn.last4 ? `Card ending ${String(txn.last4).slice(-4)} (${normalizeBrand(txn.cardBrand)})` : null,
    txn.entryMode ? `Entry mode: ${txn.entryMode}` : null,
    input.case.orderId ? `Order reference: ${input.case.orderId}` : null,
    txn.statementDescriptor || input.case.statementDescriptor ? `Statement descriptor: ${txn.statementDescriptor || input.case.statementDescriptor}` : null,
  ].filter(Boolean).join('\n');

  const sections: PacketSection[] = [
    {
      heading: 'Disputed condition',
      field: 'condition',
      body: `${reason.network} ${reason.code ?? 'n/a'} — ${reason.label}. Category: ${reason.category}. We rebut the condition rather than restating the sale.`,
    },
    {
      heading: 'Transaction facts',
      field: 'transactionInfo',
      body: facts,
    },
  ];

  const claim = (() => {
    if (reason.category === 'FRAUD') {
      const proof = [
        txn.avsResult && /M|MATCH|Y/i.test(txn.avsResult) ? 'address verified' : null,
        txn.cvvResult && /M|MATCH|Y/i.test(txn.cvvResult) ? 'CVV verified' : null,
        txn.threeDSResult && /SUCCESS|Y/i.test(txn.threeDSResult) ? '3-D Secure authentication completed — liability shifted to the issuer' : null,
        txn.ip ? `ordering IP ${txn.ip}` : null,
        txn.device ? `device ${txn.device}` : null,
        score.present.includes('DELIVERY_PROOF') ? 'goods delivered to the cardholder address' : null,
        score.present.includes('SIGNATURE') ? 'cardholder signature on file' : null,
        score.present.includes('CUSTOMER_HISTORY') ? 'repeat cardholder with prior undisputed transactions' : null,
      ].filter(Boolean);
      if (!proof.length) blocking.push('No fraud-rebuttal evidence: at least AVS/CVV, 3DS, device or signature is required.');
      return `The cardholder authorised this transaction. ${proof.length ? `Verification on file: ${proof.join('; ')}.` : 'No verification artifacts were attached.'}`;
    }
    if (reason.category === 'CONSUMER') {
      const proof = [
        txn.deliveryStatus ? `delivery status ${txn.deliveryStatus}` : null,
        txn.deliveredAt ? `delivered ${asDate(txn.deliveredAt)?.toISOString().slice(0, 10)}` : null,
        score.present.includes('PHOTO') ? 'photographic proof of the goods as despatched' : null,
        score.present.includes('POLICY_DISCLOSURE') ? 'return/refund policy disclosed before purchase' : null,
        score.present.includes('COMMUNICATION') ? 'customer correspondence acknowledging receipt' : null,
        txn.subscription?.termsUrl ? `terms accepted at ${txn.subscription.termsUrl}` : null,
      ].filter(Boolean);
      if (!proof.length) blocking.push('No delivery or policy evidence attached for a consumer dispute.');
      return `The cardholder received what was purchased, as described. ${proof.length ? `Evidence: ${proof.join('; ')}.` : 'No supporting artifacts attached.'}`;
    }
    if (reason.category === 'PROCESSING_ERROR') {
      const proof = [
        score.present.includes('CORRECTION') ? 'corrected data submitted' : null,
        txn.authCode ? `valid approval code ${txn.authCode}` : null,
        captured ? `single presentment on ${captured.toISOString().slice(0, 10)}` : null,
        score.present.includes('REFUND_PROOF') ? 'credit already issued' : null,
      ].filter(Boolean);
      if (!proof.length) blocking.push('Processing-error responses must state the correction; none attached.');
      return `The condition is not supported by the settlement record. ${proof.length ? proof.join('; ') : 'No correction record attached.'}`;
    }
    if (reason.category === 'COMPLIANCE') {
      return `The ${reason.label.toLowerCase()} condition is addressed by the disclosure and correction attached${input.refundIssued ? ', and by the credit already issued' : ''}.`;
    }
    return 'The condition as posted does not match our records; see the attached transaction evidence.';
  })();

  sections.push({ heading: 'Rebuttal', field: 'rebuttal', body: claim });

  sections.push({
    heading: 'Supporting documents',
    field: 'documents',
    body: rows.length ? rows.map((e, i) => `${i + 1}. ${String(e.kind || 'DOC')} — ${e.title || 'untitled'}${e.detail ? ` (${String(e.detail).slice(0, 160)})` : ''}`).join('\n') : 'None attached.',
  });

  sections.push({
    heading: 'Statement',
    field: 'certification',
    body: `The merchant certifies the attached records are true copies of the transaction documentation and requests reversal of the ${amount.toFixed(2)} ${currency} chargeback (case ${input.case.id}).`,
  });

  return {
    sections,
    attachments: rows.map((e) => ({ kind: String(e.kind || 'DOC'), title: e.title || 'untitled' })),
    complete: blocking.length === 0 && score.coveragePercent >= 100,
    blocking,
  };
}

/** Money moved by a chargeback: the debit today plus the fee, net of a win. */
export function chargebackCost(input: { amount: number; fee?: number | null; recovered?: boolean | null; representFee?: number | null }) {
  const amount = round2(Math.abs(Number(input.amount) || 0));
  const fee = round2(Number(input.fee || 0));
  const represent = round2(Number(input.representFee || 0));
  if (input.recovered) return { debited: round2(amount + fee), net: represent, fee, amount };
  return { debited: round2(amount + fee), net: round2(amount + fee + represent), fee, amount };
}

/** Win-rate telemetry from closed cases — the number an ISO quotes a merchant. */
export function winRateFromHistory(cases: { stage?: string | null; amount?: number | null; reasonCode?: unknown; network?: unknown; respondedAt?: Date | string | null; representments?: number | null }[]) {
  const closed = (cases || []).filter((c) => ['WON', 'LOST', 'ACCEPTED'].includes(String(c.stage || '').toUpperCase()));
  const won = closed.filter((c) => String(c.stage).toUpperCase() === 'WON');
  const lost = closed.filter((c) => ['LOST', 'ACCEPTED'].includes(String(c.stage).toUpperCase()));
  const wonAmount = round2(won.reduce((sum, c) => sum + Math.abs(Number(c.amount) || 0), 0));
  const lostAmount = round2(lost.reduce((sum, c) => sum + Math.abs(Number(c.amount) || 0), 0));
  const represented = closed.filter((c) => Number(c.representments || 0) > 0);
  const byCategory: Record<string, { won: number; lost: number }> = {};
  for (const c of closed) {
    const category = resolveReason({ network: c.network, reasonCode: c.reasonCode }).category;
    const bucket = byCategory[category] || (byCategory[category] = { won: 0, lost: 0 });
    if (String(c.stage).toUpperCase() === 'WON') bucket.won += 1; else bucket.lost += 1;
  }
  const total = won.length + lost.length;
  return {
    cases: total,
    won: won.length,
    lost: lost.length,
    rate: total ? round2((won.length / total) * 100) : 0,
    wonAmount,
    lostAmount,
    recoveryRate: total ? round2((wonAmount / (wonAmount + lostAmount || 1)) * 100) : 0,
    representmentRate: total ? round2((represented.length / total) * 100) : 0,
    byCategory,
  };
}

/** A case is eligible for pre-arbitration when the issuer must ask before clawing. */
export function preArbitrationEligible(input: { network?: unknown; reasonCode?: unknown; category?: ReasonCategory | null; amount?: number | null }) {
  const resolved = resolveReason(input);
  // A case triaged earlier — or imported with a category but no code — keeps that
  // classification; resolveReason can only guess from the code itself.
  const category: ReasonCategory = resolved.recognized ? resolved.category : (input.category ?? resolved.category);
  const network = normalizeNetwork(input.network);
  const amount = round2(Math.abs(Number(input.amount) || 0));
  // Visa moved most consumer conditions to Compelling Evidence 3.0: no pre-arb.
  if (network === 'VISA' && category === 'CONSUMER') return { eligible: false, route: 'CE3_COMPPELLING_EVIDENCE', note: 'Respond with CE3.0 compelling evidence rather than seeking pre-arbitration.' };
  if (category === 'FRAUD') return { eligible: network === 'MASTERCARD' || network === 'DISCOVER', route: network === 'MASTERCARD' ? 'FIRST_PARTY_TRUST' : 'STANDARD_RESPONSE', note: network === 'MASTERCARD' ? 'Mastercard First-Party Trust may absorb eligible fraud cases without a chargeback.' : 'Fraud conditions are answered directly at representment.' };
  if (amount < 15) return { eligible: false, route: 'AUTO_ACCEPT', note: 'Value below the cost of a pre-arbitration filing.' };
  return { eligible: true, route: 'PRE_ARBITRATION', note: `Ask the issuer for pre-arbitration on ${category.toLowerCase()} grounds before the second presentment.` };
}

/** Brand display helper shared with the receipt + dispute screens. */
export function brandLabel(brand: unknown): CardBrand {
  return normalizeBrand(brand);
}
