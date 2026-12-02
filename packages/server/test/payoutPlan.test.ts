import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RETRY_DAYS,
  MAX_ATTEMPTS,
  PAYOUT_STATUS_FLOW,
  RESERVE_SOON_DAYS,
  applyAgainstReserve,
  canTransition,
  classifyPayoutFailure,
  holidaySet,
  isBusinessDay,
  nextBusinessDay,
  nextPayoutDates,
  nextRetry,
  pastCutoff,
  payoutHealth,
  pickDestination,
  planPayout,
  quoteSpeed,
  reserveExposure,
  retryLadder,
  rollForward,
  timezoneOffsetHours,
  validateDestination,
  type DestinationLike,
  type PayoutPolicyLike,
  type ReserveHoldLike,
} from '../src/services/payoutPlan';

// ─── Payout scheduling, accelerated funding, reserve lifecycle ──────────────
// "When does the money arrive and what does it cost to get it sooner" is the one
// question a merchant asks a processor. Every date below is pinned to the week of
// Friday 13 March 2026 (Monday 16, Tuesday 17 …) so the business-day arithmetic is
// checkable by hand rather than by calendar library.

const FRI = new Date('2026-03-13T12:00:00Z');
const day = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);

const policy = (over: Partial<PayoutPolicyLike> = {}): PayoutPolicyLike => ({
  frequency: 'DAILY',
  cutoffTime: '15:00',
  cutoffTimezone: 'UTC',
  instantEnabled: true,
  instantFeePercent: 1.5,
  instantFeeFixed: 0.25,
  nextDayEnabled: true,
  nextDayFeePercent: 0.5,
  minimumAmount: 50,
  reservePercent: 0,
  reserveDays: 0,
  ...over,
});

describe('holiday calendar + business days', () => {
  it('reads the three shapes a merchant import produces', () => {
    const set = holidaySet(['2026-01-01', { date: '2026-12-25' }, { day: '2026-05-04' }, { holiday: '2026-07-04' }]);
    expect([...set].sort()).toEqual(['2026-01-01', '2026-05-04', '2026-07-04', '2026-12-25']);
    expect(holidaySet('[{"date":"2026-12-25"}]').has('2026-12-25')).toBe(true);
  });

  it('returns an empty set rather than throwing on junk', () => {
    expect(holidaySet(null).size).toBe(0);
    expect(holidaySet('not json').size).toBe(0);
    expect(holidaySet({ date: '2026-12-25' }).size).toBe(0);
    expect(holidaySet([null, 42, {}]).size).toBe(0);
  });

  it('treats weekends and declared holidays as non-business days', () => {
    expect(isBusinessDay(FRI)).toBe(true);
    expect(isBusinessDay(new Date('2026-03-14T12:00:00Z'))).toBe(false);
    expect(isBusinessDay(new Date('2026-12-25T12:00:00Z'), holidaySet(['2026-12-25']))).toBe(false);
    expect(isBusinessDay(new Date('2026-12-24T12:00:00Z'), holidaySet(['2026-12-25']))).toBe(true);
  });

  it('rolls forward to the next working day, never back', () => {
    expect(day(nextBusinessDay(FRI))).toBe('2026-03-13');
    expect(day(nextBusinessDay(new Date('2026-03-14T12:00:00Z')))).toBe('2026-03-16');
    expect(day(nextBusinessDay(new Date('2026-03-15T12:00:00Z'), holidaySet(['2026-03-16', '2026-03-17'])))).toBe('2026-03-18');
  });
});

describe('cut-off comparison', () => {
  it('reads offsets and the named zones this platform deploys against', () => {
    expect(timezoneOffsetHours('+05:30')).toBe(5.5);
    expect(timezoneOffsetHours('-08:00')).toBe(-8);
    expect(timezoneOffsetHours('+8')).toBe(8);
    expect(timezoneOffsetHours('Asia/Kolkata')).toBe(5.5);
    expect(timezoneOffsetHours('America/New_York')).toBe(-5);
    expect(timezoneOffsetHours('Mars/Olympus')).toBe(0);
    expect(timezoneOffsetHours(null)).toBe(0);
  });

  it('compares local minutes, so a merchant in Karachi is past 15:00 already', () => {
    expect(pastCutoff(FRI, '15:00', 'UTC')).toBe(false);
    expect(pastCutoff(FRI, '11:00', 'UTC')).toBe(true);
    expect(pastCutoff(FRI, '15:00', '+05:30')).toBe(true);   // 17:30 local
    expect(pastCutoff(FRI, '18:00', '-08:00')).toBe(false);  // 04:00 local
    expect(pastCutoff(FRI, null)).toBe(false);
    expect(pastCutoff(FRI, 'not a time')).toBe(false);
    expect(pastCutoff(FRI, '9')).toBe(true);                 // hour-only cut-off
  });
});

