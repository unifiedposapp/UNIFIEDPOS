import { describe, it, expect } from 'vitest';
import {
  CLOSED_STAGES,
  REPRESENTMENT_DAYS,
  RESPONSE_DAYS,
  brandLabel,
  buildRepresentmentPacket,
  chargebackCost,
  deadlinesFor,
  decideAction,
  normalizeNetwork,
  preArbitrationEligible,
  resolveReason,
  responseWindowDays,
  scoreEvidencePacket,
  summarizeQueue,
  triageQueue,
  winRateFromHistory,
  type EvidenceLike,
  type TriageCase,
} from '../src/services/disputeOps';

// ─── Chargeback representment: deadlines, packet grading, case triage ───────
// Every assertion here is a network rule or an arithmetic property the ops screens
// quote to a merchant. The dates are pinned to a fixed NOW so a deadline test
// cannot drift with the calendar.

const NOW = new Date('2026-03-15T00:00:00Z');

const ev = (kind: string, over: Partial<EvidenceLike> = {}): EvidenceLike => ({
  kind,
  included: true,
  title: `${kind} document`,
  fileRef: `files/${kind}.pdf`,
  detail: 'attached copy',
  ...over,
});

const tc = (over: Partial<TriageCase> = {}): TriageCase => ({
  id: 'dc_1',
  amount: 200,
  currency: 'USD',
  network: 'VISA',
  reasonCode: '10.4',
  stage: 'OPEN',
  openedAt: '2026-03-01T00:00:00Z',
  ...over,
});

describe('reason-code catalogue', () => {
  it('resolves a known condition into its category and mandatory evidence', () => {
    const reason = resolveReason({ network: 'visa', reasonCode: ' 10.4 ' });
    expect(reason).toMatchObject({
      network: 'VISA', code: '10.4', label: 'Cardholder does not recognise',
      category: 'FRAUD', required: ['RECEIPT'], shiftable: true, recognized: true,
    });
    expect(reason.recommended).toContain('POLICY_DISCLOSURE');
  });

  it('maps acquirer export aliases onto the canonical condition, whatever the casing', () => {
    // Exports arrive as "10.4.1", "4808" or the Amex portal's own long form. A
    // mixed-case alias key that never matched was a silently unrecognised case.
    expect(resolveReason({ network: 'VISA', reasonCode: '10.4.1' }).code).toBe('10.4');
    expect(resolveReason({ network: 'MASTERCARD', reasonCode: '4808' }).code).toBe('4837');
    expect(resolveReason({ network: 'AMEX', reasonCode: 'f24-fraud-full' })).toMatchObject({ code: 'F24', recognized: true });
    expect(resolveReason({ network: 'MASTERCARD', reasonCode: '4554' }).category).toBe('PROCESSING_ERROR');
  });

  it('triages an unknown code from its wording instead of dropping it', () => {
    const consumer = resolveReason({ network: 'VISA', reasonCode: '99.9', reasonLabel: 'Merchandise not received' });
    expect(consumer).toMatchObject({ recognized: false, category: 'CONSUMER', shiftable: false });
    expect(consumer.required).toEqual(['RECEIPT', 'DELIVERY_PROOF']);

    const fraud = resolveReason({ network: 'DISCOVER', reasonCode: 'QQ01', reasonLabel: 'Fraud - card not present' });
    expect(fraud).toMatchObject({ recognized: false, category: 'FRAUD', shiftable: true });

    expect(resolveReason({ network: 'MASTERCARD', reasonCode: '37' }).category).toBe('COMPLIANCE');
    expect(resolveReason({ network: 'VISA', reasonCode: '' }).category).toBe('UNKNOWN');
  });

  it('normalises brands it knows and parks the rest as OTHER', () => {
    expect(normalizeNetwork('MASTERCARD')).toBe('MASTERCARD');
    expect(normalizeNetwork('amex')).toBe('AMEX');
    expect(normalizeNetwork('carte bancaire')).toBe('OTHER');
    expect(normalizeNetwork(null)).toBe('OTHER');
  });
});

