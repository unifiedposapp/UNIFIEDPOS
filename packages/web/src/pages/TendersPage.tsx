import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Landmark, Receipt, Ticket, Banknote, CheckCircle2, Save } from 'lucide-react';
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
 * Restricted tenders: benefit programs (SNAP/WIC/FSA/HSA), cash back on debit and
 * paper-item handling. The merchant sets the limits a counter may apply; every
 * verdict comes back from the same pure rule module the POS calls, so a basket
 * that splits on this screen splits identically at the register.
 */

const PROGRAMS = ['EBT_SNAP', 'WIC', 'FSA', 'HSA'];
const RESTRICTED = ['EBT_SNAP', 'EBT_CASH', 'WIC', 'FSA', 'HSA', 'MEDICAID', 'CASH_BACK', 'CHECK_CONVERSION', 'GUARANTEED_ACH', 'GIFT_CARD', 'STORE_CREDIT', 'CASH', 'CARD'];
const CHECK_MODES = ['CONVERSION', 'GUARANTEED', 'COLLECTION', 'REFUSE'];
const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const DEFAULT_ITEMS = JSON.stringify([
  { name: 'Ground chicken', category: 'Meat', price: 8.5, quantity: 1 },
  { name: 'Draft beer 4pk', category: 'Beverage/Alcohol', price: 9.99, quantity: 1 },
  { name: 'Baby formula', category: 'Infant', price: 34, quantity: 1 },
  { name: 'Ibuprofen 100ct', category: 'Pharmacy', price: 7.25, quantity: 1, fsaEligible: true },
], null, 0);

const EMPTY_CHECK = {
  amount: '850', verdict: 'NO_RESULT', priorReturns: '0', accountAgeMonths: '24',
  isPostdated: 'false', postdateDays: '0', hasId: 'true', idType: 'DRIVERS', state: 'CO',
  isBusiness: 'false', micrValid: 'true', fieldsComplete: 'true',
};

