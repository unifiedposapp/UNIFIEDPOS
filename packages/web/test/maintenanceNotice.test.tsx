// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

// ─── The merchant's side of the off switch ──────────────────────────────────
// Turning the platform off is only half a feature: the gate answers 503, and unless
// somebody turns that into words on the screen, an announced ten-minute window
// arrives at a shop as six failed panels and a support call. This suite pins the
// notice store and the banner that renders it, including the two ways it could
// mislead - a stale notice that outlives the window, and a status probe that
// invents an outage nobody declared.
//
// The store is module-level state, so every test resets it; the banner reads the
// signed-in role from the auth store, which is reset alongside it.

vi.mock('../src/api/client', () => {
  // The banner's own module graph pulls in the auth store, which imports the API
  // client. Stub it so no test here can reach a network.
  const api = new Proxy({}, { get: () => async () => ({ success: true, data: {} }) });
  return { api };
});

import MaintenanceBanner from '../src/components/MaintenanceBanner';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { useAuthStore } from '../src/stores/authStore';
import {
  checkStatus,
  getMaintenanceNotice,
  noteMaintenance,
  resetMaintenanceNotice,
  subscribeMaintenance,
} from '../src/services/maintenanceNotice';

/** A `/api/status` reply. `ok: false` stands in for the call failing outright. */
const statusReply = (body: unknown, ok = true) =>
  vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => body }));

const serving = { status: 'ok', timestamp: '2026-11-03T10:00:00.000Z', maintenance: { active: false, message: null, until: null } };
const stopped = (message: string, until: string | null = null) => ({
  status: 'maintenance',
  timestamp: '2026-11-03T10:00:00.000Z',
  maintenance: { active: true, message, until },
});

beforeEach(() => {
  resetMaintenanceNotice();
  useAuthStore.setState({ user: null });
  // Default: the platform answers as if serving, so a mount-time probe cannot be
  // mistaken for the behaviour under test.
  vi.stubGlobal('fetch', statusReply(serving));
});

