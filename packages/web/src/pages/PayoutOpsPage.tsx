import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Banknote, CalendarClock, Landmark, Percent, Play, RefreshCw, ShieldCheck, Wallet } from 'lucide-react';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  PageHeader,
  Stat,
  Table,
  Td,
  Th,
  call,
  dangerButton,
  ghostButton,
  inputClass,
  primaryButton,
} from '../components/GlobalUi';

/**
 * Payout operations: the terms on which the merchant is paid, when the money
 * arrives, how fast they can buy it forward, where it lands and what the acquirer
 * is holding back. Every figure on this screen is computed by the server —
 * services/payoutPlan.ts is the single source of truth, so a quote and the payout
 * it predicts cannot disagree.
 */

const SPEEDS = ['STANDARD', 'NEXT_DAY', 'INSTANT'];
const FREQUENCIES = ['DAILY', 'WEEKLY', 'BIWEEKLY', 'MANUAL'];
const STATUSES = ['SCHEDULED', 'PENDING', 'IN_TRANSIT', 'PAID_PENDING', 'PAID', 'FAILED', 'CANCELLED', 'RETURNED'];
const IDENTITY_KINDS = ['ROUTING_ACCOUNT', 'IBAN', 'SORT_CODE_ACCOUNT', 'BSB_ACCOUNT', 'IFSC_ACCOUNT', 'CLABE', 'NUBAN'];
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  PAID: 'good', IN_TRANSIT: 'info', SCHEDULED: 'info', PENDING: 'info', PAID_PENDING: 'info',
  FAILED: 'bad', RETURNED: 'bad', CANCELLED: 'bad', HELD: 'warn', RELEASED: 'good', APPLIED: 'info',
};

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const day = (value: unknown) => (value ? new Date(String(value)).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : '—');
const stamp = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

const num = (value: unknown) => (value == null || value === '' ? undefined : Number(value));
const bool = (value: string) => value === 'true';

const EMPTY_DESTINATION = {
  label: '', country: 'US', currency: 'USD', identifierKind: 'ROUTING_ACCOUNT', identifier: '',
  bankName: '', supportsInstant: 'false', instantFeePercent: '1.5', instantFeeFixed: '0', isDefault: 'false',
};