describe('deadlinesFor', () => {
  it('prefers the acquirer date and only derives one when the export is blank', () => {
    const explicit = deadlinesFor({ network: 'VISA', openedAt: '2026-03-01T00:00:00Z', respondBy: '2026-04-20T00:00:00Z', now: NOW });
    expect(explicit.daysRemaining).toBe(36);
    expect(explicit.overdue).toBe(false);
    expect(explicit.urgent).toBe(false);
    expect(explicit.windowDays).toBe(RESPONSE_DAYS.VISA);

    const derived = deadlinesFor({ network: 'VISA', openedAt: '2026-03-01T00:00:00Z', now: NOW });
    expect(derived.respondBy?.toISOString().slice(0, 10)).toBe('2026-03-31');
    expect(derived.daysRemaining).toBe(16);
  });

  it('gives a submitted case the second-presentment window instead of the first', () => {
    const view = deadlinesFor({ network: 'MASTERCARD', stage: 'SUBMITTED', openedAt: '2026-02-01T00:00:00Z', now: NOW });
    expect(view.respondBy?.toISOString().slice(0, 10)).toBe('2026-03-18');
    expect(view.daysRemaining).toBe(3);
    expect(view.urgent).toBe(true);
    expect(view.advice).toContain('Submit within 3 day(s)');
    expect(REPRESENTMENT_DAYS.MASTERCARD).toBe(45);
  });

  it('marks a passed window overdue and never urgent', () => {
    const view = deadlinesFor({ network: 'VISA', respondBy: '2026-03-10T00:00:00Z', now: NOW });
    expect(view).toMatchObject({ overdue: true, urgent: false, daysRemaining: -5 });
    expect(view.advice).toContain('Window has passed');
  });

  it('reports an unrecorded deadline as unknown rather than as negative', () => {
    // The ops board sorts on this number: -1 used to make every undated case look
    // like it fell due yesterday and belong at the top of the queue.
    const view = deadlinesFor({ network: 'VISA', now: NOW });
    expect(view.respondBy).toBeNull();
    expect(view.daysRemaining).toBeNull();
    expect(view.overdue).toBe(false);
    expect(view.urgent).toBe(false);
    expect(view.advice).toContain('No deadline recorded');
  });

  it('stops the clock on a closed case', () => {
    for (const stage of CLOSED_STAGES) {
      const view = deadlinesFor({ network: 'VISA', stage, respondBy: '2026-03-10T00:00:00Z', now: NOW });
      expect(view.nextDeadline, stage).toBeNull();
      expect(view.advice, stage).toBe('Case is closed; no action required.');
      expect(view.urgent, stage).toBe(false);
    }
  });

  it('honours per-network overrides and a custom urgent band', () => {
    const overridden = deadlinesFor({ network: 'VISA', openedAt: '2026-03-01T00:00:00Z', now: NOW, overrides: { VISA: 10 } });
    expect(overridden.windowDays).toBe(10);
    expect(overridden.overdue).toBe(true);

    const band = deadlinesFor({ network: 'VISA', openedAt: '2026-03-01T00:00:00Z', now: NOW, urgentDays: 20 });
    expect(band.daysRemaining).toBe(16);
    expect(band.urgent).toBe(true);
  });

  it('ignores nonsense overrides rather than losing the window', () => {
    const windows = responseWindowDays({ VISA: -5, MASTERCARD: 0, AMEX: 'abc' } as never);
    expect(windows.VISA).toBe(30);
    expect(windows.MASTERCARD).toBe(30);
    expect(windows.AMEX).toBe(20);
    expect(responseWindowDays({ diners: 12 }).DINERS).toBe(12);
  });
});

