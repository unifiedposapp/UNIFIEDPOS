import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Calculator, Receipt, Scale, ShieldCheck, Plus, RefreshCw, TrendingDown } from 'lucide-react';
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
 * Merchant processing pricing. A statement-style cost ledger, versioned plans
 * with a price-lock audit, a per-charge estimator and a plan-vs-plan comparison.
 * Every figure is computed by services/processingPricing.ts on the server, so the
 * number on screen is the number the cost line and the receipt will carry.
 */

const MODELS = ['INTERCHANGE_PLUS', 'TIERED', 'FLAT', 'MEMBERSHIP'];
const BRANDS = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY', 'OTHER'];
const CARD_TYPES = ['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL'];
const ENTRIES = ['CONTACTLESS', 'CHIP', 'SWIPE', 'MANUAL', 'ECOMMERCE', 'TOKEN'];
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  ACTIVE: 'good', SUPERSEDED: 'info', CANCELLED: 'bad', DRAFT: 'warn',
};
const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });

const EMPTY_PLAN = {
  name: '', model: 'INTERCHANGE_PLUS', markupBps: '30', perTransaction: '0.10',
  monthlyFee: '0', pciFee: '0', statementFee: '0', batchFee: '0', chargebackFee: '0',
  currency: 'USD', acquirerCode: '', effectiveFrom: '', notes: '',
  flatRatePercent: '', flatPerTransaction: '', qualifiedRatePercent: '',
  midRatePercent: '', otherRatePercent: '', volumeTiers: '',
};

