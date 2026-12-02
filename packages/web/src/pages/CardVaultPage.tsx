import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { CreditCard, Plus, ShieldCheck, TimerReset, Repeat, XCircle } from 'lucide-react';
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
 * Card-on-file vault. Tokens only — the tenant never stores a PAN, which is what
 * keeps card-not-present re-billing inside SAQ-A scope. Next to the vault sits
 * the consent mandate book (the thing that makes a merchant-initiated charge
 * legal) and a gate tester that runs the same `authorizeCharge` verdict the POS
 * asks before it attempts a recharge.
 */

const MANDATE_TYPES = ['RECURRING', 'UNSPECIFIED', 'UNACCOUNTPROMISSORY'];
const INTERVALS = ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR', 'ADHOC'];
const ORIGINS = ['CUSTOMER_PRESENT', 'RECURRING_SUBSCRIPTION', 'UNSCHEDULED_CONSENT', 'DELAYED_CHARGE', 'NO_SHOW'];
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'info'> = {
  ACTIVE: 'good', DETACHED: 'bad', EXPIRED: 'bad', SUSPECT: 'warn', REVOKED: 'bad',
};
const money = (value: unknown) =>
  value == null ? '—' : Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const EMPTY_CARD = {
  customerId: '', provider: 'stripe', providerToken: '', displayBrand: 'VISA', last4: '',
  expiryMonth: '', expiryYear: '', funding: 'CREDIT', cardholderName: '', billingCountry: 'US',
  networkTokenised: 'false', isDefault: 'false', consentSource: 'CIT_FIRST', withMandate: 'false',
  mandateType: 'RECURRING', mandateInterval: 'MONTH', amountCap: '', firstAmount: '', notificationDays: '3',
  consentChannel: 'WEB', consentText: '',
};

const EMPTY_GATE = { methodId: '', origin: 'MIT', chargeOrigin: 'RECURRING_SUBSCRIPTION', amount: '25.00', currency: 'USD' };