describe('scoreEvidencePacket', () => {
  it('grades a complete packet STRONG and prices the recovery', () => {
    const score = scoreEvidencePacket({
      network: 'VISA', reasonCode: '10.4',
      evidence: [ev('RECEIPT'), ev('POLICY_DISCLOSURE'), ev('COMMUNICATION'), ev('CUSTOMER_HISTORY')],
    });
    expect(score.coveragePercent).toBe(100);
    expect(score.missing).toEqual([]);
    expect(score.optional).toEqual([]);
    expect(score.attached).toBe(4);
    expect(score.grade).toBe('STRONG');
    expect(score.winProbability).toBeCloseTo(0.66, 2);
  });

  it('rewards carrying the mandatory item alone, not just the long list', () => {
    // 10.4 requires exactly one artifact. A merchant who attaches it must not be
    // told the packet is worthless — completeness is the floor of the estimate.
    const score = scoreEvidencePacket({ network: 'VISA', reasonCode: '10.4', evidence: [ev('RECEIPT')] });
    expect(score.grade).toBe('FAIR');
    expect(score.coveragePercent).toBe(100);
    expect(score.winProbability).toBeCloseTo(0.47, 2);
    expect(score.notes).toEqual([]);
  });

  it('counts coverage but not substance for a row with nothing attached', () => {
    const score = scoreEvidencePacket({ network: 'VISA', reasonCode: '10.4', evidence: [{ kind: 'RECEIPT', included: true }] });
    expect(score.coveragePercent).toBe(100);
    expect(score.attached).toBe(0);
    expect(score.winProbability).toBeCloseTo(0.33, 2);
    expect(score.notes.join(' ')).toContain('no file or detail');
  });

  it('treats excluded rows as absent and an empty packet as EMPTY', () => {
    const score = scoreEvidencePacket({ network: 'VISA', reasonCode: '10.4', evidence: [{ kind: 'RECEIPT', included: false }] });
    expect(score.grade).toBe('EMPTY');
    expect(score.present).toEqual([]);
    expect(score.missing).toEqual(['RECEIPT']);
    expect(score.coveragePercent).toBe(0);
    expect(score.winProbability).toBe(0);
    expect(score.notes[0]).toContain('1 required evidence item(s) missing');
  });

  it('penalises a partial multi-item requirement', () => {
    // VISA 13.2 needs the receipt and the policy disclosure; one of two.
    const score = scoreEvidencePacket({ network: 'VISA', reasonCode: '13.2', evidence: [ev('RECEIPT')] });
    expect(score.coveragePercent).toBe(50);
    expect(score.missing).toEqual(['POLICY_DISCLOSURE']);
    expect(score.grade).toBe('FAIR');
    expect(score.winProbability).toBeLessThan(0.45);
  });

  it('lifts a shifted-liability case to the floor the networks imply', () => {
    const shifted = scoreEvidencePacket({ network: 'VISA', reasonCode: '10.4', evidence: [], liabilityShifted: true });
    expect(shifted.winProbability).toBe(0.85);
    expect(shifted.notes.join(' ')).toContain('Liability shifted');

    const viaThreeDS = scoreEvidencePacket({ network: 'VISA', reasonCode: '10.4', evidence: [], threeDSResult: 'success' });
    expect(viaThreeDS.winProbability).toBe(0.85);

    // A shift means nothing for a "services not provided" condition.
    const notShiftable = scoreEvidencePacket({ network: 'VISA', reasonCode: '13.1', evidence: [], liabilityShifted: true });
    expect(notShiftable.winProbability).toBe(0);
  });

  it('credits signed delivery on a consumer dispute and warns about unknown codes', () => {
    const delivery = scoreEvidencePacket({ network: 'VISA', reasonCode: '13.1', evidence: [ev('DELIVERY_PROOF')], signedDelivery: true });
    expect(delivery.grade).toBe('STRONG');
    expect(delivery.winProbability).toBeCloseTo(0.66, 2);

    const odd = scoreEvidencePacket({ network: 'VISA', reasonCode: '99.9', reasonLabel: 'Something else', evidence: [ev('RECEIPT')] });
    expect(odd.notes[0]).toContain('is not in the VISA catalogue');
  });

  it('caps the estimate below certainty', () => {
    const everything = scoreEvidencePacket({
      network: 'MASTERCARD', reasonCode: '4837',
      evidence: ['SIGNATURE', 'AVS_CVV', 'IP_DEVICE', 'CUSTOMER_HISTORY', 'RECEIPT', 'DELIVERY_PROOF', 'TERM_SHEET'].map((k) => ev(k)),
    });
    expect(everything.winProbability).toBeLessThan(1);
    expect(everything.winProbability).toBe(0.9);
  });
});

