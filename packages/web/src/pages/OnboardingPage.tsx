import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Building2, ClipboardCheck, FileCheck, Gavel, Plus, Search, Users } from 'lucide-react';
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
 * Merchant underwriting (KYB). The file an acquirer actually asks for: entity,
 * tax id, MCC, the FinCEN 25% beneficial-owner table, documents, screening and a
 * decision with its reasons attached. Scoring, terms and the gate all come from
 * services/merchantUnderwriting.ts, so what this screen recommends is what the
 * submit/decision endpoints will enforce.
 */

const ENTITY_TYPES = ['SOLE_PROPRIETORSHIP', 'PARTNERSHIP', 'LLC', 'CORPORATION', 'NGO', 'GOVERNMENT', 'TRUST'];
const STATUSES = ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'DECLINED'];
const TIERS = ['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED'];
const SANCTIONS = ['NOT_RUN', 'CLEAR', 'PENDING', 'HIT'];
const TIER_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = { LOW: 'good', MEDIUM: 'info', HIGH: 'warn', PROHIBITED: 'bad' };
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  DRAFT: 'info', SUBMITTED: 'info', UNDER_REVIEW: 'warn', CHANGES_REQUESTED: 'warn', APPROVED: 'good', DECLINED: 'bad',
};
const ID_TYPES = ['PASSPORT', 'NATIONAL_ID', 'DRIVING_LICENCE', 'RESIDENCE_PERMIT'];

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const stamp = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

