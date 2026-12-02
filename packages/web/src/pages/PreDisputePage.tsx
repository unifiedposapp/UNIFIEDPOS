import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { BellRing, Clock, Download, Play } from 'lucide-react';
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
  ghostButton,
  inputClass,
  primaryButton,
} from '../components/GlobalUi';

/**
 * Pre-dispute alerts (Ethoca / Verifi / RDR / VROL).
 *
 * The whole point of the program is that an alert is cheaper than a chargeback, so
 * this screen leads with the money that was saved rather than the inbox. Matching
 * and the refund verdict are recomputed by the server every time an alert is
 * opened, so what the list says and what the apply button does can never drift.
 */

const STATUSES = ['OPEN', 'ACTIONED', 'EXPIRED', 'RESOLVED'];
const ACTIONS = ['NONE', 'REFUND', 'CANCEL_SUBSCRIPTION', 'REPRESENT', 'ACCEPT', 'SEND_EVIDENCE', 'NO_ACTION'];
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  OPEN: 'warn', ACTIONED: 'good', EXPIRED: 'bad', RESOLVED: 'good',
};
const CONFIDENCE_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  EXACT: 'good', HIGH: 'good', MEDIUM: 'warn', LOW: 'bad', NONE: 'bad',
};

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const shortTime = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