describe('decideAction', () => {
  const base = { now: NOW } as const;

  it('escalates a passed window instead of writing the case off', () => {
    const decision = decideAction({ case: tc({ respondBy: '2026-03-10T00:00:00Z' }), policy: base });
    expect(decision.action).toBe('ESCALATE');
    expect(decision.expectedValue).toBe(0);
    expect(decision.rationale).toContain('do not mark it lost');
  });

  it('takes no action on a closed case, including a resolved one', () => {
    for (const stage of ['WON', 'LOST', 'ACCEPTED', 'RESOLVED']) {
      expect(decideAction({ case: tc({ stage }), policy: base }).action, stage).toBe('WAIT');
    }
  });

  it('represents a shifted-liability case at the shift win rate', () => {
    const decision = decideAction({ case: tc({ liabilityShifted: true, evidence: [] }), policy: base });
    expect(decision.action).toBe('REPRESENT');
    // 200 × 0.85 − 15 of staff time: the fee itself is already spent either way.
    expect(decision.expectedValue).toBe(155);
    expect(decision.rationale).toContain('Liability shifted');
  });

  it('represents a strong packet and prices the EV off the modelled win rate', () => {
    const decision = decideAction({
      case: tc({ respondBy: '2026-04-20T00:00:00Z', evidence: [ev('RECEIPT'), ev('POLICY_DISCLOSURE'), ev('COMMUNICATION'), ev('CUSTOMER_HISTORY')] }),
      policy: base,
    });
    expect(decision.action).toBe('REPRESENT');
    expect(decision.expectedValue).toBe(117);
    expect(decision.rationale).toContain('STRONG packet for 10.4');
  });

  it('says add-the-missing-item when the packet is thin but the case is winnable', () => {
    const decision = decideAction({ case: tc({ evidence: [ev('POLICY_DISCLOSURE')] }), policy: base });
    expect(decision.packet.grade).toBe('WEAK');
    expect(decision.action).toBe('FIX_AND_REPRESENT');
    expect(decision.rationale).toContain('RECEIPT');
  });

  it('never tells a merchant to accept a response that still earns', () => {
    // FAIR packet, 33% modelled win rate, but 200 × 0.33 is well above the 15 of
    // effort: giving up here throws away money the rules say is recoverable.
    const decision = decideAction({ case: tc({ evidence: [{ kind: 'RECEIPT', included: true }] }), policy: base });
    expect(decision.packet.grade).toBe('FAIR');
    expect(decision.expectedValue).toBe(51);
    expect(decision.action).toBe('FIX_AND_REPRESENT');
    expect(decision.rationale).toContain('EV still pays');
  });

  it('accepts once the recovery no longer pays for the work', () => {
    const decision = decideAction({ case: tc({ amount: 30, evidence: [{ kind: 'RECEIPT', included: true }] }), policy: base });
    expect(decision.expectedValue).toBe(-5.1);
    expect(decision.action).toBe('ACCEPT');
    expect(decision.rationale).toContain('33%');
  });

  it('accepts a small case with nothing to show', () => {
    const decision = decideAction({ case: tc({ amount: 10, evidence: [] }), policy: base });
    expect(decision.action).toBe('ACCEPT');
    expect(decision.rationale).toContain('fight-it floor');
  });

  it('escalates a big case with a thin packet rather than deciding it mechanically', () => {
    const decision = decideAction({ case: tc({ amount: 5000, evidence: [ev('POLICY_DISCLOSURE')] }), policy: base });
    expect(decision.action).toBe('ESCALATE');
    expect(decision.rationale).toContain('High-value FRAUD case');
  });

  it('lets policy move the thresholds', () => {
    const policy = { ...base, autoAcceptBelow: 500, representCost: 0 };
    expect(decideAction({ case: tc({ amount: 200, evidence: [] }), policy }).action).toBe('ACCEPT');
    const cheap = { ...base, representCost: 5 };
    expect(decideAction({ case: tc({ amount: 200, evidence: [{ kind: 'RECEIPT', included: true }] }), policy: cheap }).expectedValue).toBe(61);
  });
});