export default function TendersPage() {
  const [policy, setPolicy] = useState<any>(null);
  const [catalogue, setCatalogue] = useState<any>(null);
  const [eligibility, setEligibility] = useState<any[]>([]);
  const [split, setSplit] = useState<any>(null);
  const [cashBack, setCashBack] = useState<any>(null);
  const [check, setCheck] = useState<any>(null);
  const [validation, setValidation] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [form, setForm] = useState({
    cashBackEnabled: 'true', cashBackLimit: '40', cashBackPerTx: '40', cashBackDaily: '120',
    cashBackMinPurchase: '5', cashBackFee: '0', cashBackTenders: 'DEBIT,EBT_CASH', cashBackDenominations: '20,40,60,80,100',
    checkEnabled: 'true', checkMode: 'CONVERSION', checkGuaranteeLimit: '500', checkLargeThreshold: '1000',
    checkFeePercent: '1.5', checkFeeFixed: '0.5', checkRequireId: 'true', checkBlockVerdicts: 'NSF,CLOSED',
    checkMaxPriorReturns: '2', checkMaxDaysPostdated: '30',
    enabledTenders: 'EBT_SNAP,EBT_CASH,WIC,FSA,HSA,CASH_BACK,CHECK_CONVERSION,GUARANTEED_ACH,GIFT_CARD,CASH,CARD',
    requireEligibility: 'true',
  });
  const [items, setItems] = useState(DEFAULT_ITEMS);
  const [program, setProgram] = useState('EBT_SNAP');
  const [benefitAvailable, setBenefitAvailable] = useState('');
  const [taxTreatment, setTaxTreatment] = useState('EXCLUDE_TAX');
  const [taxAmount, setTaxAmount] = useState('0');
  const [cashForm, setCashForm] = useState({ tender: 'DEBIT', purchase: '35', requested: '40', dailyAlreadyGiven: '0' });
  const [checkForm, setCheckForm] = useState({ ...EMPTY_CHECK });
  const [validateForm, setValidateForm] = useState({ total: '60.98', tenders: JSON.stringify([{ kind: 'EBT_SNAP', amount: 8.5 }, { kind: 'CASH', amount: 52.48 }]) });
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
    const [p, c] = await Promise.all([
      run('config', () => api.getTenderConfig()),
      run('catalogue', () => api.getTenderCatalogue()),
    ]);
    setPolicy(p);
    setCatalogue(c);
    if (p) {
      setForm((f) => ({
        ...f,
        cashBackEnabled: String(!!p.cashBack?.enabled),
        cashBackLimit: String(p.cashBack?.limit ?? ''),
        cashBackPerTx: String(p.cashBack?.perTransactionLimit ?? ''),
        cashBackDaily: String(p.cashBack?.dailyLimit ?? ''),
        cashBackMinPurchase: String(p.cashBack?.minPurchase ?? ''),
        cashBackFee: String(p.cashBack?.fee ?? ''),
        cashBackTenders: (p.cashBack?.allowedTenders || []).join(','),
        cashBackDenominations: (p.cashBack?.denominations || []).join(','),
        checkEnabled: String(!!p.check?.enabled),
        checkMode: p.check?.mode || 'CONVERSION',
        checkGuaranteeLimit: String(p.check?.guaranteeLimit ?? ''),
        checkLargeThreshold: String(p.check?.largeCheckThreshold ?? ''),
        checkFeePercent: String(p.check?.feePercent ?? ''),
        checkFeeFixed: String(p.check?.feeFixed ?? ''),
        checkRequireId: String(!!p.check?.requireId),
        checkBlockVerdicts: (p.check?.blockVerdicts || []).join(','),
        checkMaxPriorReturns: String(p.check?.maxPriorReturns ?? ''),
        checkMaxDaysPostdated: String(p.check?.maxDaysPostdated ?? ''),
        enabledTenders: (p.enabledTenders || []).join(','),
        requireEligibility: String(p.requireEligibility !== false),
      }));
    }
  }, [run]);

  useEffect(() => { load(); }, [load]);

  const parseItems = (): any[] | null => {
    try {
      const arr = JSON.parse(items);
      if (!Array.isArray(arr) || !arr.length) { setError('Items must be a non-empty JSON array.'); return null; }
      return arr;
    } catch {
      setError('The basket must be valid JSON, e.g. [{"name":"Milk","price":4.5}]');
      return null;
    }
  };

  const list = (raw: string) => raw.split(',').map((s) => s.trim()).filter(Boolean);
  const num = (raw: string): number | undefined => (raw.trim() === '' ? undefined : Number(raw));

  const saveConfig = async () => {
    const payload = {
      cashBack: {
        enabled: form.cashBackEnabled === 'true',
        limit: num(form.cashBackLimit),
        perTransactionLimit: num(form.cashBackPerTx),
        dailyLimit: num(form.cashBackDaily),
        minPurchase: num(form.cashBackMinPurchase),
        fee: num(form.cashBackFee),
        allowedTenders: list(form.cashBackTenders),
        denominations: list(form.cashBackDenominations).map(Number).filter((n) => Number.isFinite(n)),
      },
      check: {
        enabled: form.checkEnabled === 'true',
        mode: form.checkMode,
        guaranteeLimit: num(form.checkGuaranteeLimit),
        largeCheckThreshold: num(form.checkLargeThreshold),
        feePercent: num(form.checkFeePercent),
        feeFixed: num(form.checkFeeFixed),
        requireId: form.checkRequireId === 'true',
        blockVerdicts: list(form.checkBlockVerdicts),
        maxPriorReturns: num(form.checkMaxPriorReturns),
        maxDaysPostdated: num(form.checkMaxDaysPostdated),
      },
      enabledTenders: list(form.enabledTenders).map((t) => t.toUpperCase()).filter((t) => RESTRICTED.includes(t)),
      requireEligibility: form.requireEligibility === 'true',
    };
    const saved = await run('save', () => api.updateTenderConfig(payload));
    if (saved) {
      setLog((l) => [`Tender policy saved. Cash back ${saved.cashBack?.enabled ? `up to ${money(saved.cashBack.limit)}` : 'off'}; cheques via ${saved.check?.mode}.`, ...l].slice(0, 20));
      setPolicy(saved);
      load();
    }
  };

  const testEligibility = async () => {
    const arr = parseItems();
    if (!arr) return;
    const data = await run('elig', () => api.checkTenderEligibility({ programs: PROGRAMS, items: arr }));
    setEligibility(Array.isArray(data) ? data : []);
    const snap = (data || []).find((r: any) => r.program === program);
    if (snap) setLog((l) => [`${program}: ${money(snap.eligibleAmount)} of the basket is payable, ${snap.ineligibleCount} line(s) are not.`, ...l].slice(0, 20));
  };

  const testSplit = async () => {
    const arr = parseItems();
    if (!arr) return;
    const data = await run('split', () => api.splitTenderPayment({
      program,
      items: arr,
      benefitAvailable: benefitAvailable === '' ? undefined : Number(benefitAvailable),
      taxTreatment,
      taxAmount: Number(taxAmount || 0),
    }));
    setSplit(data);
    if (data) setLog((l) => [data.message || `Benefit pays ${money(data.appliedFromBenefit)}, ${money(data.residualDue)} due on another tender.`, ...l].slice(0, 20));
  };

  const testCashBack = async () => {
    const data = await run('cashback', () => api.quoteCashBack({
      tender: cashForm.tender,
      purchase: Number(cashForm.purchase || 0),
      requested: Number(cashForm.requested || 0),
      dailyAlreadyGiven: Number(cashForm.dailyAlreadyGiven || 0),
    }));
    setCashBack(data);
    if (data) setLog((l) => [`${data.allowed ? `Give ${money(data.amount)}` : 'Refused'} — ${data.reason}`, ...l].slice(0, 20));
  };

  const testCheck = async () => {
    const data = await run('check', () => api.evaluateCheckAcceptance({
      amount: Number(checkForm.amount || 0),
      verdict: checkForm.verdict || null,
      priorReturns: Number(checkForm.priorReturns || 0),
      accountAgeMonths: Number(checkForm.accountAgeMonths || 0),
      isPostdated: checkForm.isPostdated === 'true',
      postdateDays: Number(checkForm.postdateDays || 0),
      hasId: checkForm.hasId === 'true',
      idType: checkForm.idType,
      state: checkForm.state,
      isBusiness: checkForm.isBusiness === 'true',
      micrValid: checkForm.micrValid === 'true',
      fieldsComplete: checkForm.fieldsComplete === 'true',
    }));
    setCheck(data);
    if (data) setLog((l) => [`Cheque ${data.accepted ? `accepted via ${data.mode}` : 'refused'} — ${data.advice}`, ...l].slice(0, 20));
  };

  const testValidate = async () => {
    let tenders: any[];
    try {
      tenders = JSON.parse(validateForm.tenders);
    } catch {
      setError('Tender lines must be valid JSON: [{"kind":"CASH","amount":10}]');
      return;
    }
    const data = await run('validate', () => api.validateTenderTally({ total: Number(validateForm.total || 0), tenders }));
    setValidation(data);
    if (data) setLog((l) => [data.ok ? `Tally closes: ${money(data.applied)} against ${money(data.total)}.` : `Tally rejected: ${data.errors.join(' ')}`, ...l].slice(0, 20));
  };

  const yesNo = (value: string, onChange: (v: string) => void) => (
    <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="true">Yes</option><option value="false">No</option>
    </select>
  );

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Restricted tenders"
        subtitle="Benefit programs, cash back and cheque handling — the limits a counter may apply, and the verdicts they produce."
        actions={<button className={primaryButton} onClick={saveConfig} disabled={busy === 'save'}><Save size={14} className="inline -mt-0.5 mr-1" />{busy === 'save' ? 'Saving…' : 'Save policy'}</button>}
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Cash back" value={policy?.cashBack?.enabled ? money(policy?.cashBack?.limit) : 'Off'} hint={`per transaction ${money(policy?.cashBack?.perTransactionLimit)}`} tone={policy?.cashBack?.enabled ? 'good' : 'warn'} />
        <Stat label="Daily cash-back cap" value={money(policy?.cashBack?.dailyLimit)} hint={`min purchase ${money(policy?.cashBack?.minPurchase)}`} />
        <Stat label="Cheque mode" value={policy?.check?.mode || '—'} hint={`guarantee up to ${money(policy?.check?.guaranteeLimit)}`} />
        <Stat label="Enabled tenders" value={policy?.enabledTenders?.length || 'all'} tone={policy?.configured ? 'good' : 'warn'} hint={policy?.configured ? 'stored policy' : 'code defaults'} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Cash-back limits" icon={<Banknote size={18} />}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Enabled">{yesNo(form.cashBackEnabled, (v) => setForm({ ...form, cashBackEnabled: v }))}</Field>
            <Field label="Limit"><input className={inputClass} inputMode="decimal" value={form.cashBackLimit} onChange={(e) => setForm({ ...form, cashBackLimit: e.target.value })} /></Field>
            <Field label="Per transaction"><input className={inputClass} inputMode="decimal" value={form.cashBackPerTx} onChange={(e) => setForm({ ...form, cashBackPerTx: e.target.value })} /></Field>
            <Field label="Daily"><input className={inputClass} inputMode="decimal" value={form.cashBackDaily} onChange={(e) => setForm({ ...form, cashBackDaily: e.target.value })} /></Field>
            <Field label="Minimum purchase"><input className={inputClass} inputMode="decimal" value={form.cashBackMinPurchase} onChange={(e) => setForm({ ...form, cashBackMinPurchase: e.target.value })} /></Field>
            <Field label="Fee"><input className={inputClass} inputMode="decimal" value={form.cashBackFee} onChange={(e) => setForm({ ...form, cashBackFee: e.target.value })} /></Field>
            <Field label="Allowed tenders"><input className={inputClass} value={form.cashBackTenders} onChange={(e) => setForm({ ...form, cashBackTenders: e.target.value })} /></Field>
            <Field label="Denominations"><input className={inputClass} value={form.cashBackDenominations} onChange={(e) => setForm({ ...form, cashBackDenominations: e.target.value })} /></Field>
          </div>
        </Card>

        <Card title="Cheque / paper-item policy" icon={<Receipt size={18} />}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Accept cheques">{yesNo(form.checkEnabled, (v) => setForm({ ...form, checkEnabled: v }))}</Field>
            <Field label="Mode">
              <select className={inputClass} value={form.checkMode} onChange={(e) => setForm({ ...form, checkMode: e.target.value })}>
                {CHECK_MODES.map((m) => <option key={m}>{m}</option>)}
              </select>
            </Field>
            <Field label="Guarantee limit"><input className={inputClass} inputMode="decimal" value={form.checkGuaranteeLimit} onChange={(e) => setForm({ ...form, checkGuaranteeLimit: e.target.value })} /></Field>
            <Field label="Large-cheque threshold"><input className={inputClass} inputMode="decimal" value={form.checkLargeThreshold} onChange={(e) => setForm({ ...form, checkLargeThreshold: e.target.value })} /></Field>
            <Field label="Fee %"><input className={inputClass} inputMode="decimal" value={form.checkFeePercent} onChange={(e) => setForm({ ...form, checkFeePercent: e.target.value })} /></Field>
            <Field label="Fee fixed"><input className={inputClass} inputMode="decimal" value={form.checkFeeFixed} onChange={(e) => setForm({ ...form, checkFeeFixed: e.target.value })} /></Field>
            <Field label="Require ID">{yesNo(form.checkRequireId, (v) => setForm({ ...form, checkRequireId: v }))}</Field>
            <Field label="Block these verdicts"><input className={inputClass} value={form.checkBlockVerdicts} onChange={(e) => setForm({ ...form, checkBlockVerdicts: e.target.value })} /></Field>
            <Field label="Max prior returns"><input className={inputClass} inputMode="numeric" value={form.checkMaxPriorReturns} onChange={(e) => setForm({ ...form, checkMaxPriorReturns: e.target.value })} /></Field>
            <Field label="Max days post-dated"><input className={inputClass} inputMode="numeric" value={form.checkMaxDaysPostdated} onChange={(e) => setForm({ ...form, checkMaxDaysPostdated: e.target.value })} /></Field>
          </div>
        </Card>

        <Card title="Tenders this business accepts" icon={<Landmark size={18} />}>
          <Field label="Enabled tender kinds (comma separated)" hint="Leave empty to accept every restricted tender">
            <input className={inputClass} value={form.enabledTenders} onChange={(e) => setForm({ ...form, enabledTenders: e.target.value })} />
          </Field>
          <div className="mt-2">
            <Field label="Require an eligibility check before a benefit tender">{yesNo(form.requireEligibility, (v) => setForm({ ...form, requireEligibility: v }))}</Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-1">
            {RESTRICTED.map((kind) => (
              <Badge key={kind} tone={list(form.enabledTenders).map((s) => s.toUpperCase()).includes(kind) ? 'good' : 'info'}>{kind}</Badge>
            ))}
          </div>
        </Card>

        <Card title="Payment sheet catalogue" icon={<Ticket size={18} />}>
          <p className="mb-2 text-xs text-gray-500">{catalogue?.note}</p>
          {!catalogue ? (
            <Empty>Catalogue not loaded.</Empty>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <Table head={<tr><Th>Tender</Th><Th>Partial</Th><Th>Pin pad</Th><Th>Rule</Th></tr>}>
                {(catalogue.tenders || []).map((t: any) => (
                  <tr key={t.kind}>
                    <Td className="font-medium">{t.label}</Td>
                    <Td>{t.partial ? <Badge tone="warn">PARTIAL</Badge> : '—'}</Td>
                    <Td>{t.requiresPinPad ? 'yes' : 'no'}</Td>
                    <Td className="text-xs">{t.note}</Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
        </Card>
      </div>

      <Card title="Benefit eligibility & basket split" icon={<Ticket size={18} />}>
        <Field label="Basket (JSON lines)"><textarea className={inputClass + ' font-mono text-xs'} rows={4} value={items} onChange={(e) => setItems(e.target.value)} /></Field>
        <div className="mt-3 grid gap-3 md:grid-cols-4">
          <Field label="Program">
            <select className={inputClass} value={program} onChange={(e) => setProgram(e.target.value)}>
              {PROGRAMS.map((p) => <option key={p}>{p}</option>)}
            </select>
          </Field>
          <Field label="Benefit balance"><input className={inputClass} inputMode="decimal" value={benefitAvailable} onChange={(e) => setBenefitAvailable(e.target.value)} placeholder="unknown" /></Field>
          <Field label="Tax treatment">
            <select className={inputClass} value={taxTreatment} onChange={(e) => setTaxTreatment(e.target.value)}>
              <option>EXCLUDE_TAX</option><option>INCLUDE_TAX</option>
            </select>
          </Field>
          <Field label="Tax amount"><input className={inputClass} inputMode="decimal" value={taxAmount} onChange={(e) => setTaxAmount(e.target.value)} /></Field>
        </div>
        <div className="mt-3 flex gap-2">
          <button className={ghostButton} onClick={testEligibility} disabled={busy === 'elig'}>{busy === 'elig' ? 'Checking…' : 'Check every program'}</button>
          <button className={primaryButton} onClick={testSplit} disabled={busy === 'split'}>{busy === 'split' ? 'Splitting…' : 'Split the basket'}</button>
        </div>

        {eligibility.length > 0 && (
          <div className="mt-4">
            <Table head={<tr><Th>Program</Th><Th>Payable</Th><Th>Ineligible lines</Th></tr>}>
              {eligibility.map((r: any) => (
                <tr key={r.program}>
                  <Td className="font-medium">{r.program}</Td>
                  <Td>{money(r.eligibleAmount)}</Td>
                  <Td>{r.ineligibleCount}</Td>
                </tr>
              ))}
            </Table>
            {eligibility.find((r: any) => r.program === program)?.verdicts?.map((v: any) => (
              <p key={v.index} className="mt-1 text-xs text-gray-600">
                <span className={v.eligible ? 'text-emerald-700' : 'text-rose-700'}>{v.eligible ? '✔' : '✕'}</span> line {v.index + 1}: {money(v.amount)} — {v.reason}{v.fix ? ` (fix: ${v.fix})` : ''}
              </p>
            ))}
          </div>
        )}

        {split && (
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Eligible total" value={money(split.eligibleTotal)} tone="good" />
              <Stat label="Ineligible total" value={money(split.ineligibleTotal)} tone="warn" />
              <Stat label="Applied from benefit" value={money(split.appliedFromBenefit)} />
              <Stat label="Residual due" value={money(split.residualDue)} tone={split.residualDue ? 'warn' : 'good'} />
            </div>
            <div>
              <Table head={<tr><Th>Line</Th><Th>Amount</Th><Th>Why</Th></tr>}>
                {[...(split.eligibleLines || []).map((l: any) => ({ ...l, state: 'ok' })), ...(split.ineligibleLines || []).map((l: any) => ({ ...l, state: 'no' }))].map((l: any) => (
                  <tr key={`${l.state}-${l.index}`}>
                    <Td>{l.name}</Td>
                    <Td>{money(l.amount)}</Td>
                    <Td className="text-xs">{l.reason}{l.fix ? ` — ${l.fix}` : ''}</Td>
                  </tr>
                ))}
              </Table>
              {(split.warnings || []).map((w: string, i: number) => <p key={i} className="mt-1 text-xs text-amber-700">{w}</p>)}
              {split.declineAll && <p className="mt-1 text-xs text-rose-700">Nothing in this basket is payable by {split.program}.</p>}
            </div>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Cash-back request" icon={<Banknote size={18} />}>
          <div className="grid gap-3">
            <Field label="Tender">
              <select className={inputClass} value={cashForm.tender} onChange={(e) => setCashForm({ ...cashForm, tender: e.target.value })}>
                {['DEBIT', 'CREDIT', 'EBT_CASH', 'EBT_SNAP', 'CASH', 'CARD'].map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Purchase"><input className={inputClass} inputMode="decimal" value={cashForm.purchase} onChange={(e) => setCashForm({ ...cashForm, purchase: e.target.value })} /></Field>
            <Field label="Requested cash"><input className={inputClass} inputMode="decimal" value={cashForm.requested} onChange={(e) => setCashForm({ ...cashForm, requested: e.target.value })} /></Field>
            <Field label="Already given today"><input className={inputClass} inputMode="decimal" value={cashForm.dailyAlreadyGiven} onChange={(e) => setCashForm({ ...cashForm, dailyAlreadyGiven: e.target.value })} /></Field>
            <button className={primaryButton} onClick={testCashBack} disabled={busy === 'cashback'}>{busy === 'cashback' ? 'Checking…' : 'Evaluate'}</button>
          </div>
          {cashBack && (
            <div className={`mt-3 rounded-lg border px-3 py-2 text-xs ${cashBack.allowed ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
              <div className="font-medium">{cashBack.allowed ? `Give ${money(cashBack.amount)}` : 'Refused'}</div>
              <p className="mt-1">{cashBack.reason}</p>
              {cashBack.allowed && <p className="mt-1">Charge total {money(cashBack.charged)} · fee {money(cashBack.fee)} · drawer options {cashBack.options.join(' / ')}</p>}
            </div>
          )}
        </Card>

        <Card title="Cheque decision" icon={<Receipt size={18} />}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Amount"><input className={inputClass} inputMode="decimal" value={checkForm.amount} onChange={(e) => setCheckForm({ ...checkForm, amount: e.target.value })} /></Field>
            <Field label="Verification">
              <select className={inputClass} value={checkForm.verdict} onChange={(e) => setCheckForm({ ...checkForm, verdict: e.target.value })}>
                {['NO_RESULT', 'PASS', 'NSF', 'CLOSED', 'SUSPECT'].map((v) => <option key={v}>{v}</option>)}
              </select>
            </Field>
            <Field label="Prior returns"><input className={inputClass} inputMode="numeric" value={checkForm.priorReturns} onChange={(e) => setCheckForm({ ...checkForm, priorReturns: e.target.value })} /></Field>
            <Field label="Account age (mo)"><input className={inputClass} inputMode="numeric" value={checkForm.accountAgeMonths} onChange={(e) => setCheckForm({ ...checkForm, accountAgeMonths: e.target.value })} /></Field>
            <Field label="Post-dated">{yesNo(checkForm.isPostdated, (v) => setCheckForm({ ...checkForm, isPostdated: v }))}</Field>
            <Field label="Post-date days"><input className={inputClass} inputMode="numeric" value={checkForm.postdateDays} onChange={(e) => setCheckForm({ ...checkForm, postdateDays: e.target.value })} /></Field>
            <Field label="ID presented">{yesNo(checkForm.hasId, (v) => setCheckForm({ ...checkForm, hasId: v }))}</Field>
            <Field label="State"><input className={inputClass} maxLength={8} value={checkForm.state} onChange={(e) => setCheckForm({ ...checkForm, state: e.target.value.toUpperCase() })} /></Field>
            <Field label="Business cheque">{yesNo(checkForm.isBusiness, (v) => setCheckForm({ ...checkForm, isBusiness: v }))}</Field>
            <Field label="MICR valid">{yesNo(checkForm.micrValid, (v) => setCheckForm({ ...checkForm, micrValid: v }))}</Field>
          </div>
          <button className={primaryButton + ' mt-3 w-full'} onClick={testCheck} disabled={busy === 'check'}>{busy === 'check' ? 'Deciding…' : 'Decide'}</button>
          {check && (
            <div className={`mt-3 rounded-lg border px-3 py-2 text-xs ${check.accepted ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
              <div className="font-medium">{check.accepted ? `Accept via ${check.mode}` : 'Refuse the item'}</div>
              <p className="mt-1">{check.advice}</p>
              <p className="mt-1">Fee {money(check.fee)} · net {money(check.net)}{check.holdDays ? ` · hold ${check.holdDays}d` : ''}{check.requiresId ? ' · ID required' : ''}{check.requiresSignature ? ' · signature required' : ''}</p>
              {(check.reasons || []).map((r: string, i: number) => <p key={i} className="mt-1">• {r}</p>)}
            </div>
          )}
        </Card>

        <Card title="Split-tender tally" icon={<CheckCircle2 size={18} />}>
          <div className="grid gap-3">
            <Field label="Order total"><input className={inputClass} inputMode="decimal" value={validateForm.total} onChange={(e) => setValidateForm({ ...validateForm, total: e.target.value })} /></Field>
            <Field label="Tender lines (JSON)"><textarea className={inputClass + ' font-mono text-xs'} rows={4} value={validateForm.tenders} onChange={(e) => setValidateForm({ ...validateForm, tenders: e.target.value })} /></Field>
            <button className={primaryButton} onClick={testValidate} disabled={busy === 'validate'}>{busy === 'validate' ? 'Checking…' : 'Validate before commit'}</button>
          </div>
          {validation && (
            <div className={`mt-3 rounded-lg border px-3 py-2 text-xs ${validation.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
              <div className="font-medium">{validation.ok ? 'Tally closes' : 'Tally rejected'}</div>
              <p className="mt-1">Applied {money(validation.applied)} of {money(validation.total)} · remaining {money(validation.remaining)} · overpay {money(validation.overpay)}</p>
              {validation.errors.map((e: string, i: number) => <p key={i} className="mt-1">• {e}</p>)}
              {validation.warnings.map((w: string, i: number) => <p key={i} className="mt-1 text-amber-700">⚠ {w}</p>)}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
