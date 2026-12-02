import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { useAuthStore } from '../stores/authStore';
import { Calculator, Percent, Plus, ScrollText, Users, Wallet } from 'lucide-react';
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
 * Channel partners: the ISO book, the referral fee and the marketplace revenue share.
 * All three are accrual ledgers, and every figure here is produced by
 * services/revenueShare.ts from the same CardCostLine rows the platform books its own
 * revenue from — a residual that is computed anywhere else cannot be defended when a
 * partner disputes it.
 */

const KIND_TONES: Record<string, 'good' | 'info' | 'violet' | 'warn'> = { ISO: 'info', RESELLER: 'violet', REFERRAL: 'warn', ISV: 'good' };
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'neutral'> = { ACTIVE: 'good', PAUSED: 'warn', TERMINATED: 'bad' };
const ACCRUAL_TONES: Record<string, 'good' | 'warn' | 'bad' | 'neutral' | 'info'> = {
  CALCULATED: 'info', APPROVED: 'good', PAID: 'neutral', DISPUTED: 'bad',
};
const SOURCES = ['REFERRAL', 'TRANSFER', 'MARKETPLACE'];
const ISV_KINDS = ['SUBSCRIPTION', 'USAGE', 'ONE_TIME'];

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const stamp = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

const thisMonth = () => new Date().toISOString().slice(0, 7);

/**
 * Tier tables are authored as "floor:bps" pairs, one per line or comma, because a
 * hand-typed JSON array in a text box is where ladder mistakes are born. The server
 * normalises the same shape (normalizeTierTable) and warns when a tier pays less
 * than the tier below it.
 */
const parseTiers = (raw: string): { minVolume: number; bps: number }[] =>
  raw
    .split(/[\n,]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [floor, rate] = line.split(/[:=\s]+/);
      return { minVolume: Number(floor), bps: Number(rate) };
    })
    .filter((t) => Number.isFinite(t.minVolume) && Number.isFinite(t.bps));

const EMPTY_PARTNER = {
  name: '', kind: 'ISO', externalRef: '', contactEmail: '', residualBps: '120', tierRows: '',
  revenueSharePercent: '', paymentTerms: 'MONTHLY', payoutThreshold: '', parentId: '',
  status: 'ACTIVE', effectiveFrom: '', platformLevel: 'false',
};

