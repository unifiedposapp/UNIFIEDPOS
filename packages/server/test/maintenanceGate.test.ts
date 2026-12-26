import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── THE PLATFORM OFF SWITCH ─────────────────────────────────────────────────
// "Can the operator turn the whole product off?" is only useful if turning it off
// (a) needs no restart, (b) cannot strand the operator or the watchdog, and (c) is
// attributable. These suites cover the gate that blocks tenant traffic and the
// stored state behind it — with the database mocked, so the fail-open path is
// testable rather than theoretical.

const settings = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock('../src/db/client.js', () => ({
  prisma: { platformSetting: settings },
}));

import { maintenanceGate } from '../src/middleware/maintenance';
import {
  getMaintenance,
  setMaintenance,
  getMaintenanceLog,
  invalidateMaintenanceCache,
} from '../src/services/platformSettings';

/** The stored row shape, so a change to `value` shows up as a failing test here. */
const row = (value: unknown) => ({ key: 'maintenance', value, updatedBy: null, updatedAt: null });

describe('platformSettings.getMaintenance()', () => {
  beforeEach(() => {
    invalidateMaintenanceCache();
    settings.findUnique.mockReset();
    settings.upsert.mockReset();
  });

  it('reports the platform as serving when the row does not exist', async () => {
    settings.findUnique.mockResolvedValue(null);
    expect(await getMaintenance()).toMatchObject({ enabled: false, message: '', until: null });
  });

  it('fails OPEN when the settings row cannot be read', async () => {
    // A database hiccup must not become a self-inflicted total outage, and the
    // console used to fix it has to stay reachable.
    settings.findUnique.mockRejectedValue(new Error('connection lost'));
    const state = await getMaintenance();
    expect(state.enabled).toBe(false);
  });

  it('switches itself off once the advertised window has passed', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    settings.findUnique.mockResolvedValue(row({ enabled: true, message: 'back soon', until: past }));
    const state = await getMaintenance();
    expect(state.enabled).toBe(false);
    expect(state.until).toBeNull();
  });

  it('keeps a future window active', async () => {
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    settings.findUnique.mockResolvedValue(row({ enabled: true, message: 'back soon', until: future }));
    const state = await getMaintenance();
    expect(state.enabled).toBe(true);
    expect(state.until).toBe(future);
  });

  it('serves reads from a short cache instead of hitting the database per request', async () => {
    // The gate runs on every API call, so a round-trip each time is the cost being
    // avoided; the flip path invalidates the cache explicitly.
    settings.findUnique.mockResolvedValue(row({ enabled: true, message: 'x', until: null }));
    await getMaintenance();
    await getMaintenance();
    await getMaintenance();
    expect(settings.findUnique).toHaveBeenCalledTimes(1);
    invalidateMaintenanceCache();
    await getMaintenance();
    expect(settings.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('platformSettings.setMaintenance() + the flip log', () => {
  // A stateful stand-in for the row, so a flip is read back through the same path the
  // console uses rather than asserted against a call argument that never round-trips.
  let stored: Record<string, unknown> | null = null;

  beforeEach(() => {
    invalidateMaintenanceCache();
    stored = null;
    settings.findUnique.mockImplementation(async () => (stored ? { key: 'maintenance', value: stored, updatedBy: null, updatedAt: null } : null));
    settings.upsert.mockImplementation(async (args: any) => {
      stored = args.update.value;
      return {} as never;
    });
  });

  const flipLog = () => ((stored as any)?.log ?? []) as unknown[];

  it('records who flipped the switch and when, newest first', async () => {
    await setMaintenance({ enabled: true, message: 'Incident 41', until: null }, 'root@platform.test');
    await setMaintenance({ enabled: false, message: '', until: null }, 'second@platform.test');

    expect(flipLog()).toHaveLength(2);
    const log = await getMaintenanceLog();
    expect(log[0]).toMatchObject({ enabled: false, by: 'second@platform.test' });
    expect(log[1]).toMatchObject({ enabled: true, by: 'root@platform.test', message: 'Incident 41' });
  });

  it('caps the trail so a JSON setting cannot grow without bound', async () => {
    stored = {
      enabled: false, message: '', until: null,
      log: Array.from({ length: 20 }, (_, i) => ({
        enabled: false, message: '', until: null, by: 'old@platform.test', at: new Date(1_700_000_000_000 + i).toISOString(),
      })),
    };
    await setMaintenance({ enabled: true, message: 'one more', until: null }, 'root@platform.test');
    expect(flipLog()).toHaveLength(20);
    expect((flipLog().at(-1) as { by: string }).by).toBe('root@platform.test');
    // The oldest entry is the one that falls off, not the newest.
    expect((flipLog()[0] as { message: string }).message).toBe('');
  });

  it('truncates an oversized message rather than rejecting the flip', async () => {
    const state = await setMaintenance({ enabled: true, message: 'a'.repeat(900), until: null }, 'root@platform.test');
    expect(state.message).toHaveLength(500);
    const read = await getMaintenance();
    expect(read.enabled).toBe(true);
    expect(read.message).toHaveLength(500);
  });

  it('stores under the maintenance key and returns the new state', async () => {
    const until = new Date(Date.now() + 600_000).toISOString();
    const state = await setMaintenance({ enabled: true, message: 'brief outage', until }, 'root@platform.test');
    expect(state).toMatchObject({ enabled: true, message: 'brief outage', until, updatedBy: 'root@platform.test' });
    const args = settings.upsert.mock.calls.at(-1)![0] as { where: { key: string }; create: { key: string } };
    expect(args.where.key).toBe('maintenance');
    expect(args.create.key).toBe('maintenance');
  });

  it('reads an empty trail when the switch has never been touched', async () => {
    expect(await getMaintenanceLog()).toEqual([]);
  });
});

describe('maintenanceGate middleware', () => {
  // Driven through the real service with the database mocked, so the exemptions and
  // the fail-open behaviour are tested against the code that actually runs.
  const respond = () => {
    const res: Record<string, any> = { statusCode: 0, headers: {} as Record<string, string>, body: null as unknown };
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.set = (key: string, value: string) => { res.headers[key] = value; return res; };
    res.json = (payload: unknown) => { res.body = payload; return res; };
    return res as any;
  };

  const runGate = async (url: string, enabled: boolean, until: string | null = null) => {
    invalidateMaintenanceCache();
    settings.findUnique.mockResolvedValue(enabled ? row({ enabled: true, message: 'Scheduled maintenance', until }) : null);
    const req = { originalUrl: url, url, method: 'GET', headers: {}, ip: '203.0.113.9' } as any;
    const res = respond();
    let nextCalled = false;
    await maintenanceGate(req, res, (() => { nextCalled = true; }) as any);
    return { res, nextCalled };
  };

  beforeEach(() => {
    settings.findUnique.mockReset();
    settings.upsert.mockReset();
    invalidateMaintenanceCache();
  });

  it('passes every request through while the switch is off', async () => {
    const { nextCalled, res } = await runGate('/api/products', false);
    expect(nextCalled).toBe(true);
    expect(res.statusCode).toBe(0);
  });

  it('answers 503 with the operator message for tenant traffic', async () => {
    const { nextCalled, res } = await runGate('/api/products', true);
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({
      success: false,
      code: 'PLATFORM_MAINTENANCE',
      message: 'Scheduled maintenance',
    });
    expect(res.headers['Retry-After']).toBeTruthy();
    // Two marks, both load-bearing: the header is what a proxy or a support ticket
    // can read, and the property is what keeps this 503 out of the availability SLI
    // and the error budget (see services/observability.ts).
    expect(res.headers['X-Platform-Maintenance']).toBe('active');
    expect(res.maintenanceRejection).toBe(true);
  });

  it('leaves an unrelated 503 unmarked, so a real fault still counts as one', async () => {
    // The exclusion is keyed on the gate's own mark rather than the status code. If a
    // crash or an upstream gateway produced the 503, nothing sets the flag and the
    // outage is measured like the outage it is.
    const { nextCalled, res } = await runGate('/api/products', false);
    expect(nextCalled).toBe(true);
    expect(res.maintenanceRejection).toBeUndefined();
  });

  it('answers 503 for money-critical writes too', async () => {
    for (const url of ['/api/orders', '/api/payments', '/api/inventory/adjust', '/api/auth/register']) {
      const { nextCalled, res } = await runGate(url, true);
      expect(nextCalled, url).toBe(false);
      expect(res.statusCode, url).toBe(503);
    }
  });

  it('never blocks the probes a watchdog reads, or the consoles used to recover', async () => {
    const exempt = [
      '/api/health',
      '/api/ready',
      '/api/metrics',
      // The status probe is how a blocked browser learns the window closed.
      '/api/status',
      '/api/v1/status',
      '/api/platform/overview',
      '/api/platform/maintenance',
      '/api/slo/objectives',
      '/api/security/overview',
      '/api/auth/login',
      '/api/auth/me',
      '/api/auth/logout',
      // A versioned alias must behave exactly like its unversioned twin.
      '/api/v1/platform/overview',
      '/api/v1/health',
      // Non-API traffic: the SPA shell has to render the maintenance notice.
      '/',
      '/admin',
      '/assets/index.js',
    ];
    for (const url of exempt) {
      const { nextCalled, res } = await runGate(url, true);
      expect(nextCalled, `${url} should stay reachable`).toBe(true);
      expect(res.statusCode, url).toBe(0);
    }
  });

  it('does not let a look-alike prefix through the exemption list', async () => {
    // /api/platformer or /api/healthz must not inherit /api/platform or /api/health.
    for (const url of ['/api/platformer/status', '/api/healthz', '/api/healthzz', '/api/auth/login-page', '/api/slozzies']) {
      const { nextCalled, res } = await runGate(url, true);
      expect(nextCalled, url).toBe(false);
      expect(res.statusCode, url).toBe(503);
    }
  });

  it('advertises a bounded Retry-After from the window it promised', async () => {
    const soon = await runGate('/api/orders', true, new Date(Date.now() + 45_000).toISOString());
    expect(Number(soon.res.headers['Retry-After'])).toBeGreaterThanOrEqual(30);
    expect(Number(soon.res.headers['Retry-After'])).toBeLessThanOrEqual(3600);

    // No promised end → a sane default rather than an open-ended retry hint.
    const open = await runGate('/api/orders', true, null);
    expect(Number(open.res.headers['Retry-After'])).toBe(300);
  });

  it('keeps serving if the state read itself explodes', async () => {
    invalidateMaintenanceCache();
    settings.findUnique.mockRejectedValue(new Error('connection lost'));
    const req = { originalUrl: '/api/orders', url: '/api/orders', method: 'POST', headers: {} } as any;
    const res = respond();
    let nextCalled = false;
    await maintenanceGate(req, res, (() => { nextCalled = true; }) as any);
    expect(nextCalled).toBe(true);
  });
});