export default function CardVaultPage() {
  const [overview, setOverview] = useState<any>(null);
  const [cards, setCards] = useState<any[]>([]);
  const [mandates, setMandates] = useState<any[]>([]);
  const [expiring, setExpiring] = useState<any[]>([]);
  const [detail, setDetail] = useState<any>(null);
  const [verdict, setVerdict] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_CARD });
  const [gate, setGate] = useState({ ...EMPTY_GATE });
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
    const [o, c, m, e] = await Promise.all([
      run('overview', () => api.getCardVaultOverview()),
      run('cards', () => api.getSavedCards({ limit: '200' })),
      run('mandates', () => api.getCardMandates()),
      run('expiring', () => api.getExpiringCards(3)),
    ]);
    setOverview(o);
    setCards(Array.isArray(c) ? c : []);
    setMandates(Array.isArray(m) ? m : []);
    setExpiring(Array.isArray(e?.methods) ? e.methods : []);
  }, [run]);

  useEffect(() => { load(); }, [load]);

  const attach = async () => {
    if (form.providerToken.trim().length < 6) {
      setError('A provider token (pm_… / recurring reference) is required — the vault never accepts a card number.');
      return;
    }
    const body: Record<string, unknown> = {
      provider: form.provider,
      providerToken: form.providerToken.trim(),
      isDefault: form.isDefault === 'true',
      networkTokenised: form.networkTokenised === 'true',
      consentSource: form.consentSource,
    };
    if (form.customerId.trim()) body.customerId = form.customerId.trim();
    if (form.displayBrand.trim()) body.displayBrand = form.displayBrand.trim().toUpperCase();
    if (/^\d{4}$/.test(form.last4)) body.last4 = form.last4;
    if (form.expiryMonth) body.expiryMonth = Number(form.expiryMonth);
    if (form.expiryYear) body.expiryYear = Number(form.expiryYear);
    if (form.funding) body.funding = form.funding;
    if (form.cardholderName.trim()) body.cardholderName = form.cardholderName.trim();
    if (form.billingCountry.length === 2) body.billingCountry = form.billingCountry.toUpperCase();
    if (form.withMandate === 'true') {
      const mandate: Record<string, unknown> = {
        type: form.mandateType,
        interval: form.mandateInterval,
        consentChannel: form.consentChannel,
        notificationDays: Number(form.notificationDays || 3),
      };
      if (form.amountCap) mandate.amountCap = Number(form.amountCap);
      if (form.firstAmount) mandate.firstAmount = Number(form.firstAmount);
      if (form.consentText.trim().length >= 10) mandate.consentText = form.consentText.trim();
      body.mandate = mandate;
    }
    const saved = await run('attach', () => api.attachCard(body));
    if (saved) {
      setLog((l) => [`Stored ${saved.display || saved.providerToken.slice(0, 12)} for ${saved.customerId || 'walk-in customer'}.`, ...l].slice(0, 20));
      setShowForm(false);
      setForm({ ...EMPTY_CARD });
      load();
    }
  };

  const openCard = async (id: string) => setDetail(await run(`detail:${id}`, () => api.getSavedCard(id)));

  const detach = async (id: string) => {
    const res = await run(`detach:${id}`, () => api.detachCard(id, { reason: 'OPERATOR_REQUEST' }));
    if (res) {
      setLog((l) => [res.warning ? res.warning : 'Token detached and its active mandates revoked.', ...l].slice(0, 20));
      setDetail(null);
      load();
    }
  };

  const revoke = async (id: string) => {
    const res = await run(`revoke:${id}`, () => api.revokeCardMandate(id, { reason: 'CUSTOMER_REQUEST' }));
    if (res) {
      setLog((l) => [res.message || 'Mandate revoked.', ...l].slice(0, 20));
      load();
    }
  };

  const markDefault = async (id: string) => {
    const saved = await run(`default:${id}`, () => api.updateSavedCard(id, { isDefault: true }));
    if (saved) {
      setLog((l) => [`${saved.display || 'Card'} is now the default on file.`, ...l].slice(0, 20));
      load();
    }
  };

  const renew = async (method: any, month: string, year: string) => {
    const saved = await run(`renew:${method.id}`, () => api.updateSavedCard(method.id, {
      expiryMonth: Number(month), expiryYear: Number(year), status: 'ACTIVE',
    }));
    if (saved) {
      setLog((l) => [`Expiry updated to ${saved.expiryMonth}/${saved.expiryYear} by the account updater.`, ...l].slice(0, 20));
      load();
    }
  };

  const createStandaloneMandate = async () => {
    if (!detail?.id) return;
    if (form.consentText.trim().length < 10) {
      setError('Consent text must be at least 10 characters — it is the wording the customer agreed to.');
      return;
    }
    const saved = await run('mandate', () => api.createCardMandate({
      cardMethodId: detail.id,
      customerId: detail.customerId || undefined,
      type: form.mandateType,
      interval: form.mandateInterval,
      amountCap: form.amountCap ? Number(form.amountCap) : null,
      firstAmount: form.firstAmount ? Number(form.firstAmount) : null,
      notificationDays: Number(form.notificationDays || 3),
      consentChannel: form.consentChannel,
      consentText: form.consentText.trim(),
    }));
    if (saved) {
      setLog((l) => [`Mandate ${saved.type}/${saved.interval || 'ADHOC'} recorded against ${detail.display}.`, ...l].slice(0, 20));
      openCard(detail.id);
      load();
    }
  };

  const testGate = async () => {
    const data = await run('gate', () => api.authorizeCard({
      methodId: gate.methodId || undefined,
      origin: gate.origin,
      chargeOrigin: gate.chargeOrigin,
      amount: Number(gate.amount || 0),
      currency: gate.currency,
    }));
    setVerdict(data);
    if (data) {
      setLog((l) => [`Gate said ${data.ok ? 'ALLOW' : `BLOCK (${data.code})`} for ${data.display || gate.methodId || 'default card'}.`, ...l].slice(0, 20));
    }
  };

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Card vault"
        subtitle="Tokenised cards on file, the consent mandates behind them and the CIT/MIT gate the POS consults before any recharge."
        actions={
          <>
            <button className={ghostButton} onClick={() => setForm({ ...EMPTY_CARD })} disabled={!detail} title="Record a mandate against the selected card">
              <Repeat size={14} className="inline -mt-0.5 mr-1" />Mandate selected card
            </button>
            <button className={primaryButton} onClick={() => setShowForm((v) => !v)}>
              <Plus size={14} className="inline -mt-0.5 mr-1" />Store a token
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Tokens stored" value={overview?.stored ?? 0} hint={`${overview?.active ?? 0} active`} />
        <Stat label="Network tokenised" value={overview?.networkTokenised ?? 0} hint="lower cost, higher auth" tone="good" />
        <Stat label="Expiring soon" value={overview?.expiringSoon ?? 0} tone={overview?.expiringSoon ? 'warn' : 'good'} hint="within the updater window" />
        <Stat label="Expired" value={overview?.expired ?? 0} tone={overview?.expired ? 'bad' : 'good'} hint="need a new card" />
        <Stat label="Active mandates" value={overview?.mandates?.ACTIVE ?? 0} hint={`${overview?.mandates?.REVOKED ?? 0} revoked`} />
      </div>

      <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
        <ShieldCheck size={14} />
        PCI scope: {overview?.pciScope || 'TOKEN_ONLY'} — a card number is refused at validation, so this vault never holds one.
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {showForm && (
        <Card title="Store a tokenised method" icon={<Plus size={18} />}>
          <p className="mb-3 text-xs text-gray-500">
            Create the token at the provider first (Stripe `pm_…` from Elements, or a SetupIntent) and paste the reference here.
          </p>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Customer ID"><input className={inputClass} value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })} placeholder="local customer uuid" /></Field>
            <Field label="Provider">
              <select className={inputClass} value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })}>
                <option value="stripe">stripe</option><option value="adyen">adyen</option>
              </select>
            </Field>
            <Field label="Provider token"><input className={inputClass + ' font-mono text-xs'} value={form.providerToken} onChange={(e) => setForm({ ...form, providerToken: e.target.value })} placeholder="pm_1Nq… " /></Field>
            <Field label="Brand">
              <select className={inputClass} value={form.displayBrand} onChange={(e) => setForm({ ...form, displayBrand: e.target.value })}>
                {['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'JCB', 'DINERS', 'UNIONPAY'].map((b) => <option key={b}>{b}</option>)}
              </select>
            </Field>
            <Field label="Last 4"><input className={inputClass} maxLength={4} inputMode="numeric" value={form.last4} onChange={(e) => setForm({ ...form, last4: e.target.value })} /></Field>
            <Field label="Expiry month"><input className={inputClass} inputMode="numeric" maxLength={2} value={form.expiryMonth} onChange={(e) => setForm({ ...form, expiryMonth: e.target.value })} /></Field>
            <Field label="Expiry year"><input className={inputClass} inputMode="numeric" maxLength={4} value={form.expiryYear} onChange={(e) => setForm({ ...form, expiryYear: e.target.value })} /></Field>
            <Field label="Funding">
              <select className={inputClass} value={form.funding} onChange={(e) => setForm({ ...form, funding: e.target.value })}>
                {['CREDIT', 'DEBIT', 'PREPAID', 'COMMERCIAL'].map((f) => <option key={f}>{f}</option>)}
              </select>
            </Field>
            <Field label="Cardholder"><input className={inputClass} value={form.cardholderName} onChange={(e) => setForm({ ...form, cardholderName: e.target.value })} /></Field>
            <Field label="Billing country"><input className={inputClass} maxLength={2} value={form.billingCountry} onChange={(e) => setForm({ ...form, billingCountry: e.target.value.toUpperCase() })} /></Field>
            <Field label="Network tokenised">
              <select className={inputClass} value={form.networkTokenised} onChange={(e) => setForm({ ...form, networkTokenised: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <Field label="Make default">
              <select className={inputClass} value={form.isDefault} onChange={(e) => setForm({ ...form, isDefault: e.target.value })}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </Field>
            <Field label="Consent source">
              <select className={inputClass} value={form.consentSource} onChange={(e) => setForm({ ...form, consentSource: e.target.value })}>
                {['CIT_FIRST', 'MIGRATED', 'SUBSCRIPTION_SIGNUP'].map((c) => <option key={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="Attach a mandate">
              <select className={inputClass} value={form.withMandate} onChange={(e) => setForm({ ...form, withMandate: e.target.value })}>
                <option value="false">No — CIT only</option><option value="true">Yes — record consent</option>
              </select>
            </Field>
          </div>
          {form.withMandate === 'true' && (
            <div className="mt-3 grid gap-3 border-t pt-3 md:grid-cols-4">
              <Field label="Mandate type">
                <select className={inputClass} value={form.mandateType} onChange={(e) => setForm({ ...form, mandateType: e.target.value })}>
                  {MANDATE_TYPES.map((m) => <option key={m}>{m}</option>)}
                </select>
              </Field>
              <Field label="Interval">
                <select className={inputClass} value={form.mandateInterval} onChange={(e) => setForm({ ...form, mandateInterval: e.target.value })}>
                  {INTERVALS.map((i) => <option key={i}>{i}</option>)}
                </select>
              </Field>
              <Field label="Amount cap"><input className={inputClass} inputMode="decimal" value={form.amountCap} onChange={(e) => setForm({ ...form, amountCap: e.target.value })} /></Field>
              <Field label="First amount"><input className={inputClass} inputMode="decimal" value={form.firstAmount} onChange={(e) => setForm({ ...form, firstAmount: e.target.value })} /></Field>
              <Field label="Notice days"><input className={inputClass} inputMode="numeric" value={form.notificationDays} onChange={(e) => setForm({ ...form, notificationDays: e.target.value })} /></Field>
              <Field label="Channel">
                <select className={inputClass} value={form.consentChannel} onChange={(e) => setForm({ ...form, consentChannel: e.target.value })}>
                  {['WEB', 'IN_STORE', 'PHONE', 'API'].map((c) => <option key={c}>{c}</option>)}
                </select>
              </Field>
              <div className="md:col-span-2">
                <Field label="Consent text shown to the customer"><input className={inputClass} value={form.consentText} onChange={(e) => setForm({ ...form, consentText: e.target.value })} placeholder="I authorise Example Co to charge …" /></Field>
              </div>
            </div>
          )}
          <button className={primaryButton + ' mt-3'} onClick={attach} disabled={busy === 'attach'}>
            {busy === 'attach' ? 'Storing…' : 'Store token'}
          </button>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Cards on file" icon={<CreditCard size={18} />}>
          {cards.length === 0 ? (
            <Empty>Nothing on file yet. Store a provider token to enable recurring and one-click charges.</Empty>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <Table head={<tr><Th>Card</Th><Th>Customer</Th><Th>Expires</Th><Th>Default</Th><Th>Status</Th><Th /></tr>}>
                {cards.map((c) => (
                  <tr key={c.id} className="cursor-pointer" onClick={() => openCard(c.id)}>
                    <Td className="font-medium">{c.display || c.providerToken.slice(0, 12)}</Td>
                    <Td className="font-mono text-xs">{c.customerId ? c.customerId.slice(0, 8) : '—'}</Td>
                    <Td>{c.expiryMonth ? `${c.expiryMonth}/${c.expiryYear}` : '—'}{c.needsUpdator && <span className="ml-1 text-[10px] text-amber-600">updater</span>}</Td>
                    <Td>{c.isDefault ? <Badge tone="good">DEFAULT</Badge> : '—'}</Td>
                    <Td><Badge tone={STATUS_TONES[c.status] || 'info'}>{c.status}</Badge></Td>
                    <Td>
                      {!c.isDefault && c.status === 'ACTIVE' && (
                        <button className={ghostButton} onClick={(e) => { e.stopPropagation(); markDefault(c.id); }} title="Make default" aria-label={`Make card ${c.id.slice(0, 8)} the default`}>
                          <ShieldCheck size={14} />
                        </button>
                      )}
                    </Td>
                  </tr>
                ))}
              </Table>
            </div>
          )}
        </Card>

        <Card title="Expiring within the updater window" icon={<TimerReset size={18} />}>
          {expiring.length === 0 ? (
            <Empty>No card is close enough to expiry to need an updater pass.</Empty>
          ) : (
            <Table head={<tr><Th>Card</Th><Th>Expires</Th><Th>Months left</Th><Th>State</Th><Th>Renew</Th></tr>}>
              {expiring.map((c) => (
                <tr key={c.id}>
                  <Td className="font-medium">{c.display}</Td>
                  <Td>{c.expiryMonth}/{c.expiryYear}</Td>
                  <Td>{c.monthsToExpiry}</Td>
                  <Td><Badge tone={c.expired ? 'bad' : 'warn'}>{c.expired ? 'EXPIRED' : 'NEAR'}</Badge></Td>
                  <Td>
                    {!c.expired && (
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <input className={inputClass + ' w-14'} inputMode="numeric" maxLength={2} placeholder="MM" aria-label="New expiry month"
                          onKeyDown={async (e) => {
                            if (e.key !== 'Enter') return;
                            const row = (e.target as HTMLInputElement).closest('tr');
                            const year = row?.querySelector<HTMLInputElement>('[data-year]')?.value || '';
                            if (year) renew(c, (e.target as HTMLInputElement).value, year);
                          }} />
                        <input className={inputClass + ' w-20'} inputMode="numeric" maxLength={4} data-year="1" placeholder="YYYY" aria-label="New expiry year"
                          onKeyDown={async (e) => {
                            if (e.key !== 'Enter') return;
                            const row = (e.target as HTMLInputElement).closest('tr');
                            const month = row?.querySelector<HTMLInputElement>('[aria-label="New expiry month"]')?.value || '';
                            if (month) renew(c, month, (e.target as HTMLInputElement).value);
                          }} />
                      </div>
                    )}
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>

      <Card title="Consent mandates" icon={<Repeat size={18} />}>
        {mandates.length === 0 ? (
          <Empty>No mandates. Without one, a merchant-initiated (recurring, delayed or no-show) charge is a network violation even when the issuer approves it.</Empty>
        ) : (
          <div className="max-h-80 overflow-y-auto">
            <Table head={<tr><Th>Card</Th><Th>Type</Th><Th>Interval</Th><Th>Cap</Th><Th>First</Th><Th>Consent</Th><Th>Channel</Th><Th>Status</Th><Th /></tr>}>
              {mandates.map((m) => (
                <tr key={m.id}>
                  <Td className="font-medium">{m.method?.display || m.cardMethodId.slice(0, 8)}</Td>
                  <Td>{m.type}</Td>
                  <Td>{m.interval || '—'}</Td>
                  <Td>{money(m.amountCap)}</Td>
                  <Td>{money(m.firstAmount)}</Td>
                  <Td className="max-w-xs truncate text-xs"><span title={m.consentText}>{m.consentText}</span></Td>
                  <Td>{m.consentChannel || '—'}</Td>
                  <Td><Badge tone={STATUS_TONES[m.status] || 'info'}>{m.status}</Badge></Td>
                  <Td>
                    {m.status === 'ACTIVE' && (
                      <button className={dangerButton} onClick={() => revoke(m.id)} disabled={busy === `revoke:${m.id}`} aria-label={`Revoke mandate ${m.id.slice(0, 8)}`}>
                        <XCircle size={14} />
                      </button>
                    )}
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={detail ? `Card ${detail.display || detail.id.slice(0, 8)}` : 'Card detail'} icon={<CreditCard size={18} />}>
          {!detail ? (
            <Empty>Select a card to see its mandate history and whether it can be charged without fresh consent.</Empty>
          ) : (
            <>
              <dl className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                <dt className="text-gray-500">Provider</dt><dd>{detail.provider} · {detail.providerCustomerId || 'no customer id'}</dd>
                <dt className="text-gray-500">Added</dt><dd>{new Date(detail.addedAt).toLocaleDateString()}</dd>
                <dt className="text-gray-500">Last used</dt><dd>{detail.lastUsedAt ? new Date(detail.lastUsedAt).toLocaleDateString() : 'never'}</dd>
                <dt className="text-gray-500">Rechargeable now</dt>
                <dd><Badge tone={detail.reusableWithoutConsent ? 'good' : 'bad'}>{detail.reusableWithoutConsent ? 'YES' : 'NO'}</Badge></dd>
              </dl>
              {detail.mandates?.length > 0 && (
                <Table head={<tr><Th>Type</Th><Th>Interval</Th><Th>Consent</Th><Th>Status</Th></tr>}>
                  {detail.mandates.map((m: any) => (
                    <tr key={m.id}>
                      <Td>{m.type}</Td>
                      <Td>{m.interval || '—'}</Td>
                      <Td className="text-xs">{new Date(m.consentAt).toLocaleDateString()}</Td>
                      <Td><Badge tone={STATUS_TONES[m.status] || 'info'}>{m.status}</Badge></Td>
                    </tr>
                  ))}
                </Table>
              )}
              {detail.activeMandate && (
                <p className="mt-2 text-xs text-gray-500">
                  Advance notice: {detail.activeMandate.notificationDays ?? 3} day(s) before a renewal is due.
                </p>
              )}
              <div className="mt-3 flex gap-2">
                <button className={ghostButton} onClick={createStandaloneMandate} disabled={busy === 'mandate'}>
                  <Repeat size={14} className="inline -mt-0.5 mr-1" />{busy === 'mandate' ? 'Recording…' : 'Mandate this card'}
                </button>
                {detail.status === 'ACTIVE' && (
                  <button className={dangerButton} onClick={() => detach(detail.id)} disabled={busy === `detach:${detail.id}`}>
                    Detach token
                  </button>
                )}
              </div>
            </>
          )}
        </Card>

        <Card title="Charge gate tester" icon={<ShieldCheck size={18} />}>
          <p className="mb-3 text-xs text-gray-500">
            Runs the same verdict the POS asks before attempting a card-on-file charge — nothing is submitted to the acquirer.
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Card">
              <select className={inputClass} value={gate.methodId} onChange={(e) => setGate({ ...gate, methodId: e.target.value })}>
                <option value="">Customer default</option>
                {cards.map((c) => <option key={c.id} value={c.id}>{c.display || c.id.slice(0, 8)}</option>)}
              </select>
            </Field>
            <Field label="Initiation">
              <select className={inputClass} value={gate.origin} onChange={(e) => setGate({ ...gate, origin: e.target.value })}>
                <option value="CIT">CIT — customer present</option>
                <option value="MIT">MIT — merchant initiated</option>
              </select>
            </Field>
            <Field label="Charge origin">
              <select className={inputClass} value={gate.chargeOrigin} onChange={(e) => setGate({ ...gate, chargeOrigin: e.target.value })}>
                {ORIGINS.map((o) => <option key={o}>{o}</option>)}
              </select>
            </Field>
            <Field label="Amount"><input className={inputClass} inputMode="decimal" value={gate.amount} onChange={(e) => setGate({ ...gate, amount: e.target.value })} /></Field>
            <Field label="Currency"><input className={inputClass} maxLength={3} value={gate.currency} onChange={(e) => setGate({ ...gate, currency: e.target.value.toUpperCase() })} /></Field>
            <div className="flex items-end"><button className={primaryButton} onClick={testGate} disabled={busy === 'gate'}>{busy === 'gate' ? 'Checking…' : 'Ask the gate'}</button></div>
          </div>
          {verdict && (
            <div className={`mt-4 rounded-lg border px-4 py-3 text-sm ${verdict.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
              <div className="font-medium">{verdict.ok ? 'Charge permitted' : `Blocked — ${verdict.code || 'UNKNOWN'}`}</div>
              {verdict.reason && <p className="mt-1 text-xs">{verdict.reason}</p>}
              {verdict.display && <p className="mt-1 text-xs">Card: {verdict.display}</p>}
              {verdict.requiresCustomerPresent && <p className="mt-1 text-xs">The customer must be present to re-consent.</p>}
              {verdict.suggestedConsentText && (
                <p className="mt-2 rounded bg-white/70 p-2 text-xs">
                  Suggested consent wording: “{verdict.suggestedConsentText}”
                </p>
              )}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