const numOr = (raw: string): number | undefined => {
  if (raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

export default function ProcessingPage() {
  const [overview, setOverview] = useState<any>(null);
  const [plans, setPlans] = useState<any[]>([]);
  const [costLines, setCostLines] = useState<any[]>([]);
  const [detail, setDetail] = useState<any>(null);
  const [statement, setStatement] = useState<any>(null);
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const [estimate, setEstimate] = useState<any>(null);
  const [comparison, setComparison] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_PLAN });
  const [editId, setEditId] = useState<string | null>(null);
  const [estimateForm, setEstimateForm] = useState({
    amount: '42.50', brand: 'VISA', cardType: 'CREDIT', entry: 'CONTACTLESS',
    level: '1', regulated: 'false', monthlyVolume: '250000', planId: '',
  });
  const [compareForm, setCompareForm] = useState({
    currentPlanId: '', candidatePlanId: '', volume: '250000', transactions: '6200',
    batches: '30', brandMix: 'VISA', cardPresentShare: '70',
  });
  const [levelForm, setLevelForm] = useState({
    amount: '420.00', brand: 'VISA', cardType: 'COMMERCIAL', cardPresent: 'true', level: '3',
    taxId: '', customerCode: '', invoiceNumber: '', taxAmount: '',
  });
  const [levelAssess, setLevelAssess] = useState<any>(null);
  const logRef = useRef<HTMLDivElement>(null);

  // Action buttons must show they are working and land the operator on the
  // answer — a generate click that silently refreshes a table reads as a no-op.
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
    const [o, p, c] = await Promise.all([
      run('overview', () => api.getProcessingOverview()),
      run('plans', () => api.getProcessingPlans({ limit: '200' })),
      run('costs', () => api.getCardCostLines({ limit: '60' })),
    ]);
    setOverview(o);
    setPlans(Array.isArray(p) ? p : []);
    setCostLines(Array.isArray(c) ? c : []);
  }, [run]);

  useEffect(() => { load(); }, [load]);

  const openPlan = async (id: string) => setDetail(await run(`detail:${id}`, () => api.getProcessingPlan(id)));

  const buildPlanBody = (src: typeof EMPTY_PLAN) => {
    const body: Record<string, unknown> = {
      model: src.model,
      markupBps: Number(src.markupBps || 0),
      currency: src.currency || 'USD',
    };
    if (src.name.trim()) body.name = src.name.trim();
    if (src.acquirerCode.trim()) body.acquirerCode = src.acquirerCode.trim();
    if (src.effectiveFrom) body.effectiveFrom = src.effectiveFrom;
    if (src.notes.trim()) body.notes = src.notes.trim();
    for (const field of ['perTransaction', 'monthlyFee', 'pciFee', 'statementFee', 'batchFee', 'chargebackFee',
      'flatRatePercent', 'flatPerTransaction', 'qualifiedRatePercent', 'midRatePercent', 'otherRatePercent'] as const) {
      const value = numOr(src[field]);
      if (value !== undefined) body[field] = value;
    }
    if (src.volumeTiers.trim()) body.volumeTiers = JSON.parse(src.volumeTiers);
    return body;
  };

  const savePlan = async () => {
    let body: Record<string, unknown>;
    try {
      body = buildPlanBody(form);
    } catch {
      setError('Volume tiers must be valid JSON, e.g. [{"upTo":50000,"markupBps":25}]');
      return;
    }
    if (editId) {
      const saved = await run('save', () => api.updateProcessingPlan(editId, body));
      setLog((l) => [`Plan version ${saved?.version ?? '?'} updated (${saved?.status ?? 'ACTIVE'}).`, ...l].slice(0, 20));
    } else {
      if (!form.name.trim()) { setError('Give the plan a name before creating it.'); return; }
      const saved = await run('save', () => api.createProcessingPlan(body));
      setLog((l) => [`Created ${saved?.name} v${saved?.version} — ${saved?.model}, ${saved?.markupBps} bps markup.`, ...l].slice(0, 20));
    }
    setShowForm(false);
    setEditId(null);
    setForm({ ...EMPTY_PLAN });
    load();
  };

  const acknowledge = async (id: string) => {
    const saved = await run(`ack:${id}`, () => api.acknowledgeProcessingPlan(id));
    setLog((l) => [`Terms acknowledged for ${saved?.name} v${saved?.version}.`, ...l].slice(0, 20));
    load();
  };

  const runEstimate = async () => {
    const data = await run('estimate', () => api.estimateProcessing({
      amount: Number(estimateForm.amount || 0),
      brand: estimateForm.brand,
      cardType: estimateForm.cardType,
      entry: estimateForm.entry,
      level: Number(estimateForm.level || 1),
      regulated: estimateForm.regulated === 'true',
      monthlyVolume: numOr(estimateForm.monthlyVolume),
      planId: estimateForm.planId || undefined,
    }));
    setEstimate(data);
    if (data?.breakdown) {
      setLog((l) => [
        `Charge of ${money(data.breakdown.amount)} costs ${money(data.breakdown.totalCost)} (${data.breakdown.effectiveBps} bps); fixed monthly add-ons ${money(data.monthlyFixed)}.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const runCompare = async () => {
    const data = await run('compare', () => api.compareProcessing({
      currentPlanId: compareForm.currentPlanId || undefined,
      candidatePlanId: compareForm.candidatePlanId || undefined,
      month: {
        volume: Number(compareForm.volume || 0),
        transactions: Number(compareForm.transactions || 0),
        batches: Number(compareForm.batches || 0),
        brandMix: compareForm.brandMix,
        cardPresentShare: Number(compareForm.cardPresentShare || 60),
      },
    }));
    setComparison(data);
    if (data?.savings) {
      setLog((l) => [
        `Candidate saves ${money(data.savings.savings)} a month (${data.savings.savingsPercent}%) against the current plan.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const loadStatement = async () => {
    const data = await run('statement', () => api.getProcessingStatement(period));
    setStatement(data);
    if (data?.rollup) {
      setLog((l) => [
        `${period}: ${data.rollup.transactions} charges, ${money(data.rollup.gross)} gross, ${money(data.rollup.totalCost)} cost (${money(data.rollup.effectiveRatePercent)}%).`,
        ...l,
      ].slice(0, 20));
    }
  };

  const runLevelAssess = async () => {
    const data = await run('level', () => api.assessProcessingLevel({
      amount: Number(levelForm.amount || 0),
      cardBrand: levelForm.brand,
      cardType: levelForm.cardType,
      cardPresent: levelForm.cardPresent === 'true',
      level: Number(levelForm.level || 1),
      taxId: levelForm.taxId || null,
      customerCode: levelForm.customerCode || null,
      invoiceNumber: levelForm.invoiceNumber || null,
      taxAmount: numOr(levelForm.taxAmount) ?? null,
    }));
    setLevelAssess(data);
    if (data) {
      setLog((l) => [
        `Level ${data.bestEffortLevel} submission ${data.qualifiable ? 'qualifies' : 'is short'}: saves ${money(data.savingsAmount)} (${data.savingsBps} bps) on this charge.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const backfill = async () => {
    const data = await run('backfill', () => api.backfillCardCosts({ limit: 500 }));
    if (data) {
      setLog((l) => [`Backfilled ${data.written} cost line(s) of ${data.scanned} scanned, ${data.skipped} already costed.`, ...l].slice(0, 20));
      load();
    }
  };

  const startEdit = (plan: any) => {
    setEditId(plan.id);
    setForm({
      ...EMPTY_PLAN,
      name: plan.name || '', model: plan.model || 'INTERCHANGE_PLUS',
      markupBps: String(plan.markupBps ?? 0), perTransaction: String(plan.perTransaction ?? 0),
      monthlyFee: String(plan.monthlyFee ?? 0), pciFee: String(plan.pciFee ?? 0),
      statementFee: String(plan.statementFee ?? 0), batchFee: String(plan.batchFee ?? 0),
      chargebackFee: String(plan.chargebackFee ?? 0), currency: plan.currency || 'USD',
      acquirerCode: plan.acquirerCode || '', effectiveFrom: '', notes: plan.notes || '',
      flatRatePercent: plan.flatRatePercent != null ? String(plan.flatRatePercent) : '',
      flatPerTransaction: plan.flatPerTransaction != null ? String(plan.flatPerTransaction) : '',
      qualifiedRatePercent: plan.qualifiedRatePercent != null ? String(plan.qualifiedRatePercent) : '',
      midRatePercent: plan.midRatePercent != null ? String(plan.midRatePercent) : '',
      otherRatePercent: plan.otherRatePercent != null ? String(plan.otherRatePercent) : '',
      volumeTiers: plan.volumeTiers ? JSON.stringify(plan.volumeTiers) : '',
    });
    setShowForm(true);
  };

  const activePlans = plans.filter((p) => p.status === 'ACTIVE');

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Processing pricing"
        subtitle="Interchange++ transparency: versioned plans, per-charge cost decomposition, statement rollups and the rate-history proof."
        actions={
          <>
            <button className={ghostButton} onClick={backfill} disabled={busy === 'backfill'}>
              <RefreshCw size={14} className={busy === 'backfill' ? 'animate-spin' : ''} />
              {busy === 'backfill' ? 'Costing…' : 'Cost unpriced charges'}
            </button>
            <button className={primaryButton} onClick={() => { setShowForm((v) => !v); setEditId(null); setForm({ ...EMPTY_PLAN }); }}>
              <Plus size={14} className="inline -mt-0.5 mr-1" />New plan
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Plan in force" value={overview?.planInForce?.name || '—'} hint={overview?.planInForce ? `v${overview.planInForce.version} · ${overview.planInForce.model}` : 'no active plan'} tone={overview?.planInForce ? 'good' : 'warn'} />
        <Stat label="Month cost" value={overview ? `$${money(overview.month?.totalCost)}` : '—'} hint={`${overview?.month?.costed ?? 0} of ${overview?.month?.charges ?? 0} charges costed`} />
        <Stat label="Effective rate" value={overview ? `${overview.month?.effectiveBps ?? 0} bps` : '—'} hint={`on ${money(overview?.month?.gross)} gross`} tone="good" />
        <Stat label="Awaiting signature" value={overview?.awaitingAcknowledgement?.length ?? 0} tone={overview?.awaitingAcknowledgement?.length ? 'warn' : 'good'} hint="unacknowledged versions" />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {showForm && (
        <Card title={editId ? 'Edit plan version' : 'New plan'} icon={<Plus size={18} />}>
          <p className="mb-3 text-xs text-gray-500">
            Editing a plan the merchant has already signed creates a new version instead of overwriting the accepted terms.
          </p>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Name"><input className={inputClass} value={form.name} disabled={!!editId} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="Model">
              <select className={inputClass} value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })}>
                {MODELS.map((m) => <option key={m}>{m}</option>)}
              </select>
            </Field>
            <Field label="Markup (bps)"><input className={inputClass} inputMode="numeric" value={form.markupBps} onChange={(e) => setForm({ ...form, markupBps: e.target.value })} /></Field>
            <Field label="Per transaction"><input className={inputClass} inputMode="decimal" value={form.perTransaction} onChange={(e) => setForm({ ...form, perTransaction: e.target.value })} /></Field>
            <Field label="Monthly fee"><input className={inputClass} inputMode="decimal" value={form.monthlyFee} onChange={(e) => setForm({ ...form, monthlyFee: e.target.value })} /></Field>
            <Field label="PCI fee"><input className={inputClass} inputMode="decimal" value={form.pciFee} onChange={(e) => setForm({ ...form, pciFee: e.target.value })} /></Field>
            <Field label="Statement fee"><input className={inputClass} inputMode="decimal" value={form.statementFee} onChange={(e) => setForm({ ...form, statementFee: e.target.value })} /></Field>
            <Field label="Batch fee"><input className={inputClass} inputMode="decimal" value={form.batchFee} onChange={(e) => setForm({ ...form, batchFee: e.target.value })} /></Field>
            <Field label="Chargeback fee"><input className={inputClass} inputMode="decimal" value={form.chargebackFee} onChange={(e) => setForm({ ...form, chargebackFee: e.target.value })} /></Field>
            <Field label="Currency"><input className={inputClass} maxLength={3} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} /></Field>
            <Field label="Acquirer code"><input className={inputClass} value={form.acquirerCode} onChange={(e) => setForm({ ...form, acquirerCode: e.target.value })} /></Field>
            <Field label="Effective from"><input type="date" className={inputClass} value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} /></Field>
            <Field label="Flat rate % (TIERED/FLAT)"><input className={inputClass} inputMode="decimal" value={form.flatRatePercent} onChange={(e) => setForm({ ...form, flatRatePercent: e.target.value })} /></Field>
            <Field label="Flat per txn"><input className={inputClass} inputMode="decimal" value={form.flatPerTransaction} onChange={(e) => setForm({ ...form, flatPerTransaction: e.target.value })} /></Field>
            <Field label="Qualified %"><input className={inputClass} inputMode="decimal" value={form.qualifiedRatePercent} onChange={(e) => setForm({ ...form, qualifiedRatePercent: e.target.value })} /></Field>
            <Field label="Mid %"><input className={inputClass} inputMode="decimal" value={form.midRatePercent} onChange={(e) => setForm({ ...form, midRatePercent: e.target.value })} /></Field>
            <Field label="Other %"><input className={inputClass} inputMode="decimal" value={form.otherRatePercent} onChange={(e) => setForm({ ...form, otherRatePercent: e.target.value })} /></Field>
            <Field label="Notes"><input className={inputClass} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
          </div>
          <Field label="Volume tiers (JSON)"><input className={inputClass + ' font-mono text-xs'} value={form.volumeTiers} placeholder='[{"upTo":50000,"markupBps":25},{"upTo":null,"markupBps":15}]' onChange={(e) => setForm({ ...form, volumeTiers: e.target.value })} /></Field>
          <button className={primaryButton + ' mt-3'} onClick={savePlan} disabled={busy === 'save' || (!editId && !form.name.trim())}>
            {busy === 'save' ? 'Saving…' : editId ? 'Save version' : 'Create plan'}
          </button>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Plans" icon={<Scale size={18} />}>
          {plans.length === 0 ? (
            <Empty>No plans recorded. Create the first one to start costing charges.</Empty>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <Table head={<tr><Th>Plan</Th><Th>Model</Th><Th>Markup</Th><Th>Per txn</Th><Th>Status</Th><Th>Signed</Th></tr>}>
                {plans.map((p) => (
                  <tr key={p.id} className="cursor-pointer" onClick={() => openPlan(p.id)}>
                    <Td className="font-medium">{p.name} <span className="text-xs text-gray-400">v{p.version}</span></Td>
                    <Td>{p.model}</Td>
                    <Td>{p.markupBps} bps</Td>
                    <Td>{money(p.perTransaction)}</Td>
                    <Td><Badge tone={STATUS_TONES[p.status] || 'info'}>{p.status}</Badge></Td>
                    <Td>{p.acknowledgedAt ? new Date(p.acknowledgedAt).toLocaleDateString() : <span className="text-amber-600">pending</span>}</Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
        </Card>

        <Card title="Estimate one charge" icon={<Calculator size={18} />}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Amount"><input className={inputClass} inputMode="decimal" value={estimateForm.amount} onChange={(e) => setEstimateForm({ ...estimateForm, amount: e.target.value })} /></Field>
            <Field label="Brand">
              <select className={inputClass} value={estimateForm.brand} onChange={(e) => setEstimateForm({ ...estimateForm, brand: e.target.value })}>
                {BRANDS.map((b) => <option key={b}>{b}</option>)}
              </select>
            </Field>
            <Field label="Card type">
              <select className={inputClass} value={estimateForm.cardType} onChange={(e) => setEstimateForm({ ...estimateForm, cardType: e.target.value })}>
                {CARD_TYPES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="Entry mode">
              <select className={inputClass} value={estimateForm.entry} onChange={(e) => setEstimateForm({ ...estimateForm, entry: e.target.value })}>
                {ENTRIES.map((en) => <option key={en}>{en}</option>)}
              </select>
            </Field>
            <Field label="Data level" hint="Level 2/3 ticket data lowers interchange">
              <select className={inputClass} value={estimateForm.level} onChange={(e) => setEstimateForm({ ...estimateForm, level: e.target.value })}>
                {[1, 2, 3].map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            </Field>
            <Field label="Regulated debit">
              <select className={inputClass} value={estimateForm.regulated} onChange={(e) => setEstimateForm({ ...estimateForm, regulated: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <Field label="Plan">
              <select className={inputClass} value={estimateForm.planId} onChange={(e) => setEstimateForm({ ...estimateForm, planId: e.target.value })}>
                <option value="">Current in-force plan</option>
                {activePlans.map((p) => <option key={p.id} value={p.id}>{p.name} v{p.version}</option>)}
              </select>
            </Field>
            <Field label="Monthly volume"><input className={inputClass} inputMode="decimal" value={estimateForm.monthlyVolume} onChange={(e) => setEstimateForm({ ...estimateForm, monthlyVolume: e.target.value })} /></Field>
            <div className="flex items-end"><button className={primaryButton} onClick={runEstimate} disabled={busy === 'estimate'}>{busy === 'estimate' ? 'Working…' : 'Estimate'}</button></div>
          </div>
          {estimate?.breakdown && (
            <div className="mt-4">
              <Table head={<tr><Th>Component</Th><Th>Amount</Th></tr>}>
                <tr><Td className="font-medium">Interchange</Td><Td>{money(estimate.breakdown.interchange)}</Td></tr>
                <tr><Td className="font-medium">Scheme</Td><Td>{money(estimate.breakdown.scheme)}</Td></tr>
                <tr><Td className="font-medium">Acquirer</Td><Td>{money(estimate.breakdown.acquirerFee)}</Td></tr>
                <tr><Td className="font-medium">Platform ({estimate.breakdown.markupBps} bps)</Td><Td>{money(estimate.breakdown.platformFee)}</Td></tr>
                <tr><Td className="font-medium">Total</Td><Td>{money(estimate.breakdown.totalCost)} · {estimate.breakdown.effectiveBps} bps</Td></tr>
              </Table>
              <p className="mt-2 text-xs text-gray-500">
                Tier {estimate.breakdown.tierLabel || '—'} · fixed monthly add-ons {money(estimate.monthlyFixed)}
              </p>
            </div>
          )}
        </Card>
      </div>

      <Card title="Compare two plans on a month of volume" icon={<Scale size={18} />}>
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Current plan">
            <select className={inputClass} value={compareForm.currentPlanId} onChange={(e) => setCompareForm({ ...compareForm, currentPlanId: e.target.value })}>
              <option value="">Choose…</option>
              {activePlans.map((p) => <option key={p.id} value={p.id}>{p.name} v{p.version}</option>)}
            </select>
          </Field>
          <Field label="Candidate plan">
            <select className={inputClass} value={compareForm.candidatePlanId} onChange={(e) => setCompareForm({ ...compareForm, candidatePlanId: e.target.value })}>
              <option value="">Choose…</option>
              {activePlans.filter((p) => p.id !== compareForm.currentPlanId).map((p) => <option key={p.id} value={p.id}>{p.name} v{p.version}</option>)}
            </select>
          </Field>
          <Field label="Volume"><input className={inputClass} inputMode="decimal" value={compareForm.volume} onChange={(e) => setCompareForm({ ...compareForm, volume: e.target.value })} /></Field>
          <Field label="Transactions"><input className={inputClass} inputMode="numeric" value={compareForm.transactions} onChange={(e) => setCompareForm({ ...compareForm, transactions: e.target.value })} /></Field>
          <Field label="Batches"><input className={inputClass} inputMode="numeric" value={compareForm.batches} onChange={(e) => setCompareForm({ ...compareForm, batches: e.target.value })} /></Field>
          <Field label="Brand mix">
            <select className={inputClass} value={compareForm.brandMix} onChange={(e) => setCompareForm({ ...compareForm, brandMix: e.target.value })}>
              {BRANDS.map((b) => <option key={b}>{b}</option>)}
            </select>
          </Field>
          <Field label="Card-present share %"><input className={inputClass} inputMode="numeric" value={compareForm.cardPresentShare} onChange={(e) => setCompareForm({ ...compareForm, cardPresentShare: e.target.value })} /></Field>
          <div className="flex items-end"><button className={primaryButton} onClick={runCompare} disabled={busy === 'compare' || !compareForm.currentPlanId || !compareForm.candidatePlanId}>{busy === 'compare' ? 'Working…' : 'Compare'}</button></div>
        </div>
        {comparison && (
          <Table head={<tr><Th>Side</Th><Th>Processing</Th><Th>Fixed</Th><Th>Total</Th><Th>Effective</Th></tr>}>
            {(['current', 'candidate'] as const).map((side) => (
              <tr key={side}>
                <Td className="font-medium capitalize">{side}</Td>
                <Td>{money(comparison[side]?.processingCost)}</Td>
                <Td>{money(comparison[side]?.fixedCost)}</Td>
                <Td>{money(comparison[side]?.totalCost)}</Td>
                <Td>{money(comparison[side]?.effectiveRatePercent)}%</Td>
              </tr>
            ))}
          </Table>
        )}
        {comparison?.savings && (
          <p className={`mt-2 text-sm ${comparison.savings.savings >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {comparison.savings.savings >= 0
              ? `Switching saves ${money(comparison.savings.savings)} per month (${comparison.savings.savingsPercent}%).`
              : `Switching would cost ${money(-comparison.savings.savings)} more per month.`}
          </p>
        )}
      </Card>

      <Card title="Level 2/3 data savings" icon={<TrendingDown size={18} />}>
        <p className="mb-3 text-xs text-gray-500">
          Commercial and card-present sales billed without ticket-level data are downgraded to the consumer
          interchange rate. Enter a representative charge to see what collecting Level 2/3 is worth and which
          single field the register should prompt for next.
        </p>
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Amount"><input className={inputClass} inputMode="decimal" value={levelForm.amount} onChange={(e) => setLevelForm({ ...levelForm, amount: e.target.value })} /></Field>
          <Field label="Brand">
            <select className={inputClass} value={levelForm.brand} onChange={(e) => setLevelForm({ ...levelForm, brand: e.target.value })}>
              {BRANDS.map((b) => <option key={b}>{b}</option>)}
            </select>
          </Field>
          <Field label="Card type">
            <select className={inputClass} value={levelForm.cardType} onChange={(e) => setLevelForm({ ...levelForm, cardType: e.target.value })}>
              {CARD_TYPES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </Field>
          <Field label="Entry" hint="Card-present discounts are smaller">
            <select className={inputClass} value={levelForm.cardPresent} onChange={(e) => setLevelForm({ ...levelForm, cardPresent: e.target.value })}>
              <option value="true">Card present</option><option value="false">Card not present</option>
            </select>
          </Field>
          <Field label="Target level">
            <select className={inputClass} value={levelForm.level} onChange={(e) => setLevelForm({ ...levelForm, level: e.target.value })}>
              {[2, 3].map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </Field>
          <Field label="Tax / VAT id"><input className={inputClass} value={levelForm.taxId} onChange={(e) => setLevelForm({ ...levelForm, taxId: e.target.value })} /></Field>
          <Field label="Customer code"><input className={inputClass} value={levelForm.customerCode} onChange={(e) => setLevelForm({ ...levelForm, customerCode: e.target.value })} /></Field>
          <Field label="Invoice number"><input className={inputClass} value={levelForm.invoiceNumber} onChange={(e) => setLevelForm({ ...levelForm, invoiceNumber: e.target.value })} /></Field>
          <Field label="Tax amount"><input className={inputClass} inputMode="decimal" value={levelForm.taxAmount} onChange={(e) => setLevelForm({ ...levelForm, taxAmount: e.target.value })} /></Field>
          <div className="flex items-end"><button className={primaryButton} onClick={runLevelAssess} disabled={busy === 'level'}>{busy === 'level' ? 'Working…' : 'Assess'}</button></div>
        </div>
        {levelAssess && (
          <div className="mt-4">
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="Savings / charge" value={`$${money(levelAssess.savingsAmount)}`} hint={`${levelAssess.savingsBps} bps`} tone={levelAssess.savingsAmount > 0 ? 'good' : 'warn'} />
              <Stat label="Best level now" value={levelAssess.bestEffortLevel} hint={levelAssess.downgradeTo ? `downgrade to L${levelAssess.downgradeTo}` : levelAssess.qualifiable ? 'qualifies as asked' : 'not yet qualifying'} />
              <Stat label="Worth collecting" value={levelAssess.worthCollecting ? 'Yes' : 'No'} tone={levelAssess.worthCollecting ? 'good' : 'default'} hint="card type / ticket" />
              <Stat label="Lines" value={levelAssess.lineCount} />
            </div>
            {(levelAssess.prompts || []).length > 0 && (
              <ul className="mt-3 space-y-1">
                {levelAssess.prompts.map((p: any, i: number) => (
                  <li key={`${p.field}-${i}`} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    <span className="font-medium">{p.label}</span> — {p.why}
                  </li>
                ))}
              </ul>
            )}
            {(levelAssess.errors || []).length > 0 && (
              <p className="mt-2 text-xs text-rose-700">Payload issues: {levelAssess.errors.join(', ')}</p>
            )}
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Statement rollup" icon={<Receipt size={18} />}
          actions={
            <div className="flex items-center gap-2">
              <input type="month" aria-label="Statement month" className={inputClass} value={period} onChange={(e) => setPeriod(e.target.value)} />
              <button className={ghostButton} onClick={loadStatement} disabled={busy === 'statement'}>{busy === 'statement' ? 'Loading…' : 'Load'}</button>
            </div>
          }>
          {!statement ? (
            <Empty>Pick a month to see the wholesale-style breakdown.</Empty>
          ) : (
            <>
              <Table head={<tr><Th>Component</Th><Th>Amount</Th></tr>}>
                <tr><Td>Gross</Td><Td>{money(statement.rollup?.gross)}</Td></tr>
                <tr><Td>Interchange</Td><Td>{money(statement.rollup?.interchange)}</Td></tr>
                <tr><Td>Scheme</Td><Td>{money(statement.rollup?.scheme)}</Td></tr>
                <tr><Td>Acquirer fees</Td><Td>{money(statement.rollup?.acquirerFees)}</Td></tr>
                <tr><Td>Platform fees</Td><Td>{money(statement.rollup?.platformFees)}</Td></tr>
                <tr><Td>Fixed fees</Td><Td>{money(statement.rollup?.fixedFees)}</Td></tr>
                <tr><Td className="font-medium">Total cost</Td><Td className="font-medium">{money(statement.rollup?.totalCost)}</Td></tr>
              </Table>
              <p className="mt-2 text-xs text-gray-500">
                {statement.charges} costed charges · {money(statement.cardDataGaps)} charge(s) missing receipt-grade card data · entry downgrade cost {money(statement.rollup?.downgradeCost)}
              </p>
            </>
          )}
        </Card>

        <Card title="Plan audit" icon={<ShieldCheck size={18} />}>
          {!detail ? (
            <Empty>Select a plan to see its rate history and what changed from the previous version.</Empty>
          ) : (
            <>
              <div className="mb-3 grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
                <Stat label="Version" value={detail.version} />
                <Stat label="Fixed monthly" value={money(detail.fixedMonthly)} />
                <Stat label="Increases" value={detail.history?.increases ?? 0} tone={detail.history?.increases ? 'warn' : 'good'} />
                <Stat label="Decreases" value={detail.history?.decreases ?? 0} tone="good" />
              </div>
              {(detail.changesFromPrevious || []).length === 0 ? (
                <p className="text-xs text-gray-500">First version — nothing to diff against.</p>
              ) : (
                <Table head={<tr><Th>Field</Th><Th>Was</Th><Th>Now</Th><Th>Direction</Th></tr>}>
                  {detail.changesFromPrevious.map((c: any, i: number) => (
                    <tr key={`${c.field}-${i}`}>
                      <Td className="font-mono text-xs">{c.field}</Td>
                      <Td>{String(c.from ?? '—')}</Td>
                      <Td>{String(c.to ?? '—')}</Td>
                      <Td><Badge tone={c.direction === 'INCREASE' ? 'bad' : 'good'}>{c.direction}</Badge></Td>
                    </tr>
                  ))}
                </Table>
              )}
              <div className="mt-3 flex gap-2">
                {!detail.acknowledgedAt && (
                  <button className={primaryButton} onClick={() => acknowledge(detail.id)} disabled={busy === `ack:${detail.id}`}>
                    {busy === `ack:${detail.id}` ? 'Saving…' : 'Acknowledge terms'}
                  </button>
                )}
                <button className={ghostButton} onClick={() => startEdit(detail)}>Edit as new version</button>
              </div>
            </>
          )}
        </Card>
      </div>

      <Card title="Cost ledger" icon={<Receipt size={18} />}>
        {costLines.length === 0 ? (
          <Empty>No card cost lines yet — take a card payment or run the backfill above.</Empty>
        ) : (
          <div className="max-h-96 overflow-y-auto">
            <Table head={<tr><Th>When</Th><Th>Brand</Th><Th>Lvl</Th><Th>Interchange</Th><Th>Scheme</Th><Th>Acquirer</Th><Th>Platform</Th><Th>Total</Th><Th>bps</Th><Th>Source</Th></tr>}>
              {costLines.map((l) => (
                <tr key={l.id}>
                  <Td className="whitespace-nowrap text-xs">{new Date(l.createdAt).toLocaleString()}</Td>
                  <Td>{l.cardBrand || '—'}</Td>
                  <Td>{l.level}</Td>
                  <Td>{money(l.interchange)}</Td>
                  <Td>{money(l.scheme)}</Td>
                  <Td>{money(l.acquirerFee)}</Td>
                  <Td>{money(l.platformFee)}</Td>
                  <Td className="font-medium">{money(l.totalCost)}</Td>
                  <Td>{l.effectiveBps}</Td>
                  <Td><Badge tone={l.estimated ? 'warn' : 'good'}>{l.estimated ? 'MODELLED' : 'STATEMENT'}</Badge></Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
