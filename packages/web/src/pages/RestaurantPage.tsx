import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Armchair, Plus, X, Calendar, Clock, Users } from 'lucide-react';

// Every table gets a full-colour identity on the floor plan: a saturated
// diagonal gradient when idle that deepens a notch while the table is busy, so
// hue always reads as the table itself while intensity carries the live load.
// The colour is an explicit pick when the venue has one, otherwise a
// deterministic palette slot derived from the table number (7 and 12 are
// coprime, so consecutive tables never clash). `dot` is a light tint kept
// legible against the rich face. Class strings are written out in full so
// Tailwind's scanner keeps them; the *-700/*-800 stops on the lightest hues
// (lime) hold white label text at AA contrast.
const TABLE_PALETTE = [
  { name: 'Rose', face: 'bg-gradient-to-br from-rose-400 to-rose-600', deep: 'bg-gradient-to-br from-rose-500 to-rose-700', dot: 'bg-rose-100' },
  { name: 'Amber', face: 'bg-gradient-to-br from-amber-400 to-amber-600', deep: 'bg-gradient-to-br from-amber-500 to-amber-700', dot: 'bg-amber-100' },
  { name: 'Emerald', face: 'bg-gradient-to-br from-emerald-400 to-emerald-600', deep: 'bg-gradient-to-br from-emerald-500 to-emerald-700', dot: 'bg-emerald-100' },
  { name: 'Sky', face: 'bg-gradient-to-br from-sky-400 to-sky-600', deep: 'bg-gradient-to-br from-sky-500 to-sky-700', dot: 'bg-sky-100' },
  { name: 'Violet', face: 'bg-gradient-to-br from-violet-400 to-violet-600', deep: 'bg-gradient-to-br from-violet-500 to-violet-700', dot: 'bg-violet-100' },
  { name: 'Fuchsia', face: 'bg-gradient-to-br from-fuchsia-400 to-fuchsia-600', deep: 'bg-gradient-to-br from-fuchsia-500 to-fuchsia-700', dot: 'bg-fuchsia-100' },
  { name: 'Lime', face: 'bg-gradient-to-br from-lime-500 to-lime-700', deep: 'bg-gradient-to-br from-lime-600 to-lime-800', dot: 'bg-lime-100' },
  { name: 'Cyan', face: 'bg-gradient-to-br from-cyan-400 to-cyan-600', deep: 'bg-gradient-to-br from-cyan-500 to-cyan-700', dot: 'bg-cyan-100' },
  { name: 'Teal', face: 'bg-gradient-to-br from-teal-400 to-teal-600', deep: 'bg-gradient-to-br from-teal-500 to-teal-700', dot: 'bg-teal-100' },
  { name: 'Indigo', face: 'bg-gradient-to-br from-indigo-400 to-indigo-600', deep: 'bg-gradient-to-br from-indigo-500 to-indigo-700', dot: 'bg-indigo-100' },
  { name: 'Orange', face: 'bg-gradient-to-br from-orange-400 to-orange-600', deep: 'bg-gradient-to-br from-orange-500 to-orange-700', dot: 'bg-orange-100' },
  { name: 'Pink', face: 'bg-gradient-to-br from-pink-400 to-pink-600', deep: 'bg-gradient-to-br from-pink-500 to-pink-700', dot: 'bg-pink-100' },
];

const autoPaletteFor = (number: number) => TABLE_PALETTE[(Number(number) * 7 + 3) % TABLE_PALETTE.length];
const paletteFor = (table: any) => TABLE_PALETTE.find(p => p.name === table.color) || autoPaletteFor(table.number);

// Live status rides on a badge chip so the card colour stays pure table identity.
const STATUS_CHIP: Record<string, string> = {
  AVAILABLE: 'bg-green-600 text-white ring-1 ring-green-700/40',
  OCCUPIED: 'bg-red-600 text-white ring-1 ring-red-700/40',
  RESERVED: 'bg-blue-600 text-white ring-1 ring-blue-700/40',
  DIRTY: 'bg-yellow-500 text-yellow-950 ring-1 ring-yellow-600/40',
};

const RES_STATUS_COLORS: Record<string, string> = {
  PENDING: 'bg-yellow-100 text-yellow-700',
  CONFIRMED: 'bg-blue-100 text-blue-700',
  SEATED: 'bg-green-100 text-green-700',
  COMPLETED: 'bg-gray-100 text-gray-700',
  CANCELLED: 'bg-red-100 text-red-700',
  NO_SHOW: 'bg-red-100 text-red-700',
};