describe('nextPayoutDates', () => {
  it('walks a daily schedule and rolls weekend dates forward', () => {
    const plan = nextPayoutDates(policy(), { from: FRI, count: 5 });
    expect(plan.dates.map((d) => day(d.date))).toEqual(['2026-03-13', '2026-03-14', '2026-03-15', '2026-03-16', '2026-03-17']);
    expect(plan.dates[1]).toMatchObject({ businessDay: false });
    expect(day(plan.dates[1].rolledTo)).toBe('2026-03-16');
    expect(day(plan.dates[2].rolledTo)).toBe('2026-03-16');
    expect(plan.skipped.map((s) => s.reason)).toEqual(['Weekend', 'Weekend']);
    expect(day(plan.nextDate)).toBe('2026-03-13');
    expect(plan.frequency).toBe('DAILY');
  });

  it('fires weekly on the configured weekday', () => {
    const plan = nextPayoutDates(policy({ frequency: 'WEEKLY', weekday: 1 }), { from: FRI, count: 3 });
    expect(plan.dates.map((d) => day(d.date))).toEqual(['2026-03-16', '2026-03-23', '2026-03-30']);
    expect(plan.weekday).toBe(1);
    expect(plan.skipped).toEqual([]);
  });

  it('defaults an unspecified weekly day to Monday instead of paying daily', () => {
    // weekday null used to disable the day filter entirely: a "weekly" merchant was
    // handed a daily schedule.
    const plan = nextPayoutDates(policy({ frequency: 'WEEKLY' }), { from: FRI, count: 2 });
    expect(plan.dates.map((d) => day(d.date))).toEqual(['2026-03-16', '2026-03-23']);
    expect(plan.weekday).toBe(1);
    expect(nextPayoutDates(policy({ frequency: 'BIWEEKLY' }), { from: FRI, count: 1 }).weekday).toBe(1);
  });

  it('keeps fortnightly parity against its anchor week', () => {
    const anchor = new Date('2026-03-09T12:00:00Z'); // a Monday
    const plan = nextPayoutDates(policy({ frequency: 'BIWEEKLY', weekday: 1 }), { from: FRI, count: 3, anchor });
    expect(plan.dates.map((d) => day(d.date))).toEqual(['2026-03-23', '2026-04-06', '2026-04-20']);
    expect(day(plan.anchor)).toBe('2026-03-09');
  });

  it('rolls a weekly payout that lands on a holiday and names why', () => {
    // Friday 13 March is the schedule's own weekday and a declared holiday, so the
    // merchant must be paid on Monday rather than having the payout skipped entirely.
    const plan = nextPayoutDates(policy({ frequency: 'WEEKLY', weekday: 5 }), { from: FRI, count: 2, holidays: ['2026-03-13'] });
    expect(day(plan.dates[0].date)).toBe('2026-03-13');
    expect(plan.dates[0].businessDay).toBe(false);
    expect(day(plan.dates[0].rolledTo)).toBe('2026-03-16');
    expect(plan.skipped[0].reason).toBe('Declared holiday');
    expect(day(plan.nextDate)).toBe('2026-03-16');
    expect(day(plan.dates[1].date)).toBe('2026-03-20');
  });

  it('clamps the horizon and returns nothing for a manual policy', () => {
    expect(nextPayoutDates(policy({ frequency: 'MANUAL' }), { from: FRI })).toMatchObject({ dates: [], nextDate: null });
    expect(nextPayoutDates(policy(), { from: FRI, count: 500 }).dates).toHaveLength(180);
    expect(nextPayoutDates(policy(), { from: FRI, count: 0 }).dates).toHaveLength(8);
    expect(nextPayoutDates(policy(), { from: FRI, count: -3 }).dates).toHaveLength(1);
  });
});

