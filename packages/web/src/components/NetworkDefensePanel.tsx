import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { governor } from '../api/rateControl';
import {
  Activity, Ban, Copy, PlayCircle, RefreshCw, ShieldAlert, ShieldOff, Users, Download,
} from 'lucide-react';

/**
 * Network-defense console (§37). The money path has /api/fraud; this is the
 * tier beneath it — who is knocking, what the detectors concluded, what the
 * adaptive limiter is currently allowing each address to do, and the blocklist
 * the edge is fed from.
 *
 * Platform-operator scoped: /api/security requires SUPER_ADMIN, so a tenant
 * session gets a 403 and this renders an explanatory card rather than a crash.
 */

const LEVEL_STYLE: Record<string, string> = {
  LOW: 'bg-gray-100 text-gray-600',
  SUSPECT: 'bg-amber-100 text-amber-800',
  THROTTLE: 'bg-orange-100 text-orange-800',
  BLOCKED: 'bg-rose-100 text-rose-800',
};

const SEV_STYLE: Record<string, string> = {
  LOW: 'bg-gray-100 text-gray-600',
  MEDIUM: 'bg-amber-100 text-amber-700',
  HIGH: 'bg-orange-100 text-orange-700',
  CRITICAL: 'bg-rose-100 text-rose-700',
};

const when = (t: any) => (t ? new Date(Number(t)).toLocaleString() : '—');
const mins = (msValue: number) => `${Math.round(msValue / 60_000)} min`;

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

function KV({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex justify-between text-sm py-1 border-b last:border-0">
      <span className="text-gray-500">{k}</span>
      <span className="font-medium text-gray-800 text-end">{v}</span>
    </div>
  );
}

function Stat({ label, value, tone = 'text-gray-900' }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div className="bg-white rounded-lg border p-4">
      <div className="text-sm text-gray-500">{label}</div>
      <div className={`text-2xl font-bold ${tone}`}>{value}</div>
    </div>
  );
}

