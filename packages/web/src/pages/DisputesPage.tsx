import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Gavel, Plus, Upload, Wand2, FileText, Send, AlertTriangle } from 'lucide-react';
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
 * Dispute inbox. A chargeback is a deadline with a form attached, so this screen
 * leads with the clock and the recommended action: triage the queue, harvest the
 * evidence the platform already holds, build the representment letter, file it,
 * and record the outcome — which also draws the loss against the rolling reserve.
 */

const NETWORKS = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY', 'OTHER'];
const STAGES = ['OPEN', 'EVIDENCE_DRAFT', 'SUBMITTED', 'RESUBMITTED', 'WON', 'LOST', 'ACCEPTED', 'EXPIRED'];
const EVIDENCE_KINDS = [
  'RECEIPT', 'DELIVERY_PROOF', 'SIGNATURE', 'INVOICE', 'TERM_SHEET', 'IP_DEVICE', 'CUSTOMER_HISTORY',
  'AVS_CVV', 'REFUND_PROOF', 'CORRECTION', 'COMMUNICATION', 'PHOTO', 'POLICY_DISCLOSURE', 'REPRESENTMENT_LETTER',
];
const ACTION_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  REPRESENT: 'good', FIX_AND_REPRESENT: 'warn', ACCEPT: 'info', ESCALATE: 'bad', WAIT: 'info',
};
const STAGE_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  OPEN: 'info', EVIDENCE_DRAFT: 'warn', SUBMITTED: 'info', RESUBMITTED: 'info', WON: 'good', LOST: 'bad', ACCEPTED: 'bad', EXPIRED: 'bad',
};
const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const EMPTY_CASE = {
  paymentId: '', caseNumber: '', network: 'VISA', reasonCode: '', reasonLabel: '',
  amount: '', currency: 'USD', fee: '15', respondBy: '', stage: 'OPEN', autoResolved: 'false', disputeId: '',
};