describe('quoteSpeed', () => {
  it('prices standard funding as free and T+2', () => {
    const quote = quoteSpeed({ policy: policy(), gross: 1000, speed: 'STANDARD', from: FRI });
    expect(quote).toMatchObject({ available: true, fee: 0, net: 1000, arrivalInDays: 2, percent: 0 });
    expect(day(quote.arrivalAt)).toBe('2026-03-17');
    expect(day(quoteSpeed({ policy: policy(), gross: 1000, speed: 'STANDARD', from: FRI, standardDays: 0 }).arrivalAt)).toBe('2026-03-13');
  });

  it('refuses to quote an empty batch', () => {
    expect(quoteSpeed({ policy: policy(), gross: 0, speed: 'INSTANT', from: FRI })).toMatchObject({ available: false });
  });

  it('charges instant funding as the larger of percentage and fixed, never the sum', () => {
    const big = quoteSpeed({ policy: policy(), gross: 1000, speed: 'INSTANT', from: FRI });
    expect(big).toMatchObject({ available: true, percent: 1.5, fixed: 0.25, fee: 15, net: 985, arrivalInDays: 0 });
    const small = quoteSpeed({ policy: policy(), gross: 10, speed: 'INSTANT', from: FRI });
    expect(small.fee).toBe(0.25); // 1.5% would be 0.15: the floor wins
    expect(small.net).toBe(9.75);
  });

  it('lands the same day inside the cut-off and the next day past it', () => {
    expect(day(quoteSpeed({ policy: policy(), gross: 1000, speed: 'INSTANT', from: FRI }).arrivalAt)).toBe('2026-03-13');
    const late = quoteSpeed({ policy: policy(), gross: 1000, speed: 'INSTANT', from: new Date('2026-03-13T16:00:00Z') });
    expect(day(late.arrivalAt)).toBe('2026-03-16');
  });

  it('lets the destination price and gate instant rail', () => {
    const dearer = quoteSpeed({
      policy: policy(),
      destination: { id: 'pd_1', supportsInstant: true, instantFeePercent: 2, instantFeeFixed: 0 },
      gross: 1000, speed: 'INSTANT', from: FRI,
    });
    expect(dearer).toMatchObject({ percent: 2, fee: 20 });

    expect(quoteSpeed({ policy: policy(), destination: { supportsInstant: false }, gross: 1000, speed: 'INSTANT', from: FRI }).unavailableReason)
      .toContain('does not support instant');
    expect(quoteSpeed({ policy: policy(), destination: { status: 'FROZEN' }, gross: 1000, speed: 'INSTANT', from: FRI }).unavailableReason)
      .toBe('Payout account is FROZEN.');
    expect(quoteSpeed({ policy: policy({ instantEnabled: false }), gross: 1000, speed: 'INSTANT', from: FRI }).unavailableReason)
      .toContain('switched off');
  });

  it('prices next-day separately from instant', () => {
    const quote = quoteSpeed({ policy: policy(), gross: 1000, speed: 'NEXT_DAY', from: FRI });
    expect(quote).toMatchObject({ available: true, percent: 0.5, fee: 5, net: 995, arrivalInDays: 1 });
    expect(day(quote.arrivalAt)).toBe('2026-03-16');
    expect(quoteSpeed({ policy: policy({ nextDayEnabled: false }), gross: 1000, speed: 'NEXT_DAY', from: FRI }).available).toBe(false);
  });
});

