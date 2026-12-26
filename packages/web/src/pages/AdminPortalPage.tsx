import { useCallback, useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { api } from '../api/client';
import { useAuthStore } from '../stores/authStore';
import {
  ShieldCheck, Users, Building2, CreditCard, BarChart3, History as HistoryIcon,
  Pause, Play, Ban, Archive, Trash2, RotateCcw, Wallet, Layers, RefreshCw,
  AlertTriangle, Power, KeyRound, Search, Eye,
} from 'lucide-react';
import PasswordField from '../components/PasswordField';
import {
  PageHeader, Card, Stat, Badge, Table, Th, Td, Money, Empty, ErrorNote,
  Field, JsonBox, inputClass, primaryButton, ghostButton, dangerButton, call,
} from '../components/GlobalUi';

/**
 * Platform Admin Console — the SaaS-operator surface.
 *
 * Unlike every other screen (scoped to one organization), this page reaches
 * across ALL tenants: it searches every user on the platform (with signup and
 * last-sign-in), lists organizations and the plan each one buys, records and
 * refunds tenant payments, rolls up net revenue, drives the account lifecycle
 * (suspend / restore / cancel / archive / permanent purge), inspects a single
 * tenant read-only, shows every persisted server fault with the account that hit
 * it, keeps the change log, and flips the global maintenance switch without a
 * restart. It is gated to the SUPER_ADMIN role; the sidebar link only appears for
 * that role and the route redirects anyone else away. Every action hits real
 * cross-tenant endpoints under /api/platform.
 */

type Tab = 'accounts' | 'users' | 'billing' | 'revenue' | 'history' | 'errors';

interface Overview {
  tenants: number;
  users: number;
  activePlans: number;
  mrr: number;
  lifetimeRevenue: number;
  refundedLifetime?: number;
  errors24h?: number;
  maintenance?: { enabled: boolean; until: string | null };
  byStatus: Record<string, number>;
}
interface PlanRef { id: string; name: string; priceMonthly: number; interval: string }
interface OrgRow {
  id: string; name: string; email?: string | null; country?: string | null; currency: string;
  status: string; isActive: boolean; trialEnd?: string | null; currentPeriodEnd?: string | null;
  createdAt: string; users: number; owner?: { name: string; email: string } | null; plan?: PlanRef | null;
}
interface UserRow {
  id: string; email: string; name: string; role: string; isActive: boolean;
  mfaEnabled?: boolean; createdAt: string; lastLoginAt?: string | null; lastLoginIp?: string | null;
  organization?: { id: string; name: string; status?: string; plan?: string | null } | null;
}
interface PlatformPlan { id: string; name: string; code: string; priceMonthly: number; interval: string; trialDays: number; active: boolean; features?: string | null }
interface PaymentRow {
  id: string; amount: number; currency: string; method: string; reference?: string | null;
  periodCoveredUntil: string; createdAt: string; organizationName?: string | null;
  refundedAmount?: number; net?: number; refundReason?: string | null;
}
interface RevenuePoint { month: string; total: number; gross?: number; refunded?: number }
// The server resolves the tenant name by hand, so it is present but null for an
// audit row whose organization has been purged.
interface HistoryRow { id: string; action: string; resourceType: string; resourceId?: string | null; newValue?: unknown; metadata?: { by?: string } | null; createdAt: string; organization?: { name: string | null } | null }
interface ErrorRow {
  id: string; createdAt: string; method: string; path: string; statusCode: number; message: string;
  requestId?: string | null; ip?: string | null; userId?: string | null; userEmail?: string | null;
  userRole?: string | null; organizationId?: string | null; organizationName?: string | null;
  ackedAt?: string | null; ackedById?: string | null; stack?: string | null; userAgent?: string | null;
}
interface MaintenanceChange { enabled: boolean; message: string; until: string | null; by: string | null; at: string }
interface MaintenanceState { enabled: boolean; message: string; until: string | null; updatedBy?: string | null; updatedAt?: string | null; log?: MaintenanceChange[] }
interface Insight {
  organization: { id: string; name: string; email?: string | null; accountStatus: string; currency?: string; plan?: { name: string } | null };
  settings: { storeName: string; timezone?: string | null; currency?: string | null; registerIdleLockMinutes?: number } | null;
  counts: Record<string, number>;
  revenue: { gross: number; refunded: number; net: number };
  recentOrders: Array<{ id: string; orderNumber: string; status: string; totalAmount: number; currency: string; createdAt: string }>;
  recentUsers: UserRow[];
  recentChanges: HistoryRow[];
}

const parseFeatures = (raw?: string | null): string[] => {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
};

/** Consistent status pill colour for the platform lifecycle states. */
function accountTone(status: string): 'good' | 'info' | 'warn' | 'bad' | 'neutral' {
  switch (status) {
    case 'ACTIVE': return 'good';
    case 'TRIALING': return 'info';
    case 'PAST_DUE': return 'warn';
    case 'SUSPENDED':
    case 'CANCELLED': return 'bad';
    default: return 'neutral';
  }
}

const fmtDate = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString() : '—');
const fmtDateTime = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '—');

/** "4h ago" — a sign-up date wants a calendar, but "when did they last get in" reads
 * better as an elapsed time, with the exact stamp on hover. */
const fmtAgo = (iso?: string | null): string => {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return fmtDateTime(iso);
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 31) return `${days}d ago`;
  return fmtDate(iso);
};