describe('triageQueue + summary', () => {
  const cases: TriageCase[] = [
    tc({ id: 'overdue', amount: 100, respondBy: '2026-03-10T00:00:00Z', evidence: [ev('RECEIPT')] }),
    tc({ id: 'soon', amount: 500, respondBy: '2026-03-18T00:00:00Z', evidence: [ev('RECEIPT')] }),
    tc({ id: 'later', amount: 1000, respondBy: '2026-04-04T00:00:00Z', evidence: [ev('RECEIPT')] }),
    tc({ id: 'undated', amount: 2000, openedAt: null, respondBy: null, evidence: [ev('RECEIPT')] }),
  ];
  const rows = triageQueue(cases, { now: NOW });

  it('sorts overdue first, then by the clock, and puts undated cases last', () => {
    expect(rows.map((r) => r.id)).toEqual(['overdue', 'soon', 'later', 'undated']);
    expect(rows[0].deadline.overdue).toBe(true);
    expect(rows[0].priority).toBeGreaterThan(100000);
    expect(rows[3].priority).toBeLessThan(rows[2].priority);
  });

  it('buckets the board without re-querying', () => {
    const summary = summarizeQueue(rows);
    expect(summary.total).toBe(4);
    expect(summary.overdue).toBe(1);
    expect(summary.urgent).toBe(1);
    expect(summary.represent + summary.fixFirst + summary.escalate + summary.accept + byWait(rows)).toBe(4);
    expect(summary.atRisk).toBeCloseTo(rows.filter((r) => r.action !== 'WAIT').reduce((s, r) => s + r.amount, 0), 2);
    expect(summary.recoverable).toBeCloseTo(rows.filter((r) => r.action !== 'WAIT').reduce((s, r) => s + Math.max(0, r.expectedValue), 0), 2);
    expect(Object.values(summary.byCategory).reduce((s, n) => s + n, 0)).toBe(4);
  });

  it('handles an empty queue', () => {
    expect(triageQueue([], { now: NOW })).toEqual([]);
    expect(summarizeQueue([])).toMatchObject({ total: 0, overdue: 0, atRisk: 0, recoverable: 0, byCategory: {} });
  });
});

function byWait(rows: { action: string }[]) {
  return rows.filter((r) => r.action === 'WAIT').length;
}