export default function PayoutOpsPage() {
  const [policy, setPolicy] = useState<any>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [schedule, setSchedule] = useState<any>(null);
  const [runs, setRuns] = useState<any[]>([]);
  const [filters, setFilters] = useState({ status: '', from: '', to: '' });
  const [overview, setOverview] = useState<any>(null);
  const [destinations, setDestinations] = useState<any[]>([]);
  const [reserve, setReserve] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [quote, setQuote] = useState<any>(null);
  const [quoteForm, setQuoteForm] = useState({ gross: '2500', speed: '', standardDays: '2', destinationId: '' });
  const [plan, setPlan] = useState<any>(null);
  const [planForm, setPlanForm] = useState({ batchId: '', gross: '', fees: '', chargebacks: '', refunds: '', adjustments: '', speed: 'STANDARD', carried: '', destinationId: '' });
  const [destinationForm, setDestinationForm] = useState({ ...EMPTY_DESTINATION });
  const [applyForm, setApplyForm] = useState({ amount: '', disputeId: '', order: 'OLDEST_FIRST', commit: 'false' });
  const [statusForm, setStatusForm] = useState({ status: 'PAID', bankReference: '', error: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (log.length && logRef.current) logRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [log.length]);

  const note = useCallback((line: string) => setLog((l) => [line, ...l].slice(0, 20)), []);

  const run = useCallback(async (key: string, fn: () => Promise<any>): Promise<any> => {
    setBusy(key);
    const data = await call(fn, setError);
    setBusy(null);
    return data;
  }, []);

  const shapeForm = useCallback((row: any) => ({
    frequency: String(row?.frequency || 'DAILY'),
    weekday: row?.weekday == null ? '' : String(row.weekday),
    cutoffTime: String(row?.cutoffTime || '23:59'),
    cutoffTimezone: String(row?.cutoffTimezone || 'UTC'),
    destinationId: String(row?.destinationId || ''),
    instantEnabled: String(Boolean(row?.instantEnabled)),
    instantFeePercent: String(row?.instantFeePercent ?? '1.5'),
    instantFeeFixed: String(row?.instantFeeFixed ?? '0'),
    nextDayEnabled: String(Boolean(row?.nextDayEnabled)),
    nextDayFeePercent: String(row?.nextDayFeePercent ?? '0.5'),
    minimumAmount: String(row?.minimumAmount ?? '0'),
    reservePercent: String(row?.reservePercent ?? '0'),
    reserveDays: String(row?.reserveDays ?? '0'),
    reserveCap: row?.reserveCap == null ? '' : String(row.reserveCap),
    failedRetryDays: (Array.isArray(row?.failedRetryDays) ? row.failedRetryDays : [1, 2, 4]).join(','),
    holidayCalendar: JSON.stringify(row?.holidayCalendar ?? [], null, 0),
    status: String(row?.status || 'ACTIVE'),
  }), []);

  const load = useCallback(async () => {
    const [p, o, list, dest, res] = await Promise.all([
      run('policy', () => api.getPayoutPolicy()),
      run('overview', () => api.getPayoutOverview()),
      run('runs', () => api.getPayoutRuns({ status: filters.status || undefined, from: filters.from || undefined, to: filters.to || undefined, limit: '80' })),
      run('destinations', () => api.getPayoutDestinations()),
      run('reserve', () => api.getPayoutReserve()),
    ]);
    setPolicy(p);
    setForm((current) => (Object.keys(current).length ? current : shapeForm(p)));
    setSchedule(await run('schedule', () => api.getPayoutSchedule({ count: '10' })));
    setOverview(o);
    setRuns(Array.isArray(list) ? list : list?.rows || []);
    setDestinations(dest || []);
    setReserve(res);
  }, [run, shapeForm, filters.status, filters.from, filters.to]);

  useEffect(() => { load(); }, [load]);

  const savePolicy = async () => {
    let holidays: unknown;
    try {
      holidays = form.holidayCalendar.trim() ? JSON.parse(form.holidayCalendar) : [];
    } catch {
      setError('The holiday calendar must be a JSON array of {date,label}.');
      return;
    }
    if (!Array.isArray(holidays)) { setError('The holiday calendar must be an array.'); return; }
    const payload: Record<string, unknown> = {
      frequency: form.frequency,
      cutoffTime: form.cutoffTime,
      cutoffTimezone: form.cutoffTimezone,
      instantEnabled: bool(form.instantEnabled),
      instantFeePercent: Number(form.instantFeePercent || 0),
      instantFeeFixed: Number(form.instantFeeFixed || 0),
      nextDayEnabled: bool(form.nextDayEnabled),
      nextDayFeePercent: Number(form.nextDayFeePercent || 0),
      minimumAmount: Number(form.minimumAmount || 0),
      reservePercent: Number(form.reservePercent || 0),
      reserveDays: Number(form.reserveDays || 0),
      reserveCap: form.reserveCap === '' ? null : Number(form.reserveCap),
      holidayCalendar: holidays,
      failedRetryDays: form.failedRetryDays.split(',').map((v) => Number(v.trim())).filter((v) => Number.isFinite(v)),
      status: form.status,
    };
    if (form.weekday !== '') payload.weekday = Number(form.weekday);
    if (form.destinationId) payload.destinationId = form.destinationId;
    const saved = await run('savePolicy', () => api.updatePayoutPolicy(payload));
    if (saved) {
      note(`Policy saved: ${saved.frequency} payouts${saved.reservePercent ? `, ${saved.reservePercent}% held ${saved.reserveDays}d` : ', no reserve'}, ladder ${JSON.stringify(saved.ladder)}.`);
      setForm(shapeForm(saved));
      load();
    }
  };

  const runQuote = async () => {
    const payload: Record<string, unknown> = { gross: Number(quoteForm.gross || 0), standardDays: Number(quoteForm.standardDays || 2) };
    if (quoteForm.speed) payload.speed = quoteForm.speed;
    if (quoteForm.destinationId) payload.destinationId = quoteForm.destinationId;
    const data = await run('quote', () => api.quotePayoutSpeed(payload));
    if (data) {
      const best = data.quotes?.[data.recommended];
      note(`Accelerated funding quoted for ${money(payload.gross)} into ${data.destination?.label}: ${data.recommended}${best ? ` arrives ${day(best.arrivalAt)} for ${money(best.fee)}` : ' — that speed is not available on this account'}.`);
      setQuote(data);
    }
  };

  const runPlan = async () => {
    const payload: Record<string, unknown> = { speed: planForm.speed };
    if (planForm.batchId.trim()) payload.batchId = planForm.batchId.trim();
    for (const key of ['gross', 'fees', 'chargebacks', 'refunds', 'adjustments', 'carried'] as const) {
      const value = num(planForm[key]);
      if (value !== undefined) payload[key] = value;
    }
    if (planForm.destinationId) payload.destinationId = planForm.destinationId;
    const data = await run('plan', () => api.planPayoutRun(payload));
    if (data) {
      note(`Planned payout ${money(data.net)}${data.belowMinimum ? ` — below the ${money(data.minimum)} minimum, so it rolls into the next batch` : ''}${data.heldReserve ? `; ${money(data.heldReserve)} currently held back` : ''}.`);
      setPlan(data);
    }
  };

  const openRun = async (id: string) => {
    const data = await run(`detail:${id}`, () => api.getPayoutRun(id));
    setDetail(data);
    const allowed = (policy?.statusFlow?.[String(data?.status).toUpperCase()] || []).length
      ? policy.statusFlow[String(data.status).toUpperCase()]
      : ['PAID', 'FAILED', 'CANCELLED'];
    setStatusForm({ status: allowed[0], bankReference: data?.bankReference || '', error: '' });
  };

  const setStatus = async () => {
    if (!detail?.id) return;
    const payload: Record<string, unknown> = { status: statusForm.status };
    if (statusForm.bankReference.trim()) payload.bankReference = statusForm.bankReference.trim();
    if (statusForm.error.trim()) payload.error = statusForm.error.trim();
    const data = await run(`status:${detail.id}`, () => api.setPayoutRunStatus(detail.id, payload));
    if (data) {
      const retry = data.retry
        ? data.retry.giveUp ? ` Retries exhausted: ${data.retry.reason}` : ` Next automatic retry ${stamp(data.retry.nextRetryAt)}.`
        : '';
      note(`Payout booked as ${data.status}.${retry}`);
      openRun(detail.id);
      load();
    }
  };

  const retryRun = async (id: string, immediate: boolean) => {
    const data = await run(`retry:${id}`, () => api.retryPayoutRun(id, { immediate }));
    if (data) {
      note(`Retry booked: attempt ${data.verdict?.attempt} of 5, scheduled ${stamp(data.scheduledAt)}.`);
      openRun(id);
      load();
    }
  };

  const cancelRun = async (id: string) => {
    const data = await run(`cancel:${id}`, () => api.cancelPayoutRun(id, { reason: 'Cancelled from the payout console.' }));
    if (data) {
      note('Payout cancelled; any reserve hold attached to it was released rather than left orphaned.');
      openRun(id);
      load();
    }
  };

  const addDestination = async () => {
    if (!destinationForm.label.trim() || !destinationForm.identifier.trim()) {
      setError('A payout account needs a label and an identifier.');
      return;
    }
    const payload: Record<string, unknown> = {
      label: destinationForm.label.trim(),
      country: destinationForm.country.toUpperCase(),
      currency: destinationForm.currency.toUpperCase(),
      identifierKind: destinationForm.identifierKind,
      identifier: destinationForm.identifier.replace(/[\s-]/g, ''),
      supportsInstant: bool(destinationForm.supportsInstant),
      instantFeePercent: Number(destinationForm.instantFeePercent || 0),
      instantFeeFixed: Number(destinationForm.instantFeeFixed || 0),
      isDefault: bool(destinationForm.isDefault),
    };
    if (destinationForm.bankName.trim()) payload.bankName = destinationForm.bankName.trim();
    const data = await run('addDestination', () => api.createPayoutDestination(payload));
    if (data) {
      note(`Destination “${data.label}” added as ${data.status}; only the last 4 digits are kept in the audit trail.`);
      setDestinationForm({ ...EMPTY_DESTINATION });
      load();
    }
  };

  const verifyDestination = async (id: string) => {
    const data = await run(`verify:${id}`, () => api.verifyPayoutDestination(id, { note: 'Micro-deposit amounts confirmed by the merchant.' }));
    if (data) {
      note('Destination verified and ACTIVE — accelerated funding can now use it.');
      load();
    }
  };

  const makeDefault = async (id: string) => {
    const data = await run(`default:${id}`, () => api.makeDefaultPayoutDestination(id));
    if (data) {
      note(`“${data.label}” is now the default payout account.`);
      load();
    }
  };

  const sweepReserve = async () => {
    const data = await run('sweep', () => api.sweepPayoutReserve());
    if (data) {
      note(`Released ${data.released} matured hold(s) worth ${money(data.amount)}; ${money(data.exposure?.held)} still held.`);
      load();
    }
  };

  const applyReserve = async () => {
    if (!applyForm.amount) { setError('Give the amount to take out of the reserve.'); return; }
    const payload: Record<string, unknown> = {
      amount: Number(applyForm.amount),
      order: applyForm.order,
      commit: bool(applyForm.commit),
    };
    if (applyForm.disputeId.trim()) payload.disputeId = applyForm.disputeId.trim();
    const data = await run('applyReserve', () => api.applyPayoutReserve(payload));
    if (data) {
      note(`${data.covered ? `Covered ${money(data.covered)} of ${money(data.requested)}` : 'Nothing could be covered'} from the reserve${data.shortfall ? ` — ${money(data.shortfall)} still owed by the bank` : ''}${data.committed ? ' and booked against the holds.' : ' (dry run, nothing booked).'}`);
      load();
    }
  };

  const health = overview?.health;
  const exposure = reserve?.exposure || overview?.reserve;
  const flow: Record<string, string[]> = policy?.statusFlow || {};

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Payout operations"
        subtitle="Funding schedule, accelerated payout quotes, bank destinations, the retry ladder and the rolling reserve — the cash-flow side of taking cards."
        actions={
          <>
            <button className={ghostButton} onClick={sweepReserve} disabled={busy === 'sweep'}>
              <RefreshCw size={14} className="inline -mt-0.5 mr-1" />{busy === 'sweep' ? 'Sweeping…' : 'Release matured holds'}
            </button>
            <button className={primaryButton} onClick={savePolicy} disabled={busy === 'savePolicy'}>
              {busy === 'savePolicy' ? 'Saving…' : 'Save payout policy'}
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Next payout" value={day(overview?.next)} hint={`${runs.length} runs in view`} tone={policy?.status === 'PAUSED' ? 'warn' : 'default'} />
        <Stat label="Awaiting funds" value={money(overview?.pending)} hint="scheduled, in transit or pending" />
        <Stat label="On-time rate" value={health ? `${money(health.onTimeRate)}%` : '—'} tone={health && health.onTimeRate >= 95 ? 'good' : 'warn'} hint={health ? `avg delay ${health.averageDelayDays}d, worst ${health.longestDelayDays}d` : ''} />
        <Stat label="Effective payout fee" value={health ? `${Number(health.effectivePercent ?? 0).toFixed(3)}%` : '—'} hint={`${money(health?.fees)} fees on ${money(health?.volume)} paid`} />
        <Stat label="Reserve held" value={money(exposure?.held)} tone={exposure?.overdue ? 'bad' : 'default'} hint={`${money(exposure?.dueSoon)} due soon, ${money(exposure?.overdue)} overdue`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Payout policy" icon={<Percent size={18} />} actions={<Badge tone={form.status === 'PAUSED' ? 'warn' : 'good'}>{form.status || 'ACTIVE'}</Badge>}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Frequency">
              <select className={inputClass} value={form.frequency || 'DAILY'} onChange={(e) => setForm({ ...form, frequency: e.target.value })}>
                {FREQUENCIES.map((f) => <option key={f}>{f}</option>)}
              </select>
            </Field>
            <Field label="Weekday" hint="0 = Sunday"><input className={inputClass} inputMode="numeric" value={form.weekday ?? ''} onChange={(e) => setForm({ ...form, weekday: e.target.value })} /></Field>
            <Field label="Cutoff" hint="HH:mm"><input className={inputClass} value={form.cutoffTime || ''} onChange={(e) => setForm({ ...form, cutoffTime: e.target.value })} /></Field>
            <Field label="Cutoff timezone"><input className={inputClass} value={form.cutoffTimezone || ''} onChange={(e) => setForm({ ...form, cutoffTimezone: e.target.value })} /></Field>
            <Field label="Default destination">
              <select className={inputClass} value={form.destinationId || ''} onChange={(e) => setForm({ ...form, destinationId: e.target.value })}>
                <option value="">Auto-pick</option>
                {destinations.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              </select>
            </Field>
            <Field label="Minimum payout"><input className={inputClass} inputMode="decimal" value={form.minimumAmount ?? ''} onChange={(e) => setForm({ ...form, minimumAmount: e.target.value })} /></Field>
            <Field label="Instant funding">
              <select className={inputClass} value={form.instantEnabled || 'false'} onChange={(e) => setForm({ ...form, instantEnabled: e.target.value })}>
                <option value="false">Off</option><option value="true">On</option>
              </select>
            </Field>
            <Field label="Instant fee %"><input className={inputClass} inputMode="decimal" value={form.instantFeePercent ?? ''} onChange={(e) => setForm({ ...form, instantFeePercent: e.target.value })} /></Field>
            <Field label="Instant fee fixed"><input className={inputClass} inputMode="decimal" value={form.instantFeeFixed ?? ''} onChange={(e) => setForm({ ...form, instantFeeFixed: e.target.value })} /></Field>
            <Field label="Next-day funding">
              <select className={inputClass} value={form.nextDayEnabled || 'false'} onChange={(e) => setForm({ ...form, nextDayEnabled: e.target.value })}>
                <option value="false">Off</option><option value="true">On</option>
              </select>
            </Field>
            <Field label="Next-day fee %"><input className={inputClass} inputMode="decimal" value={form.nextDayFeePercent ?? ''} onChange={(e) => setForm({ ...form, nextDayFeePercent: e.target.value })} /></Field>
            <Field label="Retry ladder (days)"><input className={inputClass} value={form.failedRetryDays ?? ''} onChange={(e) => setForm({ ...form, failedRetryDays: e.target.value })} /></Field>
            <Field label="Reserve %"><input className={inputClass} inputMode="decimal" value={form.reservePercent ?? ''} onChange={(e) => setForm({ ...form, reservePercent: e.target.value })} /></Field>
            <Field label="Reserve days"><input className={inputClass} inputMode="numeric" value={form.reserveDays ?? ''} onChange={(e) => setForm({ ...form, reserveDays: e.target.value })} /></Field>
            <Field label="Reserve cap" hint="blank = uncapped"><input className={inputClass} inputMode="decimal" value={form.reserveCap ?? ''} onChange={(e) => setForm({ ...form, reserveCap: e.target.value })} /></Field>
          </div>
          <Field label="Holidays (JSON)" hint="dates a payout rolls forward over"><input className={inputClass + ' font-mono text-xs'} value={form.holidayCalendar ?? ''} onChange={(e) => setForm({ ...form, holidayCalendar: e.target.value })} /></Field>
          {policy?.ladder && <p className="mt-2 text-xs text-gray-500">Current ladder: {JSON.stringify(policy.ladder)} days between attempts, then a human. Permanent bank rejections skip the ladder entirely.</p>}
        </Card>

        <Card title="Upcoming schedule" icon={<CalendarClock size={18} />}>
          {!schedule || !schedule.dates?.length ? (
            <Empty>{policy?.configured === false ? 'No policy saved yet — the platform default is daily with no reserve.' : 'This policy is manual: payouts are created by an operator, not scheduled.'}</Empty>
          ) : (
            <div className="overflow-x-auto">
              <Table head={<tr><Th>#</Th><Th>Scheduled</Th><Th>Actually pays</Th><Th>Business day</Th></tr>}>
                {schedule.dates.slice(0, 10).map((d: any, i: number) => (
                  <tr key={`${d.date}-${i}`}>
                    <Td>{i + 1}</Td>
                    <Td>{day(d.date)}</Td>
                    <Td className={d.rolledTo ? 'text-amber-700' : ''}>{d.rolledTo ? `${day(d.rolledTo)} (rolled)` : day(d.date)}</Td>
                    <Td><Badge tone={d.businessDay ? 'good' : 'warn'}>{d.businessDay ? 'yes' : 'no'}</Badge></Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
          {(schedule?.skipped || []).length > 0 && (
            <ul className="mt-3 space-y-1 text-xs text-gray-500">
              {schedule.skipped.slice(0, 5).map((s: any, i: number) => (
                <li key={i}>{day(s.date)} — {s.reason}</li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-gray-500">{schedule?.note}</p>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Accelerated funding quote" icon={<Wallet size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Gross to pay out"><input className={inputClass} inputMode="decimal" value={quoteForm.gross} onChange={(e) => setQuoteForm({ ...quoteForm, gross: e.target.value })} /></Field>
            <Field label="Standard arrival (days)"><input className={inputClass} inputMode="numeric" value={quoteForm.standardDays} onChange={(e) => setQuoteForm({ ...quoteForm, standardDays: e.target.value })} /></Field>
            <Field label="Speed">
              <select className={inputClass} value={quoteForm.speed} onChange={(e) => setQuoteForm({ ...quoteForm, speed: e.target.value })}>
                <option value="">All speeds</option>
                {SPEEDS.map((s) => <option key={s}>{s}</option>)}
              </select>
            </Field>
            <Field label="Destination">
              <select className={inputClass} value={quoteForm.destinationId} onChange={(e) => setQuoteForm({ ...quoteForm, destinationId: e.target.value })}>
                <option value="">Auto-pick</option>
                {destinations.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              </select>
            </Field>
          </div>
          <button className={primaryButton + ' mt-3'} onClick={runQuote} disabled={busy === 'quote'}>{busy === 'quote' ? 'Quoting…' : 'Quote speeds'}</button>
          {quote && (
            <div className="mt-4 overflow-x-auto">
              <Table head={<tr><Th>Speed</Th><Th>Available</Th><Th>Fee</Th><Th>Net paid</Th><Th>Arrives</Th></tr>}>
                {SPEEDS.filter((s) => quote.quotes?.[s]).map((s) => {
                  const q = quote.quotes[s];
                  return (
                    <tr key={s}>
                      <Td className="font-medium">{s}{quote.recommended === s ? <Badge tone="good">best</Badge> : null}</Td>
                      <Td>{q.available ? <Badge tone="good">yes</Badge> : <span title={q.unavailableReason}><Badge tone="bad">{q.unavailableReason || 'no'}</Badge></span>}</Td>
                      <Td>{money(q.fee)}{q.percent ? ` (${q.percent}%${q.fixed ? ` + ${money(q.fixed)}` : ''})` : ''}</Td>
                      <Td>{money(q.net)}</Td>
                      <Td>{q.arrivalAt ? `${day(q.arrivalAt)} (${q.arrivalInDays}d)` : `${q.arrivalInDays}d`}</Td>
                    </tr>
                  );
                })}
              </Table>
              <p className="mt-2 text-xs text-gray-500">Quoted against {quote.destination?.label}{quote.destination?.supportsInstant ? '' : ' — this account does not support instant, so only next-day is offered'}.</p>
            </div>
          )}
        </Card>

        <Card title="Payout dry run" icon={<Play size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Settlement batch" hint="blank = plan all unsettled volume"><input className={inputClass + ' font-mono text-xs'} value={planForm.batchId} onChange={(e) => setPlanForm({ ...planForm, batchId: e.target.value })} /></Field>
            <Field label="Gross" hint="overrides the batch"><input className={inputClass} inputMode="decimal" value={planForm.gross} onChange={(e) => setPlanForm({ ...planForm, gross: e.target.value })} /></Field>
            <Field label="Processing fees"><input className={inputClass} inputMode="decimal" value={planForm.fees} onChange={(e) => setPlanForm({ ...planForm, fees: e.target.value })} /></Field>
            <Field label="Chargebacks"><input className={inputClass} inputMode="decimal" value={planForm.chargebacks} onChange={(e) => setPlanForm({ ...planForm, chargebacks: e.target.value })} /></Field>
            <Field label="Refunds"><input className={inputClass} inputMode="decimal" value={planForm.refunds} onChange={(e) => setPlanForm({ ...planForm, refunds: e.target.value })} /></Field>
            <Field label="Adjustments"><input className={inputClass} inputMode="decimal" value={planForm.adjustments} onChange={(e) => setPlanForm({ ...planForm, adjustments: e.target.value })} /></Field>
            <Field label="Carried from last batch"><input className={inputClass} inputMode="decimal" value={planForm.carried} onChange={(e) => setPlanForm({ ...planForm, carried: e.target.value })} /></Field>
            <Field label="Speed">
              <select className={inputClass} value={planForm.speed} onChange={(e) => setPlanForm({ ...planForm, speed: e.target.value })}>
                {SPEEDS.map((s) => <option key={s}>{s}</option>)}
              </select>
            </Field>
          </div>
          <button className={primaryButton + ' mt-3'} onClick={runPlan} disabled={busy === 'plan'}>{busy === 'plan' ? 'Planning…' : 'Plan the payout'}</button>
          {plan && (
            <div className="mt-4 space-y-1 text-sm">
              {(plan.breakdown || []).map((row: any, i: number) => (
                <div key={i} className="flex justify-between border-b border-dashed py-1">
                  <span className="text-gray-600">{row.label}</span><span className="font-mono">{money(row.amount)}</span>
                </div>
              ))}
              <div className="flex justify-between pt-1 font-semibold"><span>Net payout</span><span>{money(plan.net)}</span></div>
              <div className="flex justify-between text-xs text-gray-500"><span>Scheduled {stamp(plan.scheduledFor)} · arrives {stamp(plan.arrivalAt)}</span><span>{plan.reserveWithheld ? `reserve ${money(plan.reserveWithheld)} released ${stamp(plan.reserveReleaseAt)}` : 'no reserve withheld'}</span></div>
              {(plan.notes || []).map((text: string, i: number) => (
                <p key={i} className="text-xs text-amber-700">{text}</p>
              ))}
              {plan.belowMinimum && <p className="text-xs text-red-600">Below the {money(plan.minimum)} minimum: {money(plan.roll?.payNow)} pays out now, {money(plan.roll?.carried)} carries into the next batch rather than being cancelled.</p>}
            </div>
          )}
        </Card>
      </div>

      <Card title="Bank destinations" icon={<Landmark size={18} />}>
        <div className="grid gap-3 md:grid-cols-6">
          <Field label="Label"><input className={inputClass} value={destinationForm.label} onChange={(e) => setDestinationForm({ ...destinationForm, label: e.target.value })} placeholder="Business checking" /></Field>
          <Field label="Kind">
            <select className={inputClass} value={destinationForm.identifierKind} onChange={(e) => setDestinationForm({ ...destinationForm, identifierKind: e.target.value })}>
              {IDENTITY_KINDS.map((k) => <option key={k}>{k}</option>)}
            </select>
          </Field>
          <Field label="Identifier"><input className={inputClass + ' font-mono text-xs'} value={destinationForm.identifier} onChange={(e) => setDestinationForm({ ...destinationForm, identifier: e.target.value })} placeholder="021000021 123456789" /></Field>
          <Field label="Country"><input className={inputClass} maxLength={2} value={destinationForm.country} onChange={(e) => setDestinationForm({ ...destinationForm, country: e.target.value.toUpperCase() })} /></Field>
          <Field label="Currency"><input className={inputClass} maxLength={3} value={destinationForm.currency} onChange={(e) => setDestinationForm({ ...destinationForm, currency: e.target.value.toUpperCase() })} /></Field>
          <Field label="Bank name"><input className={inputClass} value={destinationForm.bankName} onChange={(e) => setDestinationForm({ ...destinationForm, bankName: e.target.value })} /></Field>
          <Field label="Supports instant">
            <select className={inputClass} value={destinationForm.supportsInstant} onChange={(e) => setDestinationForm({ ...destinationForm, supportsInstant: e.target.value })}>
              <option value="false">No</option><option value="true">Yes</option>
            </select>
          </Field>
          <Field label="Instant %"><input className={inputClass} inputMode="decimal" value={destinationForm.instantFeePercent} onChange={(e) => setDestinationForm({ ...destinationForm, instantFeePercent: e.target.value })} /></Field>
          <Field label="Instant fixed"><input className={inputClass} inputMode="decimal" value={destinationForm.instantFeeFixed} onChange={(e) => setDestinationForm({ ...destinationForm, instantFeeFixed: e.target.value })} /></Field>
          <Field label="Make default">
            <select className={inputClass} value={destinationForm.isDefault} onChange={(e) => setDestinationForm({ ...destinationForm, isDefault: e.target.value })}>
              <option value="false">No</option><option value="true">Yes</option>
            </select>
          </Field>
        </div>
        <button className={primaryButton + ' mt-3'} onClick={addDestination} disabled={busy === 'addDestination'}>
          {busy === 'addDestination' ? 'Adding…' : 'Add destination'}
        </button>
        {destinations.length === 0 ? (
          <Empty>No payout account on file. Nothing can be paid out until one is added and verified.</Empty>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <Table head={<tr><Th>Label</Th><Th>Account</Th><Th>Rail</Th><Th>Instant</Th><Th>Status</Th><Th>Validation</Th><Th></Th></tr>}>
              {destinations.map((d) => (
                <tr key={d.id}>
                  <Td className="font-medium">{d.label}{d.isDefault ? <Badge tone="good">default</Badge> : null}</Td>
                  <Td className="font-mono text-xs">{String(d.identifier || '').slice(0, -4) || ''}••••{String(d.identifier || '').slice(-4)}</Td>
                  <Td className="text-xs">{d.identifierKind} · {d.country}/{d.currency}</Td>
                  <Td className="text-xs">{d.supportsInstant ? `${d.instantFeePercent}%${Number(d.instantFeeFixed) ? ` + ${money(d.instantFeeFixed)}` : ''}` : '—'}</Td>
                  <Td><Badge tone={STATUS_TONES[String(d.status).toUpperCase()] || 'info'}>{d.status}</Badge></Td>
                  <Td className="text-xs">{d.check}</Td>
                  <Td>
                    <div className="flex gap-2">
                      {!d.verified && <button className={ghostButton} onClick={() => verifyDestination(d.id)} disabled={busy === `verify:${d.id}`}><ShieldCheck size={14} className="inline -mt-0.5 mr-1" />{busy === `verify:${d.id}` ? 'Verifying…' : 'Verify'}</button>}
                      {!d.isDefault && <button className={ghostButton} onClick={() => makeDefault(d.id)} disabled={busy === `default:${d.id}`}>Default</button>}
                    </div>
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>

      <Card
        title="Payout runs"
        icon={<Banknote size={18} />}
        actions={
          <div className="flex items-center gap-2">
            <select className={inputClass} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} aria-label="Filter by status">
              <option value="">Any status</option>
              {STATUSES.map((s) => <option key={s}>{s}</option>)}
            </select>
            <input type="date" className={inputClass} value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} aria-label="From" />
            <input type="date" className={inputClass} value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} aria-label="To" />
          </div>
        }
      >
        {runs.length === 0 ? (
          <Empty>No payouts in this window. A settlement batch produces one on the next scheduled date.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Scheduled</Th><Th>Amount</Th><Th>Gross</Th><Th>Fee</Th><Th>Reserve</Th><Th>Method</Th><Th>Attempts</Th><Th>Status</Th></tr>}>
              {runs.map((p) => (
                <tr key={p.id} className={`cursor-pointer ${detail?.id === p.id ? 'bg-amber-50' : ''}`} onClick={() => openRun(p.id)}>
                  <Td>{stamp(p.scheduledAt)}</Td>
                  <Td className="font-medium">{money(p.amount)}</Td>
                  <Td>{money(p.grossAmount)}</Td>
                  <Td>{money(p.fee)}</Td>
                  <Td>{p.reserveWithheld ? money(p.reserveWithheld) : '—'}</Td>
                  <Td className="text-xs">{p.method || 'ACH'}{p.currency ? ` ${p.currency}` : ''}</Td>
                  <Td className="text-xs">{p.attempts || 0}{p.nextRetryAt ? ` → ${stamp(p.nextRetryAt)}` : ''}</Td>
                  <Td><Badge tone={STATUS_TONES[String(p.status).toUpperCase()] || 'info'}>{p.status}</Badge></Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
        {(health?.stuck || []).length > 0 && (
          <p className="mt-3 text-xs text-red-600">
            Stuck payouts: {health.stuck.map((s: any) => `${String(s.id).slice(0, 8)} (${s.days}d)`).join(', ')} — nobody is waiting on the bank for these, they need a status booked.
          </p>
        )}
      </Card>

      {detail && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title={`Payout ${String(detail.id).slice(0, 8)}`} icon={<Banknote size={18} />} actions={<Badge tone={STATUS_TONES[String(detail.status).toUpperCase()] || 'info'}>{detail.status}</Badge>}>
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              <div><div className="text-xs text-gray-500">Net</div><div className="font-semibold">{money(detail.amount)}</div></div>
              <div><div className="text-xs text-gray-500">Gross</div><div className="font-semibold">{money(detail.grossAmount)}</div></div>
              <div><div className="text-xs text-gray-500">Fee</div><div className="font-semibold">{money(detail.fee)}</div></div>
              <div><div className="text-xs text-gray-500">Destination</div><div className="font-semibold">{detail.destination?.label || 'default account'}{detail.destination && !detail.destination.verified ? ' (unverified)' : ''}</div></div>
              <div><div className="text-xs text-gray-500">Scheduled / arrived</div><div className="font-semibold">{stamp(detail.scheduledAt)} → {stamp(detail.arrivalAt || detail.completedAt)}</div></div>
              <div>
                <div className="text-xs text-gray-500">Failure class</div>
                <div className="font-semibold">{detail.failureKind || '—'} <span className="text-xs text-gray-500">({detail.attemptsRemaining} attempts left)</span></div>
              </div>
            </div>
            {detail.lastError && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">Bank said: {detail.lastError}</p>}
            <p className="mt-2 text-xs text-gray-500">
              Retry ladder {JSON.stringify(detail.ladder || [])} days — attempt {detail.attempts || 0} of 5 used.
              {detail.failureKind === 'PERMANENT'
                ? ' This rejection is permanent: correct the destination, retrying cannot help.'
                : detail.failureKind === 'TRANSIENT'
                  ? ' This reads as a transient bank failure, so the ladder will retry it automatically.'
                  : ''}
            </p>
            <div className="mt-4 grid gap-3 md:grid-cols-3">
              <Field label="Book status">
                <select className={inputClass} value={statusForm.status} onChange={(e) => setStatusForm({ ...statusForm, status: e.target.value })}>
                  {(flow[String(detail.status).toUpperCase()] || STATUSES).map((s: string) => <option key={s}>{s}</option>)}
                </select>
              </Field>
              <Field label="Bank reference"><input className={inputClass} value={statusForm.bankReference} onChange={(e) => setStatusForm({ ...statusForm, bankReference: e.target.value })} /></Field>
              <Field label="Error text" hint="drives the retry ladder"><input className={inputClass} value={statusForm.error} onChange={(e) => setStatusForm({ ...statusForm, error: e.target.value })} placeholder="INSUFFICIENT_FUNDS" /></Field>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button className={primaryButton} onClick={setStatus} disabled={busy === `status:${detail.id}`}>{busy === `status:${detail.id}` ? 'Booking…' : 'Book status'}</button>
              {['FAILED', 'RETURNED'].includes(String(detail.status).toUpperCase()) && (
                <>
                  <button className={ghostButton} onClick={() => retryRun(detail.id, false)} disabled={busy === `retry:${detail.id}`}>
                    <RefreshCw size={14} className="inline -mt-0.5 mr-1" />{busy === `retry:${detail.id}` ? 'Retrying…' : 'Retry on ladder'}
                  </button>
                  <button className={ghostButton} onClick={() => retryRun(detail.id, true)} disabled={busy === `retry:${detail.id}`}>Retry now</button>
                </>
              )}
              {(flow[String(detail.status).toUpperCase()] || []).includes('CANCELLED') && (
                <button className={dangerButton} onClick={() => cancelRun(detail.id)} disabled={busy === `cancel:${detail.id}`}>{busy === `cancel:${detail.id}` ? 'Cancelling…' : 'Cancel payout'}</button>
              )}
            </div>
          </Card>

          <Card title="Rolling reserve" icon={<ShieldCheck size={18} />}>
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <div><div className="text-xs text-gray-500">Held</div><div className="font-semibold">{money(exposure?.held)}</div></div>
              <div><div className="text-xs text-gray-500">Due within 3d</div><div className="font-semibold">{money(exposure?.dueSoon)}</div></div>
              <div><div className="text-xs text-gray-500">Overdue</div><div className={`font-semibold ${exposure?.overdue ? 'text-red-600' : ''}`}>{money(exposure?.overdue)}</div></div>
              <div><div className="text-xs text-gray-500">Released / applied</div><div className="font-semibold">{money(exposure?.released)} / {money(exposure?.applied)}</div></div>
            </div>
            {exposure?.oldest && <p className="mt-2 text-xs text-gray-500">Oldest hold dates from {day(exposure.oldest)}. {Object.keys(exposure.byReason || {}).length ? `By reason: ${Object.entries(exposure.byReason).map(([k, v]) => `${k} ${money(v)}`).join(', ')}.` : ''}</p>}
            {(reserve?.holds || []).length === 0 ? (
              <Empty>Nothing is being held back. That is the best possible answer on this screen.</Empty>
            ) : (
              <div className="mt-3 max-h-64 overflow-auto">
                <Table head={<tr><Th>Held</Th><Th>Amount</Th><Th>Reason</Th><Th>Releases</Th><Th>Status</Th></tr>}>
                  {reserve.holds.map((h: any) => (
                    <tr key={h.id}>
                      <Td>{stamp(h.heldAt)}</Td>
                      <Td className="font-medium">{money(h.amount)}</Td>
                      <Td className="text-xs">{h.reason || 'RESERVE'}{h.payoutId ? ` · payout ${String(h.payoutId).slice(0, 6)}` : ''}</Td>
                      <Td className={h.releaseAt && new Date(h.releaseAt).getTime() < Date.now() && h.status === 'HELD' ? 'text-red-600' : ''}>{stamp(h.releaseAt)}</Td>
                      <Td><Badge tone={STATUS_TONES[String(h.status).toUpperCase()] || 'info'}>{h.status}</Badge></Td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
            <div className="mt-4 border-t pt-4">
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Take a chargeback out of the reserve</div>
              <div className="mt-2 grid gap-3 md:grid-cols-4">
                <Field label="Amount"><input className={inputClass} inputMode="decimal" value={applyForm.amount} onChange={(e) => setApplyForm({ ...applyForm, amount: e.target.value })} /></Field>
                <Field label="Dispute / case id" hint="optional"><input className={inputClass + ' font-mono text-xs'} value={applyForm.disputeId} onChange={(e) => setApplyForm({ ...applyForm, disputeId: e.target.value })} /></Field>
                <Field label="Order">
                  <select className={inputClass} value={applyForm.order} onChange={(e) => setApplyForm({ ...applyForm, order: e.target.value })}>
                    <option>OLDEST_FIRST</option><option>NEWEST_FIRST</option>
                  </select>
                </Field>
                <Field label="Book it">
                  <select className={inputClass} value={applyForm.commit} onChange={(e) => setApplyForm({ ...applyForm, commit: e.target.value })}>
                    <option value="false">Dry run</option><option value="true">Commit</option>
                  </select>
                </Field>
              </div>
              <button className={ghostButton + ' mt-3'} onClick={applyReserve} disabled={busy === 'applyReserve'}>{busy === 'applyReserve' ? 'Applying…' : 'Apply against reserve'}</button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