afterEach(() => {
  cleanup();
  resetMaintenanceNotice();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const renderBanner = () => render(<I18nProvider><MaintenanceBanner /></I18nProvider>);

describe('maintenanceNotice store', () => {
  it('starts with nothing to show', () => {
    expect(getMaintenanceNotice()).toBeNull();
  });

  it('keeps the words the operator typed and the announced end of the window', () => {
    noteMaintenance({ message: 'Database upgrade, back shortly', until: '2026-11-03T10:20:00.000Z' });
    expect(getMaintenanceNotice()).toMatchObject({
      message: 'Database upgrade, back shortly',
      until: '2026-11-03T10:20:00.000Z',
    });
  });

  it('still says something when the operator left the message blank', () => {
    // A blank message is a valid thing to publish from the console, and an empty
    // banner over a dead screen is worse than a generic one.
    noteMaintenance({ message: '   ', until: undefined });
    const notice = getMaintenanceNotice();
    expect(notice?.message).toMatch(/maintenance/i);
    expect(notice?.until).toBeNull();
  });

  it('ignores a non-string until rather than rendering an invalid date', () => {
    noteMaintenance({ message: 'upgrading', until: 1_762_166_400_000 });
    expect(getMaintenanceNotice()?.until).toBeNull();
  });

  it('notifies listeners only when the visible notice actually changes', () => {
    const seen = vi.fn();
    subscribeMaintenance(seen);
    noteMaintenance({ message: 'first', until: null });
    expect(seen).toHaveBeenCalledTimes(1);
    // The poll re-publishes the same words every 15s; that must not re-render the app.
    noteMaintenance({ message: 'first', until: null });
    expect(seen).toHaveBeenCalledTimes(1);
    noteMaintenance({ message: 'first, running late', until: null });
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('lets a notice expire locally if the tab sleeps through the end of the window', async () => {
    // Nothing tells an idle tab that the switch went back off: the gate stopped
    // refusing calls, so no further refusal arrives either. Expiring is the honest
    // default - an old banner claims an outage that has already been fixed.
    vi.useFakeTimers();
    // Unreachable status endpoint, so the timer under test is the local TTL and not
    // a probe retiring the notice first.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    noteMaintenance({ message: 'brief outage', until: null });
    vi.advanceTimersByTime(4 * 60 * 1000);
    expect(getMaintenanceNotice()).not.toBeNull();
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(getMaintenanceNotice()).toBeNull();
  });

  it('re-checks the platform on a timer while a notice is live, and stops after it clears', async () => {
    vi.useFakeTimers();
    const fetchMock = statusReply(serving);
    vi.stubGlobal('fetch', fetchMock);
    noteMaintenance({ message: 'brief outage', until: null });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getMaintenanceNotice()).toBeNull(); // the probe retired it
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no orphaned polling
  });

  it('retires the banner when the status probe reports the platform serving again', async () => {
    noteMaintenance({ message: 'brief outage', until: null });
    vi.stubGlobal('fetch', statusReply(serving));
    await checkStatus();
    expect(getMaintenanceNotice()).toBeNull();
  });

  it('refreshes the announced window from the probe while the switch stays on', async () => {
    noteMaintenance({ message: 'Database upgrade', until: '2026-11-03T10:20:00.000Z' });
    vi.stubGlobal('fetch', statusReply(stopped('Database upgrade, taking longer', '2026-11-03T11:00:00.000Z')));
    await checkStatus();
    expect(getMaintenanceNotice()).toMatchObject({
      message: 'Database upgrade, taking longer',
      until: '2026-11-03T11:00:00.000Z',
    });
  });

  it('never invents an outage from a status probe, and never clears one because the probe was unreachable', async () => {
    // Two failure modes this guard exists for: a server too old to have the route
    // (or a dead network) must not erase a real notice, and a healthy reply must not
    // raise one on a screen that was fine a moment ago.
    await checkStatus();
    expect(getMaintenanceNotice()).toBeNull();

    noteMaintenance({ message: 'real outage', until: null });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await checkStatus();
    expect(getMaintenanceNotice()?.message).toBe('real outage');

    vi.stubGlobal('fetch', statusReply({}, false));
    await checkStatus();
    expect(getMaintenanceNotice()?.message).toBe('real outage');
  });

  it('runs one probe at a time so a slow status endpoint cannot pile up polls', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async () => {
      await gate;
      return { ok: true, status: 200, json: async () => serving };
    });
    vi.stubGlobal('fetch', fetchMock);
    const first = checkStatus();
    const second = checkStatus();
    release();
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('MaintenanceBanner', () => {
  it('renders nothing while the platform is serving', () => {
    renderBanner();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the operator message with a title, announced as an alert', async () => {
    renderBanner();
    act(() => noteMaintenance({ message: 'Database upgrade, back shortly', until: null }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Database upgrade, back shortly');
    expect(alert.textContent).toContain('Scheduled maintenance');
    // A screen reader has to hear this, because it is the only thing on the page
    // that explains why every other panel is empty.
    expect(alert.getAttribute('aria-live')).toBe('assertive');
  });

  it('gives an expected return time when the operator set one, and none when they did not', () => {
    renderBanner();
    act(() => noteMaintenance({ message: 'upgrading', until: '2026-11-03T10:20:00.000Z' }));
    expect(screen.getByRole('alert').textContent).toContain('Expected to be back by');
    cleanup();
    resetMaintenanceNotice();
    renderBanner();
    act(() => noteMaintenance({ message: 'upgrading', until: null }));
    expect(screen.getByRole('alert').textContent).not.toContain('Expected to be back by');
  });

  it('cannot be dismissed by the person it is meant for', () => {
    renderBanner();
    act(() => noteMaintenance({ message: 'upgrading', until: null }));
    // A platform-wide stop that each person can individually hide is a notice that
    // only the people who ignored it will still be seeing.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('stays out of the way of the operator who flipped the switch, since their console already says so', () => {
    useAuthStore.setState({
      user: { id: 'u-1', email: 'root@platform.test', name: 'Root', role: 'SUPER_ADMIN' },
    });
    renderBanner();
    act(() => noteMaintenance({ message: 'upgrading', until: null }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