describe('buildRepresentmentPacket', () => {
  const transaction = {
    amount: 200, currency: 'USD', capturedAt: '2026-02-20T10:00:00Z', authCode: '123456',
    last4: '4242', cardBrand: 'VISA', entryMode: 'CHIP',
  };

  it('lays the letter out in the order an examiner reads it', () => {
    const packet = buildRepresentmentPacket({
      case: tc({ reasonCode: '13.1', orderId: 'ORD-9', currency: 'USD' }),
      evidence: [ev('DELIVERY_PROOF', { title: 'Carrier proof' })],
      transaction: { ...transaction, deliveryStatus: 'DELIVERED', deliveredAt: '2026-02-24T00:00:00Z' },
    });
    expect(packet.sections.map((s) => s.field)).toEqual(['condition', 'transactionInfo', 'rebuttal', 'documents', 'certification']);
    expect(packet.sections.map((s) => s.heading)).toEqual(['Disputed condition', 'Transaction facts', 'Rebuttal', 'Supporting documents', 'Statement']);
    expect(packet.sections[0].body).toContain('VISA 13.1');
    expect(packet.sections[1].body).toContain('Transaction amount: 200.00 USD');
    expect(packet.sections[1].body).toContain('Issuer approval code: 123456');
    expect(packet.sections[1].body).toContain('Card ending 4242 (VISA)');
    expect(packet.sections[1].body).toContain('Order reference: ORD-9');
    expect(packet.sections[2].body).toContain('delivery status DELIVERED');
    expect(packet.sections[2].body).toContain('delivered 2026-02-24');
    expect(packet.sections[3].body).toContain('1. DELIVERY_PROOF — Carrier proof');
    expect(packet.sections[4].body).toContain('reversal of the 200.00 USD chargeback (case dc_1)');
    expect(packet.attachments).toEqual([{ kind: 'DELIVERY_PROOF', title: 'Carrier proof' }]);
    expect(packet.blocking).toEqual([]);
    expect(packet.complete).toBe(true);
  });

  it('leads a fraud rebuttal with the verification it actually holds', () => {
    const packet = buildRepresentmentPacket({
      case: tc({ reasonCode: '10.4', evidence: [] }),
      evidence: [ev('SIGNATURE')],
      transaction: { ...transaction, avsResult: 'M', cvvResult: 'Y', threeDSResult: 'SUCCESS', ip: '203.0.113.9', device: 'iPhone 15' },
    });
    const body = packet.sections[2].body;
    expect(body).toContain('address verified');
    expect(body).toContain('CVV verified');
    expect(body).toContain('3-D Secure authentication completed');
    expect(body).toContain('ordering IP 203.0.113.9');
    expect(body).toContain('cardholder signature on file');
    expect(packet.blocking).toEqual([]);
  });

  it('refuses to send a fraud response with nothing to say', () => {
    const packet = buildRepresentmentPacket({ case: tc({ reasonCode: '10.4' }), evidence: [], transaction });
    expect(packet.blocking[0]).toContain('No fraud-rebuttal evidence');
    expect(packet.complete).toBe(false);
    expect(packet.sections[2].body).toContain('No verification artifacts were attached.');
  });

  it('is only complete when the mandatory artifacts are attached, not merely argued', () => {
    // AVS/CVV text is in the letter, but 10.1 requires the receipt itself.
    const packet = buildRepresentmentPacket({
      case: tc({ reasonCode: '10.1' }),
      evidence: [],
      transaction: { ...transaction, avsResult: 'M' },
    });
    expect(packet.complete).toBe(false);
    expect(packet.sections[3].body).toBe('None attached.');
  });

  it('states the correction for a processing-error condition', () => {
    const packet = buildRepresentmentPacket({
      case: tc({ network: 'MASTERCARD', reasonCode: '4853' }),
      evidence: [ev('CORRECTION')],
      transaction,
    });
    expect(packet.sections[2].body).toContain('corrected data submitted');
    expect(packet.sections[2].body).toContain('single presentment on 2026-02-20');
    expect(packet.complete).toBe(true);
  });

  it('mentions a credit already issued on a compliance condition', () => {
    const packet = buildRepresentmentPacket({
      case: tc({ network: 'MASTERCARD', reasonCode: '37' }),
      evidence: [ev('POLICY_DISCLOSURE'), ev('CORRECTION')],
      refundIssued: true,
      transaction,
    });
    expect(packet.sections[2].body).toContain('surcharge amount not permitted');
    expect(packet.sections[2].body).toContain('credit already issued');
    expect(packet.complete).toBe(true);
  });

  it('falls back to a records-based statement for a condition it cannot classify', () => {
    const packet = buildRepresentmentPacket({
      case: tc({ network: 'ELV', reasonCode: 'ZZZ', reasonLabel: 'Something odd' }),
      evidence: [ev('RECEIPT')],
      transaction,
    });
    expect(packet.sections[2].body).toContain('does not match our records');
    expect(packet.complete).toBe(false); // only half of the generic requirement is attached
  });
});

