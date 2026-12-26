/**
 * Platform maintenance notice.
 *
 * The off switch (see server `middleware/maintenance.ts`) answers 503 for tenant
 * traffic while it is engaged. Without this module, that reaches a merchant as a
 * screenful of failed panels and an operator's announced "back in ten minutes"
 * becomes a support call - the opposite of what the message field is for.
 *
 * So the API layer publishes here whenever a call is refused by the switch, this
 * store keeps the notice, and <MaintenanceBanner /> renders it. While a notice is
 * live the store polls `/api/status` (which the gate deliberately leaves reachable)
 * and retires the notice as soon as the platform says it is serving again - so the
 * banner disappears on its own rather than waiting for a reload.
 *
 * Deliberately not a Zustand store: it is written from inside `request()`, which
 * has no React context, and read from one component. A plain observable keeps the
 * API layer free of store imports.
 */

export interface MaintenanceNotice {
  /** The operator's own words, straight from the console. */
  message: string;
  /** ISO instant the window is expected to end, when one was set. */
  until: string | null;
  /** When this browser last saw a refusal, so a stale notice can expire locally. */
  seenAt: number;
}

const POLL_MS = 15_000;
/** A notice nobody has refreshed in this long was left behind by a dead tab. */
const NOTICE_TTL_MS = 5 * 60_000;

let current: MaintenanceNotice | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let checking = false;
const listeners = new Set<(notice: MaintenanceNotice | null) => void>();

export function getMaintenanceNotice(): MaintenanceNotice | null {
  if (current && Date.now() - current.seenAt > NOTICE_TTL_MS) {
    // The switch was flipped off while this tab was asleep; the gate stopped
    // refusing calls, so nothing will tell us. Expire rather than misinform.
    setNotice(null);
  }
  return current;
}

export function subscribeMaintenance(listener: (notice: MaintenanceNotice | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called by the API layer for every PLATFORM_MAINTENANCE refusal. */
export function noteMaintenance(input: { message?: unknown; until?: unknown }): void {
  setNotice({
    message: typeof input.message === 'string' && input.message.trim()
      ? input.message
      : 'The platform is briefly down for maintenance. Please try again shortly.',
    until: typeof input.until === 'string' ? input.until : null,
    seenAt: Date.now(),
  });
}

/** Called when the status probe says the platform is serving again. */
export function clearMaintenance(): void {
  setNotice(null);
}

function setNotice(notice: MaintenanceNotice | null): void {
  const changed = Boolean(notice) !== Boolean(current)
    || notice?.message !== current?.message
    || notice?.until !== current?.until;
  current = notice;
  if (notice) startPolling();
  else stopPolling();
  if (changed) for (const listener of listeners) listener(notice);
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => void checkStatus(), POLL_MS);
}

function stopPolling(): void {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

/**
 * Ask the one endpoint that stays reachable during a maintenance window whether it
 * is still open. Any failure - offline, 5xx, a server too old to have the route -
 * leaves the current notice alone: this call can retire a banner, it can never
 * invent or erase an outage claim on its own.
 */
export async function checkStatus(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    // Deliberately not `api.getStatus()` - this runs from inside the API layer's
    // own module graph and must stay readable while that layer is failing.
    const base = import.meta.env.VITE_API_URL || '/api';
    const res = await fetch(`${base}/status`, { credentials: 'omit' });
    if (!res.ok) return;
    const body = await res.json();
    if (body?.maintenance?.active) {
      noteMaintenance({ message: body.maintenance.message, until: body.maintenance.until });
    } else if (body?.status === 'ok') {
      clearMaintenance();
    }
  } catch {
    // Unreachable says nothing about maintenance; keep whatever we already show.
  } finally {
    checking = false;
  }
}

/** Test seam: drop all state so suites do not leak a live timer into the next one. */
export function resetMaintenanceNotice(): void {
  stopPolling();
  current = null;
  listeners.clear();
}