const WAIT_STATUS_COLORS: Record<string, string> = {
  WAITING: 'bg-yellow-100 text-yellow-700',
  NOTIFIED: 'bg-blue-100 text-blue-700',
  SEATED: 'bg-green-100 text-green-700',
  LEFT: 'bg-gray-100 text-gray-700',
};

export default function RestaurantPage() {
  const [tab, setTab] = useState<'tables' | 'reservations' | 'waitlist'>('tables');
  const [tables, setTables] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [reservations, setReservations] = useState<any[]>([]);
  const [waitlist, setWaitlist] = useState<any[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ number: '', name: '', capacity: '4', section: '', notes: '', color: '' });
  const [resForm, setResForm] = useState({ customerName: '', partySize: '2', date: '', time: '', notes: '' });
  const [waitForm, setWaitForm] = useState({ name: '', partySize: '2', phone: '', notes: '' });

  const load = async () => {
    const res = await api.getRestaurantOverview();
    setTables(res.data.tables);
    setSummary(res.data.summary);
  };

  const loadReservations = async () => {
    const res = await api.getReservations();
    setReservations(res.data || []);
  };

  const loadWaitlist = async () => {
    const res = await api.getWaitlist();
    setWaitlist(res.data || []);
  };

  useEffect(() => {
    if (tab === 'tables') load();
    else if (tab === 'reservations') loadReservations();
    else if (tab === 'waitlist') loadWaitlist();
  }, [tab]);

  const createTable = async () => {
    await api.createRestaurantTable({
      number: Number(form.number),
      name: form.name || undefined,
      capacity: Number(form.capacity),
      section: form.section || undefined,
      notes: form.notes || undefined,
      color: form.color || undefined,
    });
    setShowForm(false);
    setForm({ number: '', name: '', capacity: '4', section: '', notes: '', color: '' });
    load();
  };

  const setColor = async (id: string, color: string) => {
    await api.updateRestaurantTable(id, { color: color || null });
    load();
  };

  const changeStatus = async (id: string, status: string) => {
    await api.updateTableStatus(id, status);
    load();
  };

  const deleteTable = async (id: string) => {
    if (!confirm('Delete this table?')) return;
    await api.deleteRestaurantTable(id);
    load();
  };

  const createReservation = async () => {
    await api.createReservation({
      customerName: resForm.customerName,
      partySize: Number(resForm.partySize),
      reservationDate: `${resForm.date}T${resForm.time || '19:00'}:00.000Z`,
      notes: resForm.notes || undefined,
    });
    setResForm({ customerName: '', partySize: '2', date: '', time: '', notes: '' });
    loadReservations();
  };

  const updateResStatus = async (id: string, status: string) => {
    await api.updateReservationStatus(id, status);
    loadReservations();
  };

  const addToWaitlist = async () => {
    await api.addToWaitlist({
      name: waitForm.name,
      partySize: Number(waitForm.partySize),
      phone: waitForm.phone || undefined,
      notes: waitForm.notes || undefined,
    });
    setWaitForm({ name: '', partySize: '2', phone: '', notes: '' });
    loadWaitlist();
  };

  const updateWaitStatus = async (id: string, status: string) => {
    await api.updateWaitlistStatus(id, status);
    loadWaitlist();
  };

  const sections = summary?.sections || [];
  const grouped = sections.length > 0
    ? sections.map((s: string) => ({ section: s, tables: tables.filter(t => t.section === s) }))
    : [{ section: 'All', tables }];

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Restaurant</h1>
          <p className="text-gray-500">Tables, reservations & waitlist</p>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="flex gap-2 mb-2">
        {[
          { key: 'tables', label: 'Floor Plan', icon: Armchair },
          { key: 'reservations', label: 'Reservations', icon: Calendar },
          { key: 'waitlist', label: 'Waitlist', icon: Clock },
        ].map(t => (
          <button key={t.key} onClick={() => setTab(t.key as any)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg font-medium ${tab === t.key ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
            <t.icon size={16} /> {t.label}
          </button>
        ))}
      </div>

      {/* TABLES TAB */}
      {tab === 'tables' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex gap-4">
              {summary && (
                <div className="grid grid-cols-5 gap-3">
                  {[
                    { label: 'Total', value: summary.total, color: 'bg-gray-50' },
                    { label: 'Available', value: summary.available, color: 'bg-green-50' },
                    { label: 'Occupied', value: summary.occupied, color: 'bg-red-50' },
                    { label: 'Reserved', value: summary.reserved, color: 'bg-blue-50' },
                    { label: 'Dirty', value: summary.dirty, color: 'bg-yellow-50' },
                  ].map(s => (
                    <div key={s.label} className={`${s.color} rounded-lg p-3 text-center`}>
                      <div className="text-xl font-bold">{s.value}</div>
                      <div className="text-xs text-gray-600">{s.label}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <button onClick={() => setShowForm(!showForm)} className="flex items-center gap-2 bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700">
              <Plus size={18} /> Add Table
            </button>
          </div>

          <p className="text-xs text-gray-500">Each table keeps its own colour as identity; the badge shows its live status. Leave a table on Auto or pick a colour.</p>

          {showForm && (
            <div className="bg-white rounded-lg border p-4 space-y-3">
              <h3 className="font-semibold">New Table</h3>
              <div className="grid grid-cols-5 gap-3">
                <input placeholder="Table #" value={form.number} onChange={e => setForm({ ...form, number: e.target.value })} className="border rounded px-3 py-2" />
                <input placeholder="Name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} className="border rounded px-3 py-2" />
                <input placeholder="Capacity" type="number" value={form.capacity} onChange={e => setForm({ ...form, capacity: e.target.value })} className="border rounded px-3 py-2" />
                <input placeholder="Section" value={form.section} onChange={e => setForm({ ...form, section: e.target.value })} className="border rounded px-3 py-2" />
                <label className="flex items-center gap-2 text-sm text-gray-600">Colour
                  <select value={form.color} onChange={e => setForm({ ...form, color: e.target.value })} className="border rounded px-2 py-2 bg-white">
                    <option value="">Auto</option>
                    {TABLE_PALETTE.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                  </select>
                </label>
                <button onClick={createTable} className="bg-blue-600 text-white rounded px-4 py-2 hover:bg-blue-700">Create</button>
              </div>
            </div>
          )}

          {grouped.map((group: any) => (
            <div key={group.section}>
              <h2 className="text-lg font-semibold mb-3">{group.section}</h2>
              <div className="grid grid-cols-4 gap-4">
                {group.tables.map((table: any) => {
                  const p = paletteFor(table);
                  const busy = table.status === 'OCCUPIED' || table.status === 'RESERVED';
                  return (
                    <div key={table.id} className={`overflow-hidden rounded-xl p-4 text-white shadow-lg ring-1 ring-inset ring-white/25 transition-all duration-200 ${busy ? p.deep : p.face}`}>
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                          <span className={`h-3.5 w-3.5 shrink-0 rounded-full ring-2 ring-white/70 ${p.dot}`} />
                          <span className="font-bold text-lg drop-shadow-sm">Table {table.number}</span>
                        </div>
                        <button onClick={() => deleteTable(table.id)} aria-label={`Delete table ${table.number}`} className="text-white/70 transition-colors hover:text-white"><X size={16} /></button>
                      </div>
                      <div className="mb-1 flex items-center gap-2">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ring-1 ring-inset ring-white/40 ${STATUS_CHIP[table.status] || 'bg-gray-600 text-white'}`}>{table.status}</span>
                        <span className="text-xs font-medium text-white/80">{p.name}</span>
                      </div>
                      {table.name && <div className="mb-1 text-sm text-white/95">{table.name}</div>}
                      <div className="text-sm text-white/95">Capacity: {table.capacity}</div>
                      <div className="flex gap-1 mt-3">
                        {['AVAILABLE', 'OCCUPIED', 'RESERVED', 'DIRTY'].map(s => (
                          <button key={s} onClick={() => changeStatus(table.id, s)}
                            className={`text-xs px-2 py-1 rounded font-medium transition-colors ${table.status === s ? 'bg-white font-bold text-gray-800 shadow' : 'bg-white/15 text-white ring-1 ring-inset ring-white/30 hover:bg-white/25'}`}>
                            {s}
                          </button>
                        ))}
                      </div>
                      <label className="mt-3 flex items-center gap-2 text-xs text-white/90">
                        Colour
                        <select value={table.color || ''} onChange={e => setColor(table.id, e.target.value)}
                          className="rounded border border-white/40 bg-white/90 px-1.5 py-0.5 text-xs text-gray-800">
                          <option value="">Auto ({autoPaletteFor(table.number).name})</option>
                          {TABLE_PALETTE.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                        </select>
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* RESERVATIONS TAB */}
      {tab === 'reservations' && (
        <div className="space-y-6">
          <div className="bg-white rounded-lg border p-4 space-y-3">
            <h3 className="font-semibold flex items-center gap-2"><Calendar size={18} /> New Reservation</h3>
            <div className="grid grid-cols-5 gap-3">
              <input placeholder="Customer Name" value={resForm.customerName} onChange={e => setResForm({ ...resForm, customerName: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Party Size" type="number" value={resForm.partySize} onChange={e => setResForm({ ...resForm, partySize: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Date" type="date" value={resForm.date} onChange={e => setResForm({ ...resForm, date: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Time" type="time" value={resForm.time} onChange={e => setResForm({ ...resForm, time: e.target.value })} className="border rounded px-3 py-2" />
              <button onClick={createReservation} className="bg-blue-600 text-white rounded px-4 py-2 hover:bg-blue-700">Reserve</button>
            </div>
          </div>

          <div className="bg-white rounded-xl shadow-sm overflow-hidden">
            <table className="w-full">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Customer</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Party</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Date</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Status</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {reservations.map(r => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3 text-sm font-medium">{r.customerName}</td>
                    <td className="px-4 py-3 text-sm"><Users size={14} className="inline mr-1" />{r.partySize}</td>
                    <td className="px-4 py-3 text-sm">{new Date(r.reservationDate).toLocaleString()}</td>
                    <td className="px-4 py-3"><span className={`px-2 py-1 rounded-full text-xs font-medium ${RES_STATUS_COLORS[r.status] || 'bg-gray-100 text-gray-700'}`}>{r.status}</span></td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1">
                        {r.status === 'PENDING' && <button onClick={() => updateResStatus(r.id, 'CONFIRMED')} className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs hover:bg-blue-200">Confirm</button>}
                        {r.status === 'CONFIRMED' && <button onClick={() => updateResStatus(r.id, 'SEATED')} className="px-2 py-1 bg-green-100 text-green-700 rounded text-xs hover:bg-green-200">Seat</button>}
                        {r.status === 'SEATED' && <button onClick={() => updateResStatus(r.id, 'COMPLETED')} className="px-2 py-1 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200">Complete</button>}
                        {['PENDING', 'CONFIRMED'].includes(r.status) && <button onClick={() => updateResStatus(r.id, 'CANCELLED')} className="px-2 py-1 bg-red-100 text-red-700 rounded text-xs hover:bg-red-200">Cancel</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {reservations.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-gray-500">No reservations</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* WAITLIST TAB */}
      {tab === 'waitlist' && (
        <div className="space-y-6">
          <div className="bg-white rounded-lg border p-4 space-y-3">
            <h3 className="font-semibold flex items-center gap-2"><Clock size={18} /> Add to Waitlist</h3>
            <div className="grid grid-cols-5 gap-3">
              <input placeholder="Name" value={waitForm.name} onChange={e => setWaitForm({ ...waitForm, name: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Party Size" type="number" value={waitForm.partySize} onChange={e => setWaitForm({ ...waitForm, partySize: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Phone" value={waitForm.phone} onChange={e => setWaitForm({ ...waitForm, phone: e.target.value })} className="border rounded px-3 py-2" />
              <input placeholder="Notes" value={waitForm.notes} onChange={e => setWaitForm({ ...waitForm, notes: e.target.value })} className="border rounded px-3 py-2" />
              <button onClick={addToWaitlist} className="bg-blue-600 text-white rounded px-4 py-2 hover:bg-blue-700">Add</button>
            </div>
          </div>

          <div className="bg-white rounded-xl shadow-sm overflow-hidden">
            <table className="w-full">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Name</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Party</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Phone</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Wait Time</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Status</th>
                  <th className="text-start px-4 py-3 text-sm font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {waitlist.map(w => (
                  <tr key={w.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3 text-sm font-medium">{w.name}</td>
                    <td className="px-4 py-3 text-sm"><Users size={14} className="inline mr-1" />{w.partySize}</td>
                    <td className="px-4 py-3 text-sm">{w.phone || '-'}</td>
                    <td className="px-4 py-3 text-sm">{Math.round((Date.now() - new Date(w.createdAt).getTime()) / 60000)} min</td>
                    <td className="px-4 py-3"><span className={`px-2 py-1 rounded-full text-xs font-medium ${WAIT_STATUS_COLORS[w.status] || 'bg-gray-100 text-gray-700'}`}>{w.status}</span></td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1">
                        {w.status === 'WAITING' && <button onClick={() => updateWaitStatus(w.id, 'NOTIFIED')} className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs hover:bg-blue-200">Notify</button>}
                        {w.status === 'NOTIFIED' && <button onClick={() => updateWaitStatus(w.id, 'SEATED')} className="px-2 py-1 bg-green-100 text-green-700 rounded text-xs hover:bg-green-200">Seat</button>}
                        {['WAITING', 'NOTIFIED'].includes(w.status) && <button onClick={() => updateWaitStatus(w.id, 'LEFT')} className="px-2 py-1 bg-red-100 text-red-700 rounded text-xs hover:bg-red-200">Left</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {waitlist.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-500">No one on the waitlist</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