export default function PreDisputePage() {
  const [rows, setRows] = useState<any[]>([]);
  const [overview, setOverview] = useState<any>(null);
  const [expiring, setExpiring] = useState<any[]>([]);
  const [expiringHours, setExpiringHours] = useState('24');
  const [detail, setDetail] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [filters, setFilters] = useState({ status: 'OPEN', provider: '', alertType: '' });
  const [showIngest, setShowIngest] = useState(false);
  const [ingest, setIngest] = useState({
    provider: 'ETHOCA',
    body: '[\n  {"transaction_id":"txn_1B2C3D","arn":"74212345678901234567890","amount":"84.20","currency":"USD","last4":"4242","case_type":"Fraud","created":"2026-11-25T10:12:00Z"}\n]',
  });
  const [linkForm, setLinkForm] = useState({ paymentId: '' });
  const [actionForm, setActionForm] = useState({ action: 'ACCEPT', note: '' });
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (log.length && logRef.current) logRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [log.length]);

  const note = useCallback((line: string) => {
    setLog((l) => [line, ...l].slice(0, 20));
  }, []);

  const run = useCallback(async (key: string, fn: () => Promise<any>): Promise<any> => {
    setBusy(key);
    const data = await call(fn, setError);
    setBusy(null);
    return data;
  }, []);

  const load = useCallback(async () => {
    const [list, o, soon] = await Promise.all([
      run('queue', () => api.getPreDisputeAlerts({
        status: filters.status || undefined,
        provider: filters.provider || undefined,
        alertType: filters.alertType || undefined,
        limit: '120',
      })),
      run('overview', () => api.getPreDisputeOverview()),
      run('expiring', () => api.getExpiringPreDisputeAlerts(Number(expiringHours) || 24)),
    ]);
    setRows(Array.isArray(list) ? list : list?.rows || []);
    setOverview(o);
    setExpiring(soon?.rows || []);
  }, [run, filters.status, filters.provider, filters.alertType, expiringHours]);

  useEffect(() => { load(); }, [load]);

  const openAlert = async (id: string) => {
    const data = await run(`detail:${id}`, () => api.getPreDisputeAlert(id));
    setDetail(data);
    setLinkForm({ paymentId: '' });
    // Pre-fill the handler with whatever the verdict just recommended.
    setActionForm({ action: data?.decision?.action || data?.action || 'ACCEPT', note: '' });
  };

  const ingestFeed = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(ingest.body);
    } catch {
      setError('The provider feed must be valid JSON — an array of alert bodies, or one body.');
      return;
    }
    const alerts = Array.isArray(parsed) ? parsed : [parsed];
    if (!alerts.length) { setError('That feed has no alerts in it.'); return; }
    const data = await run('ingest', () => api.ingestPreDisputeAlert({ provider: ingest.provider, alerts }));
    if (data) {
      note(`Ingested ${data.stored?.length ?? 0} new ${ingest.provider} alert(s), skipped ${data.skipped?.length ?? 0} already on file.`);
      load();
    }
  };

  const sweep = async () => {
    const data = await run('sweep', () => api.sweepPreDisputeAlerts());
    if (data) {
      note(`Swept the queue: ${data.expired} unanswered alert(s) expired, ${data.remainingOpen} still open.`);
      load();
    }
  };

  const link = async (paymentId: string) => {
    if (!detail?.id) return;
    if (!paymentId.trim()) { setError('Give the payment id the alert belongs to.'); return; }
    const data = await run(`link:${detail.id}`, () => api.linkPreDisputeAlert(detail.id, { paymentId: paymentId.trim() }));
    if (data) {
      note(`Alert linked to payment ${paymentId.trim().slice(0, 8)}; the verdict has been recomputed.`);
      openAlert(detail.id);
      load();
    }
  };

  const recordAction = async () => {
    if (!detail?.id) return;
    const payload: Record<string, unknown> = { action: actionForm.action };
    if (actionForm.note.trim()) payload.note = actionForm.note.trim();
    const data = await run(`action:${detail.id}`, () => api.actOnPreDisputeAlert(detail.id, payload));
    if (data) {
      note(`Recorded “${data.actionLabel || actionForm.action}” on the alert.`);
      openAlert(detail.id);
      load();
    }
  };

  const apply = async () => {
    if (!detail?.id) return;
    const data = await run(`apply:${detail.id}`, () => api.applyPreDisputeAlert(detail.id));
    if (data) {
      note(`Refunded ${money(data.decision?.amount)} (refund ${String(data.refundId || '').slice(0, 8)}) and avoided a chargeback — ${money(data.decision?.savings)} in fees and ratio impact${data.cancelledSubscription ? ', subscription cancelled' : ''}.`);
      openAlert(detail.id);
      load();
    }
  };

  const eff = overview?.effectiveness;
  const policy = overview?.policy;
  const types: string[] = overview?.types || [];
  const providers: string[] = overview?.providers || ['ETHOCA', 'VERIFI_ALERTS', 'VERIFI_RDR', 'VROL', 'ACQUIRER_RDR'];
  const typeLabels = overview?.labels?.types || {};
  const decision = detail?.decision;

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Pre-dispute alerts"
        subtitle="Retrieval requests, fraud alerts and rapid-dispute resolutions from the networks — matched to a payment, priced against a chargeback, and refundable in one click."
        actions={
          <>
            <button className={ghostButton} onClick={() => setShowIngest((v) => !v)}><Download size={14} className="inline -mt-0.5 mr-1" />Push a provider feed</button>
            <button className={primaryButton} onClick={sweep} disabled={busy === 'sweep'}>
              <Clock size={14} className="inline -mt-0.5 mr-1" />{busy === 'sweep' ? 'Sweeping…' : 'Sweep expired'}
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Open alerts" value={overview?.open ?? 0} hint={`${money(overview?.openValue)} face value`} tone={overview?.overdue ? 'warn' : 'default'} />
        <Stat label="Expiring < 24h" value={overview?.expiringSoon ?? 0} tone={overview?.expiringSoon ? 'warn' : 'good'} hint="respond-by inside a day" />
        <Stat label="Overdue" value={overview?.overdue ?? 0} tone={overview?.overdue ? 'bad' : 'good'} hint="window already passed" />
        <Stat label="Interception rate" value={eff ? `${money(eff.interceptionRate)}%` : '—'} tone="good" hint={`${eff?.actioned ?? 0} of ${eff?.alerts ?? 0} handled`} />
        <Stat label="Fees avoided" value={money(eff?.feesAvoided)} tone="good" hint={`${eff?.ratioImpactAvoided ?? 0} chargebacks not counted`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {showIngest && (
        <Card title="Push a provider feed" icon={<Download size={18} />} actions={<Badge tone="info">max 200 per call</Badge>}>
          <div className="grid gap-3 md:grid-cols-[200px_1fr]">
            <Field label="Provider" hint="the parser is chosen here">
              <select className={inputClass} value={ingest.provider} onChange={(e) => setIngest({ ...ingest, provider: e.target.value })}>
                {providers.map((p) => <option key={p}>{p}</option>)}
              </select>
            </Field>
            <Field label="Alert bodies (JSON array or single object)">
              <textarea className={inputClass + ' font-mono text-xs'} rows={7} value={ingest.body} onChange={(e) => setIngest({ ...ingest, body: e.target.value })} />
            </Field>
          </div>
          <p className="mt-2 text-xs text-gray-500">
            Alerts are idempotent on the network reference, so replaying a feed the provider already retried is safe. The live webhook
            (<span className="font-mono">POST /api/pre-dispute/webhook/:provider</span>) needs <span className="font-mono">PREDISPUTE_WEBHOOK_SECRET</span> and
            rejects an unsigned body rather than trusting it.
          </p>
          <button className={primaryButton + ' mt-3'} onClick={ingestFeed} disabled={busy === 'ingest'}>{busy === 'ingest' ? 'Ingesting…' : 'Ingest alerts'}</button>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Program effectiveness" icon={<BellRing size={18} />}>
          {eff ? (
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              <div><div className="text-xs text-gray-500">Alerts received</div><div className="font-semibold">{eff.alerts}</div></div>
              <div><div className="text-xs text-gray-500">Actioned</div><div className="font-semibold">{eff.actioned}</div></div>
              <div><div className="text-xs text-gray-500">Auto-refunded</div><div className="font-semibold">{eff.refunded}</div></div>
              <div><div className="text-xs text-gray-500">Resolved without refund</div><div className="font-semibold">{eff.resolvedWithoutRefund}</div></div>
              <div><div className="text-xs text-gray-500">Expired unanswered</div><div className="font-semibold">{eff.expired}</div></div>
              <div><div className="text-xs text-gray-500">Refund rate</div><div className="font-semibold">{money(eff.refundRate)}%</div></div>
              <div><div className="text-xs text-gray-500">Chargebacks after alerts</div><div className="font-semibold">{eff.chargebacksAfterAlerts}</div></div>
              <div><div className="text-xs text-gray-500">Chargeback value</div><div className="font-semibold">{money(eff.chargebackValue)}</div></div>
              <div><div className="text-xs text-gray-500">Chargeback fees paid</div><div className="font-semibold">{money(eff.feesPaid)}</div></div>
            </div>
          ) : <Empty>No alerts on file yet, so there is nothing to measure.</Empty>}
          {policy && (
            <p className="mt-4 text-xs text-gray-500">
              Auto-refund at or below {money(policy.autoRefundThreshold)}, hard cap {money(policy.hardCap)} (above that it is always human review).
              RDR refunded: {policy.refundOnRdr ? 'yes' : 'no — the network already resolved it'}. Subscription alerts also cancel the cycle: {policy.cancelOnSubscription ? 'yes' : 'no'}.
              Chargeback fee assumed {money(policy.chargebackFee)}, per-alert fee {money(policy.alertFee)}.
            </p>
          )}
        </Card>

        <Card title={`Expiring within ${expiringHours}h`} icon={<Clock size={18} />}>
          {expiring.length === 0 ? (
            <Empty>Nothing is about to lapse. An unanswered alert that passes its respond-by date becomes a chargeback the network counts.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <Table head={<tr><Th>Reference</Th><Th>Type</Th><Th>Amount</Th><Th>Respond by</Th></tr>}>
                {expiring.map((a) => (
                  <tr key={a.id} className="cursor-pointer" onClick={() => openAlert(a.id)}>
                    <Td className="font-mono text-xs">{a.networkRef || a.providerRef || a.id.slice(0, 8)}</Td>
                    <Td className="text-xs">{a.typeLabel || typeLabels[a.alertType] || a.alertType}</Td>
                    <Td>{money(a.amount)}</Td>
                    <Td className={a.respondBy && new Date(a.respondBy).getTime() < Date.now() ? 'text-red-600' : ''}>{shortTime(a.respondBy)}</Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
          <div className="mt-3 flex items-center gap-2">
            <input className={inputClass + ' w-24'} inputMode="numeric" value={expiringHours} onChange={(e) => setExpiringHours(e.target.value)} aria-label="Hours" />
            <span className="text-xs text-gray-500">hours ahead</span>
          </div>
        </Card>
      </div>

      <Card
        title="Alert queue"
        icon={<BellRing size={18} />}
        actions={
          <div className="flex items-center gap-2">
            <select className={inputClass} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} aria-label="Filter by status">
              <option value="">Any status</option>
              {STATUSES.map((s) => <option key={s}>{s}</option>)}
            </select>
            <select className={inputClass} value={filters.provider} onChange={(e) => setFilters({ ...filters, provider: e.target.value })} aria-label="Filter by provider">
              <option value="">All providers</option>
              {providers.map((p) => <option key={p}>{p}</option>)}
            </select>
            <select className={inputClass} value={filters.alertType} onChange={(e) => setFilters({ ...filters, alertType: e.target.value })} aria-label="Filter by alert type">
              <option value="">All types</option>
              {types.map((t) => <option key={t}>{typeLabels[t] || t}</option>)}
            </select>
          </div>
        }
      >
        {rows.length === 0 ? (
          <Empty>No alerts match this view. Push a provider feed above, or wait for the webhook.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Reference</Th><Th>Provider / type</Th><Th>Amount</Th><Th>Card</Th><Th>Received</Th><Th>Respond by</Th><Th>Action</Th><Th>Status</Th></tr>}>
              {rows.map((a) => {
                const late = a.respondBy && new Date(a.respondBy).getTime() < Date.now();
                return (
                  <tr key={a.id} className={`cursor-pointer ${detail?.id === a.id ? 'bg-amber-50' : ''}`} onClick={() => openAlert(a.id)}>
                    <Td className="font-mono text-xs">{a.networkRef || a.providerRef || a.id.slice(0, 8)}</Td>
                    <Td className="text-xs">{a.provider}<br />{a.typeLabel || typeLabels[a.alertType] || a.alertType}</Td>
                    <Td>{money(a.amount)} {a.currency}</Td>
                    <Td className="font-mono text-xs">{a.last4 ? `•••• ${a.last4}` : '—'}</Td>
                    <Td className="text-xs">{shortTime(a.receivedAt)}</Td>
                    <Td className={`text-xs ${late ? 'text-red-600' : ''}`}>{shortTime(a.respondBy)}</Td>
                    <Td className="text-xs">{a.action && a.action !== 'NONE' ? (a.actionLabel || a.action) : '—'}{a.autoRefundEligible ? <Badge tone="good">auto-refundable</Badge> : null}</Td>
                    <Td><Badge tone={STATUS_TONES[String(a.status).toUpperCase()] || 'info'}>{a.status}</Badge></Td>
                  </tr>
                );
              })}
            </Table>
          </div>
        )}
      </Card>

      {detail && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card
            title={`Alert ${detail.networkRef || detail.providerRef || detail.id.slice(0, 8)}`}
            icon={<BellRing size={18} />}
            actions={<Badge tone={STATUS_TONES[String(detail.status).toUpperCase()] || 'info'}>{detail.status}</Badge>}
          >
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              <div><div className="text-xs text-gray-500">Provider</div><div className="font-semibold">{detail.provider}</div></div>
              <div><div className="text-xs text-gray-500">Type</div><div className="font-semibold">{detail.typeLabel || detail.alertType}</div></div>
              <div><div className="text-xs text-gray-500">Amount</div><div className="font-semibold">{money(detail.amount)} {detail.currency}</div></div>
              <div><div className="text-xs text-gray-500">ARN</div><div className="font-mono text-xs">{detail.rawPayload?.arn || detail.rawPayload?.acquirerReferenceNumber || '—'}</div></div>
              <div><div className="text-xs text-gray-500">Reason code</div><div className="font-semibold">{detail.rawPayload?.reason_code || detail.rawPayload?.case_type || '—'}</div></div>
              <div>
                <div className="text-xs text-gray-500">Deadline</div>
                <div className={`font-semibold ${detail.deadlineRemainingHours != null && detail.deadlineRemainingHours < 0 ? 'text-red-600' : ''}`}>
                  {detail.deadlineRemainingHours == null ? 'no respond-by date' : detail.deadlineRemainingHours < 0 ? `${Math.abs(detail.deadlineRemainingHours)}h overdue` : `${detail.deadlineRemainingHours}h left`}
                </div>
              </div>
              {detail.paymentId && <div><div className="text-xs text-gray-500">Linked payment</div><div className="font-mono text-xs">{detail.paymentId}</div></div>}
              {detail.refundedPaymentId && <div><div className="text-xs text-gray-500">Refund</div><div className="font-mono text-xs">{detail.refundedPaymentId}</div></div>}
            </div>

            <div className="mt-4 border-t pt-4">
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Match</div>
              <p className="mt-1 text-sm">
                <Badge tone={CONFIDENCE_TONES[detail.match?.confidence] || 'info'}>{detail.match?.confidence || 'NONE'}</Badge>{' '}
                <span className="text-gray-600">{detail.match?.reason}</span>
              </p>
              {(detail.match?.candidates || []).length > 0 && (
                <div className="mt-2 space-y-1">
                  {detail.match.candidates.slice(0, 5).map((c: any) => (
                    <div key={c.paymentId} className="flex items-center justify-between rounded-lg border border-gray-200 px-2 py-1 text-xs">
                      <span className="font-mono">{c.paymentId}</span>
                      <span className="text-gray-500">{c.score} — {c.why}</span>
                      <button className={ghostButton} onClick={() => link(c.paymentId)} disabled={busy === `link:${detail.id}`}>Link</button>
                    </div>
                  ))}
                </div>
              )}
              <div className="mt-3 flex items-end gap-2">
                <Field label="Link a payment by id">
                  <input className={inputClass + ' font-mono text-xs'} value={linkForm.paymentId} onChange={(e) => setLinkForm({ paymentId: e.target.value })} placeholder="payment id" />
                </Field>
                <button className={primaryButton} onClick={() => link(linkForm.paymentId)} disabled={busy === `link:${detail.id}`}>
                  {busy === `link:${detail.id}` ? 'Linking…' : 'Link'}
                </button>
              </div>
            </div>
          </Card>

          <Card title="Verdict & handling" icon={<Play size={18} />}>
            {decision ? (
              <div className="space-y-3">
                <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                  <div className="flex items-center gap-2">
                    <Badge tone={decision.refund ? 'good' : decision.requiresReview ? 'warn' : 'info'}>{decision.action}</Badge>
                    <span className="text-xs text-gray-500">match {decision.match}</span>
                  </div>
                  <p className="mt-2 text-sm text-gray-700">{decision.rationale}</p>
                </div>
                <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
                  <div><div className="text-xs text-gray-500">Refund</div><div className="font-semibold">{decision.refund ? 'yes' : 'no'}</div></div>
                  <div><div className="text-xs text-gray-500">Amount</div><div className="font-semibold">{money(decision.amount)}</div></div>
                  <div><div className="text-xs text-gray-500">Chargeback cost avoided</div><div className="font-semibold">{money(decision.avoided)}</div></div>
                  <div><div className="text-xs text-gray-500">Net saving</div><div className="font-semibold text-emerald-700">{money(decision.savings)}</div></div>
                </div>
                {detail.subscription && (
                  <p className="text-xs text-gray-500">
                    Subscription <span className="font-mono">{String(detail.subscription.id || '').slice(0, 8)}</span> is {detail.subscription.status}
                    {decision.cancelSubscription ? ' — applying the verdict cancels the next cycle as well.' : '.'}
                  </p>
                )}
                <button
                  className={primaryButton}
                  onClick={apply}
                  disabled={busy === `apply:${detail.id}` || !decision.refund}
                  title={decision.refund ? 'Refunds through the normal captured-payment refund path, idempotent on this alert.' : 'The verdict says do not refund — record an action instead.'}
                >
                  {busy === `apply:${detail.id}` ? 'Applying…' : 'Apply verdict (refund)'}
                </button>
              </div>
            ) : <Empty>Open an alert to recompute its verdict.</Empty>}

            <div className="mt-5 border-t pt-4">
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Record what you did</div>
              <div className="mt-2 grid gap-3 md:grid-cols-[220px_1fr]">
                <Field label="Action">
                  <select className={inputClass} value={actionForm.action} onChange={(e) => setActionForm({ ...actionForm, action: e.target.value })}>
                    {ACTIONS.map((a) => <option key={a}>{a}</option>)}
                  </select>
                </Field>
                <Field label="Note (optional)" hint="kept on the audit trail next to the alert">
                  <input className={inputClass} value={actionForm.note} onChange={(e) => setActionForm({ ...actionForm, note: e.target.value })} placeholder="Called the customer, they withdrew the claim" />
                </Field>
              </div>
              <button className={ghostButton + ' mt-3'} onClick={recordAction} disabled={busy === `action:${detail.id}`}>
                {busy === `action:${detail.id}` ? 'Saving…' : 'Save action'}
              </button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
