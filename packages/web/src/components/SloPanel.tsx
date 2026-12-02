import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import {
  AlertTriangle, CheckCircle2, CircleDollarSign, Clock, Gauge, RefreshCw, ServerCrash,
  Activity, Ban, FileWarning,
} from 'lucide-react';

/**
 * Reliability console (§39 / SLA). Everything on this panel is measured: the
 * numbers come from the SliSample ledger and the SloSnapshot rollups the
 * scheduler maintains, so the uptime figure the pricing page quotes is either
 * backed by data or the panel says there is no data yet.
 *
 * Platform-operator scoped: /api/slo requires SUPER_ADMIN, so a tenant session
 * gets a 403 and this renders an explanatory card rather than an error toast.
 */

type WindowDays = 7 | 30;

const STATUS_STYLE: Record<string, string> = {
  HEALTHY: 'bg-emerald-100 text-emerald-800',
  WATCH: 'bg-sky-100 text-sky-800',
  AT_RISK: 'bg-amber-100 text-amber-800',
  BREACHED: 'bg-rose-100 text-rose-800',
};

const SLI_LABEL: Record<string, string> = {
  availability: 'Availability',
  latency_p95: 'Latency p95',
  payment_success: 'Payment success',
  probe_availability: 'Outside-in availability',
};

const pct = (n: any, digits = 3) => (Number.isFinite(Number(n)) ? `${(Number(n) * 100).toFixed(digits)}%` : '—');
const ms = (n: any) => (n == null ? '—' : `${Math.round(Number(n))} ms`);
const when = (t: any) => (t ? new Date(Number(t)).toLocaleString() : '—');

function Bar({ ratio, tone }: { ratio: number; tone: string }) {
  const width = Math.max(0, Math.min(100, (Number(ratio) || 0) * 100));
  return (
    <div className="h-2 w-full rounded bg-gray-100 overflow-hidden">
      <div className={`h-full ${tone}`} style={{ width: `${width}%` }} />
    </div>
  );
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="bg-white rounded-lg border p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3 className="text-sm font-semibold text-gray-700">{title}</h3>
        {right}
      </div>
      {children}
    </div>
  );
}

function KV({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <div className="flex justify-between text-sm py-1 border-b last:border-0" title={title}>
      <span className="text-gray-500">{k}</span>
      <span className="font-medium text-gray-800 text-end">{v}</span>
    </div>
  );
}