describe('planPayout', () => {
  it('subtracts fees before anything else and keeps the breakdown summing to net', () => {
    const plan = planPayout({ policy: policy(), gross: 1000, fees: 30, from: FRI });
    expect(plan).toMatchObject({ gross: 1000, fees: 30, net: 970, reserveWithheld: 0, belowMinimum: false, speed: 'STANDARD' });
    expect(day(plan.scheduledFor)).toBe('2026-03-13');
    expect(day(plan.arrivalAt)).toBe('2026-03-17');
    expect(plan.breakdown).toEqual([
      { label: 'Gross settled', amount: 1000 },
      { label: 'Processing fees', amount: -30 },
      { label: 'Net payout', amount: 970 },
    ]);
    // The last row is the total, so the deduction rows above it have to sum to it.
    expect(plan.breakdown.slice(0, -1).reduce((s, r) => s + r.amount, 0)).toBeCloseTo(plan.net, 2);
  });

  it('withholds the reserve percentage of the batch and dates its release', () => {
    const plan = planPayout({ policy: policy({ reservePercent: 10, reserveDays: 30 }), gross: 1000, fees: 100, from: FRI });
    expect(plan.reserveWithheld).toBe(90);
    expect(plan.net).toBe(810);
    expect(day(plan.reserveReleaseAt)).toBe('2026-04-24');
    expect(plan.breakdown).toContainEqual({ label: 'Rolling reserve (10%)', amount: -90 });
    expect(plan.notes[0]).toContain('Rolling reserve 10% for 30 days withheld (90.00)');
  });

  it('bounds the hold by the cap headroom rather than by the batch arithmetic', () => {
    const plan = planPayout({
      policy: policy({ reservePercent: 10, reserveDays: 0, reserveCap: 50 }),
      gross: 1000, fees: 0, existingReserve: 40, from: FRI,
    });
    expect(plan.reserveWithheld).toBe(10); // 10% would be 90, but only 10 fits under the cap
    expect(plan.net).toBe(990);
    expect(plan.notes.join(' ')).toContain('Reserve cap reached');
  });

  it('charges the acceleration fee on what is actually paid out', () => {
    // Reserve first, then the instant fee: charging 1% of gross would bill a merchant
    // for money the acquirer is holding.
    const plan = planPayout({
      policy: policy({ reservePercent: 10, reserveDays: 30, instantEnabled: true, instantFeePercent: 1, instantFeeFixed: 0 }),
      gross: 1000, fees: 0, speed: 'INSTANT', from: FRI,
    });
    expect(plan.reserveWithheld).toBe(100);
    expect(plan.fees).toBe(0);
    expect(plan.breakdown).toContainEqual({ label: 'INSTANT funding fee', amount: -9 });
    expect(plan.net).toBe(891);
    expect(day(plan.arrivalAt)).toBe('2026-03-13');
  });

  it('falls back to standard funding, and says so, when the speed is unavailable', () => {
    const plan = planPayout({ policy: policy({ instantEnabled: false }), gross: 1000, fees: 0, speed: 'INSTANT', from: FRI });
    expect(plan.speed).toBe('STANDARD');
    expect(day(plan.arrivalAt)).toBe('2026-03-17');
    expect(plan.notes.join(' ')).toContain('INSTANT unavailable');
  });

  it('flags a batch that is too small to pay without pretending it is zero', () => {
    const plan = planPayout({ policy: policy({ minimumAmount: 500 }), gross: 400, fees: 0, from: FRI });
    expect(plan).toMatchObject({ net: 400, minimum: 500, belowMinimum: true });
    expect(plan.notes.join(' ')).toContain('rolls into the next batch');
  });

  it('treats a negative batch as an acquirer debit, not a payout', () => {
    const plan = planPayout({ policy: policy({ reservePercent: 20 }), gross: 100, fees: 200, from: FRI });
    expect(plan.net).toBe(0);
    expect(plan.reserveWithheld).toBe(0);
    expect(plan.belowMinimum).toBe(false);
    expect(plan.notes.join(' ')).toContain('acquirer debit');
    expect(plan.notes.join(' ')).toContain('Nothing left after fees');
    expect(plan.arrivalAt).toBeNull();
  });

  it('carries a signed adjustment in the merchant favour', () => {
    const plan = planPayout({ policy: policy(), gross: 500, fees: 50, adjustments: -20, from: FRI });
    expect(plan.net).toBe(470);
    expect(plan.breakdown).toContainEqual({ label: 'Adjustments', amount: 20 });
  });

  it('resolves the destination from the policy when the batch has none', () => {
    expect(planPayout({ policy: policy({ destinationId: 'pd_9' }), gross: 100, from: FRI }).destinationId).toBe('pd_9');
    expect(planPayout({ policy: policy({ destinationId: 'pd_9' }), destination: { id: 'pd_1' }, gross: 100, from: FRI }).destinationId).toBe('pd_1');
  });
});

