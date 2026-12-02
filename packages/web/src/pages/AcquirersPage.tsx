import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Activity, GitCompare, Plus, RadioTower, RefreshCw, Route, Trash2 } from 'lucide-react';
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
 * Acquirer routing. One merchant, several acquirers: the router picks who takes a
 * charge, health pushes a broken acquirer out of rotation, and a negotiated volume
 * cap stops the merchant from being over-billed. `select` and `compare` below let an
 * operator see the decision and the price difference before it happens on a real
 * card — the same maths services/acquirerRouting.ts runs at charge time.
 */

const BRANDS = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY'];
const CARD_TYPES = ['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL'];
const ENTRIES = ['CONTACTLESS', 'CHIP', 'SWIPE', 'MANUAL', 'ECOMMERCE', 'TOKEN'];
const RISK_TIERS = ['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED'];
const STRATEGIES = ['PRIORITY', 'COST', 'WEIGHTED'];
const HEALTH_TONES: Record<string, 'good' | 'warn' | 'bad'> = { HEALTHY: 'good', DEGRADED: 'warn', DOWN: 'bad' };

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const stamp = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

const list = (value: string) => value.split(',').map((v) => v.trim().toUpperCase()).filter(Boolean);

const EMPTY_ROUTE = {
  acquirerCode: 'STRIPE', priority: '', enabled: 'true', weight: '100',
  mccAllow: '', brandAllow: '', countryAllow: '', monthlyVolumeCap: '', markupBpsOverride: '',
};

const EMPTY_CONTEXT = {
  amount: '120.00', currency: 'USD', brand: 'VISA', cardType: 'CREDIT', entry: 'ECOMMERCE',
  country: 'US', cardCountry: 'US', mcc: '5411', riskTier: 'LOW', requiresLevel3: 'false',
  cardOnFile: 'false', monthlyVolumeToDate: '', strategy: '', capabilities: '',
};