export default function SloPanel() {
  const [slo, setSlo] = useState<any>(null);
  const [live, setLive] = useState<any>(null);
  const [latency, setLatency] = useState<any>(null);
  const [incidents, setIncidents] = useState<any[]>([]);
  const [probes, setProbes] = useState<any>(null);
  const [credits, setCredits] = useState<any>(null);
  const [windowDays, setWindowDays] = useState<WindowDays>(30);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ severity: 'SEV2', summary: '', cause: '', slaCreditEligible: true });

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [s, l, lat, inc, pr, cr] = await Promise.all([
        api.getSlo(),
        api.getSloObservability().catch(() => null),
        api.getSloLatency(7).catch(() => null),
        api.getIncidents(25).catch(() => ({ data: [] })),
        api.getProbeSummary(24).catch(() => null),
        api.getSlaCredits().catch(() => null),
      ]);
      setSlo(s.data);
      setLive(l?.data ?? null);
      setLatency(lat?.data ?? null);
      setIncidents(Array.isArray(inc?.data) ? inc.data : []);
      setProbes(pr?.data ?? null);
      setCredits(cr?.data ?? null);
      setDenied(false);
    } catch (e: any) {
      if (e?.status === 403) setDenied(true);
      else setError(e?.message || 'Could not load reliability data');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // One refresh per minute keeps the burn-rate view honest without hammering
    // the API; the scheduler writes samples on the same cadence.
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [load]);

  const snapshots = useMemo(
    () => (slo?.snapshots || []).filter((s: any) => s.windowDays === windowDays),
    [slo, windowDays],
  );
  const targets: any[] = slo?.targets || [];
  const openIncidents = incidents.filter((i) => !i.endedAt);

  const reportIncident = async () => {
    if (form.summary.trim().length < 3) return setError('A one-line summary is required');
    setBusy(true);
    try {
      await api.createIncident({
        startedAt: new Date().toISOString(),
        severity: form.severity,
        summary: form.summary.trim(),
        cause: form.cause.trim() || undefined,
        slaCreditEligible: form.slaCreditEligible,
      });
      setForm({ ...form, summary: '', cause: '' });
      await load();
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Could not record the incident');
    } finally {
      setBusy(false);
    }
  };

  const endIncident = async (id: string) => {
    setBusy(true);
    try {
      await api.endIncident(id);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Could not close the incident');
    } finally {
      setBusy(false);
    }
  };

  // Credit proposals run against a whole calendar month, which is what the SLA
  // measures; default to the month that just closed.
  const proposePeriod = useMemo(() => {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return { start: start.toISOString(), end: end.toISOString(), label: start.toISOString().slice(0, 7) };
  }, []);

  const proposeCredits = async () => {
    setBusy(true);
    try {
      const res = await api.proposeSlaCredits({ periodStart: proposePeriod.start, periodEnd: proposePeriod.end });
      const d = res?.data || {};
      setError(null);
      setNotice(`Credits for ${proposePeriod.label}: ${d.created ?? 0} proposed, ${d.skipped ?? 0} already met.`);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Could not propose credits');
    } finally {
      setBusy(false);
    }
  };

  const setCreditStatus = async (id: string, status: string) => {
    setBusy(true);
    try {
      await api.setSlaCreditStatus(id, status);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Could not update the credit');
    } finally {
      setBusy(false);
    }
  };

  if (denied) {
    return (
      <div className="bg-white rounded-lg border p-6 text-center">
        <Ban size={22} className="mx-auto text-gray-400 mb-2" />
        <h3 className="text-sm font-semibold text-gray-700">Reliability is measured platform-wide</h3>
        <p className="text-sm text-gray-500 mt-1 max-w-xl mx-auto">
          Service levels, error budgets and SLA credits describe the platform as a whole, so they are maintained by
          platform operators. Your own uptime evidence is the health and latency data on the Observability tab, and the
          service-credit terms that apply to your plan are in the Service Level Agreement.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex gap-1 bg-gray-100 p-1 rounded-lg">
          {[7, 30].map((d) => (
            <button
              key={d}
              onClick={() => setWindowDays(d as WindowDays)}
              className={`px-3 py-1 rounded-md text-sm ${windowDays === d ? 'bg-white shadow text-blue-700 font-medium' : 'text-gray-600'}`}
            >
              {d}-day
            </button>
          ))}
        </div>
        <div className="text-xs text-gray-500 flex items-center gap-1">
          <Clock size={13} />
          {slo?.measuredAt ? `Rolled up ${when(slo.measuredAt)}` : 'No rollup recorded yet — the scheduler writes one hourly'}
        </div>
        <button onClick={() => void load()} className="ml-auto flex items-center gap-2 px-3 py-2 bg-gray-100 rounded-lg text-sm hover:bg-gray-200">
          <RefreshCw size={16} className={busy ? 'animate-spin' : ''} /> Reload
        </button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-2 rounded-lg text-sm">{error}</div>
      )}
      {notice && (
        <div className="bg-blue-50 border border-blue-200 text-blue-700 px-4 py-2 rounded-lg text-sm">{notice}</div>
      )}

      {(slo?.alerts || []).length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-1">
          <div className="flex items-center gap-2 text-amber-800 text-sm font-semibold">
            <AlertTriangle size={16} /> Burn-rate alerts firing
          </div>
          {slo.alerts.map((a: any) => (
            <div key={a.name} className="text-xs text-amber-800">
              <span className={`inline-block mr-2 px-2 py-0.5 rounded ${a.severity === 'critical' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'}`}>
                {a.severity}
              </span>
              {a.summary}
            </div>
          ))}
        </div>
      )}

      {snapshots.length === 0 ? (
        <div className="bg-white rounded-lg border p-6 text-sm text-gray-500">
          <Gauge size={18} className="inline mr-2 text-gray-400" />
          No SLO snapshots for this window yet. Samples are collected every minute and rolled up hourly, so a freshly
          deployed platform legitimately shows nothing here for the first hour.
        </div>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {snapshots.map((s: any) => {
            const target = targets.find((t) => t.sli === s.sli);
            const remaining = Number(s.budgetRemainingRatio ?? 0);
            const tone = remaining <= 0 ? 'bg-rose-500' : remaining < 0.25 ? 'bg-amber-500' : 'bg-emerald-500';
            return (
              <Card
                key={`${s.sli}:${s.windowDays}`}
                title={SLI_LABEL[s.sli] || s.sli}
                right={<span className={`text-xs px-2 py-0.5 rounded ${STATUS_STYLE[s.status] || 'bg-gray-100 text-gray-600'}`}>{s.status}</span>}
              >
                <div className="flex items-end justify-between mb-2">
                  <div>
                    <div className="text-2xl font-bold">{pct(s.ratio)}</div>
                    <div className="text-xs text-gray-500">objective {pct(s.objective || target?.objective)}</div>
                  </div>
                  <div className="text-right text-xs text-gray-500">
                    <div>{s.totalEvents} events</div>
                    <div className={s.badEvents > 0 ? 'text-rose-600' : ''}>{s.badEvents} bad</div>
                    {s.sli === 'latency_p95' && <div>p95 {ms(s.p95Ms)}</div>}
                  </div>
                </div>
                <div className="text-xs text-gray-500 mb-1">Error budget remaining</div>
                <Bar ratio={remaining} tone={tone} />
                <div className="flex justify-between text-xs text-gray-500 mt-1">
                  <span>{pct(remaining, 1)} left of {pct(s.budgetTotalRatio, 2)}</span>
                  <span>
                    burn 1h {Number(s.burnRateShort ?? 0).toFixed(2)}× · 6h {Number(s.burnRateLong ?? 0).toFixed(2)}×
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-4">
        <Card title="Live request path" right={<Activity size={14} className="text-gray-400" />}>
          {live ? (
            <>
              <KV k="In flight" v={live.http?.inFlight} />
              <KV k="p95 (this replica)" v={ms(live.http?.p95LatencyMs)} />
              <KV k="Event-loop lag" v={ms(live.http?.eventLoopDelayMs)} />
              <KV k="Measured (eligible) requests" v={live.http?.measurement?.eligible ?? '—'} />
              <KV
                k="Refused by rate limiting (excluded)"
                v={live.http?.throttledTotal}
              />
              <KV k="Server errors" v={<span className={live.http?.errorsTotal > 0 ? 'text-rose-600' : ''}>{live.http?.errorsTotal}</span>} />
              <KV
                k="Monitoring traffic (excluded)"
                v={live.http?.probeTotal}
                title="Incoming health/readiness/metrics calls and scrapes. Per the SLA they are not part of any ratio."
              />
              <KV k="Process uptime" v={`${Math.round(live.uptimeSeconds || 0)}s`} />
            </>
          ) : (
            <div className="text-sm text-gray-400">No live counters from this replica yet.</div>
          )}
          {latency && (
            <div className="mt-3 pt-3 border-t text-xs text-gray-500">
              Window p95 across all replicas: <span className="font-medium text-gray-800">{ms(latency.p95)}</span> · p50{' '}
              {ms(latency.p50)} · p99 {ms(latency.p99)} ({latency.samples} samples)
            </div>
          )}
        </Card>

        <Card title="Outside-in monitoring" right={<ServerCrash size={14} className="text-gray-400" />}>
          {probes && probes.total > 0 ? (
            <>
              <KV k="Reachability (24h)" v={<span className={probes.stale ? 'text-amber-600' : ''}>{pct(probes.availability)}</span>} />
              <KV k="Probe latency p50 / p95" v={`${ms(probes.p50Ms)} / ${ms(probes.p95Ms)}`} />
              <KV k="Last probe" v={when(probes.lastProbeAt)} />
              <KV k="Probes in window" v={`${probes.ok} ok / ${probes.total}`} />
              {probes.stale && (
                <div className="mt-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
                  No probe has reported for {probes.minutesSinceLastProbe} minutes. Inside the perimeter everything may
                  look healthy while the public internet sees nothing — check that the outside-in runner is still scheduled.
                </div>
              )}
              {probes.regions?.length > 0 && (
                <div className="mt-2 text-xs text-gray-500">
                  {probes.regions.map((r: any) => (
                    <span key={r.region} className="mr-2 inline-block">
                      {r.region}: {r.ok}/{r.total}
                    </span>
                  ))}
                </div>
              )}
              {probes.recentFailures?.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {probes.recentFailures.slice(0, 5).map((f: any, i: number) => (
                    <li key={i} className="text-xs bg-rose-50 border border-rose-100 rounded px-2 py-1">
                      {when(f.at)} · {f.region} · {f.error || 'failed checks'}
                      {(f.failedChecks || []).map((c: any) => (
                        <span key={c.name} className="block text-rose-700">— {c.name}: {c.detail}</span>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div className="text-sm text-gray-400">
              No external probe results yet. <code className="text-xs">scripts/outside-in.mjs</code> posts them from
              outside the perimeter on a schedule.
            </div>
          )}
        </Card>
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        <Card
          title={`Incidents (${openIncidents.length} open)`}
          right={<FileWarning size={14} className="text-gray-400" />}
        >
          <div className="space-y-2 max-h-56 overflow-auto">
            {incidents.map((i) => (
              <div key={i.id} className="text-xs border rounded p-2 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium text-gray-800 truncate">{i.summary}</div>
                  <div className="text-gray-500">
                    {i.severity} · started {new Date(i.startedAt).toLocaleString()}
                    {i.endedAt ? ` · ${Math.round((i.durationMs || 0) / 60000)} min` : ''}
                    {i.slaCreditEligible ? ' · credit eligible' : ''}
                  </div>
                  {i.cause && <div className="text-gray-500 truncate">cause: {i.cause}</div>}
                </div>
                {!i.endedAt && (
                  <button onClick={() => void endIncident(i.id)} className="shrink-0 px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100">
                    End
                  </button>
                )}
              </div>
            ))}
            {incidents.length === 0 && <div className="text-sm text-gray-400">No incidents recorded.</div>}
          </div>

          <div className="mt-3 pt-3 border-t space-y-2">
            <div className="flex gap-2">
              <select
                value={form.severity}
                onChange={(e) => setForm({ ...form, severity: e.target.value })}
                className="border rounded px-2 py-1.5 text-sm"
              >
                {['SEV1', 'SEV2', 'SEV3', 'SEV4'].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              <input
                value={form.summary}
                onChange={(e) => setForm({ ...form, summary: e.target.value })}
                placeholder="What is happening?"
                className="flex-1 border rounded px-2 py-1.5 text-sm"
              />
            </div>
            <div className="flex gap-2">
              <input
                value={form.cause}
                onChange={(e) => setForm({ ...form, cause: e.target.value })}
                placeholder="Cause (optional)"
                className="flex-1 border rounded px-2 py-1.5 text-sm"
              />
              <label className="flex items-center gap-1 text-xs text-gray-600 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={form.slaCreditEligible}
                  onChange={(e) => setForm({ ...form, slaCreditEligible: e.target.checked })}
                />
                credit eligible
              </label>
              <button onClick={() => void reportIncident()} disabled={busy} className="px-3 py-1.5 rounded bg-blue-600 text-white text-sm disabled:opacity-50">
                Report
              </button>
            </div>
          </div>
        </Card>

        <Card title="SLA service credits" right={<CircleDollarSign size={14} className="text-gray-400" />}>
          <div className="text-xs text-gray-500 mb-2">
            A credit is proposed from the availability actually measured in a closed calendar month, against the ladder
            published in the SLA — never from a guess.
          </div>
          <ul className="text-xs text-gray-600 space-y-0.5 mb-3">
            {(credits?.ladder || []).map((t: any) => (
              <li key={t.label}>
                <span className="font-medium">{pct(t.minAvailability, 1)}+</span> → {t.creditRatio === 0 ? 'no credit' : `${Math.round(t.creditRatio * 100)}% credit`}
              </li>
            ))}
          </ul>
          <div className="space-y-1 max-h-40 overflow-auto">
            {(credits?.credits || []).map((c: any) => (
              <div key={c.id} className="text-xs border rounded px-2 py-1 flex items-center justify-between gap-2">
                <span className="truncate">
                  {String(c.organizationId).slice(0, 8)}… · {new Date(c.periodStart).toISOString().slice(0, 7)} ·{' '}
                  {pct(c.availability, 2)} · ${Number(c.creditAmount).toFixed(2)} of ${Number(c.feeBasis).toFixed(2)}
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <span className={`px-1.5 py-0.5 rounded ${c.status === 'APPLIED' ? 'bg-emerald-100 text-emerald-700' : c.status === 'WAIVED' ? 'bg-gray-100 text-gray-600' : 'bg-amber-100 text-amber-700'}`}>
                    {c.status}
                  </span>
                  {c.status === 'PROPOSED' && (
                    <>
                      <button onClick={() => void setCreditStatus(c.id, 'APPLIED')} className="text-emerald-700 hover:underline">apply</button>
                      <button onClick={() => void setCreditStatus(c.id, 'WAIVED')} className="text-gray-500 hover:underline">waive</button>
                    </>
                  )}
                </span>
              </div>
            ))}
            {(credits?.credits || []).length === 0 && (
              <div className="text-sm text-gray-400 flex items-center gap-1">
                <CheckCircle2 size={14} className="text-emerald-500" /> No credits due — every measured month met the objective.
              </div>
            )}
          </div>
          <button onClick={() => void proposeCredits()} disabled={busy} className="mt-3 px-3 py-1.5 rounded bg-blue-600 text-white text-sm disabled:opacity-50">
            Propose credits for {proposePeriod.label}
          </button>
        </Card>
      </div>
    </div>
  );
}
