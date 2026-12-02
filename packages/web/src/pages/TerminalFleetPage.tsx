import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Boxes, HeartPulse, KeyRound, Plus, RefreshCw, Trash2, Truck } from 'lucide-react';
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
 * Terminal fleet: which reader is where, whether it is alive, whose keys are in it
 * and what happens when it dies. Every number on this screen is computed on the
 * server (services/terminalFleet.ts) — health from heartbeat age, warranty from the
 * activation date, RMA cost from the vendor policy — because a fleet board that
 * re-derives its own thresholds will disagree with the job that alerts on them.
 */

const HEALTH_TONES: Record<string, 'good' | 'warn' | 'bad' | 'neutral'> = {
  ONLINE: 'good', STALE: 'warn', OFFLINE: 'warn', DEAD: 'bad', NEVER_SEEN: 'neutral',
};
const STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | 'neutral' | 'info' | 'violet'> = {
  IN_STOCK: 'neutral', ASSIGNED: 'info', ACTIVE: 'good', OFFLINE: 'warn',
  FAULT: 'bad', RMA: 'violet', RETIRED: 'neutral', LOST: 'bad',
};
const CASE_TONES: Record<string, 'good' | 'warn' | 'bad' | 'neutral' | 'info' | 'violet'> = {
  OPEN: 'info', APPROVED: 'info', SHIPPED: 'violet', RECEIVED: 'info',
  RESOLVED: 'good', REPLACED: 'good', DENIED: 'bad',
};
const RMA_STATUSES = ['APPROVED', 'SHIPPED', 'RECEIVED', 'RESOLVED', 'DENIED', 'REPLACED'];
const RMA_DISPOSITIONS = ['REPAIRED', 'REPLACED', 'REFUNDED', 'NO_FAULT_FOUND', 'TERMINATED'];
const NETWORKS = ['WIFI', 'ETHERNET', 'CELLULAR', 'BLUETOOTH', 'USB'];
/** Whether the vendor's PTS approval is close enough to matter to a planning meeting. */
const YES_NO = ['', 'true', 'false'];