describe('failure classification + retry ladder', () => {
  it('separates a retryable bank hiccup from dead account details', () => {
    expect(classifyPayoutFailure('invalid_account')).toBe('PERMANENT');
    expect(classifyPayoutFailure('Account closed by institution')).toBe('PERMANENT');
    expect(classifyPayoutFailure('Insufficient Funds')).toBe('TRANSIENT');
    expect(classifyPayoutFailure('bank unavailable.')).toBe('TRANSIENT');
    expect(classifyPayoutFailure('Do not honor')).toBe('TRANSIENT');
    // "Cannot be completed" names a bank-side refusal, not a network blip.
    expect(classifyPayoutFailure('transaction cannot be completed')).toBe('PERMANENT');
    expect(classifyPayoutFailure('a gateway hiccup occurred')).toBe('UNKNOWN');
    expect(classifyPayoutFailure(null)).toBe('UNKNOWN');
  });

  it('reads a custom ladder from either storage shape', () => {
    expect(retryLadder({})).toEqual(DEFAULT_RETRY_DAYS);
    expect(retryLadder({ failedRetryDays: '[0,1]' })).toEqual([0, 1]);
    expect(retryLadder({ failedRetryDays: [2, 3.4] })).toEqual([2, 3]);
    expect(retryLadder({ failedRetryDays: [] })).toEqual(DEFAULT_RETRY_DAYS);
    expect(retryLadder({ failedRetryDays: 'garbage' })).toEqual(DEFAULT_RETRY_DAYS);
  });

  it('walks 1, 2, 4 business days and then stops for a human', () => {
    const first = nextRetry({ error: 'TEMPORARY_HOLD', attempts: 0, from: FRI });
    expect(first).toMatchObject({ attempt: 1, giveUp: false });
    expect(day(first.nextRetryAt)).toBe('2026-03-16');
    expect(day(nextRetry({ error: 'TEMPORARY_HOLD', attempts: 1, from: FRI }).nextRetryAt)).toBe('2026-03-17');
    expect(day(nextRetry({ error: 'TEMPORARY_HOLD', attempts: 2, from: FRI }).nextRetryAt)).toBe('2026-03-19');
    // the ladder is shorter than MAX_ATTEMPTS, so the last rung repeats
    expect(day(nextRetry({ error: 'TEMPORARY_HOLD', attempts: 3, from: FRI }).nextRetryAt)).toBe('2026-03-19');

    const last = nextRetry({ error: 'TEMPORARY_HOLD', attempts: MAX_ATTEMPTS - 1, from: FRI });
    expect(last).toMatchObject({ giveUp: true, nextRetryAt: null, attempt: MAX_ATTEMPTS });
    expect(last.reason).toContain('Retry limit');
  });

  it('refuses to retry a permanent rejection at all', () => {
    const verdict = nextRetry({ error: 'INVALID_ACCOUNT', attempts: 0, from: FRI });
    expect(verdict).toMatchObject({ giveUp: true, nextRetryAt: null, attempt: 1 });
    expect(verdict.reason).toContain('account details');
  });

  it('skips a holiday when scheduling the retry, and honours an explicit ladder', () => {
    const withHoliday = nextRetry({ error: 'TIMEOUT', attempts: 0, from: FRI, policy: policy({ holidayCalendar: ['2026-03-16'] }) });
    expect(day(withHoliday.nextRetryAt)).toBe('2026-03-17');
    expect(day(nextRetry({ error: 'TIMEOUT', attempts: 0, from: FRI, ladder: [7] }).nextRetryAt)).toBe('2026-03-24');
  });
});

describe('destinations', () => {
  it('validates the identifier against its own rail', () => {
    const ok = validateDestination({ identifierKind: 'ROUTING_ACCOUNT', identifier: '021000021:1234567890' });
    expect(ok).toMatchObject({ valid: true, normalized: '021000021:1234567890' });
    const badChecksum = validateDestination({ identifierKind: 'ROUTING_ACCOUNT', identifier: '123456789:12345678' });
    expect(badChecksum.valid).toBe(false);
    // A code alone is not an instruction: the owner has to be told what to retype.
    expect(badChecksum.message).not.toBe('CHECK_DIGIT');
    expect(validateDestination({ identifierKind: 'ROUTING_ACCOUNT', identifier: '021000021' }).message).toContain('routing:account');
    expect(validateDestination({ identifierKind: 'ROUTING_ACCOUNT', identifier: '' }).message).toContain('No account identifier');
    expect(validateDestination({ identifierKind: 'BITCOIN', identifier: 'x' }).message).toContain('Unknown payout identifier kind');
  });

  it('prefers the policy pin, then the default, and only instant-capable accounts when asked', () => {
    const dests: DestinationLike[] = [
      { id: 'pd_1', supportsInstant: false, verified: true },
      { id: 'pd_2', supportsInstant: true, verified: true, isDefault: true },
      { id: 'pd_3', supportsInstant: true, verified: false },
      { id: 'pd_4', status: 'CLOSED' },
    ];
    expect(pickDestination(dests, policy())?.id).toBe('pd_2');
    expect(pickDestination(dests, policy({ destinationId: 'pd_1' }))?.id).toBe('pd_1');
    expect(pickDestination(dests, policy({ destinationId: 'pd_4' }))?.id).toBe('pd_2'); // closed is not poolable
    expect(pickDestination(dests, policy(), { speed: 'INSTANT' })?.id).toBe('pd_2');    // verified wins over unverified
    expect(pickDestination([{ id: 'pd_9', status: 'CLOSED' }], policy())).toBeNull();
    expect(pickDestination([], policy())).toBeNull();
  });
});