export default function AdminPortalPage() {
  const { user } = useAuthStore();
  const [tab, setTab] = useState<Tab>('accounts');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const [overview, setOverview] = useState<Overview | null>(null);
  const [orgs, setOrgs] = useState<OrgRow[]>([]);
  const [plans, setPlans] = useState<PlatformPlan[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [revenue, setRevenue] = useState<RevenuePoint[]>([]);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  // 'lifecycle' is the curated account-action feed; 'all' is every recorded change on
  // the platform, which is what "a log of everything changed" actually asks for.
  const [historyScope, setHistoryScope] = useState<'lifecycle' | 'all'>('lifecycle');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);

  // Cross-tenant user search: the same box finds anyone by name, email or tenant.
  // `userQuery` is what is typed, `userSearch` what has been submitted, so a request
  // goes out on Enter/Search rather than on every keystroke; `userTotal` is the
  // database count so "200 of 200" can never be mistaken for "everyone".
  const [userQuery, setUserQuery] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [userRole, setUserRole] = useState('');
  const [userTotal, setUserTotal] = useState(0);
  const [errors, setErrors] = useState<ErrorRow[]>([]);
  const [errorMeta, setErrorMeta] = useState<{ total: number; unacked: number; droppedWrites?: number; top?: Array<{ path: string; statusCode: number; count: number }> } | null>(null);
  const [errorFilter, setErrorFilter] = useState<'all' | 'unacked'>('all');
  const [errorDetail, setErrorDetail] = useState<ErrorRow | null>(null);
  const [maintenance, setMaintenance] = useState<MaintenanceState | null>(null);
  const [maintLog, setMaintLog] = useState<MaintenanceChange[]>([]);
  const [maintModal, setMaintModal] = useState(false);
  const [maintForm, setMaintForm] = useState({ message: '', until: '', confirm: '' });
  const [insight, setInsight] = useState<Insight | null>(null);
  const [insightLoading, setInsightLoading] = useState(false);
  const [resetResult, setResetResult] = useState<{ email: string; password: string | null } | null>(null);

  // Modals
  const [purgeTarget, setPurgeTarget] = useState<OrgRow | null>(null);
  const [purgeText, setPurgeText] = useState('');
  const [payTarget, setPayTarget] = useState<OrgRow | null>(null);
  const [payForm, setPayForm] = useState({ amount: '', months: '1', method: 'BANK_TRANSFER' });
  const [refundTarget, setRefundTarget] = useState<PaymentRow | null>(null);
  const [refundForm, setRefundForm] = useState({ amount: '', reason: '' });
  const [resetTarget, setResetTarget] = useState<UserRow | null>(null);
  const [resetForm, setResetForm] = useState({ password: '', confirm: '' });
  const [userModal, setUserModal] = useState(false);
  const [userForm, setUserForm] = useState({ name: '', email: '', password: '', role: 'MANAGER', organizationId: '' });

  const isSuperAdmin = user?.role === 'SUPER_ADMIN';

  const flash = (msg: string) => { setNote(msg); setTimeout(() => setNote(null), 4000); };

  const loadOverview = useCallback(async () => {
    setOverview(await call(() => api.getPlatformOverview(), setError));
  }, []);
  const loadMaintenance = useCallback(async () => {
    const state = await call(() => api.getPlatformMaintenance(), setError);
    if (state) {
      setMaintenance(state as MaintenanceState);
      setMaintLog((state as MaintenanceState).log || []);
    }
  }, []);
  // Plans are needed by two tabs: the Accounts row-level plan picker AND the
  // Billing management card. Loading them alongside Overview on mount means
  // the Accounts tab's dropdown is populated the first time you land on the
  // page, not only after you switch to Billing once. Payments stay lazy on
  // the Billing tab because they are the ledger, not a control input.
  const loadPlans = useCallback(async () => {
    const p = await call(() => api.getPlatformPlans(), setError);
    if (p) setPlans(p as PlatformPlan[]);
  }, []);
  const loadOrgs = useCallback(async () => {
    const params: Record<string, string> = {};
    if (statusFilter) params.status = statusFilter;
    if (search.trim()) params.q = search.trim();
    const rows = await call(() => api.getPlatformOrganizations(params), setError);
    if (rows) setOrgs(rows as OrgRow[]);
  }, [statusFilter, search]);
  const loadUsers = useCallback(async () => {
    const params: Record<string, string> = {};
    if (userSearch) params.q = userSearch;
    if (userRole) params.role = userRole;
    const res = await callWithMeta(() => api.getPlatformUsers(params), setError);
    if (res) {
      setUsers((res.data || []) as UserRow[]);
      setUserTotal(Number(res.meta?.total ?? res.data?.length ?? 0));
    }
  }, [userSearch, userRole]);
  const loadBilling = useCallback(async () => {
    const [p, pay] = await Promise.all([
      call(() => api.getPlatformPlans(), setError),
      call(() => api.getPlatformPayments(), setError),
    ]);
    if (p) setPlans(p as PlatformPlan[]);
    if (pay) setPayments(pay as PaymentRow[]);
  }, []);
  const loadRevenue = useCallback(async () => {
    const data = await call(() => api.getPlatformRevenue(12), setError);
    if (data) setRevenue((data as { series: RevenuePoint[] }).series || []);
  }, []);
  const loadHistory = useCallback(async () => {
    const params: Record<string, string> = { limit: '150' };
    if (historyScope === 'all') params.scope = 'all';
    const rows = await call(() => api.getPlatformHistory(params), setError);
    if (rows) setHistory(rows as HistoryRow[]);
  }, [historyScope]);
  const loadErrors = useCallback(async () => {
    const res = await callWithMeta(
      () => api.getPlatformErrors({ limit: '150', ...(errorFilter === 'unacked' ? { unacked: '1' } : {}) }),
      setError,
    );
    if (res) {
      setErrors((res.data || []) as ErrorRow[]);
      setErrorMeta(res.meta || null);
    }
  }, [errorFilter]);

  // Overview + plans are always relevant; load once on mount (guarded). The
  // maintenance state rides along because the header shows the off switch — an
  // operator must see they are working on a stopped platform before acting.
  useEffect(() => {
    if (isSuperAdmin) {
      void loadOverview();
      void loadPlans();
      void loadMaintenance();
    }
  }, [isSuperAdmin, loadOverview, loadPlans, loadMaintenance]);

  // (Re)load the active tab's collection whenever we switch to it.
  useEffect(() => {
    if (!isSuperAdmin) return;
    if (tab === 'accounts') void loadOrgs();
    else if (tab === 'users') void loadUsers();
    else if (tab === 'billing') void loadBilling();
    else if (tab === 'revenue') void loadRevenue();
    else if (tab === 'history') void loadHistory();
    else if (tab === 'errors') void loadErrors();
  }, [isSuperAdmin, tab, loadOrgs, loadUsers, loadBilling, loadRevenue, loadHistory, loadErrors]);

  if (!isSuperAdmin) return <Navigate to="/pos" replace />;

  /** Runs a lifecycle/booking action, then refreshes the affected collections. */
  const run = async (label: string, fn: () => Promise<any>) => {
    setBusy(true);
    const data = await call(fn, setError);
    setBusy(false);
    if (data !== null) {
      flash(label);
      await Promise.all([loadOverview(), loadOrgs(), loadHistory()]);
    }
  };

  const orgAction = (org: OrgRow, verb: 'suspend' | 'restore' | 'cancel' | 'archive' | 'reinstate') => {
    const map = {
      suspend: { fn: () => api.suspendOrganization(org.id), msg: `${org.name} suspended.` },
      restore: { fn: () => api.restoreOrganization(org.id), msg: `${org.name} restored.` },
      cancel: { fn: () => api.cancelOrganization(org.id), msg: `${org.name} cancelled.` },
      archive: { fn: () => api.archiveOrganization(org.id), msg: `${org.name} archived (recoverable).` },
      reinstate: { fn: () => api.reinstateOrganization(org.id), msg: `${org.name} reinstated.` },
    } as const;
    return run(map[verb].msg, map[verb].fn);
  };

  const submitPurge = async () => {
    if (!purgeTarget) return;
    await run(`${purgeTarget.name} permanently deleted.`, () => api.purgeOrganization(purgeTarget.id, purgeText));
    setPurgeTarget(null);
    setPurgeText('');
  };

  const submitPayment = async () => {
    if (!payTarget) return;
    await run(`Payment recorded for ${payTarget.name}.`, () =>
      api.recordPlatformPayment(payTarget.id, { amount: Number(payForm.amount), months: Number(payForm.months) || 1, method: payForm.method }));
    setPayTarget(null);
    setPayForm({ amount: '', months: '1', method: 'BANK_TRANSFER' });
  };

  const submitUser = async () => {
    await run(`User ${userForm.email} created.`, () => api.createPlatformUser(userForm));
    setUserModal(false);
    setUserForm({ name: '', email: '', password: '', role: 'MANAGER', organizationId: '' });
    await loadUsers();
  };

  const assignPlan = async (org: OrgRow, planId: string, startTrial: boolean) => {
    await run(startTrial ? `${org.name} started on ${planId ? 'trial' : 'plan'}.` : `${org.name} plan updated.`,
      () => api.assignPlatformPlan(org.id, { platformPlanId: planId || null, startTrial }));
  };

  const toggleUserActive = (u: UserRow, active: boolean) =>
    run(`${u.email} ${active ? 'reactivated' : 'deactivated'}.`,
      () => (active ? api.reactivatePlatformUser(u.id) : api.deactivatePlatformUser(u.id)));

  /** Operator password reset. A generated credential is shown in a persistent
   * panel (not a 4-second toast) because it has to be read out or pasted. */
  const submitReset = async () => {
    if (!resetTarget) return;
    const data = await call(() => api.resetPlatformUserPassword(resetTarget.id, {
      password: resetForm.password || undefined,
      confirm: resetForm.confirm || undefined,
    }), setError);
    if (data) {
      setResetResult({ email: data.email, password: data.temporaryPassword || null });
      setResetTarget(null);
      setResetForm({ password: '', confirm: '' });
      await Promise.all([loadUsers(), loadHistory()]);
    }
  };

  const submitRefund = async () => {
    if (!refundTarget) return;
    const data = await call(() => api.refundPlatformPayment(refundTarget.id, {
      amount: refundForm.amount ? Number(refundForm.amount) : undefined,
      reason: refundForm.reason.trim(),
    }), setError);
    if (data) {
      // Every figure comes back from the server rather than being recomputed here, so
      // a partial refund cannot be described as a full one by a stale local number.
      flash(`Refund recorded for ${refundTarget.organizationName || 'tenant'}: ${data.refundedAmount} refunded of ${data.amount}, ${data.net} kept. Coverage dates were not changed.`);
      setRefundTarget(null);
      setRefundForm({ amount: '', reason: '' });
      await Promise.all([loadBilling(), loadOverview(), loadRevenue(), loadHistory()]);
    }
  };

  const submitMaintenance = async (enabled: boolean) => {
    const data = await call(() => api.setPlatformMaintenance({
      enabled,
      message: maintForm.message || undefined,
      until: maintForm.until ? new Date(maintForm.until).toISOString() : null,
      confirm: 'MAINTENANCE',
    }), setError);
    if (data) {
      setMaintenance(data as MaintenanceState);
      // The POST returns the state, not the trail; re-read so the log panel and the
      // history tab show the flip that was just made.
      await loadMaintenance();
      setMaintModal(false);
      setMaintForm({ message: '', until: '', confirm: '' });
      flash(enabled
        ? 'Tenant traffic is stopped (503). Health checks, sign-in and this console stay reachable.'
        : 'Tenant traffic restored.');
      await Promise.all([loadOverview(), loadHistory()]);
    }
  };

  const ackError = async (row: ErrorRow) => {
    const data = await call(() => api.ackPlatformError(row.id), setError);
    if (data) {
      setErrorDetail(null);
      await Promise.all([loadErrors(), loadOverview()]);
    }
  };

  const openError = async (row: ErrorRow) => {
    const data = await call(() => api.getPlatformError(row.id), setError);
    if (data) setErrorDetail(data as ErrorRow);
  };

  const pruneErrors = async () => {
    const data = await call(() => api.prunePlatformErrors(14), setError);
    if (data) {
      flash(`Removed ${data.removed} stored error(s) older than ${data.days} days.`);
      await Promise.all([loadErrors(), loadOverview()]);
    }
  };

  const loadInsight = async (org: OrgRow) => {
    setInsightLoading(true);
    const data = await call(() => api.getPlatformInsight(org.id), setError);
    setInsightLoading(false);
    if (data) setInsight(data as Insight);
  };

  const maxRevenue = revenue.reduce((m, r) => Math.max(m, r.total), 0) || 1;
  const s = overview?.byStatus || {};

  return (
    <div className="p-4 lg:p-6 space-y-5">
      <PageHeader
        title="Platform Admin Console"
        subtitle="Cross-tenant operations: search every user, monitor each organization, manage the plans tenants buy, record and refund payments, read the error feed, and control the platform-wide switch."
        actions={
          <div className="flex items-center gap-2">
            <Badge tone="violet"><span className="inline-flex items-center gap-1"><ShieldCheck size={12} /> SUPER_ADMIN</span></Badge>
            <button
              className={maintenance?.enabled ? dangerButton : ghostButton}
              onClick={() => { setMaintForm({ message: maintenance?.message || '', until: '', confirm: '' }); setMaintModal(true); }}
              title="Global maintenance switch"
            >
              <span className="inline-flex items-center gap-1"><Power size={14} /> {maintenance?.enabled ? 'Traffic stopped' : 'Maintenance…'}</span>
            </button>
          </div>
        }
      />

      <ErrorNote message={error} />
      {note && <div className="text-sm bg-emerald-50 border border-emerald-200 text-emerald-700 rounded px-3 py-2">{note}</div>}
      {insightLoading && (
        <div className="text-sm bg-blue-50 border border-blue-200 text-blue-700 rounded px-3 py-2">Loading tenant view…</div>
      )}

      {/* Standing on the off switch must be impossible to miss: every merchant call
          is currently answering 503 while this banner shows. */}
      {maintenance?.enabled && (
        <div className="text-sm bg-rose-50 border border-rose-300 text-rose-800 rounded px-3 py-2 flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1 font-medium"><AlertTriangle size={14} /> Maintenance is ON</span>
          <span>{maintenance.message || 'The platform is briefly down for maintenance.'}</span>
          {maintenance.until && <span className="text-xs">until {new Date(maintenance.until).toLocaleString()}</span>}
          <button className={ghostButton} disabled={busy} onClick={() => submitMaintenance(false)}>
            <Play size={13} /> Resume traffic now
          </button>
        </div>
      )}

      {/* Headline metrics */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-7 gap-3">
        <Stat label="Tenants" value={overview?.tenants ?? '—'} />
        <Stat label="Active" value={s.ACTIVE ?? '—'} tone="good" />
        <Stat label="Trialing" value={s.TRIALING ?? '—'} tone="default" />
        <Stat label="Suspended" value={(s.SUSPENDED ?? 0) + (s.PAST_DUE ?? 0)} tone="bad" />
        <Stat label="MRR" value={overview ? <Money value={overview.mrr} currency="USD" /> : '—'} tone="good" />
        <Stat label="Lifetime revenue" value={overview ? <Money value={overview.lifetimeRevenue} currency="USD" /> : '—'} />
        <Stat label="Faults 24h" value={overview?.errors24h ?? '—'} tone={(overview?.errors24h ?? 0) > 0 ? 'warn' : 'default'} />
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b">
        {([
          ['accounts', 'Accounts', Building2],
          ['users', 'Users', Users],
          ['billing', 'Plans & Payments', CreditCard],
          ['revenue', 'Revenue', BarChart3],
          ['history', 'History', HistoryIcon],
          ['errors', 'Errors', AlertTriangle],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={
              'flex items-center gap-2 px-3 py-2 text-sm border-b-2 -mb-px transition-colors ' +
              (tab === key ? 'border-blue-600 text-blue-700 font-medium' : 'border-transparent text-gray-500 hover:text-gray-800')
            }
          >
            <Icon size={16} /> {label}
          </button>
        ))}
      </div>

      {/* ── Accounts ── */}
      {tab === 'accounts' && (
        <Card
          title={`Organizations (${orgs.length})`}
          icon={<Building2 size={16} />}
          actions={
            <div className="flex items-center gap-2">
              <input className={inputClass} placeholder="Search name / email" value={search} onChange={(e) => setSearch(e.target.value)} />
              <select className={inputClass} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="">All statuses</option>
                {['ACTIVE', 'TRIALING', 'PAST_DUE', 'SUSPENDED', 'CANCELLED', 'ARCHIVED'].map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
              <button className={ghostButton} onClick={() => loadOrgs()} title="Refresh"><RefreshCw size={14} /></button>
            </div>
          }
        >
          {orgs.length === 0 ? <Empty>No organizations.</Empty> : (
            <Table head={<tr><Th>Organization</Th><Th>Owner</Th><Th>Plan</Th><Th>Status</Th><Th>Users</Th><Th>Paid through</Th><Th className="text-end">Actions</Th></tr>}>
              {orgs.map((o) => (
                <tr key={o.id} className="hover:bg-gray-50">
                  <Td>
                    <div className="font-medium">{o.name}</div>
                    <div className="text-xs text-gray-500">{o.email} · {o.country || '—'}</div>
                  </Td>
                  <Td><div className="text-xs">{o.owner?.name || '—'}<br /><span className="text-gray-400">{o.owner?.email}</span></div></Td>
                  <Td>
                    <select
                      className={inputClass + ' max-w-[9rem]'}
                      value={o.plan?.id || ''}
                      disabled={busy}
                      onChange={(e) => {
                        const el = e.currentTarget;
                        void assignPlan(o, el.value, false);
                      }}
                    >
                      <option value="">— none —</option>
                      {plans.map((p) => <option key={p.id} value={p.id}>{p.name} (${p.priceMonthly})</option>)}
                    </select>
                    {!!o.plan && <button className="text-xs text-blue-600 ms-1 disabled:opacity-40" disabled={busy} onClick={() => assignPlan(o, o.plan!.id, true)}>start trial</button>}
                  </Td>
                  <Td><Badge tone={accountTone(o.status)}>{o.status}</Badge></Td>
                  <Td>{o.users}</Td>
                  <Td className="text-xs">{fmtDate(o.currentPeriodEnd || o.trialEnd)}</Td>
                  <Td>
                    <div className="flex flex-wrap gap-1 justify-end">
                      {o.status !== 'SUSPENDED' && !['CANCELLED', 'ARCHIVED'].includes(o.status) && (
                        <ActionBtn onClick={() => orgAction(o, 'suspend')} icon={Pause} label="Suspend" />
                      )}
                      {o.status === 'SUSPENDED' && <ActionBtn onClick={() => orgAction(o, 'restore')} icon={Play} label="Restore" />}
                      {['CANCELLED', 'ARCHIVED'].includes(o.status)
                        ? <ActionBtn onClick={() => orgAction(o, 'reinstate')} icon={RotateCcw} label="Reinstate" />
                        : <ActionBtn onClick={() => orgAction(o, 'cancel')} icon={Ban} label="Cancel" />}
                      <ActionBtn onClick={() => loadInsight(o)} icon={Eye} label="Inspect" />
                      <ActionBtn onClick={() => setPayTarget(o)} icon={Wallet} label="Payment" />
                      {!['ARCHIVED'].includes(o.status) && <ActionBtn onClick={() => orgAction(o, 'archive')} icon={Archive} label="Archive" />}
                      <ActionBtn danger onClick={() => { setPurgeTarget(o); setPurgeText(''); }} icon={Trash2} label="Purge" />
                    </div>
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}

      {/* ── Users ── */}
      {tab === 'users' && (
        <Card
          title={`Users (${userTotal})`}
          icon={<Users size={16} />}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => { e.preventDefault(); setUserSearch(userQuery.trim()); }}
              >
                <input
                  className={inputClass}
                  placeholder="Find anyone: name / email / tenant"
                  value={userQuery}
                  onChange={(e) => setUserQuery(e.target.value)}
                  aria-label="Search users"
                />
                <select className={inputClass} value={userRole} onChange={(e) => setUserRole(e.target.value)} aria-label="Role filter">
                  <option value="">All roles</option>
                  {['SUPER_ADMIN', 'OWNER', 'ADMIN', 'MANAGER', 'CASHIER'].map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <button type="submit" className={ghostButton} title="Search"><Search size={14} /></button>
              </form>
              <button className={primaryButton} onClick={() => { setUserModal(true); if (!userForm.organizationId && orgs[0]) setUserForm({ ...userForm, organizationId: orgs[0].id }); }}>+ Add user</button>
            </div>
          }
        >
          {resetResult && (
            <div className="mb-3 text-sm bg-amber-50 border border-amber-300 text-amber-900 rounded px-3 py-2">
              <div className="font-medium">Password reset for {resetResult.email} — their sessions were signed out.</div>
              {resetResult.password ? (
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <span className="text-xs">Temporary password (shown once):</span>
                  <code className="bg-white px-2 py-1 rounded border font-mono">{resetResult.password}</code>
                  <button className={ghostButton} onClick={() => navigator.clipboard?.writeText(resetResult.password as string)}>Copy</button>
                </div>
              ) : (
                <div className="text-xs mt-1">The password you supplied is now active.</div>
              )}
              <button className="text-xs underline ms-2" onClick={() => setResetResult(null)}>dismiss</button>
            </div>
          )}
          {users.length === 0 ? <Empty>{userSearch ? `No account matches “${userSearch}”.` : 'No users yet.'}</Empty> : (
            <>
              {userTotal > users.length && (
                <p className="text-xs text-gray-500 mb-2">Showing the newest {users.length} of {userTotal} matching accounts — narrow the search to reach the rest.</p>
              )}
              <Table head={<tr><Th>Name</Th><Th>Email</Th><Th>Role</Th><Th>Organization</Th><Th>Signup</Th><Th>Last login</Th><Th>Status</Th><Th className="text-end">Actions</Th></tr>}>
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-gray-50">
                    <Td>{u.name}</Td>
                    <Td className="text-xs">{u.email}{u.mfaEnabled && <span className="ms-1 text-emerald-600" title="MFA on">· MFA</span>}</Td>
                    <Td><Badge tone={u.role === 'SUPER_ADMIN' ? 'violet' : 'neutral'}>{u.role}</Badge></Td>
                    <Td className="text-xs">
                      {u.organization
                        ? <>{u.organization.name}<br /><span className="text-gray-400">{u.organization.plan || 'no plan'} · {u.organization.status || '—'}</span></>
                        : <span className="text-gray-400">platform</span>}
                    </Td>
                    <Td className="text-xs whitespace-nowrap" title={fmtDateTime(u.createdAt)}>{fmtDate(u.createdAt)}</Td>
                    <Td className="text-xs whitespace-nowrap" title={u.lastLoginIp ? `${fmtDateTime(u.lastLoginAt)} from ${u.lastLoginIp}` : fmtDateTime(u.lastLoginAt)}>
                      {u.lastLoginAt ? fmtAgo(u.lastLoginAt) : <span className="text-gray-400">never</span>}
                    </Td>
                    <Td>{u.isActive ? <Badge tone="good">ACTIVE</Badge> : <Badge tone="bad">DISABLED</Badge>}</Td>
                    <Td>
                      <div className="flex flex-wrap gap-1 justify-end">
                        {u.role !== 'SUPER_ADMIN' && (u.isActive
                          ? <button className={dangerButton} disabled={busy} onClick={() => toggleUserActive(u, false)}>Deactivate</button>
                          : <button className={ghostButton} disabled={busy} onClick={() => toggleUserActive(u, true)}>Reactivate</button>)}
                        <button
                          className={ghostButton}
                          disabled={busy || u.id === user?.id}
                          title={u.id === user?.id ? 'Reset your own password from the account settings page' : 'Set a new password and sign this account out'}
                          onClick={() => { setResetTarget(u); setResetForm({ password: '', confirm: '' }); }}
                        >
                          <span className="inline-flex items-center gap-1"><KeyRound size={13} /> Reset password</span>
                        </button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </Table>
            </>
          )}
        </Card>
      )}

      {/* ── Billing: plans + payments ── */}
      {tab === 'billing' && (
        <div className="space-y-5">
          <Card title="Platform plans" icon={<Layers size={16} />}>
            {plans.length === 0 ? <Empty>No plans yet.</Empty> : (
              <Table head={<tr><Th>Name</Th><Th>Code</Th><Th>Price</Th><Th>Trial</Th><Th>Status</Th><Th>Features</Th></tr>}>
                {plans.map((p) => (
                  <tr key={p.id}>
                    <Td className="font-medium">{p.name}</Td>
                    <Td className="text-xs">{p.code}</Td>
                    <Td><Money value={p.priceMonthly} currency="USD" />/{p.interval === 'YEAR' ? 'yr' : 'mo'}</Td>
                    <Td>{p.trialDays ? `${p.trialDays}d` : '—'}</Td>
                    <Td>{p.active ? <Badge tone="good">LIVE</Badge> : <Badge tone="neutral">OFF</Badge>}</Td>
                    <Td className="text-xs text-gray-500">{parseFeatures(p.features).join(' · ')}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
          <Card title="Payments ledger" icon={<CreditCard size={16} />}>
            {payments.length === 0 ? <Empty>No tenant payments recorded yet.</Empty> : (
              <>
                <Table head={<tr><Th>Date</Th><Th>Organization</Th><Th>Method</Th><Th>Covers until</Th><Th className="text-end">Amount</Th><Th className="text-end">Refunded</Th><Th className="text-end">Net</Th><Th className="text-end">Actions</Th></tr>}>
                  {payments.map((p) => (
                    <tr key={p.id} className="hover:bg-gray-50">
                      <Td className="text-xs">{fmtDate(p.createdAt)}</Td>
                      <Td>{p.organizationName || <span className="text-gray-400">deleted tenant</span>}</Td>
                      <Td className="text-xs">{p.method}{p.reference ? ` · ${p.reference}` : ''}</Td>
                      <Td className="text-xs">{fmtDate(p.periodCoveredUntil)}</Td>
                      <Td className="text-end"><Money value={p.amount} currency={p.currency} /></Td>
                      <Td className="text-end text-xs">
                        {p.refundedAmount
                          ? <span className="text-rose-600"><Money value={p.refundedAmount} currency={p.currency} /></span>
                          : '—'}
                        {!!p.refundReason && <div className="text-gray-400 max-w-[12rem] truncate" title={p.refundReason}>{p.refundReason}</div>}
                      </Td>
                      <Td className="text-end"><Money value={p.net ?? p.amount} currency={p.currency} /></Td>
                      <Td className="text-end">
                        {(p.net ?? 0) > 0 && (
                          <button
                            className={ghostButton}
                            disabled={busy}
                            title="Refund part or all of this platform fee"
                            onClick={() => { setRefundTarget(p); setRefundForm({ amount: String(p.net ?? p.amount), reason: '' }); }}
                          >
                            <span className="inline-flex items-center gap-1"><RotateCcw size={13} /> Refund</span>
                          </button>
                        )}
                      </Td>
                    </tr>
                  ))}
                </Table>
                <p className="text-xs text-gray-500 mt-2">
                  A refund gives back the platform&apos;s own money; it deliberately does <strong>not</strong> shorten the tenant&apos;s
                  paid-through date. Use Suspend / Cancel to cut access, and keep the two decisions apart in the ledger.
                </p>
              </>
            )}
          </Card>
        </div>
      )}

      {/* ── Revenue ── */}
      {tab === 'revenue' && (
        <Card title="Monthly platform revenue (last 12 months)" icon={<BarChart3 size={16} />}>
          {revenue.length === 0 ? <Empty>No revenue data.</Empty> : (
            <div className="flex items-end gap-2 h-56 pt-4">
              {revenue.map((r) => (
                <div key={r.month} className="flex-1 flex flex-col items-center justify-end gap-1 min-w-0">
                  <span className="text-[10px] text-gray-500 tabular-nums">{r.total ? Math.round(r.total) : ''}</span>
                  <div className="w-full bg-blue-500/80 rounded-t transition-all" style={{ height: `${(r.total / maxRevenue) * 100}%`, minHeight: r.total ? '3px' : '1px' }} title={`${r.month}: ${r.total}`} />
                  <span className="text-[10px] text-gray-400 rotate-0 truncate">{r.month.slice(5)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* ── History ── */}
      {tab === 'history' && (
        <Card
          title="Change history"
          icon={<HistoryIcon size={16} />}
          actions={
            <div className="flex items-center gap-2">
              <select
                className={inputClass}
                value={historyScope}
                onChange={(e) => setHistoryScope(e.target.value as 'lifecycle' | 'all')}
                aria-label="History scope"
              >
                <option value="lifecycle">Lifecycle actions</option>
                <option value="all">Everything changed</option>
              </select>
              <button className={ghostButton} onClick={() => loadHistory()} title="Refresh"><RefreshCw size={14} /></button>
            </div>
          }
        >
          {history.length === 0
            ? <Empty>{historyScope === 'all' ? 'Nothing has been changed on the platform yet.' : 'No lifecycle events yet.'}</Empty> : (
            <Table head={<tr><Th>When</Th><Th>Organization</Th><Th>Action</Th><Th>By</Th><Th>Detail</Th></tr>}>
              {history.map((h) => (
                <tr key={h.id}>
                  <Td className="text-xs whitespace-nowrap">{new Date(h.createdAt).toLocaleString()}</Td>
                  {/* Three different things read as blank here, and the operator has to be
                      able to tell them apart: a live tenant, a purged one, and an action that
                      belonged to the platform itself (an operator sign-in, the off switch). */}
                  <Td>{h.organization ? (h.organization.name || <span className="text-gray-400">deleted tenant</span>) : <span className="text-gray-400">Platform</span>}</Td>
                  <Td><Badge tone={h.action.includes('PURGE') || h.action.includes('SUSPEND') ? 'bad' : h.action.includes('RESTORE') || h.action.includes('PAYMENT') ? 'good' : 'neutral'}>{h.action}</Badge></Td>
                  <Td className="text-xs">{h.metadata?.by || 'system'}</Td>
                  <Td className="text-xs max-w-xs truncate"><JsonBox value={h.newValue} /></Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}

      {/* ── Errors: every fault, with the account that hit it ── */}
      {tab === 'errors' && (
        <div className="space-y-5">
          <Card
            title={`Server faults (${errors.length})`}
            icon={<AlertTriangle size={16} />}
            actions={
              <div className="flex items-center gap-2">
                <select
                  className={inputClass}
                  value={errorFilter}
                  onChange={(e) => setErrorFilter(e.target.value as 'all' | 'unacked')}
                  aria-label="Error filter"
                >
                  <option value="all">All faults</option>
                  <option value="unacked">Unacknowledged ({errorMeta?.unacked ?? 0})</option>
                </select>
                <button className={ghostButton} onClick={() => loadErrors()} title="Refresh"><RefreshCw size={14} /></button>
                <button className={ghostButton} disabled={busy} onClick={pruneErrors} title="Delete stored faults older than 14 days">Prune 14d</button>
              </div>
            }
          >
            {errors.length === 0 ? (
              <Empty>{errorFilter === 'unacked' ? 'Nothing unacknowledged — every captured fault has been seen.' : 'No server faults have been captured yet.'}</Empty>
            ) : (
              <Table head={<tr><Th>When</Th><Th>Status</Th><Th>Endpoint</Th><Th>Who hit it</Th><Th>Tenant</Th><Th>State</Th><Th className="text-end">Actions</Th></tr>}>
                {errors.map((e) => (
                  <tr key={e.id} className="hover:bg-gray-50">
                    <Td className="text-xs whitespace-nowrap" title={fmtDateTime(e.createdAt)}>{fmtAgo(e.createdAt)}</Td>
                    <Td><Badge tone={e.statusCode >= 500 ? 'bad' : 'warn'}>{e.statusCode}</Badge></Td>
                    <Td className="text-xs">
                      <span className="font-mono">{e.method} {e.path}</span>
                      <div className="text-gray-500 max-w-xs truncate" title={e.message}>{e.message}</div>
                    </Td>
                    <Td className="text-xs">
                      {e.userEmail || <span className="text-gray-400">anonymous</span>}
                      {e.userRole && <span className="text-gray-400"> · {e.userRole}</span>}
                      {e.ip && <div className="text-gray-400">{e.ip}</div>}
                    </Td>
                    <Td className="text-xs">{e.organizationName || <span className="text-gray-400">—</span>}</Td>
                    <Td>{e.ackedAt ? <Badge tone="good">seen</Badge> : <Badge tone="warn">new</Badge>}</Td>
                    <Td>
                      <div className="flex gap-1 justify-end">
                        <ActionBtn onClick={() => openError(e)} icon={Eye} label="Details" />
                        {!e.ackedAt && <ActionBtn onClick={() => ackError(e)} icon={ShieldCheck} label="Ack" />}
                      </div>
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
            {errorMeta && (
              <p className="text-xs text-gray-500 mt-2">
                {errorMeta.total} stored · {errorMeta.unacked} unacknowledged
                {!!errorMeta.droppedWrites && (
                  <span className="text-amber-700"> · {errorMeta.droppedWrites} rows discarded by the write throttle, so this feed under-reports</span>
                )}
              </p>
            )}
          </Card>

          {!!errorMeta?.top?.length && (
            <Card title="Most frequent endpoints (last 7 days)" icon={<BarChart3 size={16} />}>
              <Table head={<tr><Th>Endpoint</Th><Th>Status</Th><Th className="text-end">Occurrences</Th></tr>}>
                {errorMeta.top.map((t, i) => (
                  <tr key={`${t.path}:${t.statusCode}:${i}`}>
                    <Td className="text-xs font-mono">{t.path}</Td>
                    <Td><Badge tone={t.statusCode >= 500 ? 'bad' : 'warn'}>{t.statusCode}</Badge></Td>
                    <Td className="text-end">{t.count}</Td>
                  </tr>
                ))}
              </Table>
            </Card>
          )}
        </div>
      )}

      {/* ── Operator password reset ── */}
      {resetTarget && (
        <ModalShell title={`Reset password — ${resetTarget.email}`} onClose={() => setResetTarget(null)}>
          <p className="text-sm text-gray-700">
            {resetTarget.name} is signed out of every device and any lockout is cleared. Leave the password
            blank to have a strong temporary one generated and displayed once.
          </p>
          <div className="grid gap-3 mt-3">
            <Field label="New password (optional)" hint="min 8 chars with upper, lower and a digit">
              <PasswordField
                autoComplete="new-password"
                className={inputClass}
                value={resetForm.password}
                onChange={(e) => setResetForm({ ...resetForm, password: e.target.value })}
              />
            </Field>
            {resetTarget.role === 'SUPER_ADMIN' && (
              <Field label={`Type ${resetTarget.email} to confirm`} hint="operator accounts need an explicit confirmation">
                <input className={inputClass} value={resetForm.confirm} onChange={(e) => setResetForm({ ...resetForm, confirm: e.target.value })} />
              </Field>
            )}
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button className={ghostButton} onClick={() => setResetTarget(null)}>Cancel</button>
            <button
              className={primaryButton}
              disabled={
                busy
                || (resetTarget.role === 'SUPER_ADMIN' && resetForm.confirm !== resetTarget.email)
                || (!!resetForm.password && resetForm.password.length < 8)
              }
              onClick={submitReset}
            >
              <KeyRound size={14} /> Reset password
            </button>
          </div>
        </ModalShell>
      )}

      {/* ── Platform fee refund ── */}
      {refundTarget && (() => {
        const remaining = Number((refundTarget.net ?? refundTarget.amount).toFixed(2));
        const asking = Number(refundForm.amount || 0);
        const over = asking > remaining;
        return (
          <ModalShell title={`Refund payment — ${refundTarget.organizationName || 'deleted tenant'}`} onClose={() => setRefundTarget(null)}>
            <p className="text-sm text-gray-600">
              {new Date(refundTarget.createdAt).toLocaleDateString()} · {refundTarget.method} ·
              {' '}<Money value={refundTarget.amount} currency={refundTarget.currency} /> paid,
              {' '}<Money value={remaining} currency={refundTarget.currency} /> still refundable.
            </p>
            <div className="grid grid-cols-2 gap-3 mt-3">
              <Field label="Amount to refund" hint={`max ${remaining}`}>
                <input type="number" min="0" max={remaining} step="0.01" className={inputClass} value={refundForm.amount} onChange={(e) => setRefundForm({ ...refundForm, amount: e.target.value })} />
              </Field>
              <div className="flex items-end">
                <button className={ghostButton} onClick={() => setRefundForm({ ...refundForm, amount: String(remaining) })}>Refund in full</button>
              </div>
            </div>
            <Field label="Reason (required, stored on the ledger)">
              <input className={inputClass} value={refundForm.reason} onChange={(e) => setRefundForm({ ...refundForm, reason: e.target.value })} placeholder="Duplicate charge, service credit…" />
            </Field>
            {over && <p className="text-xs text-rose-600 mt-1">This exceeds the {remaining} still refundable on the payment.</p>}
            <div className="flex justify-end gap-2 mt-4">
              <button className={ghostButton} onClick={() => setRefundTarget(null)}>Cancel</button>
              <button
                className={dangerButton}
                disabled={busy || asking <= 0 || over || refundForm.reason.trim().length < 3}
                onClick={submitRefund}
              >
                <RotateCcw size={14} /> Record refund
              </button>
            </div>
          </ModalShell>
        );
      })()}

      {/* ── Global off switch ── */}
      {maintModal && (
        <ModalShell title="Global maintenance switch" onClose={() => setMaintModal(false)} wide>
          <p className="text-sm text-gray-700">
            Stopping traffic answers <code>503</code> to every tenant API call — no restart, no redeploy. Health
            checks, sign-out and this console stay reachable, so the watchdog cannot mistake the window for an
            outage and you can never be locked out of the switch that turns traffic back on.
          </p>
          <div className="text-xs mt-3 p-2 rounded border bg-gray-50">
            Current state:{' '}
            {maintenance?.enabled ? <Badge tone="bad">ON — traffic stopped</Badge> : <Badge tone="good">OFF — serving normally</Badge>}
            {maintenance?.enabled && maintenance.message && <div className="mt-1">“{maintenance.message}”</div>}
            {maintenance?.until && <div className="mt-1">auto-resumes {fmtDateTime(maintenance.until)}</div>}
            {maintenance?.updatedAt && <div className="text-gray-500 mt-1">last changed {fmtDateTime(maintenance.updatedAt)} by {maintenance.updatedBy || 'system'}</div>}
          </div>
          <div className="grid grid-cols-2 gap-3 mt-3">
            <Field label="Message shown to users" hint="required to enable">
              <input className={inputClass} value={maintForm.message} onChange={(e) => setMaintForm({ ...maintForm, message: e.target.value })} placeholder="Brief outage — back in 10 minutes." />
            </Field>
            <Field label="Auto-resume at" hint="optional, capped at 72 hours">
              <input type="datetime-local" className={inputClass} value={maintForm.until} onChange={(e) => setMaintForm({ ...maintForm, until: e.target.value })} />
            </Field>
            <Field label='Type MAINTENANCE to confirm'>
              <input className={inputClass} value={maintForm.confirm} onChange={(e) => setMaintForm({ ...maintForm, confirm: e.target.value })} />
            </Field>
          </div>
          <div className="flex items-center justify-between gap-2 mt-4">
            {maintenance?.enabled
              ? <button className={primaryButton} disabled={busy} onClick={() => submitMaintenance(false)}><Play size={14} /> Resume traffic now</button>
              : <span />}
            <div className="flex gap-2">
              <button className={ghostButton} onClick={() => setMaintModal(false)}>Cancel</button>
              <button
                className={dangerButton}
                disabled={busy || maintForm.confirm !== 'MAINTENANCE' || maintForm.message.trim().length < 3}
                onClick={() => submitMaintenance(true)}
              >
                <Power size={14} /> Stop tenant traffic
              </button>
            </div>
          </div>
          {maintLog.length > 0 && (
            <div className="mt-4 border-t pt-3">
              <div className="text-xs font-medium text-gray-600 mb-1">Who stopped the platform, and when</div>
              <ul className="text-xs text-gray-600 space-y-1 max-h-40 overflow-auto">
                {maintLog.map((c, i) => (
                  <li key={`${c.at}:${i}`}>
                    {fmtDateTime(c.at)} — {c.enabled ? 'traffic stopped' : 'traffic resumed'}
                    {c.until ? ` until ${fmtDateTime(c.until)}` : ''} by {c.by || 'system'}
                    {c.message ? ` · “${c.message}”` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </ModalShell>
      )}

      {/* ── Tenant drill-down (read-only) ── */}
      {insight && (
        <ModalShell title={`${insight.organization.name} — what they see`} onClose={() => setInsight(null)} wide>
          <p className="text-xs text-gray-500 mb-3">
            Read-only view of one tenant&apos;s own data. Opening it is recorded in their change history with
            your email, so the customer can see that it happened.
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <Stat label="Plan" value={insight.organization.plan?.name || 'none'} />
            <Stat label="Account" value={insight.organization.accountStatus} />
            <Stat label="Lifetime net" value={<Money value={insight.revenue.net} currency={insight.organization.currency || 'USD'} />} />
            <Stat label="Refunded" value={<Money value={insight.revenue.refunded} currency={insight.organization.currency || 'USD'} />} tone={insight.revenue.refunded ? 'warn' : 'default'} />
          </div>
          <div className="grid grid-cols-3 md:grid-cols-6 gap-2 mt-3 text-center text-xs">
            {Object.entries(insight.counts).map(([k, v]) => (
              <div key={k} className="border rounded px-2 py-1"><div className="font-semibold text-base">{v}</div><div className="text-gray-500">{k}</div></div>
            ))}
          </div>
          {insight.settings && (
            <div className="mt-3 text-xs border rounded p-2 bg-gray-50">
              <span className="font-medium">Store:</span> {insight.settings.storeName}
              {insight.settings.timezone && <> · {insight.settings.timezone}</>}
              {insight.settings.currency && <> · {insight.settings.currency}</>}
              {typeof insight.settings.registerIdleLockMinutes === 'number' && <> · idle lock {insight.settings.registerIdleLockMinutes}m</>}
            </div>
          )}
          <div className="mt-4 grid md:grid-cols-2 gap-4">
            <div>
              <div className="text-xs font-medium text-gray-600 mb-1">Latest orders</div>
              {insight.recentOrders.length === 0 ? <Empty>No orders.</Empty> : (
                <ul className="text-xs space-y-1">
                  {insight.recentOrders.map((o) => (
                    <li key={o.id} className="flex justify-between gap-2 border-b pb-1">
                      <span className="font-mono">{o.orderNumber}</span>
                      <span className="text-gray-500">{o.status}</span>
                      <span><Money value={o.totalAmount} currency={o.currency} /></span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <div className="text-xs font-medium text-gray-600 mb-1">Users (most recent sign-in first)</div>
              {insight.recentUsers.length === 0 ? <Empty>No users.</Empty> : (
                <ul className="text-xs space-y-1">
                  {insight.recentUsers.map((u) => (
                    <li key={u.id} className="flex justify-between gap-2 border-b pb-1">
                      <span>{u.name}</span>
                      <span className="text-gray-500">{u.role}</span>
                      <span title={fmtDateTime(u.lastLoginAt)}>{u.lastLoginAt ? fmtAgo(u.lastLoginAt) : 'never'}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="mt-4">
            <div className="text-xs font-medium text-gray-600 mb-1">Their complete change history</div>
            {insight.recentChanges.length === 0 ? <Empty>Nothing has been changed in this tenant yet.</Empty> : (
              <Table head={<tr><Th>When</Th><Th>Action</Th><Th>By</Th><Th>Detail</Th></tr>}>
                {insight.recentChanges.map((h) => (
                  <tr key={h.id}>
                    <Td className="text-xs whitespace-nowrap">{fmtDateTime(h.createdAt)}</Td>
                    <Td><Badge tone="neutral">{h.action}</Badge></Td>
                    <Td className="text-xs">{h.metadata?.by || 'system'}</Td>
                    <Td className="text-xs max-w-xs truncate"><JsonBox value={h.newValue} /></Td>
                  </tr>
                ))}
              </Table>
            )}
          </div>
          <div className="flex justify-end mt-4">
            <button className={ghostButton} onClick={() => setInsight(null)}>Close</button>
          </div>
        </ModalShell>
      )}

      {/* ── Fault detail (stack + attribution) ── */}
      {errorDetail && (
        <ModalShell title={`${errorDetail.statusCode} — ${errorDetail.method} ${errorDetail.path}`} onClose={() => setErrorDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div><span className="text-gray-500">When:</span> {fmtDateTime(errorDetail.createdAt)}</div>
            <div><span className="text-gray-500">Request id:</span> <code>{errorDetail.requestId || '—'}</code></div>
            <div><span className="text-gray-500">Who:</span> {errorDetail.userEmail || 'anonymous'}{errorDetail.userRole ? ` · ${errorDetail.userRole}` : ''}</div>
            <div><span className="text-gray-500">Tenant:</span> {errorDetail.organizationName || '—'}</div>
            <div><span className="text-gray-500">IP:</span> {errorDetail.ip || '—'}</div>
            <div><span className="text-gray-500">Seen:</span> {errorDetail.ackedAt ? fmtDateTime(errorDetail.ackedAt) : 'not yet'}</div>
          </div>
          <div className="mt-3 text-xs"><span className="text-gray-500">Message:</span> {errorDetail.message}</div>
          {errorDetail.userAgent && <div className="mt-1 text-xs text-gray-500 break-all">UA: {errorDetail.userAgent}</div>}
          <div className="mt-3">
            <div className="text-xs font-medium text-gray-600 mb-1">Stack</div>
            <pre className="text-[11px] bg-gray-900 text-gray-100 rounded p-2 overflow-auto max-h-72 whitespace-pre-wrap break-all">
              {errorDetail.stack || 'No stack was captured for this fault.'}
            </pre>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button className={ghostButton} onClick={() => setErrorDetail(null)}>Close</button>
            {!errorDetail.ackedAt && (
              <button className={primaryButton} disabled={busy} onClick={() => ackError(errorDetail)}>
                <ShieldCheck size={14} /> Acknowledge
              </button>
            )}
          </div>
        </ModalShell>
      )}

      {/* ── Purge modal (irreversible) ── */}
      {purgeTarget && (
        <ModalShell title="Permanently delete organization" onClose={() => setPurgeTarget(null)}>
          <p className="text-sm text-gray-700">
            This <strong className="text-rose-700">permanently</strong> erases <strong>{purgeTarget.name}</strong> and every
            order, payment, and audit record it owns. This cannot be undone. Consider <em>Archive</em> instead if you may need the data.
          </p>
          <p className="text-sm mt-3">Type the organization name <code className="bg-gray-100 px-1 rounded">{purgeTarget.name}</code> to confirm:</p>
          <input className={inputClass + ' w-full mt-1'} value={purgeText} onChange={(e) => setPurgeText(e.target.value)} />
          <div className="flex justify-end gap-2 mt-4">
            <button className={ghostButton} onClick={() => setPurgeTarget(null)}>Cancel</button>
            <button className={dangerButton} disabled={busy || purgeText !== purgeTarget.name} onClick={submitPurge}>
              <Trash2 size={14} /> Delete permanently
            </button>
          </div>
        </ModalShell>
      )}

      {/* ── Payment modal ── */}
      {payTarget && (
        <ModalShell title={`Record payment — ${payTarget.name}`} onClose={() => setPayTarget(null)}>
          <p className="text-sm text-gray-600">Recording a payment extends the paid-through date and restores the account to ACTIVE.</p>
          <div className="grid grid-cols-2 gap-3 mt-3">
            <Field label="Amount (USD)"><input type="number" min="0" step="0.01" className={inputClass} value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} /></Field>
            <Field label="Months covered"><input type="number" min="1" step="1" className={inputClass} value={payForm.months} onChange={(e) => setPayForm({ ...payForm, months: e.target.value })} /></Field>
            <Field label="Method">
              <select className={inputClass} value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}>
                {['BANK_TRANSFER', 'CARD', 'CASH', 'PAYPAL', 'OTHER'].map((m) => <option key={m}>{m}</option>)}
              </select>
            </Field>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button className={ghostButton} onClick={() => setPayTarget(null)}>Cancel</button>
            <button className={primaryButton} disabled={busy || !Number(payForm.amount)} onClick={submitPayment}>Record payment</button>
          </div>
        </ModalShell>
      )}

      {/* ── Add user modal ── */}
      {userModal && (
        <ModalShell title="Add user account" onClose={() => setUserModal(false)}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name"><input className={inputClass} value={userForm.name} onChange={(e) => setUserForm({ ...userForm, name: e.target.value })} /></Field>
            <Field label="Email"><input type="email" className={inputClass} value={userForm.email} onChange={(e) => setUserForm({ ...userForm, email: e.target.value })} /></Field>
            {/* Masked like any other credential, but the operator can reveal it -
                which is what typing it out to someone over the phone needs. */}
            <Field label="Temp password" hint="min 8 chars"><PasswordField autoComplete="new-password" className={inputClass} value={userForm.password} onChange={(e) => setUserForm({ ...userForm, password: e.target.value })} /></Field>
            <Field label="Role">
              <select className={inputClass} value={userForm.role} onChange={(e) => setUserForm({ ...userForm, role: e.target.value })}>
                {['OWNER', 'ADMIN', 'MANAGER', 'CASHIER'].map((r) => <option key={r}>{r}</option>)}
              </select>
            </Field>
            <Field label="Organization">
              <select className={inputClass} value={userForm.organizationId} onChange={(e) => setUserForm({ ...userForm, organizationId: e.target.value })}>
                <option value="">Select…</option>
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </Field>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button className={ghostButton} onClick={() => setUserModal(false)}>Cancel</button>
            <button className={primaryButton} disabled={busy || !userForm.name || !userForm.email || userForm.password.length < 8 || !userForm.organizationId} onClick={submitUser}>Create user</button>
          </div>
        </ModalShell>
      )}
    </div>
  );
}

/**
 * Same contract as GlobalUi's `call`, but it keeps the response envelope instead of
 * unwrapping `data`, so a list route's `meta` (total, nextCursor) survives to the
 * header counters. Only needed where the count itself is the information.
 */
async function callWithMeta(fn: () => Promise<any>, setError: (m: string | null) => void): Promise<any> {
  try {
    setError(null);
    const res = await fn();
    if (res && res.success === false) setError(res.message || 'Request failed');
    return res ?? null;
  } catch (e) {
    setError(e instanceof Error ? e.message : String(e));
    return null;
  }
}

function ActionBtn({ onClick, icon: Icon, label, danger }: { onClick: () => void; icon: any; label: string; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      title={label}
      aria-label={label}
      className={
        'inline-flex items-center gap-1 rounded px-2 py-1 text-xs border transition-colors ' +
        (danger ? 'border-rose-200 text-rose-700 hover:bg-rose-50' : 'border-gray-200 text-gray-700 hover:bg-gray-50')
      }
    >
      <Icon size={13} /> {label}
    </button>
  );
}

function ModalShell({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className={'w-full rounded-lg bg-white shadow-xl max-h-[90vh] overflow-auto ' + (wide ? 'max-w-3xl' : 'max-w-lg')} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 className="font-semibold">{title}</h3>
          <button className="text-gray-400 hover:text-gray-700" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}
