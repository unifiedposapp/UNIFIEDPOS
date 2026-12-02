// ─── PAYOUT SCHEDULING, ACCELERATED FUNDING + RESERVE ────────────────────────
// Settlement (services/settlement.ts) reconciles what the provider already paid.
// This module owns the other question, which is what merchants actually ask:
// "when does the money arrive, and what does it cost to get it sooner".
//
// Three product features sit on top of the same arithmetic:
//   • schedule  — daily/weekly/bi-weekly with a cut-off and holiday calendar,
//   • accelerate — instant ( Rails-based ) or next-day funding at a disclosed fee,
//   • hold     — a rolling reserve an acquirer applies to a risky merchant, which
//                must be released on a date, not "when we feel like it".
// Pure module: policy + batch in, plan out. Routes write the Payout rows.
import { round2 } from './moneyMath.js';
import { addBusinessDays, validateRailIdentifier, isKnownIdentifierKind } from './paymentRails.js';

export type PayoutFrequency = 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MANUAL';
export const PAYOUT_FREQUENCIES: PayoutFrequency[] = ['DAILY', 'WEEKLY', 'BIWEEKLY', 'MANUAL'];

export type PayoutSpeed = 'STANDARD' | 'NEXT_DAY' | 'INSTANT';
export const PAYOUT_SPEEDS: PayoutSpeed[] = ['STANDARD', 'NEXT_DAY', 'INSTANT'];

/** Failed ACH/STP attempts back off on this ladder, then go to a human. */
export const DEFAULT_RETRY_DAYS = [1, 2, 4];
/** A payout nobody has retried past this many attempts is parked, not lost. */
export const MAX_ATTEMPTS = 5;
/** "Due soon" band for the reserve release sweep. */
export const RESERVE_SOON_DAYS = 3;

export interface PayoutPolicyLike {
  frequency?: string | null;
  weekday?: number | string | null;
  cutoffTime?: string | null;
  cutoffTimezone?: string | null;
  destinationId?: string | null;
  instantEnabled?: boolean | null;
  instantFeePercent?: number | string | null;
  instantFeeFixed?: number | string | null;
  nextDayEnabled?: boolean | null;
  nextDayFeePercent?: number | string | null;
  minimumAmount?: number | string | null;
  reservePercent?: number | string | null;
  reserveDays?: number | string | null;
  reserveCap?: number | string | null;
  holidayCalendar?: unknown;
  failedRetryDays?: unknown;
  status?: string | null;
}

export interface DestinationLike {
  id?: string;
  label?: string | null;
  bankName?: string | null;
  identifierKind?: string | null;
  identifier?: string | null;
  country?: string | null;
  currency?: string | null;
  supportsInstant?: boolean | null;
  instantFeePercent?: number | string | null;
  instantFeeFixed?: number | string | null;
  status?: string | null;
  verified?: boolean | null;
  isDefault?: boolean | null;
}