export default function PartnersPage() {
  const organization = useAuthStore((s) => s.organization);
  const role = useAuthStore((s) => s.user?.role);
  const isPlatform = role === 'SUPER_ADMIN';

  const [list, setList] = useState<any>(null);
  const [portfolio, setPortfolio] = useState<any>(null);
  const [accrualLedger, setAccrualLedger] = useState<any>(null);
  const [dormant, setDormant] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [isvResult, setIsvResult] = useState<any>(null);
  const [splitResult, setSplitResult] = useState<any>(null);
  const [referral, setReferral] = useState<any>(null);
  const [statement, setStatement] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [filters, setFilters] = useState({ kind: '', status: '' });
  const [form, setForm] = useState({ ...EMPTY_PARTNER });
  const [accrueForm, setAccrueForm] = useState({ partnerId: '', period: thisMonth(), reservePercent: '', commit: 'false' });
  const [isvForm, setIsvForm] = useState({ partnerId: '', appCode: '', merchantId: '', grossAmount: '', kind: 'SUBSCRIPTION', sharePercent: '', refunded: 'false' });
  const [settleForm, setSettleForm] = useState({ partnerId: '', period: thisMonth(), commit: 'false' });
  const [splitForm, setSplitForm] = useState({ gross: '', parentId: '', childId: '', childSharePercent: '30' });
  const [refForm, setRefForm] = useState({ platformFee: '', bps: '', flat: '', months: '12' });
  const [linkForm, setLinkForm] = useState({ organizationId: '', source: 'REFERRAL', volumeBasis: 'true' });
  const [termsForm, setTermsForm] = useState({ residualBps: '', paymentTerms: 'MONTHLY', payoutThreshold: '', status: 'ACTIVE' });
  const [payForm, setPayForm] = useState({ paymentRef: '', note: '' });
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
    const [rows, book, ledger, asleep] = await Promise.all([
      run('list', () => api.getChannelPartners({ ...(filters.kind ? { kind: filters.kind } : {}), ...(filters.status ? { status: filters.status } : {}) })),
      run('portfolio', () => api.getPartnerPortfolio({ months: 3 })),
      run('accruals', () => api.getResidualAccruals()),
      run('dormant', () => api.getDormantPartners()),
    ]);
    setList(rows);
    setPortfolio(book);
    setAccrualLedger(ledger);
    setDormant(asleep);
    setAccrueForm((f: any) => (f.partnerId ? f : { ...f, partnerId: rows?.partners?.[0]?.id || '' }));
    setSettleForm((f: any) => (f.partnerId ? f : { ...f, partnerId: rows?.partners?.[0]?.id || '' }));
    setSplitForm((f: any) => (f.parentId ? f : { ...f, parentId: rows?.partners?.[0]?.id || '' }));
  }, [run, filters.kind, filters.status]);

  useEffect(() => { load(); }, [load]);

  const partners: any[] = list?.partners || [];
  const kinds: string[] = list?.kinds || ['ISO', 'REFERRAL', 'RESELLER', 'ISV'];
  const terms: string[] = list?.terms || ['MONTHLY', 'QUARTERLY', 'ON_THRESHOLD'];
  const statuses: string[] = list?.statuses || ['ACTIVE', 'PAUSED', 'TERMINATED'];
  const policy = list?.policy || null;
  const accruals: any[] = accrualLedger?.accruals || [];
  const aging = accrualLedger?.aging || portfolio?.aging || null;
  const pending = accruals.filter((a) => String(a.status).toUpperCase() === 'CALCULATED').length;
  const tierDraft = useMemo(() => parseTiers(form.tierRows), [form.tierRows]);

  const openPartner = async (id: string) => {
    const data = await run(`detail:${id}`, () => api.getChannelPartner(id));
    setDetail(data);
    if (data?.partner) {
      const p = data.partner;
      setTermsForm({
        residualBps: String(p.residualBps ?? 0),
        paymentTerms: String(p.paymentTerms ?? 'MONTHLY'),
        payoutThreshold: p.payoutThreshold == null ? '' : String(p.payoutThreshold),
        status: String(p.status ?? 'ACTIVE'),
      });
      setLinkForm({ organizationId: organization?.id || '', source: 'REFERRAL', volumeBasis: 'true' });
      const problems = data.check?.errors?.length
        ? `${data.check.errors.length} term error(s)`
        : (data.check?.warnings?.length ? `${data.check.warnings.length} warning(s)` : 'terms validate');
      note(`${data.partner.name} (${data.partner.kind}): ${money(data.unpaidTotal)} unpaid across ${data.accruals?.length ?? 0} period(s) — ${problems}.`);
    }
  };

  const partnerPayload = () => {
    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      kind: form.kind,
      residualBps: Number(form.residualBps || 0),
      paymentTerms: form.paymentTerms,
      status: form.status,
    };
    if (form.externalRef.trim()) payload.externalRef = form.externalRef.trim();
    if (form.contactEmail.trim()) payload.contactEmail = form.contactEmail.trim();
    if (tierDraft.length) payload.tierTable = tierDraft;
    if (form.revenueSharePercent !== '') payload.revenueSharePercent = Number(form.revenueSharePercent);
    if (form.payoutThreshold !== '') payload.payoutThreshold = Number(form.payoutThreshold);
    if (form.parentId) payload.parentId = form.parentId;
    if (form.effectiveFrom) payload.effectiveFrom = new Date(form.effectiveFrom).toISOString();
    if (isPlatform) payload.organizationId = form.platformLevel === 'true' ? null : (organization?.id ?? null);
    return payload;
  };

  /**
   * Signing and re-terms go raw rather than through `call()` because the server
   * answers with a `warnings[]` beside the row ("An ISO with no residual rate has no
   * economics"), and that advice is the reason the form exists.
   */
  const createPartner = async () => {
    setBusy('create');
    setError(null);
    try {
      const res = await api.createChannelPartner(partnerPayload());
      setBusy(null);
      const row = res?.data || {};
      note(`Signed ${row.name} as ${row.kind} at ${row.residualBps} bps${(row.tierTable || []).length ? ` with a ${parseTiersCount(row.tierTable)}-tier ladder` : ''}. ${(res?.warnings || []).join(' ')}`);
      setShowForm(false);
      setForm({ ...EMPTY_PARTNER });
      load();
    } catch (e: any) {
      setBusy(null);
      setError(e instanceof Error ? e.message : String(e));
      note('The partner was not signed: those terms cannot be honoured as entered.');
    }
  };

  const updatePartner = async (id: string, patch: Record<string, unknown>, label: string) => {
    setBusy(`patch:${id}`);
    setError(null);
    try {
      const res = await api.updateChannelPartner(id, patch);
      setBusy(null);
      note(`${label}. ${(res?.warnings || []).join(' ')}`.trim());
      await load();
      if (detail?.partner?.id === id) openPartner(id);
    } catch (e: any) {
      setBusy(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const runAccrual = async () => {
    if (!accrueForm.partnerId) { setError('Pick a partner to accrue for.'); return; }
    const payload: Record<string, unknown> = {
      partnerId: accrueForm.partnerId,
      period: accrueForm.period,
      commit: accrueForm.commit === 'true',
    };
    if (accrueForm.reservePercent !== '') payload.reservePercent = Number(accrueForm.reservePercent);
    const data = await run('accrue', () => api.accruePartnerResiduals(payload));
    if (data) {
      const row = data.accrual || {};
      note(
        `${data.committed ? 'Booked' : 'Dry run'} ${row.period || accrueForm.period}: volume ${money(row.qualifiedVolume)} at ${row.bps} bps → gross ${money(row.gross)}, clawback ${money(row.chargebackDeductions)}, reserve ${money(row.reserveHeld)}, payable ${money(row.net)}. ${(data.notes || []).join(' ')}`,
      );
      setPreview(data);
      load();
    }
  };

  const recordIsv = async () => {
    if (!isvForm.partnerId || !isvForm.appCode.trim()) { setError('An ISV event needs a partner and an app code.'); return; }
    const merchantId = isvForm.merchantId.trim() || organization?.id || '';
    const events = [{
      appCode: isvForm.appCode.trim(),
      organizationId: merchantId,
      grossAmount: Number(isvForm.grossAmount || 0),
      kind: isvForm.kind,
      refunded: isvForm.refunded === 'true',
      ...(isvForm.sharePercent !== '' ? { sharePercent: Number(isvForm.sharePercent) } : {}),
    }];
    const data = await run('isv-record', () => api.recordIsvRevenueEvents({ partnerId: isvForm.partnerId, events }));
    if (data) {
      note(`Recorded ${data.recorded} marketplace event(s) at a ${data.sharePercent}% default share.`);
      load();
    }
  };

  const settleIsv = async () => {
    if (!settleForm.partnerId) { setError('Pick the ISV to settle.'); return; }
    const payload: Record<string, unknown> = { partnerId: settleForm.partnerId, period: settleForm.period, commit: settleForm.commit === 'true' };
    const data = await run('isv-settle', () => api.settleIsvRevenueEvents(payload));
    if (data) {
      setIsvResult(data);
      note(
        data.committed
          ? `Settled ${data.period || settleForm.period}: ${money(data.totalNet)} payable, events stamped so they cannot settle twice.`
          : `${data.period || settleForm.period} has ${data.rows?.length ?? 0} app line(s) worth ${money(data.totalNet)} of ${money(data.totalGross)} gross (refunds ${money(data.refundsNet)}). ${data.message || ''}`,
      );
      load();
    }
  };

  const runSplit = async () => {
    const payload: Record<string, unknown> = {
      gross: Number(splitForm.gross || 0),
      parentId: splitForm.parentId,
      childSharePercent: Number(splitForm.childSharePercent || 0),
    };
    if (splitForm.childId) payload.childId = splitForm.childId;
    const data = await run('split', () => api.computePartnerSplit(payload));
    if (data) {
      setSplitResult(data);
      note(`A ${money(payload.gross)} gross residual splits into ${(data.lines || []).map((l: any) => `${l.partnerId.slice(0, 8)}: ${money(l.amount)}`).join(' · ') || 'nothing payable'}.`);
    }
  };

  const runReferral = async () => {
    const payload: Record<string, unknown> = { platformFee: Number(refForm.platformFee || 0) };
    if (refForm.bps !== '') payload.bps = Number(refForm.bps);
    if (refForm.flat !== '') payload.flat = Number(refForm.flat);
    if (refForm.months !== '') payload.months = Number(refForm.months);
    const data = await run('referral', () => api.createPartnerReferral(payload));
    if (data) {
      setReferral(data);
      note(`Referral quote: ${money(data.perPeriod)} per period for ${data.months} period(s) = ${money(data.total)} total, on ${data.basis}.`);
    }
  };

  const setAccrualStatus = async (id: string, status: string, extra?: Record<string, unknown>) => {
    const payload: Record<string, unknown> = { status, ...(payForm.note.trim() ? { note: payForm.note.trim() } : {}), ...(payForm.paymentRef.trim() ? { paymentRef: payForm.paymentRef.trim() } : {}), ...(extra || {}) };
    const data = await run(`acc:${id}`, () => api.setResidualAccrualStatus(id, payload));
    if (data) {
      note(`${data.partnerName || 'Accrual'} ${data.period}: ${status}${status === 'PAID' ? ` at ${money(data.net)}${data.paymentRef ? ` (ref ${data.paymentRef})` : ''}` : ''}.`);
      load();
      if (detail?.partner?.id === data.partnerId) openPartner(detail.partner.id);
    }
  };

  const showStatement = async (id: string) => {
    const data = await run(`stmt:${id}`, () => api.getResidualAccrualStatement(id));
    if (data) {
      setStatement(data);
      note(`Statement for ${data.statement?.period}: ${data.statement?.lines?.[data.statement.lines.length - 1]} payable ${money(data.statement?.payable)} ${data.statement?.currency}.`);
    }
  };

  const linkMerchant = async () => {
    if (!detail?.partner?.id) return;
    const merchantId = linkForm.organizationId.trim() || organization?.id || '';
    if (!merchantId) { setError('Which merchant? A tenant can only add its own business.'); return; }
    const data = await run(`link:${detail.partner.id}`, () => api.assignPartnerMerchant(detail.partner.id, {
      organizationId: merchantId,
      source: linkForm.source,
      volumeBasis: linkForm.volumeBasis === 'true',
    }));
    if (data) {
      note(`${merchantId.slice(0, 8)} added to ${detail.partner.name}'s book as ${data.source}${data.volumeBasis ? ' (volume basis)' : ' (no double count)'} — it earns from the next accrual.`);
      openPartner(detail.partner.id);
      load();
    }
  };

  const unlinkMerchant = async (orgId: string) => {
    if (!detail?.partner?.id) return;
    const data = await run(`unlink:${orgId}`, () => api.unassignPartnerMerchant(detail.partner.id, orgId));
    if (data) {
      note(`Unlinked ${orgId.slice(0, 8)}: ${data.note}`);
      openPartner(detail.partner.id);
    }
  };

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Channel partners"
        subtitle="The ISO book, referral commissions and marketplace revenue share — accrued from what the platform actually earned, so a payout can be defended line by line."
        actions={<button className={primaryButton} onClick={() => setShowForm((v) => !v)}><Plus size={14} className="inline -mt-0.5 mr-1" />Sign a partner</button>}
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Stat label="Partners" value={partners.length} hint={isPlatform ? 'includes platform-level books' : 'your books'} />
        <Stat label="Net (3 mo)" value={money(portfolio?.totalNet ?? 0)} hint={`${portfolio?.partners ?? 0} producing`} />
        <Stat label="Concentration" value={`${portfolio?.concentration ?? 0}%`} tone={Number(portfolio?.concentration ?? 0) > 40 ? 'warn' : 'default'} hint="largest book's share of residuals" />
        <Stat label="Merchants referred" value={portfolio?.totalMerchants ?? 0} hint={`${(dormant?.partners || []).length} dormant >${dormant?.months ?? policy?.dormantMonths ?? 6} mo`} />
        <Stat label="Awaiting approval" value={pending} tone={pending ? 'warn' : 'good'} hint="CALCULATED periods" />
        <Stat label="Approved unpaid" value={money(aging?.total ?? 0)} tone={Number(aging?.over90 ?? 0) ? 'bad' : 'default'} hint={`> ${policy?.agingDays ?? 45} days is overdue`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      <div className="grid gap-3 md:grid-cols-4">
        <Stat label="Reserve held back" value={`${policy?.reservePercent ?? 10}%`} hint="clawback cover on every accrual" />
        <Stat label="Accrual periods" value={accruals.length} hint={(accrualLedger?.statuses || []).join(' · ') || 'none booked'} />
        <Stat label="ISV default share" value={`${policy?.isvSharePercent ?? 15}%`} hint="when the partner row sets none" />
        <Stat label="Period window" value={(portfolio?.window || []).length} hint={(portfolio?.window || []).join(', ') || 'no window'} />
      </div>

      {showForm && (
        <Card title="Sign a partner" icon={<Users size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Name"><input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Northgate POS" /></Field>
            <Field label="Kind" hint="ISO/RESELLER earn residuals, ISV earns a share">
              <select className={inputClass} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </Field>
            <Field label="External ref" hint="their own CRM id"><input className={inputClass + ' font-mono text-xs'} value={form.externalRef} onChange={(e) => setForm({ ...form, externalRef: e.target.value })} /></Field>
            <Field label="Contact email"><input className={inputClass} type="email" value={form.contactEmail} onChange={(e) => setForm({ ...form, contactEmail: e.target.value })} /></Field>
            <Field label="Residual (bps)" hint="of platform fee, not volume"><input className={inputClass} inputMode="numeric" value={form.residualBps} onChange={(e) => setForm({ ...form, residualBps: e.target.value })} /></Field>
            <Field label="Payment terms">
              <select className={inputClass} value={form.paymentTerms} onChange={(e) => setForm({ ...form, paymentTerms: e.target.value })}>
                {terms.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Payout threshold" hint="only gates ON_THRESHOLD"><input className={inputClass} inputMode="decimal" value={form.payoutThreshold} onChange={(e) => setForm({ ...form, payoutThreshold: e.target.value })} /></Field>
            <Field label="ISV revenue share %" hint="marketplace apps"><input className={inputClass} inputMode="decimal" value={form.revenueSharePercent} onChange={(e) => setForm({ ...form, revenueSharePercent: e.target.value })} /></Field>
            <Field label="Parent partner" hint="for sub-agent splits">
              <select className={inputClass} value={form.parentId} onChange={(e) => setForm({ ...form, parentId: e.target.value })}>
                <option value="">None</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Status">
              <select className={inputClass} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </Field>
            <Field label="Effective from"><input className={inputClass} type="date" value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} /></Field>
            {isPlatform && (
              <Field label="Scope" hint="platform-level = every tenant">
                <select className={inputClass} value={form.platformLevel} onChange={(e) => setForm({ ...form, platformLevel: e.target.value })}>
                  <option value="false">My business only</option><option value="true">Platform-level</option>
                </select>
              </Field>
            )}
            <Field label="Tier ladder" hint="one per line: floor:bps">
              <textarea
                className={inputClass + ' h-20 font-mono text-xs'}
                value={form.tierRows}
                onChange={(e) => setForm({ ...form, tierRows: e.target.value })}
                placeholder={'0:120\n25000:150\n100000:180'}
              />
            </Field>
          </div>
          {tierDraft.length > 0 && (
            <p className="mt-2 text-xs text-gray-600">
              Ladder preview: {tierDraft.map((t) => `${money(t.minVolume)}+ → ${t.bps} bps`).join(' · ')}
              {!tierDraft.some((t) => t.minVolume === 0) ? ' — volume below the first floor falls back to the flat residual rate.' : ''}
            </p>
          )}
          <button className={primaryButton + ' mt-3'} onClick={createPartner} disabled={busy === 'create' || form.name.trim().length < 2}>
            {busy === 'create' ? 'Saving…' : 'Sign partner'}
          </button>
        </Card>
      )}

      <Card title="Partner books" icon={<Users size={18} />} actions={
        <div className="flex gap-2">
          <select className={inputClass + ' w-auto text-xs'} value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
            <option value="">Any kind</option>
            {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
          <select className={inputClass + ' w-auto text-xs'} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">Any status</option>
            {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
      }>
        {partners.length === 0 ? (
          <Empty>No partners yet. A referral programme only exists once someone is signed and attributed to a merchant.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Partner</Th><Th>Kind</Th><Th>Status</Th><Th>Residual</Th><Th>Share</Th><Th>Terms</Th><Th>Book</Th><Th>Terms check</Th></tr>}>
              {partners.map((p) => (
                <tr key={p.id} className={`cursor-pointer ${detail?.partner?.id === p.id ? 'bg-amber-50' : ''}`} onClick={() => openPartner(p.id)}>
                  <Td className="font-medium">{p.name}{p.externalRef ? <span className="block font-mono text-xs text-gray-500">{p.externalRef}</span> : null}</Td>
                  <Td><Badge tone={KIND_TONES[String(p.kind).toUpperCase()] || 'info'}>{p.kind}</Badge></Td>
                  <Td><Badge tone={STATUS_TONES[String(p.status).toUpperCase()] || 'neutral'}>{p.status}</Badge></Td>
                  <Td className="text-xs">{p.residualBps} bps{(p.tiers || []).length ? <span className="block text-gray-500">{p.tiers.length}-tier ladder</span> : null}</Td>
                  <Td>{p.revenueSharePercent ? `${p.revenueSharePercent}%` : '—'}</Td>
                  <Td className="text-xs">{p.paymentTerms}{Number(p.payoutThreshold) > 0 ? ` · min ${money(p.payoutThreshold)}` : ''}</Td>
                  <Td>{p.merchants}</Td>
                  <Td className="text-xs">
                    {p.check?.valid ? <Badge tone="good">ok</Badge> : <Badge tone="bad">{p.check?.errors?.length ?? 0} error(s)</Badge>}
                    {p.check?.warnings?.length ? <Badge tone="warn">{p.check.warnings.length} warning(s)</Badge> : null}
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}

        {detail && (
          <div className="mt-4 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{detail.partner.name} · {detail.partner.kind}</span>
              <div className="flex items-center gap-2">
                <Badge tone={STATUS_TONES[String(detail.partner.status).toUpperCase()] || 'neutral'}>{detail.partner.status}</Badge>
                <Badge tone="info">{detail.accruals?.length ?? 0} periods</Badge>
                <Badge tone={detail.unpaidTotal > 0 ? 'warn' : 'good'}>{money(detail.unpaidTotal)} unpaid</Badge>
              </div>
            </div>

            {(detail.check?.errors || []).length > 0 && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{detail.check.errors.join(' ')}</div>
            )}
            {(detail.check?.warnings || []).length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{detail.check.warnings.join(' ')}</div>
            )}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 text-sm">
              <div><div className="text-xs text-gray-500">Flat residual</div><div className="font-semibold">{detail.partner.residualBps} bps</div></div>
              <div><div className="text-xs text-gray-500">Effective today</div><div className="font-semibold">{detail.tierCurve?.[0]?.bps ?? detail.partner.residualBps} bps at first tier</div></div>
              <div><div className="text-xs text-gray-500">Revenue share</div><div className="font-semibold">{detail.partner.revenueSharePercent || 0}%</div></div>
              <div><div className="text-xs text-gray-500">Terms</div><div className="font-semibold">{detail.partner.paymentTerms}{Number(detail.partner.payoutThreshold) > 0 ? ` · ${money(detail.partner.payoutThreshold)}` : ''}</div></div>
              <div><div className="text-xs text-gray-500">Effective from</div><div className="font-semibold">{detail.partner.effectiveFrom ? stamp(detail.partner.effectiveFrom) : '—'}</div></div>
              <div><div className="text-xs text-gray-500">Parent book</div><div className="font-semibold">{detail.partner.parentId ? detail.partner.parentId.slice(0, 8) : 'none'}</div></div>
              <div><div className="text-xs text-gray-500">Scope</div><div className="font-semibold">{detail.partner.organizationId ? 'single tenant' : 'platform'}</div></div>
              <div><div className="text-xs text-gray-500">Last paid</div><div className="font-semibold">{(detail.accruals || []).find((a: any) => a.paidAt)?.paidAt ? stamp((detail.accruals || []).find((a: any) => a.paidAt).paidAt) : 'never'}</div></div>
            </div>

            {(detail.tierCurve || []).length > 0 && (
              <div>
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Tier ladder</div>
                <Table head={<tr><Th>Volume from</Th><Th>Tier bps</Th><Th>Flat bps</Th><Th>Pays</Th></tr>}>
                  {detail.tierCurve.map((t: any) => (
                    <tr key={t.minVolume}>
                      <Td>{money(t.minVolume)}</Td>
                      <Td>{t.bps}</Td>
                      <Td className="text-gray-500">{t.flatBps}</Td>
                      <Td className="text-xs">{t.tier ? `${t.bps} bps applies at and above ${money(t.minVolume)}` : 'falls back to the flat rate'}</Td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}

            <div className="grid gap-3 border-t border-gray-200 pt-3 md:grid-cols-4">
              <Field label="Residual bps"><input className={inputClass} inputMode="numeric" value={termsForm.residualBps} onChange={(e) => setTermsForm({ ...termsForm, residualBps: e.target.value })} /></Field>
              <Field label="Payment terms">
                <select className={inputClass} value={termsForm.paymentTerms} onChange={(e) => setTermsForm({ ...termsForm, paymentTerms: e.target.value })}>
                  {terms.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </Field>
              <Field label="Payout threshold"><input className={inputClass} inputMode="decimal" value={termsForm.payoutThreshold} onChange={(e) => setTermsForm({ ...termsForm, payoutThreshold: e.target.value })} /></Field>
              <Field label="Status">
                <select className={inputClass} value={termsForm.status} onChange={(e) => setTermsForm({ ...termsForm, status: e.target.value })}>
                  {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </Field>
            </div>
            <button
              className={ghostButton}
              onClick={() => updatePartner(detail.partner.id, {
                residualBps: Number(termsForm.residualBps || 0),
                paymentTerms: termsForm.paymentTerms,
                payoutThreshold: Number(termsForm.payoutThreshold || 0),
                status: termsForm.status,
              }, `Re-termed ${detail.partner.name}`)}
              disabled={busy === `patch:${detail.partner.id}`}
              title="Prospective only: periods already accrued keep the terms in force when they earned."
            >
              {busy === `patch:${detail.partner.id}` ? 'Saving…' : 'Save terms'}
            </button>

            <div className="border-t border-gray-200 pt-3">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Merchants on the book ({detail.merchants?.length ?? 0})</span>
              </div>
              {(detail.merchants || []).length === 0 ? (
                <p className="text-xs text-gray-500">Nobody attributed: this partner earns nothing until a merchant is linked.</p>
              ) : (
                <Table head={<tr><Th>Merchant</Th><Th>Source</Th><Th>Volume basis</Th><Th>Since</Th><Th></Th></tr>}>
                  {detail.merchants.map((m: any) => (
                    <tr key={m.id}>
                      <Td className="font-mono text-xs">{m.organizationId}</Td>
                      <Td className="text-xs">{m.source}</Td>
                      <Td>{m.volumeBasis === false ? <Badge tone="warn">excluded</Badge> : <Badge tone="good">counts</Badge>}</Td>
                      <Td className="text-xs">{stamp(m.createdAt)}</Td>
                      <Td>
                        <button className={ghostButton} onClick={() => unlinkMerchant(m.organizationId)} disabled={busy === `unlink:${m.organizationId}`}>Unlink</button>
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
              <div className="mt-2 grid gap-3 md:grid-cols-3">
                <Field label="Merchant id" hint={organization ? `default: ${organization.name}` : 'a tenant can only add itself'}>
                  <input className={inputClass + ' font-mono text-xs'} value={linkForm.organizationId} onChange={(e) => setLinkForm({ ...linkForm, organizationId: e.target.value })} placeholder={organization?.id || ''} />
                </Field>
                <Field label="Source">
                  <select className={inputClass} value={linkForm.source} onChange={(e) => setLinkForm({ ...linkForm, source: e.target.value })}>
                    {SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </Field>
                <Field label="Counts toward volume" hint="false = paid, but no double counting">
                  <select className={inputClass} value={linkForm.volumeBasis} onChange={(e) => setLinkForm({ ...linkForm, volumeBasis: e.target.value })}>
                    <option value="true">Yes</option><option value="false">No</option>
                  </select>
                </Field>
              </div>
              <button className={ghostButton + ' mt-2'} onClick={linkMerchant} disabled={busy === `link:${detail.partner.id}`}>
                {busy === `link:${detail.partner.id}` ? 'Linking…' : 'Attribute merchant'}
              </button>
            </div>

            <div className="border-t border-gray-200 pt-3">
              <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Periods</div>
              {(detail.accruals || []).length === 0 ? (
                <p className="text-xs text-gray-500">Nothing accrued yet — run an accrual below.</p>
              ) : (
                <Table head={<tr><Th>Period</Th><Th>Qualified</Th><Th>bps</Th><Th>Gross</Th><Th>Reserve</Th><Th>Net</Th><Th>Status</Th><Th>Payout gate</Th></tr>}>
                  {detail.accruals.map((a: any) => (
                    <tr key={a.id}>
                      <Td className="font-mono text-xs">{a.period}</Td>
                      <Td>{money(a.qualifiedVolume)}</Td>
                      <Td>{a.bps}</Td>
                      <Td>{money(a.gross)}</Td>
                      <Td>{money(a.reserveHeld)}</Td>
                      <Td className="font-semibold">{money(a.net)}</Td>
                      <Td><Badge tone={ACCRUAL_TONES[String(a.status).toUpperCase()] || 'neutral'}>{a.status}</Badge></Td>
                      <Td className="text-xs">
                        {a.eligibility?.payable ? <Badge tone="good">payable {money(a.eligibility.amount)}</Badge> : <Badge tone="warn">{a.eligibility?.blockedBy || 'blocked'}</Badge>}
                        <span className="block text-gray-500">{(a.eligibility?.reasons || [])[0] || a.eligibility?.nextReview}</span>
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </div>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Accrue a residual" icon={<Wallet size={18} />}>
          <p className="text-xs text-gray-500">
            The residual is a slice of <span className="font-medium">what the platform kept</span> on this partner&apos;s merchants, with chargebacks debited in the same window and a {policy?.reservePercent ?? 10}% reserve held back. Run it as a dry first, then commit — committing overwrites the period row, so a corrected month replaces itself rather than duplicating.
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Field label="Partner">
              <select className={inputClass} value={accrueForm.partnerId} onChange={(e) => setAccrueForm({ ...accrueForm, partnerId: e.target.value })}>
                <option value="">Pick a partner</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Period" hint="YYYY-MM"><input className={inputClass + ' font-mono text-xs'} value={accrueForm.period} onChange={(e) => setAccrueForm({ ...accrueForm, period: e.target.value })} /></Field>
            <Field label="Reserve %" hint={`blank = ${policy?.reservePercent ?? 10}`}><input className={inputClass} inputMode="numeric" value={accrueForm.reservePercent} onChange={(e) => setAccrueForm({ ...accrueForm, reservePercent: e.target.value })} /></Field>
            <Field label="Commit">
              <select className={inputClass} value={accrueForm.commit} onChange={(e) => setAccrueForm({ ...accrueForm, commit: e.target.value })}>
                <option value="false">Dry run</option><option value="true">Book it</option>
              </select>
            </Field>
          </div>
          <button className={primaryButton + ' mt-3'} onClick={runAccrual} disabled={busy === 'accrue'}>
            {busy === 'accrue' ? 'Running…' : accrueForm.commit === 'true' ? 'Accrue and book' : 'Dry-run accrual'}
          </button>
          {preview?.statement && (
            <div className="mt-3 rounded-md border border-gray-200 bg-white p-3 text-xs">
              <div className="mb-1 font-semibold">{preview.committed ? 'Booked statement' : 'Dry-run statement'} · {preview.statement.period}</div>
              <ul className="space-y-0.5 font-mono">
                {preview.statement.lines.map((line: string) => <li key={line}>{line}</li>)}
              </ul>
              {(preview.notes || []).length > 0 && <p className="mt-2 text-gray-500">{preview.notes.join(' ')}</p>}
              {preview.accrual?.merchants?.length > 0 && (
                <Table head={<tr><Th>Merchant</Th><Th>Volume</Th><Th>Fee kept</Th><Th>Qualifies</Th><Th>Why</Th></tr>}>
                  {preview.accrual.merchants.map((m: any) => (
                    <tr key={m.organizationId}>
                      <Td className="font-mono text-xs">{m.organizationId.slice(0, 8)}</Td>
                      <Td>{money(m.volume)}</Td>
                      <Td>{money(m.platformFee)}</Td>
                      <Td>{m.qualified ? <Badge tone="good">yes</Badge> : <Badge tone="warn">no</Badge>}</Td>
                      <Td className="text-gray-500">{m.note}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </div>
          )}
        </Card>

        <Card title="Marketplace revenue share" icon={<Percent size={18} />}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="ISV partner">
              <select className={inputClass} value={isvForm.partnerId} onChange={(e) => setIsvForm({ ...isvForm, partnerId: e.target.value })}>
                <option value="">Pick a partner</option>
                {partners.filter((p) => p.kind === 'ISV' || Number(p.revenueSharePercent) > 0).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="App code"><input className={inputClass + ' font-mono text-xs'} value={isvForm.appCode} onChange={(e) => setIsvForm({ ...isvForm, appCode: e.target.value })} placeholder="loyalty-studio" /></Field>
            <Field label="Merchant id" hint="blank = your business"><input className={inputClass + ' font-mono text-xs'} value={isvForm.merchantId} onChange={(e) => setIsvForm({ ...isvForm, merchantId: e.target.value })} /></Field>
            <Field label="Gross paid"><input className={inputClass} inputMode="decimal" value={isvForm.grossAmount} onChange={(e) => setIsvForm({ ...isvForm, grossAmount: e.target.value })} /></Field>
            <Field label="Event kind">
              <select className={inputClass} value={isvForm.kind} onChange={(e) => setIsvForm({ ...isvForm, kind: e.target.value })}>
                {ISV_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </Field>
            <Field label="Share %" hint={`blank = ${policy?.isvSharePercent ?? 15}%`}><input className={inputClass} inputMode="decimal" value={isvForm.sharePercent} onChange={(e) => setIsvForm({ ...isvForm, sharePercent: e.target.value })} /></Field>
            <Field label="Refunded">
              <select className={inputClass} value={isvForm.refunded} onChange={(e) => setIsvForm({ ...isvForm, refunded: e.target.value })}>
                <option value="false">No</option><option value="true">Yes — reduce the event</option>
              </select>
            </Field>
          </div>
          <button className={ghostButton + ' mt-3'} onClick={recordIsv} disabled={busy === 'isv-record'}>{busy === 'isv-record' ? 'Saving…' : 'Record event'}</button>

          <div className="mt-4 grid gap-3 border-t border-gray-200 pt-3 md:grid-cols-3">
            <Field label="Settle partner">
              <select className={inputClass} value={settleForm.partnerId} onChange={(e) => setSettleForm({ ...settleForm, partnerId: e.target.value })}>
                <option value="">Pick a partner</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Period"><input className={inputClass + ' font-mono text-xs'} value={settleForm.period} onChange={(e) => setSettleForm({ ...settleForm, period: e.target.value })} /></Field>
            <Field label="Commit">
              <select className={inputClass} value={settleForm.commit} onChange={(e) => setSettleForm({ ...settleForm, commit: e.target.value })}>
                <option value="false">Dry run</option><option value="true">Book accrual</option>
              </select>
            </Field>
          </div>
          <button className={primaryButton + ' mt-2'} onClick={settleIsv} disabled={busy === 'isv-settle'}>{busy === 'isv-settle' ? 'Settling…' : 'Settle open events'}</button>
          {isvResult && (
            <div className="mt-3 text-xs">
              <p className="text-gray-600">Gross {money(isvResult.totalGross)} · net {money(isvResult.totalNet)} · refunds {money(isvResult.refundsNet)} {isvResult.committed ? '· booked, events stamped settled' : '· dry run'}</p>
              <Table head={<tr><Th>App</Th><Th>Share</Th><Th>Gross</Th><Th>Net</Th><Th>Kind</Th></tr>}>
                {(isvResult.rows || []).map((r: any) => (
                  <tr key={`${r.appCode}-${r.period}`}>
                    <Td className="font-mono text-xs">{r.appCode}</Td>
                    <Td>{r.sharePercent}%</Td>
                    <Td>{money(r.grossAmount)}</Td>
                    <Td className="font-semibold">{money(r.netAmount)}</Td>
                    <Td className="text-gray-500">{r.kind}{r.refunds ? ` · refunds ${money(r.refunds)}` : ''}</Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Sub-agent split" icon={<Calculator size={18} />}>
          <p className="text-xs text-gray-500">A gross residual credited to a master ISO is split before payout. This is calculation only — it books nothing.</p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Field label="Gross residual"><input className={inputClass} inputMode="decimal" value={splitForm.gross} onChange={(e) => setSplitForm({ ...splitForm, gross: e.target.value })} /></Field>
            <Field label="Master partner">
              <select className={inputClass} value={splitForm.parentId} onChange={(e) => setSplitForm({ ...splitForm, parentId: e.target.value })}>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Sub-agent">
              <select className={inputClass} value={splitForm.childId} onChange={(e) => setSplitForm({ ...splitForm, childId: e.target.value })}>
                <option value="">No sub-agent</option>
                {partners.filter((p) => p.id !== splitForm.parentId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Sub share %"><input className={inputClass} inputMode="decimal" value={splitForm.childSharePercent} onChange={(e) => setSplitForm({ ...splitForm, childSharePercent: e.target.value })} /></Field>
          </div>
          <button className={ghostButton + ' mt-3'} onClick={runSplit} disabled={busy === 'split' || !Number(splitForm.gross)}>{busy === 'split' ? 'Working…' : 'Split it'}</button>
          {splitResult && (
            <ul className="mt-3 space-y-1 text-sm">
              {(splitResult.lines || []).map((l: any) => <li key={l.partnerId}><Badge tone="info">{partners.find((p) => p.id === l.partnerId)?.name || l.partnerId.slice(0, 8)}</Badge> {money(l.amount)}</li>)}
              {(splitResult.lines || []).length === 0 ? <li className="text-xs text-gray-500">Nothing to split at that gross.</li> : null}
            </ul>
          )}
        </Card>

        <Card title="One-time referral quote" icon={<Percent size={18} />}>
          <p className="text-xs text-gray-500">The Payment Depot / Helcim model: pay once for the introduction instead of a lifetime residual, either as bps of the platform fee or a flat sum.</p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Field label="Platform fee earned"><input className={inputClass} inputMode="decimal" value={refForm.platformFee} onChange={(e) => setRefForm({ ...refForm, platformFee: e.target.value })} /></Field>
            <Field label="Commission bps" hint="blank = use flat"><input className={inputClass} inputMode="numeric" value={refForm.bps} onChange={(e) => setRefForm({ ...refForm, bps: e.target.value })} /></Field>
            <Field label="Flat amount" hint="used when bps is zero"><input className={inputClass} inputMode="decimal" value={refForm.flat} onChange={(e) => setRefForm({ ...refForm, flat: e.target.value })} /></Field>
            <Field label="Periods"><input className={inputClass} inputMode="numeric" value={refForm.months} onChange={(e) => setRefForm({ ...refForm, months: e.target.value })} /></Field>
          </div>
          <button className={ghostButton + ' mt-3'} onClick={runReferral} disabled={busy === 'referral' || !Number(refForm.platformFee)}>{busy === 'referral' ? 'Quoting…' : 'Quote it'}</button>
          {referral && (
            <p className="mt-3 text-sm">
              {money(referral.perPeriod)} per period × {referral.months} = <span className="font-semibold">{money(referral.total)}</span> <span className="text-xs text-gray-500">({referral.basis})</span>
            </p>
          )}
        </Card>
      </div>

      <Card title="Residual ledger" icon={<ScrollText size={18} />} actions={aging ? <Badge tone={aging.over90 ? 'bad' : 'good'}>aging {money(aging.current)} / {money(aging.over30)} / {money(aging.over60)} / {money(aging.over90)}</Badge> : null}>
        {accruals.length === 0 ? (
          <Empty>No accrual periods booked. Run one above; a ledger is the only thing that makes a payout explainable.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Period</Th><Th>Partner</Th><Th>Qualified</Th><Th>bps</Th><Th>Gross</Th><Th>Clawback</Th><Th>Reserve</Th><Th>Net</Th><Th>Status</Th><Th>Action</Th></tr>}>
              {accruals.map((a) => (
                <tr key={a.id}>
                  <Td className="font-mono text-xs">{a.period}</Td>
                  <Td>{a.partnerName}</Td>
                  <Td>{money(a.qualifiedVolume)}</Td>
                  <Td>{a.bps}</Td>
                  <Td>{money(a.gross)}</Td>
                  <Td className={a.chargebackDeductions ? 'text-rose-600' : ''}>{money(a.chargebackDeductions)}</Td>
                  <Td>{money(a.reserveHeld)}</Td>
                  <Td className="font-semibold">{money(a.net)}</Td>
                  <Td><Badge tone={ACCRUAL_TONES[String(a.status).toUpperCase()] || 'neutral'}>{a.status}</Badge></Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      <button className={ghostButton} onClick={() => showStatement(a.id)} disabled={busy === `stmt:${a.id}`}>Statement</button>
                      {a.status === 'CALCULATED' ? <button className={ghostButton} onClick={() => setAccrualStatus(a.id, 'APPROVED')} disabled={busy === `acc:${a.id}`}>Approve</button> : null}
                      {a.status === 'APPROVED' ? <button className={primaryButton} onClick={() => setAccrualStatus(a.id, 'PAID')} disabled={busy === `acc:${a.id}`} title="Refuses unless the payout gate is clear and finance approved it.">Pay</button> : null}
                      {a.status !== 'PAID' ? <button className={ghostButton} onClick={() => setAccrualStatus(a.id, 'DISPUTED')} disabled={busy === `acc:${a.id}`}>Dispute</button> : null}
                    </div>
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <Field label="Payment reference" hint="sent with PAID"><input className={inputClass + ' font-mono text-xs'} value={payForm.paymentRef} onChange={(e) => setPayForm({ ...payForm, paymentRef: e.target.value })} placeholder="ACH-2026-07-0041" /></Field>
          <Field label="Note" hint="goes to the audit trail"><input className={inputClass} value={payForm.note} onChange={(e) => setPayForm({ ...payForm, note: e.target.value })} /></Field>
          <div className="flex items-end text-xs text-gray-500">Paying requires APPROVED plus a clear payout gate; a paid period cannot be reverted.</div>
        </div>
        {statement && (
          <div className="mt-3 rounded-md border border-gray-200 bg-white p-3 text-xs">
            <div className="mb-1 font-semibold">Statement · {statement.statement?.period}</div>
            <ul className="space-y-0.5 font-mono">{(statement.statement?.lines || []).map((line: string) => <li key={line}>{line}</li>)}</ul>
            <p className="mt-2">
              {statement.eligibility?.payable
                ? <Badge tone="good">payable {money(statement.eligibility.amount)}</Badge>
                : <Badge tone="warn">{statement.eligibility?.blockedBy}</Badge>}
              <span className="text-gray-500"> {(statement.eligibility?.reasons || []).join(' ') || statement.eligibility?.nextReview}</span>
            </p>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Portfolio by book" icon={<Users size={18} />}>
          {(portfolio?.rows || []).length === 0 ? (
            <Empty>No accruals inside the window, so there is no book to rank.</Empty>
          ) : (
            <Table head={<tr><Th>Partner</Th><Th>Kind</Th><Th>Merchants</Th><Th>Qualified volume</Th><Th>Net</Th><Th>Effective bps</Th><Th>State</Th></tr>}>
              {(portfolio.rows || []).map((row: any) => (
                <tr key={row.partnerId}>
                  <Td>{partners.find((p) => p.id === row.partnerId)?.name || row.partnerId.slice(0, 8)}</Td>
                  <Td><Badge tone={KIND_TONES[String(row.kind).toUpperCase()] || 'info'}>{row.kind}</Badge></Td>
                  <Td>{row.merchants}</Td>
                  <Td>{money(row.volume)}</Td>
                  <Td className="font-semibold">{money(row.net)}</Td>
                  <Td>{row.bps}</Td>
                  <Td>{row.dormant ? <Badge tone="warn">dormant</Badge> : <Badge tone="good">producing</Badge>}</Td>
                </tr>
              ))}
            </Table>
          )}
          <p className="mt-2 text-xs text-gray-500">
            Window {(portfolio?.window || []).join(', ')} · {portfolio?.dormant ?? 0} dormant · concentration {portfolio?.concentration ?? 0}%. Above roughly 40% one book leaving takes the channel with it.
          </p>
        </Card>

        <Card title={`Dormant books (nothing accrued since ${(dormant?.since || '').slice(0, 7) || '—'})`} icon={<Wallet size={18} />}>
          {(dormant?.partners || []).length === 0 ? (
            <Empty>Every active partner produced a residual inside {dormant?.months ?? policy?.dormantMonths ?? 6} months.</Empty>
          ) : (
            <Table head={<tr><Th>Partner</Th><Th>Kind</Th><Th>Reference</Th><Th></Th></tr>}>
              {dormant.partners.map((p: any) => (
                <tr key={p.id}>
                  <Td>{p.name}</Td>
                  <Td><Badge tone={KIND_TONES[String(p.kind).toUpperCase()] || 'info'}>{p.kind}</Badge></Td>
                  <Td className="font-mono text-xs">{p.externalRef || '—'}</Td>
                  <Td><button className={ghostButton} onClick={() => updatePartner(p.id, { status: 'PAUSED' }, `${p.name} paused — a dormant book should not be paid a live-tier rate`)} disabled={busy === `patch:${p.id}`}>Pause</button></Td>
                </tr>
              ))}
            </Table>
          )}
          <p className="mt-2 text-xs text-gray-500">Dormancy is measured after {dormant?.months ?? policy?.dormantMonths ?? 6} months without an accrual, which is what {policy?.agingDays ?? 45}-day aging is judged against.</p>
        </Card>
      </div>
    </div>
  );
}

/** Flattens a stored tier table back into the "floor:bps" lines the form edits. */
function normalizeRows(raw: unknown): string {
  const rows = Array.isArray(raw) ? raw : [];
  return rows
    .map((row: any) => ({ minVolume: Number(row?.minVolume ?? row?.from ?? row?.floor ?? row?.volume), bps: Number(row?.bps ?? row?.markup ?? row?.rate) }))
    .filter((t) => Number.isFinite(t.minVolume) && Number.isFinite(t.bps))
    .map((t) => `${t.minVolume}:${t.bps}`)
    .join('\n');
}

function parseTiersCount(raw: unknown): number {
  return normalizeRows(raw).split('\n').filter(Boolean).length;
}
