import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Percent, Plus, Scale, Megaphone, Calculator, Banknote } from 'lucide-react';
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
 * Surcharge, cash-discount and dual-pricing programs. A card fee is only legal if
 * the brand, the funding type, the jurisdiction and the disclosure all agree, so
 * this screen is as much a compliance console as a pricing one: the server refuses
 * to save an unlawful program and prints the exact wording the counter has to show.
 */

const KINDS = ['SURCHARGE', 'CASH_DISCOUNT', 'DUAL_PRICING'];
const BRANDS = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY'];
const FUNDING = ['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL', 'GIFT'];
const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const EMPTY_PROGRAM = {
  kind: 'SURCHARGE', percent: '3', capPercent: '', fixedAmount: '',
  appliesToBrands: 'VISA,MASTERCARD', excludesFunding: 'DEBIT,PREPAID', blockedRegions: '',
  requiresDisclosure: 'true', disclosureText: 'A 3% fee applies to credit card payments.',
  receiptLabel: 'Card surcharge', defaultCashPrice: 'false', status: 'ACTIVE', effectiveFrom: '',
};

const list = (raw: string) => raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

export default function FeeProgramsPage() {
  const [programs, setPrograms] = useState<any[]>([]);
  const [rules, setRules] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [availability, setAvailability] = useState<any>(null);
  const [quote, setQuote] = useState<any>(null);
  const [economics, setEconomics] = useState<any>(null);
  const [refundFee, setRefundFee] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState({ ...EMPTY_PROGRAM });
  const [probe, setProbe] = useState({ jurisdiction: 'CA' });
  const [quoteForm, setQuoteForm] = useState({
    programId: '', amount: '100', brand: 'VISA', funding: 'CREDIT', country: 'US',
    region: 'CA', costOfAcceptance: '2.35', cashPricePosted: 'false', isGiftInstrument: 'false',
  });
  const [econForm, setEconForm] = useState({
    programId: '', volume: '400000', cardSharePercent: '68', costPercent: '2.35',
    averageTicket: '42', cashHandlingCostPerSale: '0.12',
  });
  const [refundForm, setRefundForm] = useState({ originalAmount: '200', originalFee: '6', refundAmount: '50' });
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
    const [p, r] = await Promise.all([
      run('programs', () => api.getFeePrograms({ limit: '100' })),
      run('rules', () => api.getFeeProgramRules()),
    ]);
    setPrograms(Array.isArray(p) ? p : []);
    setRules(r);
  }, [run]);

  useEffect(() => { load(); }, [load]);

  const body = (src: typeof EMPTY_PROGRAM) => ({
    kind: src.kind,
    percent: Number(src.percent || 0),
    capPercent: src.capPercent ? Number(src.capPercent) : undefined,
    fixedAmount: src.fixedAmount ? Number(src.fixedAmount) : undefined,
    appliesToBrands: list(src.appliesToBrands),
    excludesFunding: list(src.excludesFunding),
    blockedRegions: list(src.blockedRegions),
    requiresDisclosure: src.requiresDisclosure === 'true',
    disclosureText: src.disclosureText,
    receiptLabel: src.receiptLabel,
    defaultCashPrice: src.defaultCashPrice === 'true',
    status: src.status,
    effectiveFrom: src.effectiveFrom || undefined,
  });

  const save = async () => {
    const payload = body(form);
    if (!payload.appliesToBrands.length) { setError('Pick at least one card brand the program applies to.'); return; }
    if (payload.disclosureText.trim().length < 4) { setError('The disclosure text is what makes the fee lawful — write it out.'); return; }
    const saved = editId
      ? await run('save', () => api.updateFeeProgram(editId, payload))
      : await run('save', () => api.createFeeProgram(payload));
    if (saved && !error) {
      const advisories = (saved.findings || []).length ? ` Advisory: ${saved.findings.map((f: any) => f.message).join(' ')}` : '';
      setLog((l) => [`${saved.kind} program saved at ${saved.percent}% (cap ${saved.capPercent}%).${advisories}`, ...l].slice(0, 20));
      setShowForm(false);
      setEditId(null);
      setForm({ ...EMPTY_PROGRAM });
      load();
    } else if (saved?.findings?.length) {
      // 422 comes back with the findings in data even though success is false.
      setLog((l) => [`Refused: ${saved.findings.map((f: any) => f.message).join(' ')}`, ...l].slice(0, 20));
    }
  };

  const openProgram = async (id: string) => setDetail(await run(`detail:${id}`, () => api.getFeeProgramDisclosures(id)));

  const setStatus = async (id: string, status: string) => {
    const saved = await run(`status:${id}`, () => api.setFeeProgramStatus(id, status));
    if (saved) {
      setLog((l) => [`Program ${saved.kind} ${status === 'ACTIVE' ? 'resumed' : 'paused'}.`, ...l].slice(0, 20));
      load();
    }
  };

  const checkAvailability = async () => {
    const data = await run('availability', () => api.getFeeProgramAvailability({ region: probe.jurisdiction }));
    setAvailability(data);
    if (data?.kinds) {
      setLog((l) => [
        `${data.jurisdiction}: ${KINDS.filter((k) => data.kinds[k]?.allowed).join(', ') || 'no program'} permitted.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const runQuote = async () => {
    const data = await run('quote', () => api.quoteFeeProgram({
      programId: quoteForm.programId || undefined,
      context: {
        amount: Number(quoteForm.amount || 0),
        brand: quoteForm.brand,
        funding: quoteForm.funding,
        country: quoteForm.country,
        region: quoteForm.region,
        costOfAcceptance: Number(quoteForm.costOfAcceptance || 0),
        cashPricePosted: quoteForm.cashPricePosted === 'true',
        isGiftInstrument: quoteForm.isGiftInstrument === 'true',
      },
    }));
    setQuote(data);
    if (data) {
      setLog((l) => [
        data.allowed
          ? `Payable ${money(data.payable)} (fee ${money(data.fee)}, discount ${money(data.discount)}).`
          : `Not applied (${data.code}): ${data.reason || 'jurisdiction or brand prohibits it'}.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const runEconomics = async () => {
    const data = await run('econ', () => api.getFeeProgramEconomics({
      programId: econForm.programId || undefined,
      volume: Number(econForm.volume || 0),
      cardSharePercent: Number(econForm.cardSharePercent || 0),
      costPercent: Number(econForm.costPercent || 0),
      averageTicket: Number(econForm.averageTicket || 0),
      cashHandlingCostPerSale: Number(econForm.cashHandlingCostPerSale || 0),
    }));
    setEconomics(data);
    if (data) {
      setLog((l) => [
        `Recovers ${money(data.recovered)} against ${money(data.costOfCards)} of card cost — net ${money(data.net)} across ~${data.customersAffected} customers.`,
        ...l,
      ].slice(0, 20));
    }
  };

  const runRefund = async () => {
    const data = await run('refund', () => api.refundFeeProgramPart({
      originalAmount: Number(refundForm.originalAmount || 0),
      originalFee: Number(refundForm.originalFee || 0),
      refundAmount: Number(refundForm.refundAmount || 0),
    }));
    setRefundFee(typeof data === 'number' ? data : null);
    if (data != null) {
      setLog((l) => [`Refund of ${money(refundForm.refundAmount)} returns ${money(data)} of surcharge with it.`, ...l].slice(0, 20));
    }
  };

  const startEdit = (p: any) => {
    setEditId(p.id);
    setForm({
      ...EMPTY_PROGRAM,
      kind: p.kind, percent: String(p.percent ?? 0), capPercent: String(p.capPercent ?? ''),
      fixedAmount: p.fixedAmount ? String(p.fixedAmount) : '',
      appliesToBrands: (p.appliesToBrands || []).join(','),
      excludesFunding: (p.excludesFunding || []).join(','),
      blockedRegions: (p.blockedRegions || []).join(','),
      requiresDisclosure: String(!!p.requiresDisclosure),
      disclosureText: p.disclosureText || '', receiptLabel: p.receiptLabel || '',
      defaultCashPrice: String(!!p.defaultCashPrice), status: p.status || 'ACTIVE', effectiveFrom: '',
    });
    setShowForm(true);
  };

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Fee programs"
        subtitle="Surcharge, cash discount and dual pricing — validated against brand caps, funding bans and state law before they can be saved."
        actions={
          <button className={primaryButton} onClick={() => { setShowForm((v) => !v); setEditId(null); setForm({ ...EMPTY_PROGRAM }); }}>
            <Plus size={14} className="inline -mt-0.5 mr-1" />New program
          </button>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Programs" value={programs.length} hint={`${programs.filter((p) => p.status === 'ACTIVE').length} active`} />
        <Stat label="Visa cap" value={rules ? `${rules.brandCapsPercent?.VISA}%` : '—'} hint="never above cost of acceptance" />
        <Stat label="Mastercard cap" value={rules ? `${rules.brandCapsPercent?.MASTERCARD}%` : '—'} hint="never above cost of acceptance" />
        <Stat label="Banned states" value={rules?.surchargeBannedUsStates?.length ?? 0} tone="warn" hint={(rules?.surchargeBannedUsStates || []).join(' ') || '—'} />
      </div>

      {rules?.note && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{rules.note}</div>
      )}

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {showForm && (
        <Card title={editId ? 'Edit program' : 'New program'} icon={<Percent size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Kind">
              <select className={inputClass} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {KINDS.map((k) => <option key={k}>{k}</option>)}
              </select>
            </Field>
            <Field label="Percent"><input className={inputClass} inputMode="decimal" value={form.percent} onChange={(e) => setForm({ ...form, percent: e.target.value })} /></Field>
            <Field label="Cap %" hint="blank = brand default"><input className={inputClass} inputMode="decimal" value={form.capPercent} onChange={(e) => setForm({ ...form, capPercent: e.target.value })} /></Field>
            <Field label="Fixed amount"><input className={inputClass} inputMode="decimal" value={form.fixedAmount} onChange={(e) => setForm({ ...form, fixedAmount: e.target.value })} /></Field>
            <Field label="Brands (comma)"><input className={inputClass} value={form.appliesToBrands} onChange={(e) => setForm({ ...form, appliesToBrands: e.target.value })} /></Field>
            <Field label="Exclude funding"><input className={inputClass} value={form.excludesFunding} onChange={(e) => setForm({ ...form, excludesFunding: e.target.value })} /></Field>
            <Field label="Blocked regions"><input className={inputClass} value={form.blockedRegions} onChange={(e) => setForm({ ...form, blockedRegions: e.target.value })} placeholder="CT,MA,ME,PR" /></Field>
            <Field label="Status">
              <select className={inputClass} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option>ACTIVE</option><option>PAUSED</option>
              </select>
            </Field>
            <Field label="Receipt label"><input className={inputClass} value={form.receiptLabel} onChange={(e) => setForm({ ...form, receiptLabel: e.target.value })} /></Field>
            <Field label="Requires disclosure">
              <select className={inputClass} value={form.requiresDisclosure} onChange={(e) => setForm({ ...form, requiresDisclosure: e.target.value })}>
                <option value="true">Yes</option><option value="false">No</option>
              </select>
            </Field>
            <Field label="Default cash price">
              <select className={inputClass} value={form.defaultCashPrice} onChange={(e) => setForm({ ...form, defaultCashPrice: e.target.value })}>
                <option value="false">No</option><option value="true">Yes — sticker is the cash price</option>
              </select>
            </Field>
            <Field label="Effective from"><input type="date" className={inputClass} value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} /></Field>
            <div className="md:col-span-4">
              <Field label="Disclosure text shown at the counter">
                <textarea className={inputClass} rows={2} value={form.disclosureText} onChange={(e) => setForm({ ...form, disclosureText: e.target.value })} />
              </Field>
            </div>
          </div>
          <div className="mt-2 flex gap-2">
            <button className={primaryButton} onClick={save} disabled={busy === 'save'}>{busy === 'save' ? 'Validating…' : 'Save program'}</button>
            {editId && <button className={ghostButton} onClick={() => { setEditId(null); setForm({ ...EMPTY_PROGRAM }); }}>Clear edit</button>}
          </div>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Programs" icon={<Percent size={18} />}>
          {programs.length === 0 ? (
            <Empty>No program configured. Without one the sticker price is simply charged to every tender.</Empty>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <Table head={<tr><Th>Kind</Th><Th>Rate</Th><Th>Cap</Th><Th>Brands</Th><Th>Default cash</Th><Th>Status</Th><Th /></tr>}>
                {programs.map((p) => (
                  <tr key={p.id} className="cursor-pointer" onClick={() => openProgram(p.id)}>
                    <Td className="font-medium">{p.kind}</Td>
                    <Td>{p.percent}%</Td>
                    <Td>{p.capPercent}%</Td>
                    <Td className="text-xs">{(p.appliesToBrands || []).join(' ')}</Td>
                    <Td>{p.defaultCashPrice ? 'yes' : 'no'}</Td>
                    <Td><Badge tone={p.status === 'ACTIVE' ? 'good' : 'warn'}>{p.status}</Badge></Td>
                    <Td>
                      <button
                        className={ghostButton}
                        onClick={(e) => { e.stopPropagation(); setStatus(p.id, p.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'); }}
                        disabled={busy === `status:${p.id}`}
                        aria-label={`${p.status === 'ACTIVE' ? 'Pause' : 'Resume'} ${p.kind} program`}
                      >
                        {p.status === 'ACTIVE' ? 'Pause' : 'Resume'}
                      </button>
                    </Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
        </Card>

        <Card title="Jurisdiction check" icon={<Scale size={18} />}
          actions={
            <div className="flex items-center gap-2">
              <input className={inputClass + ' w-28'} value={probe.jurisdiction} maxLength={8} onChange={(e) => setProbe({ ...probe, jurisdiction: e.target.value.toUpperCase() })} />
              <button className={ghostButton} onClick={checkAvailability} disabled={busy === 'availability' || !probe.jurisdiction}>{busy === 'availability' ? 'Checking…' : 'Check'}</button>
            </div>
          }>
          {!availability ? (
            <Empty>Enter a state or country code to see which programs it permits — a banned option should be hidden, not warned about.</Empty>
          ) : (
            <Table head={<tr><Th>Program</Th><Th>Permitted</Th><Th>Why</Th></tr>}>
              {KINDS.map((k) => (
                <tr key={k}>
                  <Td className="font-medium">{k}</Td>
                  <Td><Badge tone={availability.kinds?.[k]?.allowed ? 'good' : 'bad'}>{availability.kinds?.[k]?.allowed ? 'ALLOWED' : 'PROHIBITED'}</Badge></Td>
                  <Td className="text-xs">{availability.kinds?.[k]?.note}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Quote a sale" icon={<Calculator size={18} />}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Program">
              <select className={inputClass} value={quoteForm.programId} onChange={(e) => setQuoteForm({ ...quoteForm, programId: e.target.value })}>
                <option value="">Most recent active</option>
                {programs.map((p) => <option key={p.id} value={p.id}>{p.kind} {p.percent}%</option>)}
              </select>
            </Field>
            <Field label="Amount"><input className={inputClass} inputMode="decimal" value={quoteForm.amount} onChange={(e) => setQuoteForm({ ...quoteForm, amount: e.target.value })} /></Field>
            <Field label="Brand">
              <select className={inputClass} value={quoteForm.brand} onChange={(e) => setQuoteForm({ ...quoteForm, brand: e.target.value })}>
                {BRANDS.map((b) => <option key={b}>{b}</option>)}
              </select>
            </Field>
            <Field label="Funding">
              <select className={inputClass} value={quoteForm.funding} onChange={(e) => setQuoteForm({ ...quoteForm, funding: e.target.value })}>
                {FUNDING.map((f) => <option key={f}>{f}</option>)}
              </select>
            </Field>
            <Field label="Country"><input className={inputClass} maxLength={4} value={quoteForm.country} onChange={(e) => setQuoteForm({ ...quoteForm, country: e.target.value.toUpperCase() })} /></Field>
            <Field label="Region / state"><input className={inputClass} maxLength={8} value={quoteForm.region} onChange={(e) => setQuoteForm({ ...quoteForm, region: e.target.value.toUpperCase() })} /></Field>
            <Field label="Cost of acceptance %"><input className={inputClass} inputMode="decimal" value={quoteForm.costOfAcceptance} onChange={(e) => setQuoteForm({ ...quoteForm, costOfAcceptance: e.target.value })} /></Field>
            <Field label="Cash price posted">
              <select className={inputClass} value={quoteForm.cashPricePosted} onChange={(e) => setQuoteForm({ ...quoteForm, cashPricePosted: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <Field label="Gift instrument">
              <select className={inputClass} value={quoteForm.isGiftInstrument} onChange={(e) => setQuoteForm({ ...quoteForm, isGiftInstrument: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <div className="flex items-end"><button className={primaryButton} onClick={runQuote} disabled={busy === 'quote'}>{busy === 'quote' ? 'Working…' : 'Quote'}</button></div>
          </div>
          {quote && (
            <div className="mt-4 space-y-2">
              <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                <Stat label="Fee" value={money(quote.fee)} tone={quote.fee ? 'warn' : 'default'} />
                <Stat label="Discount" value={money(quote.discount)} tone="good" />
                <Stat label="Customer pays" value={money(quote.payable)} />
                <Stat label="Merchant net" value={money(quote.merchantNet)} />
              </div>
              <p className="text-xs text-gray-600">
                Applied {quote.appliedPercent}% of a {quote.ceilingPercent}% ceiling · {quote.brand} {quote.funding} in {quote.jurisdiction} · {quote.code}
              </p>
              {!quote.allowed && quote.reason && <p className="text-xs text-rose-700">{quote.reason}</p>}
              {quote.allowed && quote.disclosure && (
                <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">“{quote.disclosure}”</p>
              )}
              {quote.receiptLines?.length > 0 && (
                <ul className="text-xs text-gray-500">
                  {quote.receiptLines.map((l: any, i: number) => <li key={i}>{l.label}: {money(l.amount)}</li>)}
                </ul>
              )}
            </div>
          )}
        </Card>

        <Card title="Program economics" icon={<Banknote size={18} />}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Program">
              <select className={inputClass} value={econForm.programId} onChange={(e) => setEconForm({ ...econForm, programId: e.target.value })}>
                <option value="">Choose…</option>
                {programs.map((p) => <option key={p.id} value={p.id}>{p.kind} {p.percent}%</option>)}
              </select>
            </Field>
            <Field label="Monthly volume"><input className={inputClass} inputMode="decimal" value={econForm.volume} onChange={(e) => setEconForm({ ...econForm, volume: e.target.value })} /></Field>
            <Field label="Card share %"><input className={inputClass} inputMode="decimal" value={econForm.cardSharePercent} onChange={(e) => setEconForm({ ...econForm, cardSharePercent: e.target.value })} /></Field>
            <Field label="Cost of acceptance %"><input className={inputClass} inputMode="decimal" value={econForm.costPercent} onChange={(e) => setEconForm({ ...econForm, costPercent: e.target.value })} /></Field>
            <Field label="Average ticket"><input className={inputClass} inputMode="decimal" value={econForm.averageTicket} onChange={(e) => setEconForm({ ...econForm, averageTicket: e.target.value })} /></Field>
            <Field label="Cash handling / sale"><input className={inputClass} inputMode="decimal" value={econForm.cashHandlingCostPerSale} onChange={(e) => setEconForm({ ...econForm, cashHandlingCostPerSale: e.target.value })} /></Field>
            <div className="flex items-end"><button className={primaryButton} onClick={runEconomics} disabled={busy === 'econ' || !econForm.programId}>{busy === 'econ' ? 'Working…' : 'Model'}</button></div>
          </div>
          {economics && (
            <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="Recovered" value={money(economics.recovered)} tone="good" />
              <Stat label="Card cost" value={money(economics.costOfCards)} tone="bad" />
              <Stat label="Net" value={money(economics.net)} tone={economics.net >= 0 ? 'good' : 'bad'} />
              <Stat label="Customers affected" value={economics.customersAffected} hint={`discount given ${money(economics.discountGiven)}`} />
            </div>
          )}

          <div className="mt-5 border-t pt-4">
            <h3 className="mb-2 text-sm font-semibold">Refund the fee pro-rata</h3>
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="Original sale"><input className={inputClass} inputMode="decimal" value={refundForm.originalAmount} onChange={(e) => setRefundForm({ ...refundForm, originalAmount: e.target.value })} /></Field>
              <Field label="Surcharge taken"><input className={inputClass} inputMode="decimal" value={refundForm.originalFee} onChange={(e) => setRefundForm({ ...refundForm, originalFee: e.target.value })} /></Field>
              <Field label="Refund amount"><input className={inputClass} inputMode="decimal" value={refundForm.refundAmount} onChange={(e) => setRefundForm({ ...refundForm, refundAmount: e.target.value })} /></Field>
              <div className="flex items-end"><button className={ghostButton} onClick={runRefund} disabled={busy === 'refund'}>{busy === 'refund' ? 'Working…' : 'Compute'}</button></div>
            </div>
            {refundFee != null && (
              <p className="mt-2 text-xs text-gray-600">Refund the goods of {money(refundForm.refundAmount)} and return {money(refundFee)} of surcharge — keeping it is an unearned fee.</p>
            )}
          </div>
        </Card>
      </div>

      <Card title="Disclosure artefacts" icon={<Megaphone size={18} />}>
        {!detail ? (
          <Empty>Select a program to print the notice wording for the door, the menu, the tender prompt and the receipt.</Empty>
        ) : (
          <>
            <p className="mb-2 text-xs text-gray-500">
              {detail.program?.kind} at {detail.program?.percent}% — {detail.valid ? 'lawful as configured' : 'currently unlawful'}
            </p>
            {(detail.findings || []).length > 0 && (
              <ul className="mb-3 space-y-1">
                {detail.findings.map((f: any, i: number) => (
                  <li key={i} className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800">
                    <span className="font-medium">{f.severity || 'note'}</span> — {f.message}
                  </li>
                ))}
              </ul>
            )}
            <Table head={<tr><Th>Where it must appear</Th><Th>Wording</Th></tr>}>
              {(detail.artefacts || []).map((a: any) => <tr key={a.where}><Td className="font-medium">{a.where}</Td><Td className="text-xs">{a.text}</Td></tr>)}
            </Table>
            <button className={ghostButton + ' mt-3'} onClick={() => startEdit(detail.program)}>Edit this program</button>
          </>
        )}
      </Card>
    </div>
  );
}