export interface ReserveHoldLike {
  id: string;
  amount?: number | string | null;
  status?: string | null;
  heldAt?: Date | string | null;
  releaseAt?: Date | string | null;
  releasedAt?: Date | string | null;
  reason?: string | null;
  payoutId?: string | null;
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

function atDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Merchant-declared holidays: `[{date:"2026-12-25"}]`, `["2026-12-25"]` or a JSON string. */
export function holidaySet(calendar: unknown): Set<string> {
  const out = new Set<string>();
  const rows = typeof calendar === 'string' ? safeParse(calendar) : calendar;
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (typeof row === 'string') {
      const d = asDate(row);
      if (d) out.add(atDay(d));
    } else if (row && typeof row === 'object') {
      const d = asDate((row as any).date ?? (row as any).day ?? (row as any).holiday);
      if (d) out.add(atDay(d));
    }
  }
  return out;
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function isBusinessDay(date: Date, holidays?: Set<string> | unknown): boolean {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const set = holidays instanceof Set ? holidays : holidaySet(holidays);
  return !set.has(atDay(date));
}

/** Roll a date forward to the next business day (weekends + declared holidays). */
export function nextBusinessDay(from: Date, holidays?: Set<string> | unknown): Date {
  const set = holidays instanceof Set ? holidays : holidaySet(holidays);
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  for (let guard = 0; guard < 370; guard++) {
    if (isBusinessDay(cursor, set)) return cursor;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cursor;
}

/** `HH:mm` cut-off comparison in the policy's declared timezone offset hours. */
export function pastCutoff(now: Date, cutoffTime?: string | null, timezone?: string | null): boolean {
  const raw = String(cutoffTime || '').trim();
  if (!raw) return false;
  const [hourText, minuteText] = raw.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText ?? '0');
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
  const offsetHours = timezoneOffsetHours(timezone);
  const local = new Date(now.getTime() + offsetHours * 3600_000);
  return local.getUTCHours() * 60 + local.getUTCMinutes() > hour * 60 + minute;
}

/** Accepts `UTC`, `+05:30`, `-08:00`, `Europe/Berlin` (approximated, no tz db). */
export function timezoneOffsetHours(timezone?: string | null): number {
  const raw = String(timezone || 'UTC').trim();
  const match = /^([+-])(\d{1,2}):?(\d{2})?$/.exec(raw);
  if (match) {
    const sign = match[1] === '-' ? -1 : 1;
    return sign * (Number(match[2]) + Number(match[3] ?? 0) / 60);
  }
  // Named zones: only the offsets this platform actually deploys against.
  const named: Record<string, number> = {
    UTC: 0, GMT: 0, 'Europe/London': 0, 'Europe/Berlin': 1, 'Europe/Paris': 1, 'Europe/Madrid': 1, 'Europe/Istanbul': 3,
    'America/New_York': -5, 'America/Chicago': -6, 'America/Denver': -7, 'America/Los_Angeles': -8, 'America/Sao_Paulo': -3,
    'America/Mexico_City': -6, 'America/Bogota': -5, 'America/Lima': -5, 'America/Santiago': -4,
    'Asia/Dubai': 4, 'Asia/Karachi': 5, 'Asia/Kolkata': 5.5, 'Asia/Singapore': 8, 'Asia/Tokyo': 9, 'Asia/Shanghai': 8,
    'Australia/Sydney': 10, 'Africa/Lagos': 1, 'Africa/Nairobi': 3, 'Africa/Johannesburg': 2,
  };
  return named[raw] ?? 0;
}

export interface SchedulePlan {
  dates: { date: Date; businessDay: boolean; rolledTo?: Date }[];
  nextDate: Date | null;
  frequency: PayoutFrequency;
  weekday: number | null;
  /** Anchor used for BIWEEKLY parity (even/odd ISO week). */
  anchor: Date | null;
  skipped: { date: Date; reason: string }[];
}

/**
 * Upcoming payout dates for a policy.
 *
 * WEEKLY/BIWEEKLY fire on `weekday` (0=Sun). A date that lands on a weekend or a
 * declared holiday rolls FORWARD to the next business day — rolling backwards
 * would pay a merchant before their day is closed, which is how you fund a
 * chargeback the acquirer has not debited yet.
 */
export function nextPayoutDates(policy: PayoutPolicyLike, opts: { from?: Date; count?: number; holidays?: Set<string> | unknown; anchor?: Date } = {}): SchedulePlan {
  const from = opts.from ? new Date(opts.from) : new Date();
  const count = Math.min(180, Math.max(1, Number(opts.count) || 8));
  const frequency = String(policy?.frequency || 'DAILY').toUpperCase() as PayoutFrequency;
  const holidays = opts.holidays instanceof Set ? opts.holidays : holidaySet(policy?.holidayCalendar ?? opts.holidays);
  const weekdayRaw = policy?.weekday;
  const explicit = weekdayRaw == null || weekdayRaw === '' ? null : Math.min(6, Math.max(0, Math.round(num(weekdayRaw, 1))));
  // A WEEKLY/BIWEEKLY policy with no day recorded would otherwise fire every day;
  // Monday is the acquirer default, and the plan reports the day it settled on.
  const weekday = explicit ?? (frequency === 'DAILY' ? null : 1);
  const anchor = opts.anchor ? new Date(Date.UTC(opts.anchor.getUTCFullYear(), opts.anchor.getUTCMonth(), opts.anchor.getUTCDate())) : null;
  const dates: SchedulePlan['dates'] = [];
  const skipped: SchedulePlan['skipped'] = [];

  if (frequency === 'MANUAL') return { dates, nextDate: null, frequency, weekday, anchor, skipped: [{ date: from, reason: 'Manual payouts are created by an operator, not scheduled.' }] };

  const start = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  for (let cursor = new Date(start), guard = 0; dates.length < count && guard < 800; guard++) {
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate()));
    let eligible = true;
    if (frequency === 'WEEKLY' && cursor.getUTCDay() !== weekday) eligible = false;
    if (frequency === 'BIWEEKLY') {
      if (cursor.getUTCDay() !== weekday) eligible = false;
      else if (anchor) {
        const weeks = Math.floor((cursor.getTime() - anchor.getTime()) / (7 * 86400000));
        if (weeks % 2 !== 0) eligible = false;
      }
    }
    if (eligible) {
      const business = isBusinessDay(cursor, holidays);
      if (!business) {
        const rolled = nextBusinessDay(cursor, holidays);
        skipped.push({ date: new Date(cursor), reason: holidays.has(atDay(cursor)) ? 'Declared holiday' : 'Weekend' });
        dates.push({ date: new Date(cursor), businessDay: false, rolledTo: rolled });
      } else {
        dates.push({ date: new Date(cursor), businessDay: true });
      }
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const first = dates.find((d) => d.date.getTime() >= start.getTime());
  return { dates, nextDate: first ? (first.rolledTo || first.date) : null, frequency, weekday, anchor, skipped };
}

export interface AcceleratedQuote {
  speed: PayoutSpeed;
  available: boolean;
  gross: number;
  fee: number;
  net: number;
  percent: number;
  fixed: number;
  /** Earliest arrival at this speed, business days from `from`. */
  arrivalInDays: number;
  arrivalAt: Date | null;
  unavailableReason?: string;
}

/**
 * Quote one payout at one speed.
 *
 * Instant funding is priced as max(percent, fixed) — never percent-plus-fixed,
 * because the acquirers who advertise "from 1%" and then add a ticket charge are
 * the ones who end up in processing-fee lawsuits. Destination-level fees win
 * over the policy default when the bank account itself is not instant-capable.
 */
export function quoteSpeed(input: {
  policy: PayoutPolicyLike;
  destination?: DestinationLike | null;
  gross: number;
  speed: PayoutSpeed;
  from?: Date;
  holidays?: Set<string> | unknown;
  standardDays?: number;
  currency?: string;
}): AcceleratedQuote {
  const gross = round2(Math.max(0, num(input.gross)));
  const from = input.from || new Date();
  const holidays = input.holidays instanceof Set ? input.holidays : holidaySet(input.policy?.holidayCalendar ?? input.holidays);
  const speed = input.speed;
  const destination = input.destination || null;
  const standardDays = Math.max(0, Math.round(num(input.standardDays, 2)));

  const base = { speed, gross, available: true, arrivalInDays: standardDays, arrivalAt: null as Date | null, percent: 0, fixed: 0, fee: 0, net: gross };

  if (gross <= 0) return { ...base, available: false, unavailableReason: 'Nothing to pay out.' };

  if (speed === 'STANDARD') {
    const arrival = nextBusinessDay(addBusinessDays(from, standardDays), holidays);
    return { ...base, arrivalInDays: standardDays, arrivalAt: arrival };
  }

  if (speed === 'NEXT_DAY') {
    if (!input.policy?.nextDayEnabled) return { ...base, available: false, percent: 0, fee: 0, net: gross, unavailableReason: 'Next-day funding is not enabled on this account.' };
    const percent = num(input.policy.nextDayFeePercent, 0.5);
    const fee = round2(Math.max(gross * (percent / 100), 0));
    const arrival = nextBusinessDay(addBusinessDays(from, 1), holidays);
    return { ...base, percent, fee, net: round2(gross - fee), arrivalInDays: 1, arrivalAt: arrival };
  }

  // INSTANT
  if (!input.policy?.instantEnabled) return { ...base, available: false, fee: 0, net: gross, percent: 0, unavailableReason: 'Instant payouts are switched off in the payout policy.' };
  if (destination && destination.supportsInstant === false) {
    return { ...base, available: false, fee: 0, net: gross, percent: 0, unavailableReason: 'The selected payout account does not support instant funding (RTP/FedNow not available).' };
  }
  if (destination && destination.status && String(destination.status).toUpperCase() !== 'ACTIVE') {
    return { ...base, available: false, fee: 0, net: gross, percent: 0, unavailableReason: `Payout account is ${String(destination.status).toUpperCase()}.` };
  }
  const percent = Math.max(num(input.policy.instantFeePercent, 1.5), num(destination?.instantFeePercent, 0));
  const fixed = Math.max(num(input.policy.instantFeeFixed, 0), num(destination?.instantFeeFixed, 0));
  const fee = round2(Math.max(gross * (percent / 100), fixed));
  // Same-day availability assumes the request is inside the rail's window.
  const arrival = pastCutoff(from, String(input.policy.cutoffTime || '23:59'), input.policy.cutoffTimezone)
    ? nextBusinessDay(addBusinessDays(from, 1), holidays)
    : nextBusinessDay(from, holidays);
  return { ...base, percent, fixed, fee, net: round2(gross - fee), arrivalInDays: 0, arrivalAt: arrival };
}

export interface PayoutPlanRow {
  gross: number;
  fees: number;
  chargebacks: number;
  reserveWithheld: number;
  net: number;
  minimum: number;
  belowMinimum: boolean;
  destinationId: string | null;
  speed: PayoutSpeed;
  scheduledFor: Date | null;
  arrivalAt: Date | null;
  breakdown: { label: string; amount: number }[];
  notes: string[];
  reserveReleaseAt: Date | null;
}

/**
 * Turn a settlement batch into the payout that should be created for it.
 *
 * Order of operations matters and is the order a statement shows: gross minus
 * processing fees minus chargebacks/adjustments, then the rolling reserve comes
 * out of what is left, then the acceleration fee — never off the gross, which is
 * how a merchant ends up paying an instant fee on money they never received.
 */
export function planPayout(input: {
  policy: PayoutPolicyLike;
  destination?: DestinationLike | null;
  gross: number;
  fees?: number;
  chargebacks?: number;
  refunds?: number;
  adjustments?: number;
  speed?: PayoutSpeed;
  scheduledFor?: Date | null;
  from?: Date;
  holidays?: Set<string> | unknown;
  standardDays?: number;
  existingReserve?: number;
}): PayoutPlanRow {
  const from = input.from || new Date();
  const holidays = input.holidays instanceof Set ? input.holidays : holidaySet(input.policy?.holidayCalendar ?? input.holidays);
  const gross = round2(Math.max(0, num(input.gross)));
  const fees = round2(Math.max(0, num(input.fees)));
  const chargebacks = round2(Math.max(0, num(input.chargebacks)));
  const refunds = round2(Math.max(0, num(input.refunds)));
  const adjustments = round2(num(input.adjustments)); // signed: can be a credit
  const speed: PayoutSpeed = String(input.speed || 'STANDARD').toUpperCase() as PayoutSpeed;
  const notes: string[] = [];

  const afterProcessing = round2(gross - fees - chargebacks - refunds - adjustments);
  if (afterProcessing < 0) notes.push('Net negative batch: this is an acquirer debit, not a payout — it settles against the next positive batch.');

  const reservePercent = Math.min(100, Math.max(0, num(input.policy.reservePercent)));
  const reserveDays = Math.max(0, Math.round(num(input.policy.reserveDays)));
  const reserveCap = num(input.policy.reserveCap, 0);
  const alreadyHeld = round2(Math.max(0, num(input.existingReserve)));

  let reserveWithheld = 0;
  let reserveReleaseAt: Date | null = null;
  if (reservePercent > 0 && afterProcessing > 0) {
    // The reserve is a percentage of *this batch*; `reserveCap` bounds the total the
    // acquirer may be sitting on, so the cap headroom is measured against what is
    // already held rather than being subtracted from the batch itself.
    const want = round2(afterProcessing * (reservePercent / 100));
    const target = reserveCap > 0 ? Math.max(0, round2(reserveCap - alreadyHeld)) : want;
    reserveWithheld = round2(Math.min(afterProcessing, want, target));
    if (reserveDays > 0) reserveReleaseAt = nextBusinessDay(addBusinessDays(from, reserveDays), holidays);
    notes.push(`Rolling reserve ${reservePercent}% for ${reserveDays} days withheld (${reserveWithheld.toFixed(2)}).`);
    if (reserveCap > 0 && alreadyHeld + reserveWithheld >= reserveCap) notes.push('Reserve cap reached — further batches pay out in full.');
  } else if (reservePercent > 0 && afterProcessing <= 0) {
    notes.push('No reserve taken from a negative batch.');
  }

  const beforeAcceleration = round2(afterProcessing - reserveWithheld);
  const quote = quoteSpeed({ policy: input.policy, destination: input.destination, gross: Math.max(0, beforeAcceleration), speed, from, holidays, standardDays: input.standardDays });
  let effectiveSpeed: PayoutSpeed = speed;
  let fee = 0;
  let arrivalAt: Date | null = null;
  if (speed !== 'STANDARD') {
    if (quote.available) {
      fee = quote.fee;
      arrivalAt = quote.arrivalAt;
    } else {
      effectiveSpeed = 'STANDARD';
      const fallback = quoteSpeed({ policy: input.policy, destination: input.destination, gross: Math.max(0, beforeAcceleration), speed: 'STANDARD', from, holidays, standardDays: input.standardDays });
      arrivalAt = fallback.arrivalAt;
      notes.push(`${speed} unavailable (${quote.unavailableReason}); falling back to standard funding.`);
    }
  } else {
    arrivalAt = quote.arrivalAt;
  }

  const minimum = round2(Math.max(0, num(input.policy.minimumAmount)));
  const net = round2(Math.max(0, beforeAcceleration) - fee);
  const belowMinimum = net > 0 && net < minimum;
  if (belowMinimum) notes.push(`Net ${net.toFixed(2)} is below the ${minimum.toFixed(2)} payout minimum; the balance rolls into the next batch.`);
  if (net <= 0) notes.push('Nothing left after fees and adjustments — no payout row is created.');

  const breakdown = [
    { label: 'Gross settled', amount: gross },
    { label: 'Processing fees', amount: round2(-fees) },
  ];
  if (chargebacks) breakdown.push({ label: 'Chargebacks & dispute fees', amount: round2(-chargebacks) });
  if (refunds) breakdown.push({ label: 'Refunds paid from batch', amount: round2(-refunds) });
  if (adjustments) breakdown.push({ label: 'Adjustments', amount: round2(-adjustments) });
  if (reserveWithheld) breakdown.push({ label: `Rolling reserve (${reservePercent}%)`, amount: round2(-reserveWithheld) });
  if (fee) breakdown.push({ label: `${effectiveSpeed} funding fee`, amount: round2(-fee) });
  breakdown.push({ label: 'Net payout', amount: net });

  return {
    gross, fees, chargebacks, reserveWithheld, net, minimum, belowMinimum,
    destinationId: input.destination?.id || input.policy.destinationId || null,
    speed: effectiveSpeed,
    scheduledFor: input.scheduledFor ?? nextPayoutDates(input.policy, { from, count: 1, holidays }).nextDate,
    arrivalAt,
    breakdown,
    notes,
    reserveReleaseAt,
  };
}

export interface RetryVerdict {
  attempt: number;
  nextRetryAt: Date | null;
  giveUp: boolean;
  reason: string;
  ladder: number[];
}

/** Bank returns that are worth trying again vs. ones that need new account details. */
export const PERMANENT_PAYOUT_ERRORS = [
  'INVALID_ACCOUNT', 'ACCOUNT_CLOSED', 'BENEFICIARY_MISMATCH', 'CURRENCY_UNSUPPORTED',
  'RESTRICTED_INSTITUTION', 'KYC_REQUIRED', 'DESTINATION_INVALID', 'UNAUTHORISED_DEBIT', 'ROUTING_INVALID',
];
export const TRANSIENT_PAYOUT_ERRORS = [
  'INSUFFICIENT_FUNDS', 'BANK_UNAVAILABLE', 'TIMEOUT', 'RATE_LIMITED', 'TEMPORARY_HOLD',
  'NETWORK_ERROR', 'PROCESSING_FAILURE', 'RESTRICTED_TRANSACTION_RETRY',
];

export function classifyPayoutFailure(error: unknown): 'TRANSIENT' | 'PERMANENT' | 'UNKNOWN' {
  const raw = String(error ?? '').toUpperCase().replace(/[\s.-]+/g, '_');
  if (!raw) return 'UNKNOWN';
  if (PERMANENT_PAYOUT_ERRORS.some((code) => raw.includes(code))) return 'PERMANENT';
  if (TRANSIENT_PAYOUT_ERRORS.some((code) => raw.includes(code))) return 'TRANSIENT';
  if (/INSUFFICIENT|DO_|Funds/.test(raw)) return 'TRANSIENT';
  if (/INVALID|CLOSED|CANNOT|DENIED/.test(raw)) return 'PERMANENT';
  return 'UNKNOWN';
}

export function retryLadder(policy: PayoutPolicyLike | { failedRetryDays?: unknown }): number[] {
  const raw = typeof policy?.failedRetryDays === 'string' ? safeParse(policy.failedRetryDays) : policy?.failedRetryDays;
  if (Array.isArray(raw)) {
    const days = raw.map((d) => Math.max(0, Math.round(num(d, 1)))).filter((d) => Number.isFinite(d));
    if (days.length) return days;
  }
  return [...DEFAULT_RETRY_DAYS];
}

/**
 * The retry ladder for a failed payout: day 1, day 2, day 4, then a human.
 *
 * Retrying an `INVALID_ACCOUNT` forever is how merchants end up with thirty
 * failed notifications and an unpaid week, so permanent codes skip the ladder
 * entirely and go to review.
 */
export function nextRetry(input: { error?: unknown; attempts?: number | null; from?: Date; policy?: PayoutPolicyLike | { failedRetryDays?: unknown } | null; ladder?: number[]; holidays?: Set<string> | unknown }): RetryVerdict {
  const from = input.from || new Date();
  const attempt = Math.max(0, Math.round(num(input.attempts, 0)));
  const ladder = input.ladder?.length ? input.ladder : retryLadder(input.policy || {});
  const kind = classifyPayoutFailure(input.error);
  if (kind === 'PERMANENT') {
    return { attempt: attempt + 1, nextRetryAt: null, giveUp: true, ladder, reason: 'The bank rejected the account details. Fix the destination; retrying cannot help.' };
  }
  if (attempt + 1 >= MAX_ATTEMPTS) {
    return { attempt: attempt + 1, nextRetryAt: null, giveUp: true, ladder, reason: `Retry limit (${MAX_ATTEMPTS} attempts) reached; escalated to payout review.` };
  }
  const waitDays = ladder[Math.min(attempt, ladder.length - 1)] ?? ladder[ladder.length - 1] ?? 1;
  const holidays = input.holidays instanceof Set ? input.holidays : holidaySet((input.policy as PayoutPolicyLike)?.holidayCalendar);
  const next = nextBusinessDay(addBusinessDays(from, Math.max(1, waitDays)), holidays);
  return { attempt: attempt + 1, nextRetryAt: next, giveUp: false, ladder, reason: `${kind === 'TRANSIENT' ? 'Transient bank failure' : 'Unclassified failure'} — retry ${attempt + 1} on ${atDay(next)}.` };
}

/** Does this destination identifier validate for its rail kind? */
const IDENTIFIER_REASON_TEXT: Record<string, string> = {
  MISSING: 'No account identifier was supplied for this payout account.',
  BAD_FORMAT: 'The account identifier is not in the format this rail expects.',
  LENGTH: 'The account identifier is the wrong length for this rail.',
  CHECK_DIGIT: 'The check digits do not match — retype the identifier rather than retrying it.',
  UNKNOWN_KIND: 'That payout identifier kind is not supported.',
};

export function validateDestination(destination: DestinationLike): { valid: boolean; message: string; normalized: string | null } {
  const kind = String(destination?.identifierKind || 'ROUTING_ACCOUNT');
  if (!isKnownIdentifierKind(kind)) return { valid: false, message: `Unknown payout identifier kind "${kind}"`, normalized: null };
  const result = validateRailIdentifier(kind, destination?.identifier);
  // The rail validators put the actionable sentence in `detail`; `reason` is a code.
  // Showing an owner "CHECK_DIGIT" instead of the sentence tells them nothing.
  const message = result.valid
    ? 'Account details look structurally valid.'
    : (result.detail || IDENTIFIER_REASON_TEXT[String(result.reason)] || result.reason || 'Account details are invalid');
  return { valid: result.valid, message, normalized: result.normalized ?? null };
}

export function pickDestination(destinations: DestinationLike[], policy: PayoutPolicyLike, opts: { speed?: PayoutSpeed } = {}): DestinationLike | null {
  const active = (destinations || []).filter((d) => !d.status || String(d.status).toUpperCase() === 'ACTIVE');
  if (!active.length) return null;
  const byId = policy?.destinationId ? active.find((d) => d.id === policy.destinationId) : null;
  const instantCapable = (d: DestinationLike) => d.supportsInstant !== false && d.verified !== false;
  // The account an operator pinned in the policy wins over whichever row happens to
  // carry the default flag — otherwise "pay out to this account" silently does not.
  if (byId && opts.speed !== 'INSTANT') return byId;
  const pool = byId ? [byId, ...active.filter((d) => d.id !== byId.id)] : active;
  if (opts.speed === 'INSTANT') {
    const instant = pool.find(instantCapable);
    if (instant) return instant;
  }
  return byId || pool.find((d) => d.isDefault) || pool[0];
}

// ── reserve lifecycle ───────────────────────────────────────────────────────

export interface ReserveExposure {
  held: number;
  dueSoon: number;
  overdue: number;
  released: number;
  applied: number;
  dueIds: string[];
  overdueIds: string[];
  oldest: Date | null;
  byReason: Record<string, number>;
}

/**
 * What the merchant's money is doing while it is held.
 *
 * A reserve that is never released is an interest-free loan to the acquirer, so
 * the same sweep that releases holds also reports the overdue ones — that number
 * is what a merchant takes to their processor.
 */
export function reserveExposure(holds: ReserveHoldLike[], now: Date = new Date(), soonDays = RESERVE_SOON_DAYS): ReserveExposure {
  let held = 0;
  let dueSoon = 0;
  let overdue = 0;
  let released = 0;
  let applied = 0;
  const dueIds: string[] = [];
  const overdueIds: string[] = [];
  const byReason: Record<string, number> = {};
  let oldest: Date | null = null;

  for (const hold of holds || []) {
    const amount = round2(Math.abs(num(hold.amount)));
    const status = String(hold.status || 'HELD').toUpperCase();
    if (status === 'RELEASED') {
      released = round2(released + amount);
      continue;
    }
    if (status === 'APPLIED') {
      applied = round2(applied + amount);
      continue;
    }
    held = round2(held + amount);
    byReason[hold.reason || 'ROLLING_RESERVE'] = round2(num(byReason[hold.reason || 'ROLLING_RESERVE']) + amount);
    const releaseAt = asDate(hold.releaseAt);
    if (!releaseAt) continue;
    if (!oldest || releaseAt < oldest) oldest = releaseAt;
    if (releaseAt.getTime() <= now.getTime()) {
      overdue = round2(overdue + amount);
      overdueIds.push(hold.id);
      dueIds.push(hold.id);
    } else if (releaseAt.getTime() - now.getTime() <= soonDays * 86400000) {
      dueSoon = round2(dueSoon + amount);
      dueIds.push(hold.id);
    }
  }
  return { held, dueSoon, overdue, released, applied, dueIds, overdueIds, oldest, byReason };
}

/** Split a refund/chargeback against available reserve before touching the bank. */
export function applyAgainstReserve(input: {
  amount: number;
  holds: ReserveHoldLike[];
  now?: Date;
  disputeId?: string | null;
  order?: 'OLDEST_FIRST' | 'NEWEST_FIRST';
  /** Only dip into holds that have already aged out (default: any HELD hold). */
  onlyDue?: boolean;
}) {
  const now = input.now || new Date();
  const want = round2(Math.abs(num(input.amount)));
  const held = (input.holds || [])
    .filter((h) => String(h.status || 'HELD').toUpperCase() === 'HELD')
    // Reserve exists to absorb a chargeback, including one that lands before the
    // hold has aged out — so eligibility is the hold's status, not its release date.
    // `order` only decides which hold is consumed first; it never unlocks one.
    .filter((h) => {
      if (!input.onlyDue) return true;
      const releaseAt = asDate(h.releaseAt);
      return !releaseAt || releaseAt.getTime() <= now.getTime();
    })
    .sort((a, b) => {
      const ta = asDate(a.heldAt)?.getTime() || 0;
      const tb = asDate(b.heldAt)?.getTime() || 0;
      return input.order === 'NEWEST_FIRST' ? tb - ta : ta - tb;
    });
  const allocations: { holdId: string; amount: number }[] = [];
  let remaining = want;
  for (const hold of held) {
    if (remaining <= 0) break;
    const available = round2(Math.max(0, num(hold.amount) - allocations.filter((a) => a.holdId === hold.id).reduce((s, a) => s + a.amount, 0)));
    if (available <= 0) continue;
    const take = round2(Math.min(available, remaining));
    allocations.push({ holdId: hold.id, amount: take });
    remaining = round2(remaining - take);
  }
  return {
    requested: want,
    covered: round2(want - remaining),
    shortfall: round2(remaining),
    allocations,
    disputeId: input.disputeId || null,
  };
}

// ── payout history health ───────────────────────────────────────────────────

export interface PayoutHealth {
  count: number;
  paid: number;
  failed: number;
  pending: number;
  volume: number;
  fees: number;
  effectivePercent: number;
  failedVolume: number;
  onTimeRate: number;
  averageDelayDays: number;
  longestDelayDays: number;
  retried: number;
  stuck: { id: string; days: number; reason?: string | null }[];
}

/**
 * Payout reliability measured the way a merchant experiences it: did the money
 * arrive, on the day it was promised, at the fee that was quoted.
 */
export function payoutHealth(payouts: {
  id: string;
  status?: string | null;
  amount?: number | string | null;
  fee?: number | string | null;
  grossAmount?: number | string | null;
  scheduledAt?: Date | string | null;
  arrivalAt?: Date | string | null;
  completedAt?: Date | string | null;
  method?: string | null;
  attempts?: number | string | null;
  lastError?: string | null;
}[], opts: { now?: Date; stuckDays?: number } = {}): PayoutHealth {
  const now = opts.now || new Date();
  const stuckAfter = Math.max(1, Math.round(num(opts.stuckDays, 3)));
  let paid = 0;
  let failed = 0;
  let pending = 0;
  let volume = 0;
  let fees = 0;
  let grossTotal = 0;
  let failedVolume = 0;
  let onTime = 0;
  let delayed = 0;
  let delaySum = 0;
  let longest = 0;
  let retried = 0;
  const stuck: PayoutHealth['stuck'] = [];

  for (const payout of payouts || []) {
    const status = String(payout.status || '').toUpperCase();
    const amount = round2(Math.abs(num(payout.amount)));
    const fee = round2(Math.abs(num(payout.fee)));
    const gross = round2(Math.abs(num(payout.grossAmount, amount + fee)));
    if (status === 'PAID' || status === 'COMPLETED' || status === 'SUCCESS') {
      paid += 1;
      volume = round2(volume + amount);
      fees = round2(fees + fee);
      grossTotal = round2(grossTotal + gross);
      const promised = asDate(payout.scheduledAt);
      const landed = asDate(payout.arrivalAt) || asDate(payout.completedAt);
      if (promised && landed) {
        const delayDays = Math.round((landed.getTime() - promised.getTime()) / 86400000);
        if (delayDays <= 0) onTime += 1;
        else {
          delayed += 1;
          delaySum += delayDays;
          if (delayDays > longest) longest = delayDays;
        }
      }
    } else if (status === 'FAILED') {
      failed += 1;
      failedVolume = round2(failedVolume + amount);
    } else if (status === 'PENDING' || status === 'IN_TRANSIT' || status === 'SCHEDULED' || status === 'PAID_PENDING') {
      pending += 1;
      const promised = asDate(payout.scheduledAt);
      if (promised && now.getTime() - promised.getTime() > stuckAfter * 86400000) {
        stuck.push({ id: payout.id, days: Math.round((now.getTime() - promised.getTime()) / 86400000), reason: payout.lastError });
      }
    }
    if (num(payout.attempts) > 1) retried += 1;
  }

  const count = (payouts || []).length;
  return {
    count, paid, failed, pending, volume, fees,
    effectivePercent: grossTotal > 0 ? round2((fees / grossTotal) * 100) : 0,
    failedVolume,
    onTimeRate: paid ? round2((onTime / paid) * 100) : 0,
    averageDelayDays: delayed ? round2(delaySum / delayed) : 0,
    longestDelayDays: longest,
    retried,
    stuck,
  };
}

/** Roll an unpaid sub-minimum balance forward so it is never silently dropped. */
export function rollForward(carried: number, net: number, minimum: number): { payNow: number; carried: number; deferred: boolean } {
  const total = round2(Math.max(0, num(carried)) + Math.max(0, num(net)));
  const min = Math.max(0, num(minimum));
  if (total <= 0) return { payNow: 0, carried: round2(Math.max(0, num(carried))), deferred: false };
  if (total < min) return { payNow: 0, carried: total, deferred: true };
  return { payNow: total, carried: 0, deferred: false };
}

export const PAYOUT_STATUS_FLOW: Record<string, string[]> = {
  SCHEDULED: ['IN_TRANSIT', 'PAID', 'FAILED', 'CANCELLED'],
  PENDING: ['IN_TRANSIT', 'PAID', 'FAILED', 'CANCELLED'],
  IN_TRANSIT: ['PAID', 'FAILED', 'CANCELLED'],
  PAID_PENDING: ['PAID', 'FAILED'],
  FAILED: ['IN_TRANSIT', 'SCHEDULED', 'CANCELLED'],
  PAID: [],
  CANCELLED: [],
};

export function canTransition(from: string | null | undefined, to: string): boolean {
  const key = String(from || '').toUpperCase();
  const next = String(to || '').toUpperCase();
  if (!key || key === next) return true;
  return (PAYOUT_STATUS_FLOW[key] || []).includes(next);
}