describe('reserve exposure', () => {
  const holds: ReserveHoldLike[] = [
    { id: 'h1', amount: 100, status: 'HELD', heldAt: '2026-01-01T00:00:00Z', releaseAt: '2026-03-10T00:00:00Z', reason: 'HIGH_RISK' },
    { id: 'h2', amount: 50, status: 'HELD', heldAt: '2026-02-01T00:00:00Z', releaseAt: '2026-03-15T00:00:00Z' },
    { id: 'h3', amount: 20, status: 'HELD', heldAt: '2026-03-01T00:00:00Z', releaseAt: '2026-04-10T00:00:00Z' },
    { id: 'h4', amount: 30, status: 'RELEASED', releaseAt: '2026-03-01T00:00:00Z' },
    { id: 'h5', amount: 40, status: 'APPLIED', releaseAt: '2026-03-01T00:00:00Z' },
  ];

  it('splits what is held into overdue, due soon and later', () => {
    const view = reserveExposure(holds, FRI);
    expect(view).toMatchObject({ held: 170, overdue: 100, dueSoon: 50, released: 30, applied: 40 });
    expect(view.dueIds).toEqual(['h1', 'h2']);
    expect(view.overdueIds).toEqual(['h1']);
    expect(day(view.oldest)).toBe('2026-03-10');
    expect(view.byReason).toEqual({ HIGH_RISK: 100, ROLLING_RESERVE: 70 });
    expect(RESERVE_SOON_DAYS).toBe(3);
  });

  it('narrows the due-soon band without moving the held total', () => {
    const view = reserveExposure(holds, FRI, 1);
    expect(view.dueSoon).toBe(0);
    expect(view.dueIds).toEqual(['h1']);
    expect(view.held).toBe(170);
  });

  it('reports nothing for an empty book', () => {
    expect(reserveExposure([], FRI)).toMatchObject({ held: 0, overdue: 0, dueSoon: 0, oldest: null, byReason: {} });
  });
});

describe('applying a chargeback against the reserve', () => {
  const holds: ReserveHoldLike[] = [
    { id: 'a', amount: 100, status: 'HELD', heldAt: '2026-03-01T00:00:00Z', releaseAt: '2026-03-10T00:00:00Z' },
    { id: 'b', amount: 60, status: 'HELD', heldAt: '2026-03-05T00:00:00Z', releaseAt: '2026-03-20T00:00:00Z' },
    { id: 'c', amount: 30, status: 'HELD', heldAt: '2026-03-03T00:00:00Z', releaseAt: '2026-06-01T00:00:00Z' },
    { id: 'd', amount: 500, status: 'RELEASED', heldAt: '2026-02-01T00:00:00Z' },
  ];

  it('consumes oldest first by default and stops when covered', () => {
    // Held dates are Mar 1 / Mar 3 / Mar 5, so the older 30 is consumed before 60.
    const view = applyAgainstReserve({ amount: 130, holds, now: FRI });
    expect(view.allocations).toEqual([{ holdId: 'a', amount: 100 }, { holdId: 'c', amount: 30 }]);
    expect(view).toMatchObject({ requested: 130, covered: 130, shortfall: 0 });
  });

  it('can consume the newest hold instead', () => {
    const view = applyAgainstReserve({ amount: 130, holds, now: FRI, order: 'NEWEST_FIRST' });
    expect(view.allocations[0]).toEqual({ holdId: 'b', amount: 60 });
    expect(view.allocations.map((x) => x.holdId)).toEqual(['b', 'c', 'a']);
    expect(view.shortfall).toBe(0);
  });

  it('reaches a not-yet-aged hold because that is what a reserve is for', () => {
    // The sort order used to change eligibility, so the same chargeback was covered
    // or not depending on which flag the caller passed.
    const view = applyAgainstReserve({ amount: 190, holds, now: FRI });
    expect(view).toMatchObject({ covered: 190, shortfall: 0 });
    expect(applyAgainstReserve({ amount: 190, holds, now: FRI, onlyDue: true })).toMatchObject({ covered: 100, shortfall: 90 });
  });

  it('reports a shortfall instead of inventing money', () => {
    const view = applyAgainstReserve({ amount: 5000, holds, now: FRI });
    expect(view).toMatchObject({ requested: 5000, covered: 190, shortfall: 4810 });
    expect(view.allocations).toHaveLength(3);
    expect(view.disputeId).toBeNull();
    expect(applyAgainstReserve({ amount: 0, holds, now: FRI }).allocations).toEqual([]);
    expect(applyAgainstReserve({ amount: 100, holds: [], now: FRI }).shortfall).toBe(100);
  });
});