describe('money and telemetry', () => {
  it('prices a chargeback whether or not the case is won', () => {
    expect(chargebackCost({ amount: 200, fee: 15 })).toEqual({ debited: 215, net: 215, fee: 15, amount: 200 });
    expect(chargebackCost({ amount: -200, fee: 15, representFee: 15 })).toMatchObject({ debited: 215, net: 230 });
    expect(chargebackCost({ amount: 200, fee: 15, representFee: 15, recovered: true })).toMatchObject({ debited: 215, net: 15 });
  });

  it('computes win rate, recovery rate and per-category results from closed cases', () => {
    const stats = winRateFromHistory([
      { stage: 'WON', amount: 100, network: 'VISA', reasonCode: '10.4', representments: 1 },
      { stage: 'WON', amount: 100, network: 'VISA', reasonCode: '10.4', representments: 1 },
      { stage: 'LOST', amount: 50, network: 'VISA', reasonCode: '13.1' },
      { stage: 'ACCEPTED', amount: 50, network: 'VISA', reasonCode: '13.1' },
      { stage: 'OPEN', amount: 999, network: 'VISA', reasonCode: '10.4' },
    ]);
    expect(stats).toMatchObject({ cases: 4, won: 2, lost: 2, rate: 50, wonAmount: 200, lostAmount: 100, representmentRate: 50 });
    expect(stats.recoveryRate).toBeCloseTo(66.67, 2);
    expect(stats.byCategory).toEqual({ FRAUD: { won: 2, lost: 0 }, CONSUMER: { won: 0, lost: 2 } });
  });

  it('returns zeros instead of dividing by an empty history', () => {
    expect(winRateFromHistory([])).toMatchObject({ cases: 0, rate: 0, recoveryRate: 0, representmentRate: 0, byCategory: {} });
    expect(winRateFromHistory([{ stage: 'OPEN' }]).cases).toBe(0);
  });
});

describe('preArbitrationEligible', () => {
  it('routes Visa consumer conditions to compelling evidence, not pre-arb', () => {
    expect(preArbitrationEligible({ network: 'VISA', reasonCode: '13.1', amount: 300 })).toMatchObject({
      eligible: false, route: 'CE3_COMPPELLING_EVIDENCE',
    });
  });

  it('uses Mastercard First-Party Trust for fraud but answers Visa fraud directly', () => {
    expect(preArbitrationEligible({ network: 'MASTERCARD', reasonCode: '4837', amount: 300 })).toMatchObject({
      eligible: true, route: 'FIRST_PARTY_TRUST',
    });
    const visa = preArbitrationEligible({ network: 'VISA', reasonCode: '10.4', amount: 300 });
    expect(visa).toMatchObject({ eligible: false, route: 'STANDARD_RESPONSE' });
    expect(visa.note).toContain('representment');
  });

  it('honours a category decided upstream when the code is missing', () => {
    // Imported cases often carry the ISO's classification but not a parseable code;
    // guessing UNKNOWN here routed a Visa consumer dispute to the wrong process.
    expect(preArbitrationEligible({ network: 'VISA', category: 'CONSUMER', amount: 300 })).toMatchObject({
      eligible: false, route: 'CE3_COMPPELLING_EVIDENCE',
    });
    expect(preArbitrationEligible({ network: 'MASTERCARD', category: 'FRAUD', amount: 300 }).route).toBe('FIRST_PARTY_TRUST');
  });

  it('declines to spend filing effort on a case worth less than the filing', () => {
    expect(preArbitrationEligible({ network: 'DISCOVER', category: 'CONSUMER', amount: 12 })).toMatchObject({
      eligible: false, route: 'AUTO_ACCEPT',
    });
  });

  it('asks for pre-arbitration on a genuine second-presentment candidate', () => {
    const view = preArbitrationEligible({ network: 'MASTERCARD', reasonCode: '4863', amount: 500 });
    expect(view).toMatchObject({ eligible: true, route: 'PRE_ARBITRATION' });
    expect(view.note).toContain('consumer');
  });

  it('displays brands through the shared normaliser', () => {
    expect(brandLabel('mastercard')).toBe('MASTERCARD');
    expect(brandLabel(null)).toBe('OTHER');
  });
});