export default function AcquirersPage() {
  const [catalogue, setCatalogue] = useState<any>(null);
  const [routes, setRoutes] = useState<any[]>([]);
  const [failover, setFailover] = useState<any>(null);
  const [health, setHealth] = useState<any>(null);
  const [policy, setPolicy] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [decision, setDecision] = useState<any>(null);
  const [comparison, setComparison] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_ROUTE });
  const [context, setContext] = useState({ ...EMPTY_CONTEXT });
  const [compareCodes, setCompareCodes] = useState('STRIPE,ADYEN');
  const [outcome, setOutcome] = useState({ acquirerCode: 'STRIPE', success: 'true', error: '', customerDecline: 'false', approvalRate: '', commit: 'true' });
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
    const [cat, row, fo, he] = await Promise.all([
      run('catalogue', () => api.getAcquirerCatalogue()),
      run('routes', () => api.getAcquirers()),
      run('failover', () => api.getAcquirerFailover(24)),
      run('health', () => api.getAcquirerHealth()),
    ]);
    setCatalogue(cat);
    setRoutes(Array.isArray(row) ? row : row?.rows || []);
    setPolicy(row?.policy || null);
    setFailover(fo);
    setHealth(he);
  }, [run]);

  useEffect(() => { load(); }, [load]);

  const sync = async () => {
    const data = await run('sync', () => api.syncAcquirerCatalogue());
    if (data) {
      note(`Directory synced: ${data.synced} entries installed, ${data.kept?.length ?? 0} custom entries kept (${data.kept?.join(', ') || 'none'}).`);
      load();
    }
  };

  const createContext = () => {
    const payload: Record<string, unknown> = {
      amount: Number(context.amount || 0),
      currency: context.currency.toUpperCase(),
      country: context.country.toUpperCase(),
      cardCountry: context.cardCountry.toUpperCase(),
      requiresLevel3: context.requiresLevel3 === 'true',
      cardOnFile: context.cardOnFile === 'true',
    };
    if (context.brand) payload.brand = context.brand;
    if (context.cardType) payload.cardType = context.cardType;
    if (context.entry) payload.entry = context.entry;
    if (context.mcc) payload.mcc = context.mcc;
    if (context.riskTier) payload.riskTier = context.riskTier;
    if (context.monthlyVolumeToDate) payload.monthlyVolumeToDate = Number(context.monthlyVolumeToDate);
    if (context.strategy) payload.strategy = context.strategy;
    if (context.capabilities.trim()) payload.capabilities = list(context.capabilities);
    return payload;
  };

  const select = async () => {
    const data = await run('select', () => api.selectAcquirer(createContext()));
    if (data) {
      note(data.decision?.acquirerCode
        ? `A ${money(context.amount)} sale would route to ${data.decision.acquirerCode} (${data.decision.connector}) — ${data.decision.reason}`
        : `Nothing would take a ${money(context.amount)} sale: ${data.decision?.reason}`);
      setDecision(data);
    }
  };

  const compare = async () => {
    const codes = list(compareCodes);
    if (codes.length < 2) { setError('Give at least two acquirer codes to compare.'); return; }
    const data = await run('compare', () => api.compareAcquirers({ ...createContext(), codes }));
    if (data) {
      const rows: any[] = data.comparison || [];
      const cheapest = rows.length ? rows.reduce((a, b) => (a.cost <= b.cost ? a : b)) : null;
      note(cheapest
        ? `Cheapest on this sale: ${cheapest.name} at ${money(cheapest.cost)} (${cheapest.bps} bps). ${data.unknownCodes?.length ? `Skipped, not in catalogue: ${data.unknownCodes.join(', ')}.` : ''}`
        : 'None of those codes are in the catalogue, so there is nothing to price.');
      setComparison(data);
    }
  };

  const recordOutcome = async () => {
    const payload: Record<string, unknown> = {
      acquirerCode: outcome.acquirerCode,
      success: outcome.success === 'true',
      customerDecline: outcome.customerDecline === 'true',
      commit: outcome.commit === 'true',
    };
    if (outcome.error.trim()) payload.error = outcome.error.trim();
    if (outcome.approvalRate) payload.approvalRate = Number(outcome.approvalRate);
    const data = await run('outcome', () => api.recordAcquirerOutcome(payload));
    if (data) {
      note(`${data.committed ? 'Booked' : 'Dry run'}: ${data.acquirerCode} is now ${data.healthStatus} (${data.consecutiveFailures} consecutive hard failure(s)). ${data.message}${data.fallback ? ` Traffic would fall over to ${data.fallback}.` : ''}`);
      load();
    }
  };

  const createRoute = async () => {
    const payload: Record<string, unknown> = {
      acquirerCode: form.acquirerCode,
      enabled: form.enabled === 'true',
      weight: Number(form.weight || 100),
      mccAllow: list(form.mccAllow),
      brandAllow: list(form.brandAllow),
      countryAllow: list(form.countryAllow),
    };
    if (form.priority) payload.priority = Number(form.priority);
    if (form.monthlyVolumeCap !== '') payload.monthlyVolumeCap = Number(form.monthlyVolumeCap);
    if (form.markupBpsOverride !== '') payload.markupBpsOverride = Number(form.markupBpsOverride);
    const saved = await run('create', () => api.createAcquirer(payload));
    if (saved) {
      note(`Route declared for ${saved.acquirerCode} at priority ${saved.priority}.${saved.connectorNotice ? ` ${saved.connectorNotice}` : ''}`);
      setShowForm(false);
      setForm({ ...EMPTY_ROUTE });
      load();
    }
  };

  const patchRoute = async (id: string, patch: Record<string, unknown>, label: string) => {
    const saved = await run(`patch:${id}`, () => api.updateAcquirer(id, patch));
    if (saved) {
      note(`${label}. ${saved.connectorNotice || ''}`.trim());
      load();
      if (detail?.id === id) setDetail({ ...detail, ...patch, ...saved });
    }
  };

  const removeRoute = async (id: string) => {
    const data = await run(`delete:${id}`, () => api.deleteAcquirer(id));
    if (data) {
      note(`Removed the ${data.deleted} route; ${data.enabledRemaining} enabled route(s) remain${data.enabledRemaining === 0 ? ' — card charges now fall back to the platform default provider.' : '.'}`);
      setDetail(null);
      load();
    }
  };

  const openRoute = async (id: string) => {
    setDetail(await run(`detail:${id}`, () => api.getAcquirer(id)));
  };

  const entries: any[] = catalogue?.entries || [];
  const capabilities: string[] = catalogue?.capabilities || [];

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Acquirer routing"
        subtitle="Which acquirer takes a charge, what it costs against your plan, and who absorbs the volume when one of them falls over."
        actions={
          <>
            <button className={ghostButton} onClick={sync} disabled={busy === 'sync'}>
              <RefreshCw size={14} className="inline -mt-0.5 mr-1" />{busy === 'sync' ? 'Syncing…' : 'Sync directory'}
            </button>
            <button className={primaryButton} onClick={() => setShowForm((v) => !v)}><Plus size={14} className="inline -mt-0.5 mr-1" />Declare a route</button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Routing ready" value={health?.ok ? 'yes' : 'no'} tone={health?.ok ? 'good' : 'bad'} hint={health?.primary ? `primary ${health.primary}` : 'no reachable route'} />
        <Stat label="Enabled routes" value={health?.enabledRoutes ?? 0} hint={`${health?.reachableRoutes ?? 0} can actually take traffic`} tone={health?.reachableRoutes ? 'default' : 'warn'} />
        <Stat label="Down" value={failover?.down?.length ?? 0} tone={failover?.down?.length ? 'bad' : 'good'} hint={`trip after ${policy?.failureThreshold ?? 3} hard failures`} />
        <Stat label="Degraded" value={failover?.degraded?.length ?? 0} tone={failover?.degraded?.length ? 'warn' : 'good'} hint={`approval under ${((policy?.degradedApprovalRate ?? 0.75) * 100).toFixed(0)}%`} />
        <Stat label="Strategy" value={policy?.strategy || 'PRIORITY'} hint={`${policy?.cooldownMinutes ?? 10}min cooldown before a probe`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {(health?.reasons || []).length > 0 && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {health.reasons.join(' ')}
        </div>
      )}

      {showForm && (
        <Card title="Declare an acquirer route" icon={<Plus size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Acquirer" hint="catalogue codes only">
              <select className={inputClass} value={form.acquirerCode} onChange={(e) => setForm({ ...form, acquirerCode: e.target.value })}>
                {entries.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}{entry.connector === 'none' ? ' (no connector)' : ''}</option>)}
              </select>
            </Field>
            <Field label="Priority" hint="blank = last"><input className={inputClass} inputMode="numeric" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} /></Field>
            <Field label="Weight" hint="for WEIGHTED strategy"><input className={inputClass} inputMode="numeric" value={form.weight} onChange={(e) => setForm({ ...form, weight: e.target.value })} /></Field>
            <Field label="Enabled">
              <select className={inputClass} value={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.value })}>
                <option value="true">Yes</option><option value="false">No</option>
              </select>
            </Field>
            <Field label="MCC allow-list" hint="blank = all"><input className={inputClass + ' font-mono text-xs'} value={form.mccAllow} onChange={(e) => setForm({ ...form, mccAllow: e.target.value })} placeholder="5411, 5541" /></Field>
            <Field label="Brands" hint="blank = all"><input className={inputClass + ' font-mono text-xs'} value={form.brandAllow} onChange={(e) => setForm({ ...form, brandAllow: e.target.value })} placeholder="VISA,MASTERCARD" /></Field>
            <Field label="Countries" hint="blank = all"><input className={inputClass + ' font-mono text-xs'} value={form.countryAllow} onChange={(e) => setForm({ ...form, countryAllow: e.target.value })} placeholder="US,CA" /></Field>
            <Field label="Monthly volume cap" hint="blank = uncapped"><input className={inputClass} inputMode="decimal" value={form.monthlyVolumeCap} onChange={(e) => setForm({ ...form, monthlyVolumeCap: e.target.value })} /></Field>
            <Field label="Markup override (bps)" hint="blank = catalogue"><input className={inputClass} inputMode="numeric" value={form.markupBpsOverride} onChange={(e) => setForm({ ...form, markupBpsOverride: e.target.value })} /></Field>
          </div>
          <button className={primaryButton + ' mt-3'} onClick={createRoute} disabled={busy === 'create'}>{busy === 'create' ? 'Saving…' : 'Save route'}</button>
        </Card>
      )}

      <Card
        title="Routing table"
        icon={<Route size={18} />}
        actions={failover ? <Badge tone={failover.down?.length ? 'bad' : 'good'}>{failover.healthy}/{failover.total} healthy</Badge> : null}
      >
        {routes.length === 0 ? (
          <Empty>No acquirer routes yet. Until one exists, charges go to the platform default provider with no failover.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Pri</Th><Th>Acquirer</Th><Th>Connector</Th><Th>Weight</Th><Th>Allow-lists</Th><Th>Volume cap</Th><Th>Markup</Th><Th>Health</Th><Th></Th></tr>}>
              {routes.map((r) => (
                <tr key={r.id} className={`cursor-pointer ${detail?.id === r.id ? 'bg-amber-50' : ''}`} onClick={() => openRoute(r.id)}>
                  <Td>{r.priority}</Td>
                  <Td className="font-medium">{r.acquirerName}<br /><span className="font-mono text-xs text-gray-500">{r.acquirerCode}</span></Td>
                  <Td className="text-xs">{r.connector}{r.canTakeTraffic ? <Badge tone="good">live</Badge> : <Badge tone="warn">intent only</Badge>}</Td>
                  <Td>{r.weight}</Td>
                  <Td className="text-xs text-gray-500">
                    {r.mccAllow?.length ? `${r.mccAllow.length} mcc` : 'any mcc'} · {r.brandAllow?.length ? r.brandAllow.join('/') : 'any brand'} · {r.countryAllow?.length ? r.countryAllow.join('/') : 'any country'}
                  </Td>
                  <Td>{r.monthlyVolumeCap == null ? 'uncapped' : money(r.monthlyVolumeCap)}</Td>
                  <Td>{r.markupBpsOverride == null ? 'catalogue' : `${r.markupBpsOverride} bps`}</Td>
                  <Td>
                    <Badge tone={HEALTH_TONES[String(r.healthStatus).toUpperCase()] || 'good'}>{r.healthStatus}</Badge>
                    {Number(r.consecutiveFailures) > 0 ? <span className="text-xs text-gray-500"> {r.consecutiveFailures} fail</span> : null}
                  </Td>
                  <Td>
                    <div className="flex gap-2" onClick={(e) => e.stopPropagation()}>
                      <button className={ghostButton} onClick={() => patchRoute(r.id, { enabled: !r.enabled }, r.enabled ? `${r.acquirerCode} taken out of rotation` : `${r.acquirerCode} put back in rotation`)} disabled={busy === `patch:${r.id}`}>
                        {r.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button className={dangerButton} onClick={() => removeRoute(r.id)} disabled={busy === `delete:${r.id}`}><Trash2 size={14} className="inline -mt-0.5" /></button>
                    </div>
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
        {detail && (
          <div className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="font-semibold">{detail.acquirerCode} route</span>
              <Badge tone={HEALTH_TONES[String(detail.healthStatus).toUpperCase()] || 'good'}>{detail.healthStatus}</Badge>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-3 md:grid-cols-4">
              <div><div className="text-xs text-gray-500">Settles in</div><div className="font-semibold">{detail.entry?.settledInDays ?? '—'} days</div></div>
              <div><div className="text-xs text-gray-500">Catalogue markup</div><div className="font-semibold">{detail.entry?.markupBps ?? 0} bps</div></div>
              <div><div className="text-xs text-gray-500">Volume this month</div><div className="font-semibold">{money(detail.volumeToDate)}</div></div>
              <div><div className="text-xs text-gray-500">Cap remaining</div><div className={`font-semibold ${detail.capRemaining != null && detail.capRemaining <= 0 ? 'text-red-600' : ''}`}>{detail.capRemaining == null ? 'uncapped' : money(detail.capRemaining)}</div></div>
            </div>
            <p className="mt-2 text-xs text-gray-500">
              Brands {detail.entry?.cardBrands?.join(', ') || '—'} · countries {(detail.entry?.countries || []).slice(0, 8).join(', ')}{(detail.entry?.countries || []).length > 8 ? '…' : ''} · capabilities {detail.entry?.supports?.join(', ') || '—'} · risk tiers {(detail.entry?.riskTiers || []).join(', ') || 'any'}
            </p>
            {detail.lastError ? <p className="mt-1 text-xs text-red-600">Last error {stamp(detail.lastProbedAt)}: {detail.lastError}</p> : <p className="mt-1 text-xs text-gray-500">Last probe {stamp(detail.lastProbedAt)}.</p>}
            <div className="mt-3 flex flex-wrap gap-2">
              <Field label="Priority"><input className={inputClass + ' w-20'} defaultValue={detail.priority} onBlur={(e) => { const v = Number(e.target.value); if (v && v !== detail.priority) patchRoute(detail.id, { priority: v }, `Priority set to ${v}`); }} /></Field>
              <Field label="Weight"><input className={inputClass + ' w-20'} defaultValue={detail.weight} onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v !== detail.weight) patchRoute(detail.id, { weight: v }, `Weight set to ${v}`); }} /></Field>
              <Field label="Cap"><input className={inputClass + ' w-28'} defaultValue={detail.monthlyVolumeCap ?? ''} onBlur={(e) => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== detail.monthlyVolumeCap) patchRoute(detail.id, { monthlyVolumeCap: v }, v == null ? 'Volume cap cleared' : `Volume cap set to ${money(v)}`); }} /></Field>
              <Field label="Markup bps"><input className={inputClass + ' w-20'} defaultValue={detail.markupBpsOverride ?? ''} onBlur={(e) => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== detail.markupBpsOverride) patchRoute(detail.id, { markupBpsOverride: v }, v == null ? 'Markup back to catalogue' : `Markup set to ${v} bps`); }} /></Field>
            </div>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Route a test sale" icon={<Route size={18} />}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Amount"><input className={inputClass} inputMode="decimal" value={context.amount} onChange={(e) => setContext({ ...context, amount: e.target.value })} /></Field>
            <Field label="Currency"><input className={inputClass} maxLength={3} value={context.currency} onChange={(e) => setContext({ ...context, currency: e.target.value.toUpperCase() })} /></Field>
            <Field label="Strategy">
              <select className={inputClass} value={context.strategy} onChange={(e) => setContext({ ...context, strategy: e.target.value })}>
                <option value="">Policy default</option>
                {STRATEGIES.map((s) => <option key={s}>{s}</option>)}
              </select>
            </Field>
            <Field label="Brand">
              <select className={inputClass} value={context.brand} onChange={(e) => setContext({ ...context, brand: e.target.value })}>
                <option value="">Unknown</option>
                {BRANDS.map((b) => <option key={b}>{b}</option>)}
              </select>
            </Field>
            <Field label="Card type">
              <select className={inputClass} value={context.cardType} onChange={(e) => setContext({ ...context, cardType: e.target.value })}>
                {CARD_TYPES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="Entry">
              <select className={inputClass} value={context.entry} onChange={(e) => setContext({ ...context, entry: e.target.value })}>
                {ENTRIES.map((en) => <option key={en}>{en}</option>)}
              </select>
            </Field>
            <Field label="Merchant country"><input className={inputClass} maxLength={2} value={context.country} onChange={(e) => setContext({ ...context, country: e.target.value.toUpperCase() })} /></Field>
            <Field label="Card country"><input className={inputClass} maxLength={2} value={context.cardCountry} onChange={(e) => setContext({ ...context, cardCountry: e.target.value.toUpperCase() })} /></Field>
            <Field label="MCC"><input className={inputClass} maxLength={6} value={context.mcc} onChange={(e) => setContext({ ...context, mcc: e.target.value })} /></Field>
            <Field label="Risk tier">
              <select className={inputClass} value={context.riskTier} onChange={(e) => setContext({ ...context, riskTier: e.target.value })}>
                <option value="">From underwriting</option>
                {RISK_TIERS.map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Month-to-date volume"><input className={inputClass} inputMode="decimal" value={context.monthlyVolumeToDate} onChange={(e) => setContext({ ...context, monthlyVolumeToDate: e.target.value })} placeholder="blank = live figure" /></Field>
            <Field label="Required capabilities"><input className={inputClass + ' font-mono text-xs'} value={context.capabilities} onChange={(e) => setContext({ ...context, capabilities: e.target.value })} placeholder="LEVEL3,3DS2" /></Field>
            <Field label="Level 3 required">
              <select className={inputClass} value={context.requiresLevel3} onChange={(e) => setContext({ ...context, requiresLevel3: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <Field label="Card on file">
              <select className={inputClass} value={context.cardOnFile} onChange={(e) => setContext({ ...context, cardOnFile: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
          </div>
          <div className="mt-3 flex gap-2">
            <button className={primaryButton} onClick={select} disabled={busy === 'select'}>{busy === 'select' ? 'Choosing…' : 'Who takes it?'}</button>
            <button className={ghostButton} onClick={compare} disabled={busy === 'compare'}><GitCompare size={14} className="inline -mt-0.5 mr-1" />{busy === 'compare' ? 'Pricing…' : 'Compare codes'}</button>
          </div>
          <Field label="Compare these codes" hint="comma separated"><input className={inputClass + ' font-mono text-xs'} value={compareCodes} onChange={(e) => setCompareCodes(e.target.value)} /></Field>

          {decision?.decision && (
            <div className="mt-4">
              <p className="text-sm">
                <span className="font-semibold">{decision.decision.acquirerCode || 'No route'}</span>
                {decision.decision.connector ? <Badge tone="info">{decision.decision.connector}</Badge> : null}
                {decision.decision.fallback ? <span className="text-xs text-gray-500"> fallback {decision.decision.fallback}</span> : null}
              </p>
              <p className="text-xs text-gray-600">{decision.decision.reason}</p>
              <p className="mt-1 text-xs text-gray-500">Attempt order: {decision.decision.attemptedOrder?.join(' → ') || '—'} · strategy {decision.decision.strategy} · {decision.routesConsidered} route(s) considered</p>
              <div className="mt-3 overflow-x-auto">
                <Table head={<tr><Th>Acquirer</Th><Th>Eligible</Th><Th>Est. cost</Th><Th>bps</Th><Th>Settles</Th><Th>Why</Th></tr>}>
                  {(decision.decision.candidates || []).map((c: any) => (
                    <tr key={c.acquirerCode}>
                      <Td className="font-medium">{c.acquirerCode}{c.selected ? ' ★' : ''}</Td>
                      <Td><Badge tone={c.eligible ? 'good' : 'bad'}>{c.eligible ? 'yes' : 'no'}</Badge></Td>
                      <Td>{c.estimatedCost == null ? '—' : money(c.estimatedCost)}</Td>
                      <Td>{c.estimatedBps ?? '—'}</Td>
                      <Td>{c.settledInDays}d</Td>
                      <Td className="text-xs">{c.reason}{(c.blockers || []).length ? ` — blocked by ${c.blockers.join(', ')}` : ''}</Td>
                    </tr>
                  ))}
                </Table>
              </div>
            </div>
          )}

          {comparison?.comparison?.length > 0 && (
            <div className="mt-4 overflow-x-auto">
              <Table head={<tr><Th>Acquirer</Th><Th>Cost on this sale</Th><Th>bps</Th><Th>vs cheapest</Th><Th>Settles</Th><Th>Connector</Th></tr>}>
                {comparison.comparison.map((c: any) => (
                  <tr key={c.code}>
                    <Td className="font-medium">{c.name}</Td>
                    <Td>{money(c.cost)}</Td>
                    <Td>{c.bps}</Td>
                    <Td className={c.delta && c.delta > 0 ? 'text-red-600' : 'text-emerald-700'}>{c.delta == null ? '—' : `${c.delta >= 0 ? '+' : ''}${money(c.delta)}`}</Td>
                    <Td>{c.settledInDays}d</Td>
                    <Td className="text-xs">{c.connector}</Td>
                  </tr>
                ))}
              </Table>
              <p className="mt-2 text-xs text-gray-500">Priced against the active plan ({comparison.plan?.model}, {comparison.plan?.markupBps} bps markup).</p>
            </div>
          )}
        </Card>

        <Card title="Fail over & health" icon={<RadioTower size={18} />}>
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            <div><div className="text-xs text-gray-500">Routes</div><div className="font-semibold">{failover?.total ?? 0}</div></div>
            <div><div className="text-xs text-gray-500">Healthy</div><div className="font-semibold">{failover?.healthy ?? 0}</div></div>
            <div><div className="text-xs text-gray-500">Failed over in 24h</div><div className="font-semibold">{(failover?.recentlyFailedOver || []).length}</div></div>
            <div><div className="text-xs text-gray-500">Cooldown</div><div className="font-semibold">{failover?.cooldownMinutes ?? policy?.cooldownMinutes ?? 10} min</div></div>
          </div>
          {(failover?.down || []).length > 0 && (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
              {(failover.down || []).map((d: any) => (
                <div key={d.code}>{d.code}: {d.lastError || 'no error recorded'} since {stamp(d.since)} — next probe allowed in {Math.max(0, (failover.probeAt || []).find((p: any) => p.acquirerCode === d.code)?.waiting ?? 0)} min</div>
              ))}
            </div>
          )}
          {(failover?.degraded || []).length > 0 && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
              {(failover.degraded || []).map((d: any) => (
                <div key={d.code}>{d.code}: {d.failures} consecutive failure(s), {d.lastError || 'approval rate below threshold'}</div>
              ))}
            </div>
          )}
          <div className="mt-4 border-t pt-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Fold in a charge result</div>
            <div className="mt-2 grid gap-3 md:grid-cols-3">
              <Field label="Acquirer">
                <select className={inputClass} value={outcome.acquirerCode} onChange={(e) => setOutcome({ ...outcome, acquirerCode: e.target.value })}>
                  {routes.map((r) => <option key={r.acquirerCode} value={r.acquirerCode}>{r.acquirerCode}</option>)}
                </select>
              </Field>
              <Field label="Outcome">
                <select className={inputClass} value={outcome.success} onChange={(e) => setOutcome({ ...outcome, success: e.target.value })}>
                  <option value="true">Approved</option><option value="false">Failed</option>
                </select>
              </Field>
              <Field label="Error" hint="issuer declines never trip a route"><input className={inputClass + ' font-mono text-xs'} value={outcome.error} onChange={(e) => setOutcome({ ...outcome, error: e.target.value })} placeholder="ETIMEDOUT / do_not_honor" /></Field>
              <Field label="Customer decline">
                <select className={inputClass} value={outcome.customerDecline} onChange={(e) => setOutcome({ ...outcome, customerDecline: e.target.value })}>
                  <option value="false">No</option><option value="true">Yes (issuer said no)</option>
                </select>
              </Field>
              <Field label="Approval rate" hint="0–1, optional"><input className={inputClass} inputMode="decimal" value={outcome.approvalRate} onChange={(e) => setOutcome({ ...outcome, approvalRate: e.target.value })} /></Field>
              <Field label="Book it">
                <select className={inputClass} value={outcome.commit} onChange={(e) => setOutcome({ ...outcome, commit: e.target.value })}>
                  <option value="true">Commit</option><option value="false">Dry run</option>
                </select>
              </Field>
            </div>
            <button className={ghostButton + ' mt-3'} onClick={recordOutcome} disabled={busy === 'outcome' || !routes.length}>
              <Activity size={14} className="inline -mt-0.5 mr-1" />{busy === 'outcome' ? 'Recording…' : 'Record outcome'}
            </button>
            {!routes.length && <p className="mt-2 text-xs text-gray-500">Declare a route first — health lives on the route.</p>}
          </div>
        </Card>
      </div>

      <Card title="Acquirer directory" icon={<RefreshCw size={18} />} actions={<Badge tone="info">{catalogue?.coverage?.liveCount ?? 0} with a connector · {catalogue?.coverage?.directoryCount ?? 0} directory only</Badge>}>
        <p className="mb-3 text-xs text-gray-500">{catalogue?.note}</p>
        <p className="mb-3 text-xs text-gray-500">Capability vocabulary: {(capabilities || []).join(', ') || 'none published'}.</p>
        {entries.length === 0 ? (
          <Empty>The directory table is empty. Use “Sync directory” (platform role) to install the shipped entries.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Code</Th><Th>Name</Th><Th>Connector</Th><Th>Brands</Th><Th>Countries</Th><Th>Markup</Th><Th>Settles</Th><Th>Capabilities</Th><Th>Risk tiers</Th></tr>}>
              {entries.map((entry: any) => (
                <tr key={entry.code}>
                  <Td className="font-mono text-xs">{entry.code}</Td>
                  <Td className="font-medium">{entry.name}</Td>
                  <Td><Badge tone={entry.connector === 'none' ? 'warn' : 'good'}>{entry.connector}</Badge></Td>
                  <Td className="text-xs">{(entry.cardBrands || []).join(', ')}</Td>
                  <Td className="text-xs">{(entry.countries || []).length} listed</Td>
                  <Td>{entry.markupBps} bps</Td>
                  <Td>{entry.settledInDays}d</Td>
                  <Td className="text-xs">{(entry.supports || []).join(', ')}</Td>
                  <Td className="text-xs">{(entry.riskTiers || []).join(', ') || 'any'}</Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