export default function DisputesPage() {
  const [queue, setQueue] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [policy, setPolicy] = useState<any>(null);
  const [overview, setOverview] = useState<any>(null);
  const [deadlines, setDeadlines] = useState<any[]>([]);
  const [windows, setWindows] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [packet, setPacket] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [filters, setFilters] = useState({ stage: '', network: '', overdue: '' });
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_CASE });
  const [importRows, setImportRows] = useState('[\n  {"paymentId":"…","caseNumber":"CB-1001","network":"VISA","reasonCode":"10.4","amount":84.2,"fee":15}\n]');
  const [evidenceForm, setEvidenceForm] = useState({ kind: 'DELIVERY_PROOF', title: '', detail: '', fileRef: '', included: 'true' });
  const [outcomeForm, setOutcomeForm] = useState({ stage: 'WON', note: '', recoveredAmount: '' });
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (log.length && logRef.current) logRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [log.length]);

  const run = useCallback(async (key: string, fn: () => Promise<any>): Promise<any> => {
    setBusy(key);
    const data = await call(fn, setError);
    setBusy(null);
    return data;
  }, []);

  const load = useCallback(async () => {
    const [q, o, d] = await Promise.all([
      run('queue', () => api.getDisputeQueue({
        stage: filters.stage || undefined,
        network: filters.network || undefined,
        overdue: filters.overdue || undefined,
        limit: '100',
      })),
      run('overview', () => api.getDisputeOverview()),
      run('deadlines', () => api.getDisputeDeadlines({ days: '14' })),
    ]);
    setQueue(q?.rows || []);
    setSummary(q?.summary || null);
    setPolicy(q?.policy || null);
    setOverview(o);
    setDeadlines(d?.rows || []);
    setWindows((w: any) => w || d);
  }, [run, filters.stage, filters.network, filters.overdue]);

  useEffect(() => { load(); }, [load]);

  const openCase = async (id: string) => {
    setPacket(null);
    setDetail(await run(`detail:${id}`, () => api.getDisputeCase(id)));
  };

  const createCase = async () => {
    if (!form.paymentId.trim()) { setError('A chargeback always hangs off a payment — give its id.'); return; }
    const payload: Record<string, unknown> = {
      paymentId: form.paymentId.trim(),
      network: form.network,
      currency: form.currency,
      fee: Number(form.fee || 0),
      stage: form.stage,
      autoResolved: form.autoResolved === 'true',
    };
    if (form.caseNumber.trim()) payload.caseNumber = form.caseNumber.trim();
    if (form.reasonCode.trim()) payload.reasonCode = form.reasonCode.trim();
    if (form.reasonLabel.trim()) payload.reasonLabel = form.reasonLabel.trim();
    if (form.amount) payload.amount = Number(form.amount);
    if (form.respondBy) payload.respondBy = form.respondBy;
    if (form.disputeId.trim()) payload.disputeId = form.disputeId.trim();
    const created = await run('create', () => api.createDisputeCase(payload));
    if (created) {
      setLog((l) => [`Case ${created.caseNumber || created.id.slice(0, 8)} opened for ${money(created.amount)} (${created.network} ${created.reasonCode || 'n/a'}).`, ...l].slice(0, 20));
      setShowForm(false);
      setForm({ ...EMPTY_CASE });
      load();
    }
  };

  const importCases = async () => {
    let rows: unknown;
    try {
      rows = JSON.parse(importRows);
    } catch {
      setError('The import must be a JSON array of case rows.');
      return;
    }
    if (!Array.isArray(rows) || !rows.length) { setError('Provide at least one row.'); return; }
    const data = await run('import', () => api.importDisputeCases({ rows }));
    if (data) {
      setLog((l) => [`Imported ${data.created?.length ?? 0} case(s), skipped ${data.skipped?.length ?? 0} (already known or payment not found).`, ...l].slice(0, 20));
      load();
    }
  };

  const harvest = async (id: string) => {
    const data = await run(`harvest:${id}`, () => api.harvestDisputeEvidence(id));
    if (data) {
      setLog((l) => [`Harvested ${data.added?.length ?? 0} evidence item(s), ${data.skipped?.length ?? 0} already present. Coverage ${data.score?.coveragePercent}% (${data.score?.grade}).`, ...l].slice(0, 20));
      openCase(id);
      load();
    }
  };

  const addEvidence = async (id: string) => {
    if (evidenceForm.title.trim().length < 2) { setError('Give the evidence item a title the analyst can read.'); return; }
    const saved = await run('evidence', () => api.addDisputeEvidence(id, {
      kind: evidenceForm.kind,
      title: evidenceForm.title.trim(),
      detail: evidenceForm.detail || null,
      fileRef: evidenceForm.fileRef || null,
      included: evidenceForm.included === 'true',
    }));
    if (saved) {
      setLog((l) => [`Attached ${evidenceForm.kind}: ${evidenceForm.title}. Coverage now ${saved.coveragePercent ?? saved.evidenceCount ?? '—'}.`, ...l].slice(0, 20));
      setEvidenceForm({ ...evidenceForm, title: '', detail: '', fileRef: '' });
      openCase(id);
      load();
    }
  };

  const dropEvidence = async (caseId: string, evidenceId: string) => {
    await run(`drop:${evidenceId}`, () => api.deleteDisputeEvidence(caseId, evidenceId));
    openCase(caseId);
    load();
  };

  const buildPacket = async (id: string) => {
    const data = await run(`packet:${id}`, () => api.buildDisputePacket(id));
    setPacket(data);
    if (data) setLog((l) => [`Packet drafted: ${data.sections?.length ?? 0} section(s)${data.blocking?.length ? `, ${data.blocking.length} blocking gap(s)` : ', ready to file'}.`, ...l].slice(0, 20));
  };

  const submit = async (id: string) => {
    const data = await run(`submit:${id}`, () => api.submitDisputeCase(id, { note: 'Filed from the dispute console.' }));
    if (data) {
      setLog((l) => [`Recorded as filed at ${data.data?.stage || data.stage} with ${data.score?.coveragePercent ?? '—'}% coverage. Upload the packet in the acquirer portal.`, ...l].slice(0, 20));
      openCase(id);
      load();
    }
  };

  const closeCase = async (id: string) => {
    const payload: Record<string, unknown> = { stage: outcomeForm.stage };
    if (outcomeForm.note.trim()) payload.note = outcomeForm.note.trim();
    if (outcomeForm.recoveredAmount) payload.recoveredAmount = Number(outcomeForm.recoveredAmount);
    const data = await run(`outcome:${id}`, () => api.recordDisputeOutcome(id, payload));
    if (data) {
      const applied = data.reserve?.covered ? ` Reserve applied ${money(data.reserve.covered)}.` : '';
      setLog((l) => [`Case closed as ${data.stage}. Net cost of the chargeback ${money(data.cost?.net)}.${applied}`, ...l].slice(0, 20));
      openCase(id);
      load();
    }
  };

  const setStage = async (id: string, stage: string) => {
    const saved = await run(`stage:${id}`, () => api.updateDisputeCase(id, { stage }));
    if (saved) {
      setLog((l) => [`Case moved to ${stage}.`, ...l].slice(0, 20));
      load();
    }
  };

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Disputes"
        subtitle="Chargeback triage, evidence harvesting, representment filing and outcomes — with the deadline always in the front column."
        actions={
          <>
            <button className={ghostButton} onClick={() => setShowForm((v) => !v)}><Plus size={14} className="inline -mt-0.5 mr-1" />Open a case</button>
            <button className={primaryButton} onClick={importCases} disabled={busy === 'import'}>
              <Upload size={14} className="inline -mt-0.5 mr-1" />{busy === 'import' ? 'Importing…' : 'Import acquirer export'}
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Open cases" value={overview?.open ?? 0} hint={`${money(overview?.openValue)} at face`} />
        <Stat label="Overdue" value={summary?.overdue ?? 0} tone={summary?.overdue ? 'bad' : 'good'} hint="past the respond-by date" />
        <Stat label="Urgent" value={summary?.urgent ?? 0} tone={summary?.urgent ? 'warn' : 'good'} hint={`within ${policy?.urgentDays ?? 5} days`} />
        <Stat label="Recoverable" value={money(summary?.recoverable)} tone="good" hint="expected value of acting" />
        <Stat label="Win rate" value={overview?.history?.winRate != null ? `${Math.round(overview.history.winRate * 100)}%` : '—'} hint={`${overview?.feesPaid ? money(overview.feesPaid) : 0} fees paid`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {showForm && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Open a case" icon={<Plus size={18} />}>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Payment ID"><input className={inputClass + ' font-mono text-xs'} value={form.paymentId} onChange={(e) => setForm({ ...form, paymentId: e.target.value })} /></Field>
              <Field label="Acquirer case number"><input className={inputClass} value={form.caseNumber} onChange={(e) => setForm({ ...form, caseNumber: e.target.value })} /></Field>
              <Field label="Network">
                <select className={inputClass} value={form.network} onChange={(e) => setForm({ ...form, network: e.target.value })}>
                  {NETWORKS.map((n) => <option key={n}>{n}</option>)}
                </select>
              </Field>
              <Field label="Reason code"><input className={inputClass} value={form.reasonCode} onChange={(e) => setForm({ ...form, reasonCode: e.target.value })} placeholder="10.4, RR-01, 30…" /></Field>
              <Field label="Amount" hint="blank = the captured amount"><input className={inputClass} inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></Field>
              <Field label="Dispute fee"><input className={inputClass} inputMode="decimal" value={form.fee} onChange={(e) => setForm({ ...form, fee: e.target.value })} /></Field>
              <Field label="Respond by"><input type="date" className={inputClass} value={form.respondBy} onChange={(e) => setForm({ ...form, respondBy: e.target.value })} /></Field>
              <Field label="Currency"><input className={inputClass} maxLength={3} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} /></Field>
            </div>
            <button className={primaryButton + ' mt-3'} onClick={createCase} disabled={busy === 'create'}>{busy === 'create' ? 'Opening…' : 'Open case'}</button>
          </Card>
          <Card title="Import an acquirer export" icon={<Upload size={18} />}>
            <Field label="Rows (JSON array, max 200)"><textarea className={inputClass + ' font-mono text-xs'} rows={8} value={importRows} onChange={(e) => setImportRows(e.target.value)} /></Field>
            <p className="mt-2 text-xs text-gray-500">Duplicate case numbers are skipped rather than double-booked, so a re-run of the same export is safe.</p>
          </Card>
        </div>
      )}

      <Card
        title="Triage queue"
        icon={<Gavel size={18} />}
        actions={
          <div className="flex items-center gap-2">
            <select className={inputClass} value={filters.stage} onChange={(e) => setFilters({ ...filters, stage: e.target.value })} aria-label="Filter by stage">
              <option value="">Open stages</option>
              {STAGES.map((s) => <option key={s}>{s}</option>)}
            </select>
            <select className={inputClass} value={filters.network} onChange={(e) => setFilters({ ...filters, network: e.target.value })} aria-label="Filter by network">
              <option value="">All networks</option>
              {NETWORKS.map((n) => <option key={n}>{n}</option>)}
            </select>
            <select className={inputClass} value={filters.overdue} onChange={(e) => setFilters({ ...filters, overdue: e.target.value })} aria-label="Overdue only">
              <option value="">Any deadline</option><option value="1">Overdue only</option>
            </select>
          </div>
        }
      >
        {queue.length === 0 ? (
          <Empty>No cases in this view. Import an acquirer export or open one against a payment.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Case</Th><Th>Reason</Th><Th>Amount</Th><Th>Action</Th><Th>Deadline</Th><Th>Coverage</Th><Th>Expected</Th><Th>Stage</Th></tr>}>
              {queue.map((c) => (
                <tr key={c.id} className="cursor-pointer" onClick={() => openCase(c.id)}>
                  <Td className="font-medium">{c.caseNumber || c.id.slice(0, 8)}</Td>
                  <Td className="text-xs">{c.network} {c.reasonCode || '—'}<br />{c.reasonLabel}</Td>
                  <Td>{money(c.amount)}</Td>
                  <Td><Badge tone={ACTION_TONES[c.action] || 'info'}>{c.action}</Badge></Td>
                  <Td className="text-xs">
                    {c.deadline?.respondBy ? new Date(c.deadline.respondBy).toLocaleDateString() : '—'}
                    {c.deadline?.overdue
                      ? <span className="ml-1 text-rose-600">{Math.abs(c.deadline.daysRemaining)}d late</span>
                      : <span className="ml-1 text-gray-500">{c.deadline?.daysRemaining != null ? `${c.deadline.daysRemaining}d` : 'no date'}</span>}
                  </Td>
                  <Td>{c.packet?.coveragePercent ?? c.coveragePercent}% <span className="text-xs text-gray-400">{c.packet?.grade}</span></Td>
                  <Td>{money(c.expectedValue)}</Td>
                  <Td><Badge tone={STAGE_TONES[c.stage] || 'info'}>{c.stage}</Badge></Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
        {summary && (
          <p className="mt-3 text-xs text-gray-500">
            {summary.total} case(s): {summary.represent} to represent, {summary.fixFirst} needing evidence first, {summary.escalate} to escalate, {summary.accept} cheap enough to accept — {money(summary.atRisk)} actionable, {money(summary.recoverable)} expected back.
          </p>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Deadline clock" icon={<AlertTriangle size={18} />}>
          {deadlines.length === 0 ? (
            <Empty>Nothing falls due inside the horizon.</Empty>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              <Table head={<tr><Th>Case</Th><Th>Respond by</Th><Th>Days left</Th><Th>Window</Th></tr>}>
                {deadlines.map((d) => (
                  <tr key={d.id} className="cursor-pointer" onClick={() => openCase(d.id)}>
                    <Td className="font-medium">{d.caseNumber || d.id.slice(0, 8)}</Td>
                    <Td>{d.respondBy ? new Date(d.respondBy).toLocaleDateString() : '—'}</Td>
                    <Td className={d.overdue ? 'text-rose-600' : d.urgent ? 'text-amber-600' : ''}>{d.overdue ? `${Math.abs(d.daysRemaining)}d overdue` : d.daysRemaining == null ? 'not recorded' : `${d.daysRemaining}d`}</Td>
                    <Td>{d.windowDays ?? '—'}d</Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
          {windows?.responseDays && (
            <p className="mt-2 text-xs text-gray-500">
              Fallback windows: {Object.entries(windows.responseDays).map(([k, v]) => `${k} ${v}d`).join(' · ')}
            </p>
          )}
        </Card>

        <Card title="Cost of the book" icon={<Gavel size={18} />}>
          {!overview ? (
            <Empty>Overview pending.</Empty>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Fees paid" value={money(overview.feesPaid)} hint="non-refundable chargeback fees" tone="bad" />
              <Stat label="At-risk net" value={money(overview.atRiskNet)} hint="open cases, staff time included" tone="warn" />
              <Stat label="Representments" value={overview.representments} hint="second presentments count too" />
              <Stat label="Auto-resolved" value={overview.autoResolved} hint="network shifted liability" tone="good" />
            </div>
          )}
          {policy && (
            <p className="mt-3 text-xs text-gray-500">
              Triage policy: accept below {money(policy.autoAcceptBelow)}, represent cost {money(policy.representCost)}, minimum win probability {Math.round((policy.minWinProbability || 0) * 100)}%, escalate above {money(policy.escalateAbove)}.
            </p>
          )}
        </Card>
      </div>

      <Card title={detail ? `Case ${detail.caseNumber || detail.id.slice(0, 8)}` : 'Case detail'} icon={<FileText size={18} />}>
        {!detail ? (
          <Empty>Select a case to harvest its evidence, draft the packet and file it.</Empty>
        ) : (
          <>
            <div className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="Recommended" value={<Badge tone={ACTION_TONES[detail.decision?.action] || 'info'}>{detail.decision?.action}</Badge>} hint={detail.decision?.rationale} />
              <Stat label="Packet grade" value={detail.decision?.packet?.grade || '—'} hint={`${detail.decision?.packet?.coveragePercent ?? 0}% coverage`} />
              <Stat label="Win probability" value={`${Math.round((detail.decision?.packet?.winProbability || 0) * 100)}%`} hint="weighted estimate, not a promise" />
              <Stat label="Net if lost" value={money(detail.cost?.net)} tone="bad" hint={`fee ${money(detail.cost?.fee)} + represent ${money(detail.cost?.representFee)}`} />
            </div>
            {detail.preArbitration?.eligible && (
              <p className="mb-3 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800">
                Pre-arbitration eligible: {detail.preArbitration.note || 'resolve with the issuer before a second presentment.'}
              </p>
            )}

            <div className="grid gap-4 lg:grid-cols-2">
              <div>
                <h3 className="mb-2 text-sm font-semibold">Evidence ({detail.evidence?.length ?? 0})</h3>
                {(detail.decision?.packet?.missing || []).length > 0 && (
                  <p className="mb-2 text-xs text-amber-700">Missing for this reason: {detail.decision.packet.missing.join(', ')}</p>
                )}
                {(detail.evidence || []).length === 0 ? (
                  <Empty>Nothing attached. Harvest what the platform already holds first.</Empty>
                ) : (
                  <Table head={<tr><Th>Kind</Th><Th>Title</Th><Th>Added</Th><Th /></tr>}>
                    {detail.evidence.map((e: any) => (
                      <tr key={e.id}>
                        <Td className="font-medium">{e.kind}</Td>
                        <Td className="text-xs">{e.title}</Td>
                        <Td className="text-xs">{new Date(e.createdAt).toLocaleDateString()}</Td>
                        <Td>
                          <button className={dangerButton} onClick={() => dropEvidence(detail.id, e.id)} disabled={busy === `drop:${e.id}`} aria-label={`Remove ${e.title}`}>
                            <AlertTriangle size={14} />
                          </button>
                        </Td>
                      </tr>
                    ))}
                  </Table>
                )}
                <div className="mt-3 grid gap-2 md:grid-cols-2">
                  <Field label="Kind">
                    <select className={inputClass} value={evidenceForm.kind} onChange={(e) => setEvidenceForm({ ...evidenceForm, kind: e.target.value })}>
                      {EVIDENCE_KINDS.map((k) => <option key={k}>{k}</option>)}
                    </select>
                  </Field>
                  <Field label="Title"><input className={inputClass} value={evidenceForm.title} onChange={(e) => setEvidenceForm({ ...evidenceForm, title: e.target.value })} /></Field>
                  <Field label="File reference"><input className={inputClass} value={evidenceForm.fileRef} onChange={(e) => setEvidenceForm({ ...evidenceForm, fileRef: e.target.value })} placeholder="s3:// or uploads id" /></Field>
                  <Field label="Include in packet">
                    <select className={inputClass} value={evidenceForm.included} onChange={(e) => setEvidenceForm({ ...evidenceForm, included: e.target.value })}>
                      <option value="true">Yes</option><option value="false">No</option>
                    </select>
                  </Field>
                  <div className="md:col-span-2">
                    <Field label="Detail"><textarea className={inputClass} rows={2} value={evidenceForm.detail} onChange={(e) => setEvidenceForm({ ...evidenceForm, detail: e.target.value })} /></Field>
                  </div>
                </div>
                <div className="mt-2 flex gap-2">
                  <button className={primaryButton} onClick={() => addEvidence(detail.id)} disabled={busy === 'evidence'}>{busy === 'evidence' ? 'Attaching…' : 'Attach evidence'}</button>
                  <button className={ghostButton} onClick={() => harvest(detail.id)} disabled={busy === `harvest:${detail.id}`}>
                    <Wand2 size={14} className="inline -mt-0.5 mr-1" />{busy === `harvest:${detail.id}` ? 'Harvesting…' : 'Harvest automatically'}
                  </button>
                </div>
              </div>

              <div>
                <h3 className="mb-2 text-sm font-semibold">File it</h3>
                <div className="flex gap-2">
                  <button className={ghostButton} onClick={() => buildPacket(detail.id)} disabled={busy === `packet:${detail.id}`}>
                    <FileText size={14} className="inline -mt-0.5 mr-1" />{busy === `packet:${detail.id}` ? 'Drafting…' : 'Draft packet'}
                  </button>
                  <button className={primaryButton} onClick={() => submit(detail.id)} disabled={busy === `submit:${detail.id}`}>
                    <Send size={14} className="inline -mt-0.5 mr-1" />{busy === `submit:${detail.id}` ? 'Filing…' : 'Mark as filed'}
                  </button>
                </div>
                <div className="mt-4 grid gap-2 md:grid-cols-3">
                  <Field label="Outcome">
                    <select className={inputClass} value={outcomeForm.stage} onChange={(e) => setOutcomeForm({ ...outcomeForm, stage: e.target.value })}>
                      {['WON', 'LOST', 'ACCEPTED', 'EXPIRED'].map((s) => <option key={s}>{s}</option>)}
                    </select>
                  </Field>
                  <Field label="Recovered"><input className={inputClass} inputMode="decimal" value={outcomeForm.recoveredAmount} onChange={(e) => setOutcomeForm({ ...outcomeForm, recoveredAmount: e.target.value })} /></Field>
                  <div className="flex items-end"><button className={ghostButton} onClick={() => closeCase(detail.id)} disabled={busy === `outcome:${detail.id}`}>{busy === `outcome:${detail.id}` ? 'Closing…' : 'Close case'}</button></div>
                  <div className="md:col-span-3">
                    <Field label="Outcome note"><input className={inputClass} value={outcomeForm.note} onChange={(e) => setOutcomeForm({ ...outcomeForm, note: e.target.value })} /></Field>
                  </div>
                </div>
                <div className="mt-3">
                  <Field label="Move stage by hand" hint="only the transitions the network allows">
                    <select className={inputClass} value={detail.stage} onChange={(e) => setStage(detail.id, e.target.value)}>
                      {STAGES.map((s) => <option key={s}>{s}</option>)}
                    </select>
                  </Field>
                </div>
              </div>
            </div>

            {packet && (
              <div className="mt-5 border-t pt-4">
                <h3 className="mb-2 text-sm font-semibold">Representment packet — {packet.grade || detail.decision?.packet?.grade}</h3>
                {(packet.blocking || []).length > 0 && (
                  <ul className="mb-2">{packet.blocking.map((b: string, i: number) => <li key={i} className="text-xs text-rose-700">• {b}</li>)}</ul>
                )}
                <div className="space-y-2">
                  {(packet.sections || []).map((s: any, i: number) => (
                    <div key={`${s.field}-${i}`} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
                      <div className="text-xs font-semibold text-gray-700">{s.heading}</div>
                      <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-gray-600">{s.body}</pre>
                    </div>
                  ))}
                </div>
                {packet.coveragePercent != null && (
                  <p className="mt-2 text-xs text-gray-500">Coverage {packet.coveragePercent}% · grade {packet.grade} · {packet.attached ?? (packet.sections || []).length} item(s)</p>
                )}
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