export default function NetworkDefensePanel() {
  const [overview, setOverview] = useState<any>(null);
  const [config, setConfig] = useState<any>(null);
  const [verdicts, setVerdicts] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const [blocklist, setBlocklist] = useState<any>(null);
  const [hours, setHours] = useState(6);
  const [levelFilter, setLevelFilter] = useState('');
  const [banIp, setBanIp] = useState('');
  const [banLevel, setBanLevel] = useState('BLOCKED');
  const [banNote, setBanNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [ov, cfg, vd, al, bl] = await Promise.all([
        api.getSecurityOverview(hours),
        api.getSecurityConfig().catch(() => null),
        api.getIpVerdicts(levelFilter ? { level: levelFilter } : undefined).catch(() => ({ data: [] })),
        api.getAnomalyAlerts({ status: 'OPEN' }).catch(() => ({ data: [] })),
        api.getEdgeBlocklist(1000).catch(() => null),
      ]);
      setOverview(ov.data);
      setConfig(cfg?.data ?? null);
      setVerdicts(Array.isArray(vd?.data) ? vd.data : []);
      setAlerts(Array.isArray(al?.data) ? al.data : []);
      setBlocklist(bl?.data ?? null);
      setDenied(false);
      setError(null);
    } catch (e: any) {
      if (e?.status === 403) setDenied(true);
      else if (e?.status === 429) setError(`Throttled by the platform itself — retry in ${e.retryAfterSeconds ?? 30}s.`);
      else setError(e?.message || 'Could not load network defense data');
    } finally {
      setBusy(false);
    }
  }, [hours, levelFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      setNotice(ok);
      setError(null);
      await load();
    } catch (e: any) {
      setError(e?.message || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const copyBlocklist = async () => {
    const text = await api.getEdgeBlocklistText(1000);
    if (text == null) return setError('The blocklist export is not visible to this session.');
    try {
      await navigator.clipboard.writeText(text);
      setNotice('CIDR list copied — feed it to the AWS WAF IP set (scripts/sync-ip-blocklist.mjs does this automatically).');
    } catch {
      setNotice(`Blocklist (${text.split('\n').filter(Boolean).length} entries):\n${text}`);
    }
  };

  if (denied) {
    return (
      <div className="bg-white rounded-lg border p-6 text-center">
        <ShieldOff size={22} className="mx-auto text-gray-400 mb-2" />
        <h3 className="text-sm font-semibold text-gray-700">Network defense is run by the platform</h3>
        <p className="text-sm text-gray-500 mt-1 max-w-xl mx-auto">
          IP telemetry, anomaly verdicts and the edge blocklist span every tenant, so only platform operators can read
          or change them. What protects your own store is already in force: the adaptive ceiling applied to every
          address, and the payment-fraud alerts on this page.
        </p>
      </div>
    );
  }

  const throttledHere = governor.snapshot();

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))} className="border rounded px-2 py-1.5 text-sm">
          {[1, 6, 24, 72].map((h) => <option key={h} value={h}>last {h}h</option>)}
        </select>
        <select value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)} className="border rounded px-2 py-1.5 text-sm">
          <option value="">Elevated verdicts</option>
          {['LOW', 'SUSPECT', 'THROTTLE', 'BLOCKED'].map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
        <button onClick={() => void load()} className="flex items-center gap-2 px-3 py-2 bg-gray-100 rounded-lg text-sm hover:bg-gray-200">
          <RefreshCw size={16} className={busy ? 'animate-spin' : ''} /> Refresh
        </button>
        <button
          onClick={() => void act(() => api.runNetworkDetection(), 'Detection pass complete.')}
          disabled={busy}
          className="flex items-center gap-2 px-3 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50"
        >
          <PlayCircle size={16} /> Run detection now
        </button>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-2 rounded-lg text-sm">{error}</div>}
      {notice && <div className="bg-blue-50 border border-blue-200 text-blue-700 px-4 py-2 rounded-lg text-sm whitespace-pre-line">{notice}</div>}

      {throttledHere.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-800 flex items-center gap-2">
          <Activity size={14} /> This browser is currently backing off for:{' '}
          {throttledHere.map((w) => `${w.key} (${Math.round((w.cooldownUntil - Date.now()) / 1000)}s)`).join(', ')}
        </div>
      )}

      {overview && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat label="Distinct addresses" value={overview.ips ?? 0} />
          <Stat label="Requests" value={overview.requests ?? 0} />
          <Stat label="Throttled" value={overview.throttled ?? 0} tone={(overview.throttled ?? 0) > 0 ? 'text-amber-600' : 'text-gray-900'} />
          <Stat label="Blocked now" value={overview.blocked ?? 0} tone={(overview.blocked ?? 0) > 0 ? 'text-rose-600' : 'text-gray-900'} />
          <Stat label="Suspect / throttled" value={overview.suspect ?? 0} />
          <Stat label="Open anomalies" value={overview.openAlerts ?? 0} tone={(overview.openAlerts ?? 0) > 0 ? 'text-rose-600' : 'text-gray-900'} />
          <Stat label="Login failures" value={overview.loginFailures ?? 0} />
          <Stat label="Scanner probes" value={overview.scanProbes ?? 0} />
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-4">
        <Card title="Live policy" right={<ShieldAlert size={14} className="text-gray-400" />}>
          {config ? (
            <>
              <KV k="Adaptive ceiling" v={config.adaptive?.enabled ? 'ON' : 'off'} />
              <KV k="Automatic blocking" v={overview?.autoBlockEnabled ? 'ON' : 'off (verdicts only)'} />
              <KV k="Throttle share (window)" v={`${((overview?.throttleShare || 0) * 100).toFixed(2)}%`} />
              <KV k="Ceiling multipliers" v={Object.entries(config.levelCeiling || {}).map(([k, v]) => `${k} ${v}`).join(' · ')} />
              <KV k="Escalate at score" v={`suspect ${config.escalation?.suspectScore} · throttle ${config.escalation?.throttleScore} · block ${config.escalation?.blockScore}`} />
              <KV k="Score half-life" v={mins(config.escalation?.halfLifeMs || 0)} />
              <KV k="Block duration" v={mins(config.escalation?.blockMs || 0)} />
              <KV k="Hits before escalate" v={`${config.escalation?.hitsToThrottle} to throttle · ${config.escalation?.hitsToBlock} to block`} />
              <KV k="Brute force" v={`${config.anomaly?.bruteForceFails} failures (≥${config.anomaly?.bruteForceFailsPerMin}/min)`} />
              <KV k="Credential spread" v={`${config.anomaly?.spreadAccounts} accounts from one address`} />
              <KV k="Distributed guessing" v={`${config.anomaly?.distributedGuessIps} addresses on one account`} />
              <KV k="Traffic burst" v={`≥${config.anomaly?.burstMinRequests} req/min at ${config.anomaly?.burstSigma}σ`} />
              <KV k="Load reference" v={`in-flight ${config.adaptive?.capacity}, event-loop budget ${config.adaptive?.eventLoopBudgetMs} ms`} />
            </>
          ) : (
            <div className="text-sm text-gray-400">Policy not readable for this session.</div>
          )}
        </Card>

        <Card
          title={`Edge blocklist (${blocklist?.count ?? 0} CIDRs)`}
          right={
            <div className="flex gap-2">
              <button onClick={() => void copyBlocklist()} className="flex items-center gap-1 text-xs px-2 py-1 rounded border hover:bg-gray-50">
                <Copy size={12} /> Copy
              </button>
              <a
                href="/api/security/blocklist.txt"
                className="flex items-center gap-1 text-xs px-2 py-1 rounded border hover:bg-gray-50"
                title="Requires a platform-operator session"
              >
                <Download size={12} /> .txt
              </a>
            </div>
          }
        >
          <p className="text-xs text-gray-500 mb-2">
            Only addresses still inside a block window, or held by a manual verdict, are exported — an expired automated
            block must not silently become a permanent one at the edge.
          </p>
          <KV k="Exported entries" v={blocklist?.count ?? 0} />
          <KV k="Entry cap" v={blocklist?.cap ?? '—'} />
          <KV k="Truncated at cap" v={blocklist?.truncated ? 'YES — raise the cap or shorten the window' : 'no'} />
          <div className="mt-2 text-xs text-gray-500">
            <Users size={12} className="inline mr-1" />
            <code>scripts/sync-ip-blocklist.mjs</code> pushes this list to the AWS WAF IP set so the volume is dropped
            before it reaches the application tier.
          </div>
          {(blocklist?.cidrs || []).length > 0 && (
            <pre className="mt-2 text-[11px] bg-gray-50 border rounded p-2 max-h-32 overflow-auto">
              {blocklist.cidrs.slice(0, 20).join('\n')}
              {blocklist.cidrs.length > 20 ? `\n… ${blocklist.cidrs.length - 20} more` : ''}
            </pre>
          )}
        </Card>
      </div>

      <Card title={`Standing verdicts (${verdicts.length})`} right={<Ban size={14} className="text-gray-400" />}>
        {verdicts.length === 0 ? (
          <div className="text-sm text-gray-400">No address currently holds an elevated verdict.</div>
        ) : (
          <div className="overflow-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="py-1 pr-2">Address</th>
                  <th className="py-1 pr-2">Level</th>
                  <th className="py-1 pr-2">Score</th>
                  <th className="py-1 pr-2">Hits</th>
                  <th className="py-1 pr-2">Ceiling</th>
                  <th className="py-1 pr-2">Source</th>
                  <th className="py-1 pr-2">Until</th>
                  <th className="py-1 pr-2">Last seen</th>
                  <th className="py-1" />
                </tr>
              </thead>
              <tbody>
                {verdicts.map((v) => (
                  <tr key={v.ip} className="border-b last:border-0">
                    <td className="py-1 pr-2 font-mono">{v.ip}</td>
                    <td className="py-1 pr-2">
                      <span className={`px-1.5 py-0.5 rounded ${LEVEL_STYLE[v.level] || ''}`}>{v.level}</span>
                    </td>
                    <td className="py-1 pr-2">{v.score}</td>
                    <td className="py-1 pr-2">{v.hits}</td>
                    <td className="py-1 pr-2">{Math.round((v.ceilingRatio ?? 1) * 100)}%</td>
                    <td className="py-1 pr-2">{v.manual ? 'manual' : v.autoBlocked ? 'auto-block' : 'automated'}</td>
                    <td className="py-1 pr-2">{when(v.blockedUntil)}</td>
                    <td className="py-1 pr-2">{when(v.lastSeenAt)}</td>
                    <td className="py-1 text-right whitespace-nowrap">
                      {v.level !== 'BLOCKED' && (
                        <button
                          onClick={() => void act(() => api.banIp(v.ip, { level: 'BLOCKED', note: 'operator block from console' }), `${v.ip} blocked.`)}
                          className="text-rose-700 hover:underline mr-2"
                        >
                          block
                        </button>
                      )}
                      <button
                        onClick={() => void act(() => api.clearIpVerdict(v.ip), `Verdict cleared for ${v.ip}.`)}
                        className="text-gray-600 hover:underline"
                      >
                        clear
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="mt-3 pt-3 border-t flex flex-wrap gap-2 items-center">
          <input
            value={banIp}
            onChange={(e) => setBanIp(e.target.value)}
            placeholder="203.0.113.7 or 203.0.113.0/24"
            className="border rounded px-2 py-1.5 text-sm min-w-[220px]"
          />
          <select value={banLevel} onChange={(e) => setBanLevel(e.target.value)} className="border rounded px-2 py-1.5 text-sm">
            {['SUSPECT', 'THROTTLE', 'BLOCKED', 'LOW'].map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          <input
            value={banNote}
            onChange={(e) => setBanNote(e.target.value)}
            placeholder="Reason (recorded in the audit trail)"
            className="border rounded px-2 py-1.5 text-sm flex-1 min-w-[200px]"
          />
          <button
            onClick={() => {
              const ip = banIp.trim();
              if (!ip) return setError('Enter an address or CIDR first.');
              void act(
                () => api.banIp(ip, { level: banLevel, note: banNote || undefined, untilMs: banLevel === 'BLOCKED' ? 60 * 60_000 : undefined }),
                `${ip} set to ${banLevel}.`,
              );
              setBanIp('');
              setBanNote('');
            }}
            disabled={busy}
            className="px-3 py-1.5 rounded bg-rose-600 text-white text-sm hover:bg-rose-700 disabled:opacity-50"
          >
            Apply verdict
          </button>
        </div>
        <p className="text-[11px] text-gray-400 mt-2">
          A manual verdict outranks every automated calculation and keeps its ceiling until it is cleared, so an
          operator decision is never silently overwritten by the next detection pass.
        </p>
      </Card>

      <Card title={`Anomaly alerts (${alerts.length} open)`} right={<ShieldAlert size={14} className="text-gray-400" />}>
        {alerts.length === 0 ? (
          <div className="text-sm text-gray-400">Nothing open — the detectors have run and found no pattern.</div>
        ) : (
          <ul className="space-y-2">
            {alerts.map((a) => (
              <li key={a.id} className="border rounded p-2 text-xs flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-gray-800">{a.rule.replace(/_/g, ' ')}</span>
                    <span className={`px-1.5 py-0.5 rounded ${SEV_STYLE[a.severity] || ''}`}>{a.severity}</span>
                    <span className="text-gray-500">score {a.score}</span>
                    {a.autoAction && a.autoAction !== 'NONE' && (
                      <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-100">
                        auto {a.autoAction.toLowerCase()}
                      </span>
                    )}
                  </div>
                  <div className="text-gray-600 mt-1">{a.message}</div>
                  <div className="text-gray-400 mt-0.5">
                    {a.ip ? `${a.ip} · ` : ''}
                    {a.account ? `account ${a.account} · ` : ''}
                    {a.country ? `${a.country} · ` : ''}
                    {new Date(a.createdAt).toLocaleString()}
                  </div>
                </div>
                <button
                  onClick={() => void act(() => api.resolveAnomaly(a.id), 'Alert resolved.')}
                  className="shrink-0 px-2 py-1 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100"
                >
                  Resolve
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {overview?.topOffenders?.length > 0 && (
        <Card title="Highest-signal addresses in the window">
          <table className="min-w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500 border-b">
                <th className="py-1 pr-2">Address</th>
                <th className="py-1 pr-2">Requests</th>
                <th className="py-1 pr-2">Login failures</th>
                <th className="py-1 pr-2">Throttled</th>
                <th className="py-1">Signal score</th>
              </tr>
            </thead>
            <tbody>
              {overview.topOffenders.map((t: any) => (
                <tr key={t.ip} className="border-b last:border-0">
                  <td className="py-1 pr-2 font-mono">{t.ip}</td>
                  <td className="py-1 pr-2">{t.requests}</td>
                  <td className="py-1 pr-2">{t.loginFailures}</td>
                  <td className="py-1 pr-2">{t.rateLimited}</td>
                  <td className="py-1">{t.score}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