describe('payoutHealth', () => {
  const rows = [
    { id: 'p1', status: 'PAID', amount: 500, fee: 10, grossAmount: 510, scheduledAt: '2026-03-10T00:00:00Z', arrivalAt: '2026-03-11T00:00:00Z', attempts: 2 },
    { id: 'p2', status: 'COMPLETED', amount: 300, fee: 5, scheduledAt: '2026-03-10T00:00:00Z', arrivalAt: '2026-03-10T00:00:00Z' },
    { id: 'p3', status: 'PAID', amount: 200, fee: 4, scheduledAt: '2026-03-10T00:00:00Z', completedAt: '2026-03-16T00:00:00Z' },
    { id: 'p4', status: 'FAILED', amount: 150, fee: 0, attempts: 3, lastError: 'INVALID_ACCOUNT' },
    { id: 'p5', status: 'PENDING', amount: 90, scheduledAt: '2026-03-05T00:00:00Z', lastError: 'bank offline' },
    { id: 'p6', status: 'SCHEDULED', amount: 80, scheduledAt: '2026-03-12T00:00:00Z' },
  ];

  it('measures reliability the way the merchant experiences it', () => {
    const health = payoutHealth(rows, { now: FRI });
    expect(health).toMatchObject({ count: 6, paid: 3, failed: 1, pending: 2, volume: 1000, fees: 19, failedVolume: 150, retried: 2 });
    expect(health.effectivePercent).toBeCloseTo(1.86, 2);   // 19 / 1019 gross
    expect(health.onTimeRate).toBeCloseTo(33.33, 2);        // one of three on the promised day
    expect(health.averageDelayDays).toBe(3.5);
    expect(health.longestDelayDays).toBe(6);
    expect(health.stuck).toEqual([{ id: 'p5', days: 9, reason: 'bank offline' }]);
  });

  it('does not divide by zero on a fresh account', () => {
    expect(payoutHealth([], { now: FRI })).toMatchObject({ count: 0, onTimeRate: 0, averageDelayDays: 0, effectivePercent: 0, stuck: [] });
  });
});

describe('rollForward + status flow', () => {
  it('carries a sub-minimum balance instead of dropping it', () => {
    expect(rollForward(0, 40, 50)).toEqual({ payNow: 0, carried: 40, deferred: true });
    expect(rollForward(30, 40, 50)).toEqual({ payNow: 70, carried: 0, deferred: false });
    expect(rollForward(0, 0, 50)).toEqual({ payNow: 0, carried: 0, deferred: false });
    expect(rollForward(-5, 40, 50)).toEqual({ payNow: 0, carried: 40, deferred: true });
    expect(rollForward(0, 100, 0)).toEqual({ payNow: 100, carried: 0, deferred: false });
  });

  it('allows forward transitions and refuses to resurrect a paid payout', () => {
    expect(canTransition('SCHEDULED', 'IN_TRANSIT')).toBe(true);
    expect(canTransition('PENDING', 'CANCELLED')).toBe(true);
    expect(canTransition('FAILED', 'IN_TRANSIT')).toBe(true);
    expect(canTransition('PAID', 'FAILED')).toBe(false);
    expect(canTransition('CANCELLED', 'PAID')).toBe(false);
    expect(canTransition('PAID', 'PAID')).toBe(true);
    expect(canTransition(null, 'PENDING')).toBe(true);   // a row with no state yet
    expect(canTransition('UNKNOWN_STATE', 'PAID')).toBe(false);
    expect(PAYOUT_STATUS_FLOW.PAID).toEqual([]);
  });
});