const money = (value: unknown) =>
  Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const stamp = (value: unknown) =>
  value ? new Date(String(value)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

const dayOnly = (value: unknown) =>
  value ? new Date(String(value)).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

const mins = (value: unknown) => {
  const n = Number(value);
  if (!Number.isFinite(value as number) || value == null) return 'never';
  if (n < 60) return `${n} min ago`;
  if (n < 1440) return `${Math.round(n / 60)} h ago`;
  return `${Math.round(n / 1440)} d ago`;
};

const EMPTY_UNIT = {
  modelCode: 'VERIFONE_P400', serial: '', assetTag: '', locationId: '', registerId: '',
  publicKeyRef: '', firmware: '', leased: 'false', monthlyFee: '', warrantyEndsAt: '', notes: '',
};

export default function TerminalFleetPage() {
  const [catalogue, setCatalogue] = useState<any>(null);
  const [units, setUnits] = useState<any[]>([]);
  const [report, setReport] = useState<any>(null);
  const [cases, setCases] = useState<any[]>([]);
  const [rmaReasons, setRmaReasons] = useState<string[]>([]);
  const [policy, setPolicy] = useState<any>(null);
  const [locations, setLocations] = useState<any[]>([]);
  const [registers, setRegisters] = useState<any[]>([]);
  const [detail, setDetail] = useState<any>(null);
  const [intake, setIntake] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [filters, setFilters] = useState({ status: '', modelCode: '' });
  const [form, setForm] = useState({ ...EMPTY_UNIT });
  const [intakeForm, setIntakeForm] = useState({ modelCode: 'VERIFONE_P400', serials: '' });
  const [beat, setBeat] = useState({ serial: '', batteryPercent: '', firmware: '', network: 'WIFI' });
  const [statusForm, setStatusForm] = useState({ status: '', note: '' });
  const [patchForm, setPatchForm] = useState({ assetTag: '', locationId: '', registerId: '', publicKeyRef: '', firmware: '' });
  const [rmaForm, setRmaForm] = useState({ reason: 'READER_FAULT', symptom: '', covered: '', advanceExchange: '' });
  const [caseForm, setCaseForm] = useState({ status: 'APPROVED', replacementSerial: '', disposition: '', note: '' });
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

  /**
   * The RMA list carries its reason vocabulary and SLA policy as siblings of `data`,
   * so this one read cannot go through `call()` — the dropdown would otherwise have
   * to invent a list the server already owns.
   */
  const loadRma = useCallback(async () => {
    setBusy('rma');
    try {
      const res = await api.getFleetRmaCases();
      setCases(Array.isArray(res?.data) ? res.data : []);
      setRmaReasons(res?.reasons || []);
      setPolicy((current: any) => res?.policy || current);
    } catch (e: any) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, []);

  const load = useCallback(async () => {
    const [cat, rows, sum, refs] = await Promise.all([
      run('models', () => api.getTerminalModels()),
      run('units', () => api.getTerminalUnits({
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.modelCode ? { modelCode: filters.modelCode } : {}),
      })),
      run('summary', () => api.getFleetSummary(12)),
      Promise.all([call(() => api.getLocations(), setError), call(() => api.getRegisters(), setError)]),
    ]);
    setCatalogue(cat);
    setUnits(Array.isArray(rows) ? rows : rows?.rows || []);
    setReport(sum);
    setPolicy((current: any) => sum?.policy || current);
    setLocations(Array.isArray(refs[0]) ? refs[0] : refs[0]?.rows || []);
    setRegisters(Array.isArray(refs[1]) ? refs[1] : refs[1]?.rows || []);
    await loadRma();
  }, [run, loadRma, filters.status, filters.modelCode]);

  useEffect(() => { load(); }, [load]);

  const models: any[] = catalogue?.models || [];
  const statuses: string[] = catalogue?.statuses || [];
  const summary = report?.summary || null;
  const cost = report?.cost || null;
  const openCases = cases.filter((c) => !['RESOLVED', 'REPLACED', 'DENIED'].includes(String(c.status).toUpperCase()));

  const syncCatalogue = async () => {
    const data = await run('sync', () => api.syncTerminalModels());
    if (data) {
      note(`Catalogue synced: ${data.synced} SKUs written to the terminal_models table.`);
      load();
    }
  };

  const unitPayload = () => {
    const payload: Record<string, unknown> = {
      modelCode: form.modelCode,
      serial: form.serial.trim(),
      leased: form.leased === 'true',
    };
    if (form.assetTag.trim()) payload.assetTag = form.assetTag.trim();
    if (form.locationId) payload.locationId = form.locationId;
    if (form.registerId) payload.registerId = form.registerId;
    if (form.publicKeyRef.trim()) payload.publicKeyRef = form.publicKeyRef.trim();
    if (form.firmware.trim()) payload.firmware = form.firmware.trim();
    if (form.monthlyFee !== '') payload.monthlyFee = Number(form.monthlyFee);
    if (form.warrantyEndsAt) payload.warrantyEndsAt = new Date(form.warrantyEndsAt).toISOString();
    if (form.notes.trim()) payload.notes = form.notes.trim();
    return payload;
  };

  /**
   * Registration is a raw call, not `call()`: the server answers 201 with a
   * `warnings[]` next to the row (no key ceremony yet, SKU is not P2PE-approved) and
   * those warnings are the whole point of registering honestly.
   */
  const createUnit = async () => {
    setBusy('create');
    setError(null);
    try {
      const res = await api.createTerminalUnit(unitPayload());
      const row = res?.data || {};
      setBusy(null);
      const warnings = (res?.warnings || []).filter(Boolean).join(' ');
      note(`Registered ${row.serial} (${row.modelCode}) as ${row.status}. ${warnings}`.trim());
      setShowForm(false);
      setForm({ ...EMPTY_UNIT });
      load();
    } catch (e: any) {
      setBusy(null);
      setError(e instanceof Error ? e.message : String(e));
      note('Registration refused — the serial did not match the SKU pattern or is already on the asset register.');
    }
  };

  const patchUnit = async (id: string, patch: Record<string, unknown>, label: string) => {
    const saved = await run(`patch:${id}`, () => api.updateTerminalUnit(id, patch));
    if (saved) {
      note(`${label}.`);
      await load();
      // Re-read through the detail endpoint: key-injection state and warranty are
      // derived server-side, so a locally merged row would show a stale verdict.
      if (detail?.id === id) await openUnit(id);
    }
  };

  /** Only send fields that actually moved — the audit trail records the delta. */
  const savePlacement = async () => {
    if (!detail?.id) return;
    const patch: Record<string, unknown> = {};
    for (const key of ['assetTag', 'locationId', 'registerId', 'publicKeyRef', 'firmware'] as const) {
      const next = patchForm[key].trim() || null;
      if (next !== (detail[key] ?? null)) patch[key] = next;
    }
    if (!Object.keys(patch).length) {
      setError('Nothing to save — the register already holds these values.');
      return;
    }
    await patchUnit(detail.id, patch, `Updated ${Object.keys(patch).join(', ')} on ${detail.serial}`);
  };

  const removeUnit = async (id: string) => {
    const data = await run(`delete:${id}`, () => api.deleteTerminalUnit(id));
    if (data) {
      note(`Deregistered ${data.deleted}. Only a device that never transacted can be removed.`);
      setDetail(null);
      load();
    }
  };

  const openUnit = async (id: string) => {
    const data = await run(`detail:${id}`, () => api.getTerminalUnit(id));
    setDetail(data);
    const allowed: string[] = data?.nextStatuses || [];
    setStatusForm({ status: allowed[0] || '', note: '' });
    setPatchForm({
      assetTag: data?.assetTag || '',
      locationId: data?.locationId || '',
      registerId: data?.registerId || '',
      publicKeyRef: data?.publicKeyRef || '',
      firmware: data?.firmware || '',
    });
    setRmaForm({ reason: 'READER_FAULT', symptom: '', covered: '', advanceExchange: '' });
    if (data) {
      note(`${data.serial}: ${data.health?.health} (${mins(data.health?.minutesSinceSeen)}), keys ${data.keys?.ready ? 'injected' : 'missing'}, warranty ${data.warranty?.covered ? 'covered' : 'not covered'} — ${data.warranty?.basis}.`);
    }
  };

  const runIntake = async () => {
    const serials = intakeForm.serials.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!serials.length) { setError('Paste at least one serial from the packing list.'); return; }
    const data = await run('intake', () => api.intakeTerminalUnits({ modelCode: intakeForm.modelCode, serials }));
    if (data) {
      setIntake(data);
      note(`Intake checked ${serials.length} serial(s): ${data.registerable} registerable, ${data.invalid?.length ?? 0} malformed, ${data.duplicates?.length ?? 0} duplicate, ${data.foreignSerials?.length ?? 0} owned by another business.`);
    }
  };

  const sendHeartbeat = async () => {
    const payload: Record<string, unknown> = { network: beat.network };
    if (beat.serial.trim()) payload.serial = beat.serial.trim();
    if (beat.batteryPercent !== '') payload.batteryPercent = Number(beat.batteryPercent);
    if (beat.firmware.trim()) payload.firmware = beat.firmware.trim();
    const data = await run('heartbeat', () => api.recordTerminalHeartbeat(payload));
    if (data) {
      note(`Heartbeat from ${data.serial}: now ${data.health?.health}${data.health?.actionable ? ` — ${data.health.actionable}` : '.'}`);
      load();
    }
  };

  const applyStatus = async () => {
    if (!detail?.id || !statusForm.status) return;
    const payload: Record<string, unknown> = { status: statusForm.status };
    if (statusForm.note.trim()) payload.note = statusForm.note.trim();
    const data = await run(`status:${detail.id}`, () => api.setTerminalUnitStatus(detail.id, payload));
    if (data) {
      note(`${detail.serial} moved ${detail.status} → ${data.status}.`);
      openUnit(detail.id);
      load();
    }
  };

  const openRma = async () => {
    if (!detail?.id) return;
    const payload: Record<string, unknown> = { reason: rmaForm.reason };
    if (rmaForm.symptom.trim()) payload.symptom = rmaForm.symptom.trim();
    if (rmaForm.covered) payload.covered = rmaForm.covered === 'true';
    if (rmaForm.advanceExchange) payload.advanceExchange = rmaForm.advanceExchange === 'true';
    const data = await run(`rma:${detail.id}`, () => api.openTerminalRma(detail.id, payload));
    if (data) {
      note(
        data.escalation
          ? `${data.caseNumber} opened as ${data.reason}: QUARANTINE REQUIRED — ${data.policy?.note}`
          : `${data.caseNumber} opened: ${data.chargeable ? `chargeable, ${money(data.fee)}` : 'no charge'}, ${data.advanceExchange ? 'advance exchange' : 'return to base'}. ${data.policy?.note}`,
      );
      openUnit(detail.id);
      await loadRma();
    }
  };

  const advanceCase = async (caseId: string) => {
    const payload: Record<string, unknown> = { status: caseForm.status };
    if (caseForm.replacementSerial.trim()) payload.replacementSerial = caseForm.replacementSerial.trim();
    if (caseForm.disposition) payload.disposition = caseForm.disposition;
    if (caseForm.note.trim()) payload.note = caseForm.note.trim();
    const data = await run(`case:${caseId}`, () => api.setFleetRmaStatus(caseId, payload));
    if (data) {
      const spare = data.suggestedReplacement;
      note(
        `${data.caseNumber} → ${data.status}. `
        + (spare ? `Replacement ${spare.unitId} assigned (${spare.basis})` : data.status === 'REPLACED' ? 'No spare in stock — order a unit and keep the lane on a reader that exists.' : '')
        + (data.timeline ? ` SLA ${data.timeline.slaLabel}, ship by ${stamp(data.timeline.shipBy)}.` : ''),
      );
      await loadRma();
      if (detail?.id === data.unitId) openUnit(detail.id);
    }
  };

  return (
    <div className="p-6 space-y-6">
      <PageHeader
        title="Terminal fleet"
        subtitle="The asset register for card readers: which device is at which lane, whether it is alive, whose keys are in it, and what the vendor will do when it fails."
        actions={
          <>
            <button className={ghostButton} onClick={syncCatalogue} disabled={busy === 'sync'}>
              <RefreshCw size={14} className="inline -mt-0.5 mr-1" />{busy === 'sync' ? 'Syncing…' : 'Sync SKUs'}
            </button>
            <button className={primaryButton} onClick={() => setShowForm((v) => !v)}>
              <Plus size={14} className="inline -mt-0.5 mr-1" />Register a device
            </button>
          </>
        }
      />
      <ErrorNote message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Stat label="Devices" value={summary?.total ?? 0} hint={`${units.length} listed after filters`} />
        <Stat label="Online" value={summary?.online ?? 0} tone={summary?.online ? 'good' : 'warn'} hint={`silent over ${policy?.staleMinutes ?? 30} min`} />
        <Stat label="Stale" value={summary?.stale ?? 0} tone={summary?.stale ? 'warn' : 'good'} hint={`${summary?.neverSeen ?? 0} never checked in`} />
        <Stat label="Offline / lost" value={(summary?.offline ?? 0) + (summary?.dead ?? 0)} tone={(summary?.offline ?? 0) + (summary?.dead ?? 0) ? 'bad' : 'good'} hint={`dead after ${policy?.deadMinutes ?? 10080} min`} />
        <Stat label="Utilization" value={`${summary?.utilization ?? 0}%`} hint="active share of deployed units" />
        <Stat label="Open RMAs" value={openCases.length} tone={openCases.length ? 'warn' : 'good'} hint={`${money(summary?.leaseMonthlyCost ?? 0)}/mo in leases`} />
      </div>

      <div ref={logRef} className="space-y-1">
        {log.map((line, i) => (
          <div key={`${i}-${line.slice(0, 12)}`} className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600'}`}>
            {line}
          </div>
        ))}
      </div>

      {(summary?.needsAttention || []).length > 0 && (
        <Card title={`Needs attention (${summary.needsAttention.length})`} icon={<HeartPulse size={18} />}>
          <ul className="space-y-1 text-sm">
            {summary.needsAttention.slice(0, 12).map((item: any) => (
              <li key={item.id} className="flex gap-2">
                <span className="font-mono text-xs text-gray-500">{item.serial}</span>
                <span>{item.issue}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid gap-3 md:grid-cols-4">
        <Stat label="Out of warranty" value={summary?.outOfWarranty ?? 0} tone={summary?.outOfWarranty ? 'warn' : 'good'} hint="live devices, no coverage" />
        <Stat label={`Expiring ≤${60}d`} value={summary?.warrantyExpiring ?? 0} hint="plan the replacement now" />
        <Stat label="12-month lease" value={money(cost?.lease ?? 0)} hint={cost?.breakEvenMonths ? `breakeven ${cost.breakEvenMonths} months vs buying these units` : `${cost?.rented ?? 0} leased of ${cost?.units ?? 0} units`} />
        <Stat label="Buy outright" value={money(cost?.purchased ?? 0)} hint={cost?.rentedPurchase ? `${money(cost.rentedPurchase)} to replace the leased units` : 'no lease baseline'} />
      </div>

      {(report?.unregisteredModels || []).length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Units reference models that are not in the catalogue: {report.unregisteredModels.join(', ')}. Sync the SKUs so warranty, serial format and P2PE status can be resolved.
        </div>
      )}

      {(summary?.ptsExpiring || []).length > 0 && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          PTS approval lapses within a year: {summary.ptsExpiring.map((p: any) => `${p.name} (${p.expiresAt ? dayOnly(p.expiresAt) : 'undated'})`).join(', ')}. After expiry the device cannot carry a new attestation.
        </div>
      )}

      {showForm && (
        <Card title="Register a device" icon={<Plus size={18} />}>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Model" hint="serial pattern comes from the SKU">
              <select className={inputClass} value={form.modelCode} onChange={(e) => setForm({ ...form, modelCode: e.target.value })}>
                {models.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Serial" hint={models.find((m) => m.code === form.modelCode)?.serialFormat || 'vendor format'}>
              <input className={inputClass + ' font-mono text-xs'} value={form.serial} onChange={(e) => setForm({ ...form, serial: e.target.value })} placeholder="1A2B3C4D5E6F7A8B" />
            </Field>
            <Field label="Asset tag"><input className={inputClass} value={form.assetTag} onChange={(e) => setForm({ ...form, assetTag: e.target.value })} placeholder="LANE-04" /></Field>
            <Field label="Location">
              <select className={inputClass} value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value, registerId: '' })}>
                <option value="">Unassigned</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </Field>
            <Field label="Register">
              <select className={inputClass} value={form.registerId} onChange={(e) => setForm({ ...form, registerId: e.target.value })}>
                <option value="">None</option>
                {registers
                  .filter((r) => !form.locationId || r.locationId === form.locationId)
                  .map((r) => <option key={r.id} value={r.id}>{r.name || r.code || r.id}</option>)}
              </select>
            </Field>
            <Field label="Key ceremony ref" hint="DUKPT/PGP injection record"><input className={inputClass + ' font-mono text-xs'} value={form.publicKeyRef} onChange={(e) => setForm({ ...form, publicKeyRef: e.target.value })} placeholder="KIF-2026-0417" /></Field>
            <Field label="Firmware"><input className={inputClass} value={form.firmware} onChange={(e) => setForm({ ...form, firmware: e.target.value })} placeholder="5.2.11" /></Field>
            <Field label="Leased">
              <select className={inputClass} value={form.leased} onChange={(e) => setForm({ ...form, leased: e.target.value })}>
                <option value="false">Purchased</option><option value="true">Leased</option>
              </select>
            </Field>
            <Field label="Monthly fee" hint="blank = SKU lease rate"><input className={inputClass} inputMode="decimal" value={form.monthlyFee} onChange={(e) => setForm({ ...form, monthlyFee: e.target.value })} /></Field>
            <Field label="Warranty ends" hint="blank = derived from activation"><input className={inputClass} type="date" value={form.warrantyEndsAt} onChange={(e) => setForm({ ...form, warrantyEndsAt: e.target.value })} /></Field>
            <Field label="Notes"><input className={inputClass} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
          </div>
          <p className="mt-3 text-xs text-gray-500">
            A new unit starts IN_STOCK. It cannot be activated until a key-injection ceremony reference exists, and an activated device can never be deleted — only retired, so the asset trail survives.
          </p>
          <button className={primaryButton + ' mt-3'} onClick={createUnit} disabled={busy === 'create' || form.serial.trim().length < 4}>
            {busy === 'create' ? 'Registering…' : 'Register device'}
          </button>
        </Card>
      )}

      <Card title="Devices" icon={<Boxes size={18} />} actions={
        <div className="flex gap-2">
          <select className={inputClass + ' w-auto text-xs'} value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">Any status</option>
            {(statuses.length ? statuses : Object.keys(STATUS_TONES)).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <select className={inputClass + ' w-auto text-xs'} value={filters.modelCode} onChange={(e) => setFilters({ ...filters, modelCode: e.target.value })}>
            <option value="">Any model</option>
            {models.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
          </select>
        </div>
      }>
        {units.length === 0 ? (
          <Empty>No terminals match. Register the hardware you actually own, or clear the filters — nothing here is invented.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Serial</Th><Th>Model</Th><Th>Status</Th><Th>Placement</Th><Th>Heartbeat</Th><Th>Keys</Th><Th>Firmware</Th><Th>Battery</Th></tr>}>
              {units.map((u) => (
                <tr key={u.id} className={`cursor-pointer ${detail?.id === u.id ? 'bg-amber-50' : ''}`} onClick={() => openUnit(u.id)}>
                  <Td className="font-mono text-xs">{u.serial}{u.assetTag ? <span className="text-gray-400"> · {u.assetTag}</span> : null}</Td>
                  <Td>{u.modelName}<br /><span className="text-xs text-gray-500">{u.modelCode}</span></Td>
                  <Td><Badge tone={STATUS_TONES[String(u.status).toUpperCase()] || 'neutral'}>{u.status}</Badge></Td>
                  <Td className="text-xs text-gray-500">
                    {locations.find((l) => l.id === u.locationId)?.name || (u.locationId ? u.locationId.slice(0, 8) : 'unassigned')}
                    {u.registerId ? ` / ${(registers.find((r) => r.id === u.registerId)?.name || u.registerId.slice(0, 8))}` : ''}
                    {u.leased ? ' · leased' : ''}
                  </Td>
                  <Td>
                    <Badge tone={HEALTH_TONES[String(u.health?.health).toUpperCase()] || 'neutral'}>{u.health?.health}</Badge>
                    <span className="block text-xs text-gray-500">{mins(u.health?.minutesSinceSeen)}</span>
                  </Td>
                  <Td>
                    <Badge tone={u.keys?.ready ? 'good' : 'bad'}>{u.keys?.ready ? 'injected' : 'no keys'}</Badge>
                  </Td>
                  <Td className="text-xs">{u.firmware?.current || '—'}{u.firmware?.behind ? <Badge tone="warn">upgrade</Badge> : null}</Td>
                  <Td className={u.health?.lowBattery ? 'text-red-600 font-semibold' : ''}>{u.batteryPercent == null ? '—' : `${u.batteryPercent}%`}</Td>
                </tr>
              ))}
            </Table>
          </div>
        )}

        {detail && (
          <div className="mt-4 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{detail.serial} · {detail.sku?.name || detail.modelCode}</span>
              <div className="flex items-center gap-2">
                <Badge tone={STATUS_TONES[String(detail.status).toUpperCase()] || 'neutral'}>{detail.status}</Badge>
                <Badge tone={HEALTH_TONES[String(detail.health?.health).toUpperCase()] || 'neutral'}>{detail.health?.health}</Badge>
                <Badge tone={detail.keys?.ready ? 'good' : 'bad'}>{detail.keys?.ready ? 'keys injected' : 'keys missing'}</Badge>
                <Badge tone={detail.warranty?.covered ? 'good' : 'warn'}>{detail.warranty?.covered ? 'covered' : 'not covered'}</Badge>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 text-sm">
              <div><div className="text-xs text-gray-500">Warranty basis</div><div className="font-semibold">{detail.warranty?.basis}</div></div>
              <div><div className="text-xs text-gray-500">Expires</div><div className="font-semibold">{detail.warranty?.expiresAt ? dayOnly(detail.warranty.expiresAt) : 'unknown'} ({detail.warranty?.daysRemaining ?? 0}d)</div></div>
              <div><div className="text-xs text-gray-500">Monthly cost</div><div className="font-semibold">{money(detail.warranty?.monthlyCost)}{detail.leased ? ' lease' : ' owned'}</div></div>
              <div><div className="text-xs text-gray-500">Activated</div><div className="font-semibold">{detail.activatedAt ? dayOnly(detail.activatedAt) : 'never'}</div></div>
              <div><div className="text-xs text-gray-500">Connectivity</div><div className="font-semibold">{(detail.sku?.connectivity || []).join('/') || '—'}</div></div>
              <div><div className="text-xs text-gray-500">P2PE / PTS</div><div className="font-semibold">{detail.sku?.p2pe ? 'P2PE' : 'not P2PE'} · {detail.sku?.ptsVersion || 'no PTS'}</div></div>
              <div><div className="text-xs text-gray-500">Supported acquirers</div><div className="font-semibold">{(detail.sku?.supportedAcquirers || []).join(', ') || '—'}</div></div>
              <div><div className="text-xs text-gray-500">Linked reader</div><div className="font-semibold">{detail.readerId ? 'paired' : 'not paired'}</div></div>
            </div>

            <div className="rounded-md bg-white p-2 text-xs text-gray-600">
              <KeyRound size={12} className="mr-1 inline -mt-0.5" />
              {detail.keys?.message} {detail.keys?.nextAction ? <span className="font-medium">Next: {detail.keys.nextAction}</span> : null}
              {' · '}Firmware: {detail.firmware?.note}
              {detail.health?.actionable ? <div className="mt-1 font-medium text-amber-700">{detail.health.actionable}</div> : null}
            </div>

            {/* Placement & key ceremony — recording the injection reference is the
                documented precondition for moving a device to ACTIVE. */}
            <div className="grid gap-3 border-t border-gray-200 pt-3 md:grid-cols-5">
              <Field label="Asset tag"><input className={inputClass} value={patchForm.assetTag} onChange={(e) => setPatchForm({ ...patchForm, assetTag: e.target.value })} placeholder="SHOP-FRONT-01" /></Field>
              <Field label="Location">
                <select className={inputClass} value={patchForm.locationId} onChange={(e) => setPatchForm({ ...patchForm, locationId: e.target.value, registerId: '' })}>
                  <option value="">Unassigned</option>
                  {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </Field>
              <Field label="Register">
                <select className={inputClass} value={patchForm.registerId} onChange={(e) => setPatchForm({ ...patchForm, registerId: e.target.value })}>
                  <option value="">None</option>
                  {registers
                    .filter((r) => !patchForm.locationId || r.locationId === patchForm.locationId)
                    .map((r) => <option key={r.id} value={r.id}>{r.name || r.code || r.id}</option>)}
                </select>
              </Field>
              <Field label="Key ceremony ref" hint="clearing it revokes the injected state"><input className={inputClass + ' font-mono text-xs'} value={patchForm.publicKeyRef} onChange={(e) => setPatchForm({ ...patchForm, publicKeyRef: e.target.value })} placeholder="KIF-2026-0417" /></Field>
              <Field label="Firmware"><input className={inputClass} value={patchForm.firmware} onChange={(e) => setPatchForm({ ...patchForm, firmware: e.target.value })} placeholder="5.2.11" /></Field>
              <div className="flex items-end md:col-span-5">
                <button className={ghostButton} onClick={savePlacement} disabled={busy === `patch:${detail.id}`}>
                  <KeyRound size={14} className="inline -mt-0.5 mr-1" />{busy === `patch:${detail.id}` ? 'Saving…' : 'Save placement & keys'}
                </button>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-4">
              <Field label="New status" hint={`from ${detail.status}`}>
                <select className={inputClass} value={statusForm.status} onChange={(e) => setStatusForm({ ...statusForm, status: e.target.value })}>
                  {(detail.nextStatuses || []).length === 0 ? <option value="">Terminal — no further moves</option> : null}
                  {(detail.nextStatuses || []).map((s: string) => <option key={s} value={s}>{s}</option>)}
                </select>
              </Field>
              <Field label="Reason / note"><input className={inputClass} value={statusForm.note} onChange={(e) => setStatusForm({ ...statusForm, note: e.target.value })} placeholder="lane closed for refurb" /></Field>
              <div className="flex items-end">
                <button className={primaryButton} onClick={applyStatus} disabled={!statusForm.status || busy === `status:${detail.id}`} title={detail.nextStatuses?.length ? 'Only the legal moves are offered.' : 'A retired device has no further states.'}>
                  {busy === `status:${detail.id}` ? 'Saving…' : 'Apply status'}
                </button>
              </div>
              <div className="flex items-end gap-2">
                {!detail.activatedAt && detail.status !== 'ACTIVE' ? (
                  <button className={dangerButton} onClick={() => removeUnit(detail.id)} disabled={busy === `delete:${detail.id}`} title="A device that never transacted can be removed from the register.">
                    <Trash2 size={14} className="inline -mt-0.5" />
                  </button>
                ) : null}
              </div>
            </div>

            {detail.replacement ? (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                Spare on hand: {detail.replacement.unitId} — {detail.replacement.basis}
              </div>
            ) : (
              <div className="rounded-md border border-gray-200 bg-white px-3 py-2 text-xs text-gray-500">
                No spare is available to swap in, so an outage on this device takes the lane down with it.
              </div>
            )}

            <div className="grid gap-3 border-t border-gray-200 pt-3 md:grid-cols-4">
              <Field label="RMA reason" hint={rmaReasons.length ? rmaReasons.join(' · ') : 'vendor policy decides cost'}>
                <select className={inputClass} value={rmaForm.reason} onChange={(e) => setRmaForm({ ...rmaForm, reason: e.target.value })}>
                  {(rmaReasons.length ? rmaReasons : ['READER_FAULT']).map((r: string) => <option key={r} value={r}>{r}</option>)}
                </select>
              </Field>
              <Field label="Symptom"><input className={inputClass} value={rmaForm.symptom} onChange={(e) => setRmaForm({ ...rmaForm, symptom: e.target.value })} placeholder="rejects contactless above 3cm" /></Field>
              <Field label="Warranty override" hint="blank = use warranty">
                <select className={inputClass} value={rmaForm.covered} onChange={(e) => setRmaForm({ ...rmaForm, covered: e.target.value })}>
                  {YES_NO.map((v) => <option key={v || 'auto'} value={v}>{v === 'true' ? 'covered' : v === 'false' ? 'not covered' : 'auto'}</option>)}
                </select>
              </Field>
              <Field label="Advance exchange" hint="blank = use policy">
                <select className={inputClass} value={rmaForm.advanceExchange} onChange={(e) => setRmaForm({ ...rmaForm, advanceExchange: e.target.value })}>
                  {YES_NO.map((v) => <option key={v || 'auto'} value={v}>{v === 'true' ? 'yes' : v === 'false' ? 'no' : 'auto'}</option>)}
                </select>
              </Field>
            </div>
            <button className={ghostButton} onClick={openRma} disabled={busy === `rma:${detail.id}`}>
              <Truck size={14} className="inline -mt-0.5 mr-1" />{busy === `rma:${detail.id}` ? 'Opening…' : 'Open exchange case'}
            </button>
            {rmaForm.reason === 'SUSPECTED_TAMPER' && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                Suspected tamper is not a repair ticket: the case opens with no advance ship, a quarantine note, an evidence list and an organization-wide PCI incident event. Do not send the device back through normal channels.
              </div>
            )}

            {(detail.rmaHistory || []).length > 0 && (
              <div className="border-t border-gray-200 pt-3">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Exchange history</div>
                <Table head={<tr><Th>Case</Th><Th>Reason</Th><Th>Status</Th><Th>Fee</Th><Th>Opened</Th><Th>SLA</Th></tr>}>
                  {detail.rmaHistory.map((c: any) => (
                    <tr key={c.id}>
                      <Td className="font-mono text-xs">{c.caseNumber}</Td>
                      <Td className="text-xs">{c.reason}</Td>
                      <Td><Badge tone={CASE_TONES[String(c.status).toUpperCase()] || 'neutral'}>{c.status}</Badge></Td>
                      <Td>{c.chargeable ? money(c.fee) : 'no charge'}</Td>
                      <Td className="text-xs">{stamp(c.openedAt)}</Td>
                      <Td className={`text-xs ${c.timeline?.overdue ? 'text-red-600' : ''}`}>{c.timeline?.slaLabel}{c.timeline?.dueBackBy ? ` · due back ${dayOnly(c.timeline.dueBackBy)}` : ''}</Td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Shipment intake" icon={<Boxes size={18} />}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Model">
              <select className={inputClass} value={intakeForm.modelCode} onChange={(e) => setIntakeForm({ ...intakeForm, modelCode: e.target.value })}>
                {models.map((m) => <option key={m.code} value={m.code}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Serials" hint="paste the packing list, up to 500">
              <textarea
                className={inputClass + ' h-24 font-mono text-xs'}
                value={intakeForm.serials}
                onChange={(e) => setIntakeForm({ ...intakeForm, serials: e.target.value })}
                placeholder={'1A2B3C4D5E6F7A8B\n1A2B3C4D5E6F7A8C\nT6ABCDEFGH123456'}
              />
            </Field>
          </div>
          <button className={primaryButton + ' mt-3'} onClick={runIntake} disabled={busy === 'intake'}>
            {busy === 'intake' ? 'Checking…' : 'Check the pallet'}
          </button>
          {intake && (
            <div className="mt-3 space-y-2 text-sm">
              <p className="text-xs text-gray-600">{intake.note}</p>
              <p><Badge tone="good">{intake.valid.length} valid</Badge> {intake.duplicates.length > 0 ? <Badge tone="warn">{intake.duplicates.length} duplicate</Badge> : null} {intake.invalid.length > 0 ? <Badge tone="bad">{intake.invalid.length} malformed</Badge> : null} {intake.foreignSerials.length > 0 ? <Badge tone="bad">{intake.foreignSerials.length} other owner</Badge> : null}</p>
              {intake.invalid.length > 0 && (
                <ul className="space-y-1 text-xs text-red-700">
                  {intake.invalid.slice(0, 10).map((b: any) => <li key={b.serial}><span className="font-mono">{b.serial || '(blank)'}</span> — {b.message}</li>)}
                </ul>
              )}
              {intake.duplicates.length > 0 && (
                <p className="text-xs text-amber-700">Already on the register: {intake.duplicates.slice(0, 10).join(', ')}</p>
              )}
              {intake.valid.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {intake.valid.slice(0, 12).map((s: string) => (
                    <button key={s} className="rounded border border-gray-300 px-2 py-1 font-mono text-xs hover:bg-gray-100" onClick={() => setForm({ ...EMPTY_UNIT, modelCode: intakeForm.modelCode, serial: s })} title="Load this serial into the registration form">
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </Card>

        <Card title="Heartbeat" icon={<HeartPulse size={18} />}>
          <p className="text-xs text-gray-500">
            A real terminal posts this itself. Use it to replay a device that is stuck OFFLINE after a power cycle, or to record a battery level a technician read by hand. Anything counted silent for more than {policy?.offlineMinutes ?? 120} minutes is OFFLINE, and past {policy?.deadMinutes ?? 10080} it is treated as lost.
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Field label="Serial" hint="or pick a device above"><input className={inputClass + ' font-mono text-xs'} value={beat.serial} onChange={(e) => setBeat({ ...beat, serial: e.target.value })} placeholder={detail?.serial || 'F1A2B3C4D5E6F7'} /></Field>
            <Field label="Battery %" hint="blank = unchanged"><input className={inputClass} inputMode="numeric" value={beat.batteryPercent} onChange={(e) => setBeat({ ...beat, batteryPercent: e.target.value })} /></Field>
            <Field label="Firmware"><input className={inputClass} value={beat.firmware} onChange={(e) => setBeat({ ...beat, firmware: e.target.value })} placeholder="5.2.11" /></Field>
            <Field label="Network">
              <select className={inputClass} value={beat.network} onChange={(e) => setBeat({ ...beat, network: e.target.value })}>
                {NETWORKS.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </Field>
          </div>
          <button className={ghostButton + ' mt-3'} onClick={sendHeartbeat} disabled={busy === 'heartbeat' || (!beat.serial.trim() && !detail)}>
            {busy === 'heartbeat' ? 'Sending…' : 'Send heartbeat'}
          </button>
          {!beat.serial.trim() && !detail ? <p className="mt-2 text-xs text-gray-500">Select a device first, or type its serial: the route resolves a unit by serial, then by the ?unitId= you opened.</p> : null}
        </Card>
      </div>

      <Card
        title="Exchange cases"
        icon={<Truck size={18} />}
        actions={openCases.length ? <Badge tone="warn">{openCases.length} open</Badge> : <Badge tone="good">none open</Badge>}
      >
        {cases.length === 0 ? (
          <Empty>No RMA cases yet. Open one from a device above — the vendor policy decides whether it is chargeable, ships in advance and needs evidence.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table head={<tr><Th>Case</Th><Th>Device</Th><Th>Reason</Th><Th>Status</Th><Th>Cost</Th><Th>SLA clock</Th><Th>Advance</Th><Th>Move</Th></tr>}>
              {cases.map((c) => (
                <tr key={c.id} className={c.timeline?.overdue ? 'bg-red-50' : ''}>
                  <Td className="font-mono text-xs">{c.caseNumber}<br /><span className="text-gray-500">{stamp(c.openedAt)}</span></Td>
                  <Td className="font-mono text-xs">{c.serial}<br /><span className="text-gray-500">{c.modelCode}</span></Td>
                  <Td className="text-xs">{c.reason}{c.symptom ? <span className="block text-gray-500">{c.symptom}</span> : null}</Td>
                  <Td><Badge tone={CASE_TONES[String(c.status).toUpperCase()] || 'neutral'}>{c.status}</Badge></Td>
                  <Td className="text-xs">{c.chargeable ? `${money(c.fee)} chargeable` : 'no charge'}<br /><span className="text-gray-500">{c.disposition || 'undecided'}</span></Td>
                  <Td className="text-xs">
                    {c.timeline?.hoursOpen ?? 0}h open · {c.timeline?.slaLabel}
                    <span className="block text-gray-500">ship by {stamp(c.timeline?.shipBy)}</span>
                    {c.timeline?.dueBackBy ? <span className="block text-gray-500">fault unit due back {dayOnly(c.timeline.dueBackBy)}</span> : null}
                    {c.timeline?.breachedReturn ? <span className="block font-semibold text-red-600">return window breached</span> : null}
                  </Td>
                  <Td>{c.advanceExchange ? <Badge tone="violet">advance</Badge> : <Badge tone="neutral">return to base</Badge>}</Td>
                  <Td>
                    <div className="flex flex-wrap gap-1" onClick={(e) => e.stopPropagation()}>
                      <select className={inputClass + ' w-auto text-xs'} value={caseForm.status} onChange={(e) => setCaseForm({ ...caseForm, status: e.target.value })}>
                        {RMA_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <button className={ghostButton} onClick={() => advanceCase(c.id)} disabled={busy === `case:${c.id}`}>
                        {busy === `case:${c.id}` ? 'Saving…' : 'Move'}
                      </button>
                    </div>
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
        )}
        <div className="mt-3 grid gap-3 md:grid-cols-4">
          <Field label="Replacement serial"><input className={inputClass + ' font-mono text-xs'} value={caseForm.replacementSerial} onChange={(e) => setCaseForm({ ...caseForm, replacementSerial: e.target.value })} placeholder="WB1234567890" /></Field>
          <Field label="Disposition">
            <select className={inputClass} value={caseForm.disposition} onChange={(e) => setCaseForm({ ...caseForm, disposition: e.target.value })}>
              <option value="">keep as opened</option>
              {RMA_DISPOSITIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </Field>
          <Field label="Vendor note"><input className={inputClass} value={caseForm.note} onChange={(e) => setCaseForm({ ...caseForm, note: e.target.value })} placeholder="RMA ref from the vendor portal" /></Field>
          <div className="flex items-end text-xs text-gray-500">
            Fault unit must be back within {policy?.returnDays ?? 14} days of shipping; a REPLACED case auto-assigns a same-model spare when one is in stock.
          </div>
        </div>
      </Card>

      <Card title="Supported SKUs" icon={<Boxes size={18} />} actions={catalogue ? <Badge tone="info">{models.length} models</Badge> : null}>
        <p className="mb-3 text-xs text-gray-500">{catalogue?.note}</p>
        <div className="overflow-x-auto">
          <Table head={<tr><Th>Code</Th><Th>Device</Th><Th>Form factor</Th><Th>Connectivity</Th><Th>Capabilities</Th><Th>Serial pattern</Th><Th>MSRP</Th><Th>Lease/mo</Th><Th>Owned</Th></tr>}>
            {models.map((m) => (
              <tr key={m.code}>
                <Td className="font-mono text-xs">{m.code}</Td>
                <Td className="font-medium">{m.name}<br /><span className="text-xs text-gray-500">{m.vendor}{m.os ? ` · ${m.os}` : ''}</span></Td>
                <Td className="text-xs">{m.formFactor}</Td>
                <Td className="text-xs">{(m.connectivity || []).join('/')}</Td>
                <Td className="text-xs">
                  {[m.contactless && 'contactless', m.pinPad && 'PIN', m.checkedBalance && 'balance', m.p2pe && 'P2PE', m.ptsVersion && `${m.ptsVersion}${m.ptsExpiresAt ? `→${dayOnly(m.ptsExpiresAt)}` : ''}`].filter(Boolean).join(' · ') || '—'}
                  {(m.supportedAcquirers || []).length ? <span className="block text-gray-500">acquirers: {m.supportedAcquirers.join(', ')}</span> : null}
                </Td>
                <Td className="font-mono text-xs text-gray-500">{m.serialFormat}</Td>
                <Td>{m.msrp == null ? '—' : money(m.msrp)}</Td>
                <Td>{m.monthlyLease == null ? '—' : money(m.monthlyLease)}</Td>
                <Td>{m.owned}</Td>
              </tr>
            ))}
          </Table>
        </div>
      </Card>
    </div>
  );
}