const dayOnly = (value: unknown) => (value ? new Date(String(value)).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');

const EMPTY_APP = {
  legalName: '', tradingName: '', entityType: 'LLC', country: 'US', taxId: '', registrationNumber: '',
  mcc: '5411', vertical: '', description: '', websiteUrl: '', estimatedMonthlyVolume: '', averageTicket: '',
  ticketMax: '', onlineSharePercent: '', cardNotPresentPercent: '', establishedMonths: '', bankAccount: '',
  phMonths: '', phChargebackRate: '', phVolume: '', phPriorDecline: 'false', documents: '',
};

const EMPTY_OWNER = {
  name: '', role: '', ownershipPercent: '', dob: '', country: 'US', idType: 'PASSPORT',
  idNumberMasked: '', isControlPerson: 'false', sanctions: 'NOT_RUN', pep: 'false', verified: 'false',
};

export default function OnboardingPage() {
  const [summary, setSummary] = useState<any>(null);
  const [rows, setRows] = useState<any[]>([]);
  const [filters, setFilters] = useState({ status: '', tier: '' });
  const [detail, setDetail] = useState<any>(null);
  const [ownerRows, setOwnerRows] = useState<any[]>([]);
  const [ownerForm, setOwnerForm] = useState({ ...EMPTY_OWNER });
  const [screenForm, setScreenForm] = useState({ sanctions: 'CLEAR', pep: 'false', adverseMedia: 'NONE', source: 'internal-watchlist' });
  const [decisionForm, setDecisionForm] = useState({ status: 'UNDER_REVIEW', note: '', acquirerCode: '', planId: '', overrideTier: '', applyTerms: 'true' });
  const [recheck, setRecheck] = useState<any[]>([]);
  const [mcc, setMcc] = useState<any>(null);
  const [mccQuery, setMccQuery] = useState({ q: '', tier: '' });
  const [descriptor, setDescriptor] = useState({ descriptor: '', legalName: '', tradingName: '', city: '' });
  const [descriptorResult, setDescriptorResult] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_APP });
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

  const load = useCallback(async () => {
    const [s, list, rc] = await Promise.all([
      run('summary', () => api.getOnboardingSummary()),
      run('list', () => api.getMerchantApplications({ status: filters.status || undefined, tier: filters.tier || undefined, limit: '60' })),
      run('recheck', () => api.getKybRecheckQueue()),
    ]);
    setSummary(s);
    setRows(Array.isArray(list) ? list : list?.rows || []);
    setRecheck(rc?.due || []);
  }, [run, filters.status, filters.tier]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    let cancelled = false;
    const id = window.setTimeout(async () => {
      const data = await run('mcc', () => api.getMccCatalogue({ q: mccQuery.q || undefined, tier: mccQuery.tier || undefined, limit: '40' }));
      if (!cancelled) setMcc(data);
    }, 250);
    return () => { cancelled = true; window.clearTimeout(id); };
  }, [run, mccQuery.q, mccQuery.tier]);

  const applicationPayload = (source: Record<string, string>) => {
    const payload: Record<string, unknown> = {
      legalName: source.legalName,
      entityType: source.entityType,
      country: source.country.toUpperCase(),
      taxId: source.taxId,
      mcc: source.mcc,
    };
    for (const key of ['tradingName', 'registrationNumber', 'vertical', 'description', 'websiteUrl', 'bankAccount'] as const) {
      if (source[key].trim()) payload[key] = source[key].trim();
    }
    for (const key of ['estimatedMonthlyVolume', 'averageTicket', 'ticketMax', 'onlineSharePercent', 'cardNotPresentPercent', 'establishedMonths'] as const) {
      if (source[key] !== '') payload[key] = Number(source[key]);
    }
    if (source.phMonths || source.phChargebackRate || source.phVolume || source.phPriorDecline === 'true') {
      payload.processingHistory = {
        months: Number(source.phMonths || 0),
        chargebackRate: Number(source.phChargebackRate || 0),
        volume: Number(source.phVolume || 0),
        priorDecline: source.phPriorDecline === 'true',
      };
    }
    if (source.documents.trim()) payload.documents = source.documents.split(',').map((d) => d.trim().toUpperCase()).filter(Boolean);
    return payload;
  };

  const scoreDraft = async () => {
    if (!form.legalName.trim()) { setError('Give at least a legal name to score.'); return; }
    const data = await run('score', () => api.scoreMerchantApplication(applicationPayload(form)));
    if (data) {
      note(`Dry-run score ${data.score}/100 → ${data.riskTier}${data.complete ? '' : ` (incomplete: ${data.missingDocuments.length} document(s) outstanding)`}.`);
      setPreview(data);
    }
  };

  const createApplication = async () => {
    const payload = applicationPayload(form);
    if (!String(payload.legalName).trim() || !String(payload.taxId).trim()) {
      setError('Legal name and tax identifier are both required to open a file.');
      return;
    }
    const created = await run('create', () => api.createMerchantApplication(payload));
    if (created) {
      note(`Application ${created.reference} opened as ${created.status}.`);
      setShowForm(false);
      setForm({ ...EMPTY_APP });
      load();
      openApplication(created.id);
    }
  };

  const openApplication = async (id: string) => {
    const data = await run(`detail:${id}`, () => api.getMerchantApplication(id));
    if (!data) return;
    setDetail(data);
    setOwnerRows(Array.isArray(data.beneficialOwners) ? data.beneficialOwners : []);
    setDecisionForm({ ...decisionForm, status: (data.nextStatuses || []).find((s: string) => s !== 'APPROVED') || (data.nextStatuses || [])[0] || 'UNDER_REVIEW' });
    const s = data.screening || {};
    setScreenForm({
      sanctions: String(s.sanctions || 'NOT_RUN'),
      pep: String(Boolean(s.pep)),
      adverseMedia: String(s.adverseMedia || 'NONE'),
      source: String(s.source || ''),
    });
  };

  const saveOwners = async (owners: any[]) => {
    if (!detail?.id) return;
    const data = await run(`owners:${detail.id}`, () => api.addMerchantOwner(detail.id, { owners }));
    if (data) {
      const errors = (data.verdict?.findings || []).filter((f: any) => f.severity === 'ERROR');
      note(`Owner table saved: ${data.owners.length} people, ${data.verdict?.ownershipTotal ?? 0}% declared${errors.length ? `, ${errors.length} CDD error(s)` : ', CDD satisfied'}.`);
      setOwnerRows(data.owners || owners);
      openApplication(detail.id);
    }
  };

  const addOwner = () => {
    if (!ownerForm.name.trim()) { setError('An owner needs the legal name as it appears on their ID.'); return; }
    const next = [...ownerRows, {
      name: ownerForm.name.trim(),
      role: ownerForm.role.trim() || null,
      ownershipPercent: ownerForm.ownershipPercent === '' ? null : Number(ownerForm.ownershipPercent),
      dob: ownerForm.dob || null,
      country: ownerForm.country.toUpperCase() || null,
      idType: ownerForm.idType || null,
      idNumberMasked: ownerForm.idNumberMasked.trim() || null,
      isControlPerson: ownerForm.isControlPerson === 'true',
      sanctions: ownerForm.sanctions,
      pep: ownerForm.pep === 'true',
      verified: ownerForm.verified === 'true',
    }];
    setOwnerRows(next);
    setOwnerForm({ ...EMPTY_OWNER });
    saveOwners(next);
  };

  const removeOwner = (index: number) => {
    const next = ownerRows.filter((_, i) => i !== index);
    setOwnerRows(next);
    saveOwners(next);
  };

  const toggleDocument = async (doc: string, present: boolean) => {
    if (!detail?.id) return;
    const data = await run(`docs:${detail.id}`, () => api.addApplicationDocuments(detail.id, present ? { remove: [doc] } : { add: [doc] }));
    if (data) {
      note(`${present ? 'Removed' : 'Recorded'} ${doc}; ${data.missing.length} still outstanding.`);
      openApplication(detail.id);
    }
  };

  const saveScreening = async () => {
    if (!detail?.id) return;
    const payload: Record<string, unknown> = {
      sanctions: screenForm.sanctions,
      pep: screenForm.pep === 'true',
      adverseMedia: screenForm.adverseMedia,
    };
    if (screenForm.source.trim()) payload.source = screenForm.source.trim();
    const data = await run(`screen:${detail.id}`, () => api.screenMerchantApplication(detail.id, payload));
    if (data) {
      note(`Screening recorded (${data.screening.sanctions}${data.screening.pep ? ', PEP' : ''}) — score now ${data.score?.score ?? '—'}/100 at ${data.score?.riskTier}.${(data.blockers || []).length ? ` ${data.blockers.length} blocker(s).` : ''}`);
      openApplication(detail.id);
      load();
    }
  };

  /**
   * Submit, and if underwriting refuses, read the whole reason list off the 422.
   * The client throws on non-2xx with the server payload attached, so this is the
   * one place where the raw call is used instead of `call()`: a CHANGES_REQUESTED
   * answer is not an error to show in red, it is the merchant's to-do list.
   */
  const submit = async () => {
    if (!detail?.id) return;
    setBusy(`submit:${detail.id}`);
    setError(null);
    try {
      const res = await api.submitMerchantApplication(detail.id);
      setBusy(null);
      const row = res?.data || {};
      note(`${row.reference || detail.reference} sent to underwriting at score ${row.score ?? detail.score}/100, tier ${row.riskTier ?? detail.riskTier}.`);
      openApplication(detail.id);
      load();
    } catch (e: any) {
      setBusy(null);
      const payload = e?.data || e?.body || {};
      const reasons: string[] = payload.reasons || (e?.message ? [String(e.message)] : []);
      setPreview(payload.score || null);
      note(`Cannot submit yet (${reasons.length} item${reasons.length === 1 ? '' : 's'}): ${reasons.join(' · ')}`);
      if (payload.application) {
        setDetail((current: any) => ({ ...current, ...payload.application, score: payload.score, owners: payload.owners }));
        setOwnerRows(Array.isArray(payload.application.beneficialOwners) ? payload.application.beneficialOwners : ownerRows);
      }
      load();
    }
  };

  const decide = async () => {
    if (!detail?.id) return;
    const payload: Record<string, unknown> = { applyTerms: decisionForm.applyTerms === 'true' };
    if (decisionForm.status) payload.status = decisionForm.status;
    if (decisionForm.note.trim()) payload.note = decisionForm.note.trim();
    if (decisionForm.acquirerCode.trim()) payload.acquirerCode = decisionForm.acquirerCode.trim();
    if (decisionForm.planId.trim()) payload.planId = decisionForm.planId.trim();
    if (decisionForm.overrideTier) payload.overrideTier = decisionForm.overrideTier;
    const data = await run(`decide:${detail.id}`, () => api.decideMerchantApplication(detail.id, payload));
    if (data) {
      const t = data.decision?.terms;
      note(`${data.application.reference} is now ${data.application.status} at ${data.application.riskTier}${data.termsApplied?.length ? `, applied ${data.termsApplied.join(' + ')}` : ''}. ${t ? `Terms: ${t.reservePercent}% reserve ${t.reserveDays}d, cap ${t.monthlyVolumeCap == null ? 'none' : money(t.monthlyVolumeCap)}, ${t.chargebackMonitor} monitor.` : ''}`);
      openApplication(data.application.id);
      load();
    }
  };

  const markRechecked = async (id: string) => {
    const data = await run(`recheck:${id}`, () => api.recheckMerchantApplication(id, { note: 'KYB refresh completed from the onboarding console.', rescreened: true }));
    if (data) {
      note(`KYB refresh booked; next review ${data.recheckDueAt ? dayOnly(data.recheckDueAt) : 'not required'} (${data.cadenceMonths} month cadence).`);
      load();
    }
  };

  const checkDescriptor = async () => {
    const payload: Record<string, unknown> = { descriptor: descriptor.descriptor };
    if (descriptor.legalName.trim()) payload.legalName = descriptor.legalName.trim();
    if (descriptor.tradingName.trim()) payload.tradingName = descriptor.tradingName.trim();
    if (descriptor.city.trim()) payload.city = descriptor.city.trim();
    const data = await run('descriptor', () => api.buildStatementDescriptor(payload));
    if (data) {
      note(data.valid ? `“${data.value}” will print as-is on the statement${data.warnings.length ? ` — ${data.warnings.length} advisory(ies)` : ' — clean'}.` : `Descriptor refused: ${data.errors.join(' ')}`);
      setDescriptorResult(data);
    }
  };

  const pipeline = summary?.pipeline;
  const scored = detail?.score;
  const terms = detail?.terms;
  const ownersVerdict = detail?.owners;

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Merchant onboarding"
        subtitle="The know-your-business file an acquirer expects: entity, MCC, 25% beneficial owners, documents, screening and an underwriting decision with its reasons on record."
        actions={<button className={primaryButton} onClick={() => setShowForm((v) => !v)}><Plus size={14} className="inline -mt-0.5 mr-1" />New application</button>}
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Stat label="Files" value={pipeline?.total ?? 0} hint={`${pipeline?.open ?? 0} awaiting a decision`} />
        <Stat label="Approved" value={pipeline?.approved ?? 0} tone="good" hint={`${pipeline?.declined ?? 0} declined`} />
        <Stat label="Approval rate" value={pipeline ? `${money(pipeline.approvalRate)}%` : '—'} hint={`average score ${pipeline?.averageScore ?? '—'}`} />
        <Stat label="Turnaround" value={`${pipeline?.averageDecisionHours ?? 0}h`} hint="submitted → decided" />
        <Stat label="Stale > 7d" value={pipeline?.stale ?? 0} tone={pipeline?.stale ? 'warn' : 'good'} hint="nobody has touched them" />
        <Stat label="KYB recheck due" value={recheck.length} tone={recheck.length ? 'warn' : 'good'} hint="periodic refresh outstanding" />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {summary?.gate && (
        <p className="text-xs text-gray-500">
          Gate: auto-approve at {summary.gate.autoApproveAbove}/100 and above
          {summary.gate.reviewBand ? `, review band ${summary.gate.reviewBand[0]}–${summary.gate.reviewBand[1]}, below that declined` : ', everything below that goes to a human'}
          {summary.gate.requireOwnerVerification ? ', owner identity verification required.' : '.'} Beneficial-owner threshold {summary.uboThresholdPercent}%.
        </p>
      )}

      {showForm && (
        <Card title="Open an application" icon={<Building2 size={18} />} actions={<button className={ghostButton} onClick={scoreDraft} disabled={busy === 'score'}>{busy === 'score' ? 'Scoring…' : 'Score without saving'}</button>}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Legal name"><input className={inputClass} value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} /></Field>
            <Field label="Trading name"><input className={inputClass} value={form.tradingName} onChange={(e) => setForm({ ...form, tradingName: e.target.value })} /></Field>
            <Field label="Entity type">
              <select className={inputClass} value={form.entityType} onChange={(e) => setForm({ ...form, entityType: e.target.value })}>
                {ENTITY_TYPES.map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Country"><input className={inputClass} maxLength={2} value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value.toUpperCase() })} /></Field>
            <Field label="Tax ID (EIN/VAT/RC)"><input className={inputClass + ' font-mono text-xs'} value={form.taxId} onChange={(e) => setForm({ ...form, taxId: e.target.value })} /></Field>
            <Field label="Registration number"><input className={inputClass + ' font-mono text-xs'} value={form.registrationNumber} onChange={(e) => setForm({ ...form, registrationNumber: e.target.value })} /></Field>
            <Field label="MCC" hint="four digits"><input className={inputClass + ' font-mono text-xs'} maxLength={4} value={form.mcc} onChange={(e) => setForm({ ...form, mcc: e.target.value })} /></Field>
            <Field label="Vertical"><input className={inputClass} value={form.vertical} onChange={(e) => setForm({ ...form, vertical: e.target.value })} /></Field>
            <Field label="Website"><input className={inputClass} value={form.websiteUrl} onChange={(e) => setForm({ ...form, websiteUrl: e.target.value })} /></Field>
            <Field label="Est. monthly volume"><input className={inputClass} inputMode="decimal" value={form.estimatedMonthlyVolume} onChange={(e) => setForm({ ...form, estimatedMonthlyVolume: e.target.value })} /></Field>
            <Field label="Average ticket"><input className={inputClass} inputMode="decimal" value={form.averageTicket} onChange={(e) => setForm({ ...form, averageTicket: e.target.value })} /></Field>
            <Field label="Max ticket"><input className={inputClass} inputMode="decimal" value={form.ticketMax} onChange={(e) => setForm({ ...form, ticketMax: e.target.value })} /></Field>
            <Field label="Online share %"><input className={inputClass} inputMode="decimal" value={form.onlineSharePercent} onChange={(e) => setForm({ ...form, onlineSharePercent: e.target.value })} /></Field>
            <Field label="Card-not-present %"><input className={inputClass} inputMode="decimal" value={form.cardNotPresentPercent} onChange={(e) => setForm({ ...form, cardNotPresentPercent: e.target.value })} /></Field>
            <Field label="Established (months)"><input className={inputClass} inputMode="numeric" value={form.establishedMonths} onChange={(e) => setForm({ ...form, establishedMonths: e.target.value })} /></Field>
            <Field label="Bank account" hint="masked reference"><input className={inputClass + ' font-mono text-xs'} value={form.bankAccount} onChange={(e) => setForm({ ...form, bankAccount: e.target.value })} /></Field>
            <Field label="Prior months processed"><input className={inputClass} inputMode="numeric" value={form.phMonths} onChange={(e) => setForm({ ...form, phMonths: e.target.value })} /></Field>
            <Field label="Prior chargeback rate %"><input className={inputClass} inputMode="decimal" value={form.phChargebackRate} onChange={(e) => setForm({ ...form, phChargebackRate: e.target.value })} /></Field>
            <Field label="Prior volume"><input className={inputClass} inputMode="decimal" value={form.phVolume} onChange={(e) => setForm({ ...form, phVolume: e.target.value })} /></Field>
            <Field label="Previously declined">
              <select className={inputClass} value={form.phPriorDecline} onChange={(e) => setForm({ ...form, phPriorDecline: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
          </div>
          <Field label="Description"><textarea className={inputClass} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <Field label="Documents on hand" hint="comma separated codes"><input className={inputClass + ' font-mono text-xs'} value={form.documents} onChange={(e) => setForm({ ...form, documents: e.target.value })} placeholder="OWNER_ID,BANK_LETTER_OR_VOIDED_CHEQUE" /></Field>
          <button className={primaryButton + ' mt-3'} onClick={createApplication} disabled={busy === 'create'}>{busy === 'create' ? 'Opening…' : 'Open application'}</button>

          {preview && (
            <div className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
              <div className="flex items-center gap-2"><span className="font-semibold">Draft score {preview.score}/100</span><Badge tone={TIER_TONES[preview.riskTier] || 'info'}>{preview.riskTier}</Badge></div>
              <p className="mt-1 text-xs text-gray-600">{preview.complete ? 'File is complete for underwriting.' : `Missing ${preview.missingDocuments.length} document(s): ${preview.missingDocuments.join(', ')}`}</p>
              {(preview.blockers || []).map((b: string, i: number) => <p key={i} className="mt-1 text-xs text-red-600">{b}</p>)}
            </div>
          )}
        </Card>
      )}

      <Card
        title="Application pipeline"
        icon={<FileCheck size={18} />}
        actions={
          <div className="flex items-center gap-2">
            <select className={inputClass} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })} aria-label="Filter by status">
              <option value="">Any status</option>
              {STATUSES.map((s) => <option key={s}>{s}</option>)}
            </select>
            <select className={inputClass} value={filters.tier} onChange={(e) => setFilters({ ...filters, tier: e.target.value })} aria-label="Filter by tier">
              <option value="">Any tier</option>
              {TIERS.map((t) => <option key={t}>{t}</option>)}
            </select>
          </div>
        }
      >
        {rows.length === 0 ? (
          <Empty>No applications in this view. Open one to start a merchant file.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Reference</Th><Th>Business</Th><Th>MCC</Th><Th>Volume</Th><Th>Score</Th><Th>Tier</Th><Th>Status</Th><Th>Decided</Th></tr>}>
              {rows.map((r) => (
                <tr key={r.id} className={`cursor-pointer ${detail?.id === r.id ? 'bg-amber-50' : ''}`} onClick={() => openApplication(r.id)}>
                  <Td className="font-mono text-xs">{r.reference || String(r.id).slice(0, 8)}</Td>
                  <Td className="font-medium">{r.legalName}<br /><span className="text-xs text-gray-500">{r.tradingName || '—'} · {r.entityType} · {r.country}</span></Td>
                  <Td className="font-mono text-xs">{r.mcc}</Td>
                  <Td>{money(r.estimatedMonthlyVolume)}</Td>
                  <Td>{r.score == null ? '—' : r.score}</Td>
                  <Td><Badge tone={TIER_TONES[String(r.riskTier).toUpperCase()] || 'info'}>{r.riskTier || 'unscored'}</Badge></Td>
                  <Td><Badge tone={STATUS_TONES[String(r.status).toUpperCase()] || 'info'}>{r.status}</Badge></Td>
                  <Td className="text-xs">{stamp(r.decidedAt || r.submittedAt)}</Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>

      {detail && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card
            title={`${detail.reference || 'Application'} — ${detail.legalName}`}
            icon={<FileCheck size={18} />}
            actions={<Badge tone={STATUS_TONES[String(detail.status).toUpperCase()] || 'info'}>{detail.status}</Badge>}
          >
            <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <div><div className="text-xs text-gray-500">Score</div><div className="font-semibold">{scored?.score ?? '—'}/100</div></div>
              <div><div className="text-xs text-gray-500">Risk tier</div><div><Badge tone={TIER_TONES[String(scored?.riskTier).toUpperCase()] || 'info'}>{scored?.riskTier || '—'}</Badge></div></div>
              <div><div className="text-xs text-gray-500">MCC</div><div className="font-semibold">{detail.mcc}</div></div>
              <div><div className="text-xs text-gray-500">MID</div><div className="font-mono text-xs">{detail.mid || 'not issued'}</div></div>
              <div><div className="text-xs text-gray-500">Acquirer</div><div className="font-semibold">{detail.acquirerCode || '—'}</div></div>
              <div><div className="text-xs text-gray-500">Submitted</div><div className="font-semibold">{stamp(detail.submittedAt)}</div></div>
              <div><div className="text-xs text-gray-500">KYB recheck due</div><div className={`font-semibold ${detail.recheckDueAt && new Date(detail.recheckDueAt).getTime() < Date.now() ? 'text-red-600' : ''}`}>{dayOnly(detail.recheckDueAt)}</div></div>
              <div><div className="text-xs text-gray-500">Screening</div><div className="font-semibold">{String(detail.screening?.sanctions || 'NOT_RUN')} as of {stamp(detail.screening?.asOf)}</div></div>
            </div>

            {scored && (
              <div className="mt-4">
                <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Score drivers</div>
                <div className="mt-1 space-y-1">
                  {(scored.drivers || []).map((d: any) => (
                    <div key={d.code} className="flex items-center justify-between rounded-lg border border-gray-200 px-2 py-1 text-xs">
                      <span><span className="font-medium">{d.label}</span> — {d.detail}</span>
                      <span className={d.weight < 0 ? 'text-red-600' : 'text-emerald-700'}>{d.weight > 0 ? '+' : ''}{d.weight}</span>
                    </div>
                  ))}
                </div>
                {(scored.findings || []).length > 0 && (
                  <div className="mt-2 space-y-1">
                    {scored.findings.map((f: any, i: number) => (
                      <p key={i} className={f.severity === 'ERROR' ? 'text-xs text-red-600' : 'text-xs text-amber-700'}>
                        {f.severity === 'ERROR' ? 'Error' : 'Advisory'} ({f.field} · {f.code}): {f.message} — {f.fix}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}

            {terms && (
              <div className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
                <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Terms this tier buys</div>
                <div className="mt-1 grid grid-cols-2 gap-2 md:grid-cols-4">
                  <div>Reserve {terms.reservePercent}% / {terms.reserveDays}d</div>
                  <div>Cap {terms.monthlyVolumeCap == null ? 'none' : money(terms.monthlyVolumeCap)}</div>
                  <div>{terms.settlementDays}-day settlement</div>
                  <div>{terms.chargebackMonitor} monitor</div>
                  <div>Review every {terms.reviewCadenceMonths} months</div>
                  <div>Level 2 {terms.requireLevel2 ? 'required' : 'optional'}</div>
                  <div>Delayed capture {terms.allowDelayedCapture ? 'allowed' : 'blocked'}</div>
                </div>
                {(terms.conditions || []).map((c: string, i: number) => <p key={i} className="mt-1 text-xs text-gray-600">{c}</p>)}
              </div>
            )}
          </Card>

          <div className="space-y-6">
            <Card title="Beneficial owners (FinCEN CDD)" icon={<Users size={18} />} actions={ownersVerdict ? <Badge tone={ownersVerdict.valid ? 'good' : 'bad'}>{ownersVerdict.identified}/{ownersVerdict.required} qualifying</Badge> : null}>
              {ownerRows.length === 0 ? (
                <Empty>No owners declared. Every individual at {summary?.uboThresholdPercent ?? 25}% or more, plus one control person, must be listed.</Empty>
              ) : (
                <div className="overflow-x-auto">
                  <Table head={<tr><Th>Name</Th><Th>Role</Th><Th>%</Th><Th>ID</Th><Th>Screen</Th><Th></Th></tr>}>
                    {ownerRows.map((o, i) => (
                      <tr key={`${o.name}-${i}`}>
                        <Td className="font-medium">{o.name}<br /><span className="text-xs text-gray-500">{o.dob || 'no dob'} · {o.country || '—'}</span></Td>
                        <Td className="text-xs">{o.role || '—'}{o.isControlPerson ? ' · control' : ''}</Td>
                        <Td>{o.ownershipPercent ?? '—'}</Td>
                        <Td className="font-mono text-xs">{o.idType || '—'} {o.idNumberMasked || ''}<br />{o.verified ? 'verified' : 'unverified'}</Td>
                        <Td className="text-xs"><Badge tone={String(o.sanctions).toUpperCase() === 'HIT' ? 'bad' : 'info'}>{o.sanctions || 'NOT_RUN'}</Badge>{o.pep ? ' PEP' : ''}</Td>
                        <Td><button className={ghostButton} onClick={() => removeOwner(i)} disabled={busy === `owners:${detail.id}`}>Remove</button></Td>
                      </tr>
                    ))}
                  </Table>
                </div>
              )}
              {(ownersVerdict?.findings || []).length > 0 && (
                <div className="mt-2 space-y-1">
                  {ownersVerdict.findings.map((f: any, i: number) => (
                    <p key={i} className={f.severity === 'ERROR' ? 'text-xs text-red-600' : 'text-xs text-amber-700'}>{f.name} · {f.code}: {f.message} — {f.fix}</p>
                  ))}
                </div>
              )}
              <div className="mt-3 grid gap-2 border-t pt-3 md:grid-cols-4">
                <Field label="Name"><input className={inputClass} value={ownerForm.name} onChange={(e) => setOwnerForm({ ...ownerForm, name: e.target.value })} /></Field>
                <Field label="Role"><input className={inputClass} value={ownerForm.role} onChange={(e) => setOwnerForm({ ...ownerForm, role: e.target.value })} /></Field>
                <Field label="Ownership %"><input className={inputClass} inputMode="decimal" value={ownerForm.ownershipPercent} onChange={(e) => setOwnerForm({ ...ownerForm, ownershipPercent: e.target.value })} /></Field>
                <Field label="Date of birth"><input type="date" className={inputClass} value={ownerForm.dob} onChange={(e) => setOwnerForm({ ...ownerForm, dob: e.target.value })} /></Field>
                <Field label="Nationality"><input className={inputClass} maxLength={2} value={ownerForm.country} onChange={(e) => setOwnerForm({ ...ownerForm, country: e.target.value.toUpperCase() })} /></Field>
                <Field label="ID type">
                  <select className={inputClass} value={ownerForm.idType} onChange={(e) => setOwnerForm({ ...ownerForm, idType: e.target.value })}>
                    {ID_TYPES.map((t) => <option key={t}>{t}</option>)}
                  </select>
                </Field>
                <Field label="ID reference" hint="masked only"><input className={inputClass + ' font-mono text-xs'} value={ownerForm.idNumberMasked} onChange={(e) => setOwnerForm({ ...ownerForm, idNumberMasked: e.target.value })} placeholder="P ***4821" /></Field>
                <Field label="Control person">
                  <select className={inputClass} value={ownerForm.isControlPerson} onChange={(e) => setOwnerForm({ ...ownerForm, isControlPerson: e.target.value })}>
                    <option value="false">No</option><option value="true">Yes</option>
                  </select>
                </Field>
                <Field label="Sanctions">
                  <select className={inputClass} value={ownerForm.sanctions} onChange={(e) => setOwnerForm({ ...ownerForm, sanctions: e.target.value })}>
                    {SANCTIONS.map((s) => <option key={s}>{s}</option>)}
                  </select>
                </Field>
                <Field label="PEP">
                  <select className={inputClass} value={ownerForm.pep} onChange={(e) => setOwnerForm({ ...ownerForm, pep: e.target.value })}>
                    <option value="false">No</option><option value="true">Yes</option>
                  </select>
                </Field>
                <Field label="ID verified">
                  <select className={inputClass} value={ownerForm.verified} onChange={(e) => setOwnerForm({ ...ownerForm, verified: e.target.value })}>
                    <option value="false">No</option><option value="true">Yes</option>
                  </select>
                </Field>
              </div>
              <button className={ghostButton + ' mt-3'} onClick={addOwner} disabled={busy === `owners:${detail.id}`}>{busy === `owners:${detail.id}` ? 'Saving…' : 'Add owner'}</button>
            </Card>

            <Card title="Documents & screening" icon={<ClipboardCheck size={18} />}>
              <div className="grid gap-1">
                {(scored?.requiredDocuments || []).map((doc: string) => {
                  const present = (Array.isArray(detail.documents) ? detail.documents : []).includes(doc);
                  return (
                    <label key={doc} className="flex items-center justify-between rounded-lg border border-gray-200 px-2 py-1 text-xs">
                      <span className="font-mono">{doc}</span>
                      <button className={ghostButton} onClick={() => toggleDocument(doc, present)} disabled={busy === `docs:${detail.id}`}>{present ? 'Mark outstanding' : 'Mark received'}</button>
                    </label>
                  );
                })}
                {(scored?.missingDocuments || []).length === 0 && (scored?.requiredDocuments || []).length > 0 && (
                  <p className="text-xs text-emerald-700">Every required document is on file.</p>
                )}
              </div>
              <div className="mt-4 grid gap-2 border-t pt-3 md:grid-cols-4">
                <Field label="Entity sanctions">
                  <select className={inputClass} value={screenForm.sanctions} onChange={(e) => setScreenForm({ ...screenForm, sanctions: e.target.value })}>
                    {SANCTIONS.map((s) => <option key={s}>{s}</option>)}
                  </select>
                </Field>
                <Field label="PEP">
                  <select className={inputClass} value={screenForm.pep} onChange={(e) => setScreenForm({ ...screenForm, pep: e.target.value })}>
                    <option value="false">No</option><option value="true">Yes</option>
                  </select>
                </Field>
                <Field label="Adverse media">
                  <select className={inputClass} value={screenForm.adverseMedia} onChange={(e) => setScreenForm({ ...screenForm, adverseMedia: e.target.value })}>
                    <option>NONE</option><option>MINOR</option><option>SERIOUS</option>
                  </select>
                </Field>
                <Field label="Source"><input className={inputClass} value={screenForm.source} onChange={(e) => setScreenForm({ ...screenForm, source: e.target.value })} /></Field>
              </div>
              <button className={ghostButton + ' mt-3'} onClick={saveScreening} disabled={busy === `screen:${detail.id}`}>{busy === `screen:${detail.id}` ? 'Saving…' : 'Record screening'}</button>
              <p className="mt-2 text-xs text-gray-500">Only the verdict is stored — never the raw match detail or the document images themselves.</p>
            </Card>
          </div>
        </div>
      )}

      {detail && (
        <Card title="Underwriting decision" icon={<Gavel size={18} />}>
          <div className="grid gap-3 md:grid-cols-5">
            <Field label="Move to" hint={`from ${detail.status}`}>
              <select className={inputClass} value={decisionForm.status} onChange={(e) => setDecisionForm({ ...decisionForm, status: e.target.value })}>
                {(detail.nextStatuses || []).length === 0 && <option value="">nothing — terminal state</option>}
                {(detail.nextStatuses || []).map((s: string) => <option key={s}>{s}</option>)}
              </select>
            </Field>
            <Field label="Override tier">
              <select className={inputClass} value={decisionForm.overrideTier} onChange={(e) => setDecisionForm({ ...decisionForm, overrideTier: e.target.value })}>
                <option value="">As scored ({detail.score?.riskTier || '—'})</option>
                {TIERS.map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Acquirer code"><input className={inputClass + ' font-mono text-xs'} value={decisionForm.acquirerCode} onChange={(e) => setDecisionForm({ ...decisionForm, acquirerCode: e.target.value })} placeholder="STRIPE" /></Field>
            <Field label="Assign plan id"><input className={inputClass + ' font-mono text-xs'} value={decisionForm.planId} onChange={(e) => setDecisionForm({ ...decisionForm, planId: e.target.value })} /></Field>
            <Field label="Apply terms to live config">
              <select className={inputClass} value={decisionForm.applyTerms} onChange={(e) => setDecisionForm({ ...decisionForm, applyTerms: e.target.value })}>
                <option value="true">Yes — write reserve &amp; cap</option>
                <option value="false">No — record only</option>
              </select>
            </Field>
          </div>
          <Field label="Decision note"><input className={inputClass} value={decisionForm.note} onChange={(e) => setDecisionForm({ ...decisionForm, note: e.target.value })} placeholder="Approved with 5% reserve for 180 days; high CNP share" /></Field>
          <div className="mt-3 flex flex-wrap gap-2">
            {['DRAFT', 'CHANGES_REQUESTED'].includes(String(detail.status).toUpperCase()) && (
              <button className={ghostButton} onClick={submit} disabled={busy === `submit:${detail.id}`}>
                {busy === `submit:${detail.id}` ? 'Submitting…' : 'Submit to underwriting'}
              </button>
            )}
            {(detail.nextStatuses || []).length > 0 && (
              <button className={primaryButton} onClick={decide} disabled={busy === `decide:${detail.id}` || !decisionForm.status}>{busy === `decide:${detail.id}` ? 'Deciding…' : 'Record decision'}</button>
            )}
            {String(detail.status).toUpperCase() === 'APPROVED' && (
              <button className={ghostButton} onClick={() => markRechecked(detail.id)} disabled={busy === `recheck:${detail.id}`}>{busy === `recheck:${detail.id}` ? 'Booking…' : 'KYB refresh done'}</button>
            )}
          </div>
          {(detail.score?.blockers || []).length > 0 && (
            <p className="mt-2 text-xs text-red-600">Blockers: {detail.score.blockers.join(' ')}</p>
          )}
          {detail.decisionNote && <p className="mt-2 text-xs text-gray-600">On file: {detail.decisionNote}</p>}
          {(detail.declineReasons || []).length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-gray-600">{detail.declineReasons.map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>
          )}
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card
          title="MCC catalogue"
          icon={<Search size={18} />}
          actions={
            <div className="flex items-center gap-2">
              <input className={inputClass + ' w-40'} value={mccQuery.q} onChange={(e) => setMccQuery({ ...mccQuery, q: e.target.value })} placeholder="search code/name" />
              <select className={inputClass} value={mccQuery.tier} onChange={(e) => setMccQuery({ ...mccQuery, tier: e.target.value })} aria-label="Tier filter">
                <option value="">Any tier</option>
                {TIERS.map((t) => <option key={t}>{t}</option>)}
              </select>
            </div>
          }
        >
          <div className="max-h-80 overflow-auto">
            {(mcc?.entries || []).length === 0 ? (
              <Empty>No MCC matches that search.</Empty>
            ) : (
              <Table head={<tr><Th>Code</Th><Th>Name</Th><Th>Category</Th><Th>Tier</Th><Th>Level 2</Th></tr>}>
                {(mcc.entries || []).map((entry: any) => (
                  <tr key={entry.code}>
                    <Td className="font-mono text-xs">{entry.code}</Td>
                    <Td className="font-medium">{entry.name}<br /><span className="text-xs text-gray-500">{entry.notes}</span></Td>
                    <Td className="text-xs">{entry.category}</Td>
                    <Td><Badge tone={TIER_TONES[String(entry.tier).toUpperCase()] || 'info'}>{entry.tier}</Badge></Td>
                    <Td className="text-xs">{entry.level2Expected ? 'expected' : '—'}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </div>
          <p className="mt-2 text-xs text-gray-500">
            {mcc?.total ?? 0} codes in the catalogue. Refresh cadence by tier: {Object.entries(mcc?.recheckMonths || {}).map(([k, v]) => `${k} ${v}mo`).join(', ') || '—'}.
          </p>
          {(mcc?.prohibited || []).length > 0 && (
            <div className="mt-2 text-xs text-red-600">
              Cannot be underwritten: {(mcc.prohibited || []).map((p: any) => p.label).join(', ')}.
            </div>
          )}
        </Card>

        <div className="space-y-6">
          <Card title="Statement descriptor check" icon={<FileCheck size={18} />}>
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="Descriptor" hint="22 characters max"><input className={inputClass + ' font-mono text-xs'} value={descriptor.descriptor} onChange={(e) => setDescriptor({ ...descriptor, descriptor: e.target.value })} placeholder="BLUEBOTTLE COFFEE SF" /></Field>
              <Field label="Legal name"><input className={inputClass} value={descriptor.legalName} onChange={(e) => setDescriptor({ ...descriptor, legalName: e.target.value })} /></Field>
              <Field label="Trading name"><input className={inputClass} value={descriptor.tradingName} onChange={(e) => setDescriptor({ ...descriptor, tradingName: e.target.value })} /></Field>
              <Field label="City"><input className={inputClass} value={descriptor.city} onChange={(e) => setDescriptor({ ...descriptor, city: e.target.value })} /></Field>
            </div>
            <button className={ghostButton + ' mt-3'} onClick={checkDescriptor} disabled={busy === 'descriptor'}>{busy === 'descriptor' ? 'Checking…' : 'Check descriptor'}</button>
            {descriptorResult && (
              <div className="mt-3 text-xs">
                <p className="font-mono">{descriptorResult.value || '(nothing)'} {descriptorResult.valid ? '— accepted' : '— refused'}</p>
                {(descriptorResult.errors || []).map((e: string, i: number) => <p key={i} className="text-red-600">{e}</p>)}
                {(descriptorResult.warnings || []).map((w: string, i: number) => <p key={i} className="text-amber-700">{w}</p>)}
              </div>
            )}
          </Card>

          <Card title="KYB recheck queue" icon={<Users size={18} />}>
            {recheck.length === 0 ? (
              <Empty>No approved merchant is due a periodic refresh. Cadence is {Object.entries(mcc?.recheckMonths || { LOW: 24, MEDIUM: 12, HIGH: 6 }).map(([k, v]) => `${k} ${v}mo`).join(', ')}.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <Table head={<tr><Th>Application</Th><Th>Tier</Th><Th>Was due</Th><Th>Overdue</Th><Th></Th></tr>}>
                  {recheck.map((item: any) => (
                    <tr key={item.id}>
                      <Td className="font-mono text-xs">{String(item.id).slice(0, 8)}</Td>
                      <Td><Badge tone={TIER_TONES[String(item.tier).toUpperCase()] || 'info'}>{item.tier}</Badge></Td>
                      <Td>{dayOnly(item.due)}</Td>
                      <Td className={item.overdueDays > 0 ? 'text-red-600' : ''}>{item.overdueDays}d</Td>
                      <Td>
                        <div className="flex gap-2">
                          <button className={ghostButton} onClick={() => openApplication(item.id)}>Open file</button>
                          <button className={ghostButton} onClick={() => markRechecked(item.id)} disabled={busy === `recheck:${item.id}`}>Refresh done</button>
                        </div>
                      </Td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
