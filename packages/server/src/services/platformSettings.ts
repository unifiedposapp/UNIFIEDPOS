// ─── PLATFORM SETTINGS ───────────────────────────────────────────────────────
// Operator switches that must take effect without a redeploy or a restart. The
// only one today is `maintenance` — the global off switch — and it lives in the
// database rather than an env var precisely so it can be flipped while the
// process is running and undone a second later.
//
// Reads are cached for a couple of seconds because the gate runs on every API
// request; a 5s staleness on turning maintenance OFF is acceptable, while a
// database round-trip per request is not.

import { prisma } from '../db/client.js';

const KEY = 'maintenance';
const CACHE_TTL_MS = 2000;

export interface MaintenanceState {
  enabled: boolean;
  message: string;
  until: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

/** One flip of the switch, kept so the console can show who stopped the platform
 * and when. The tenant audit table cannot carry it: it requires an organizationId,
 * and a platform-wide switch belongs to no tenant. */
export interface MaintenanceChange {
  enabled: boolean;
  message: string;
  until: string | null;
  by: string | null;
  at: string;
}

const LOG_LIMIT = 20;

type StoredValue = MaintenanceState & { log?: MaintenanceChange[] };

const OFF: MaintenanceState = {
  enabled: false,
  message: '',
  until: null,
  updatedBy: null,
  updatedAt: null,
};

let cache: { state: MaintenanceState; at: number } | null = null;

/** Drop the cached value so the next read hits the database. */
export function invalidateMaintenanceCache(): void {
  cache = null;
}

/**
 * Current maintenance state. Fails OPEN: if the settings row cannot be read the
 * platform keeps serving traffic, because defaulting to "blocked" would turn a
 * database hiccup into a self-inflicted outage — and would make the console
 * unreachable for the operator trying to fix it.
 */
export async function getMaintenance(now = Date.now()): Promise<MaintenanceState> {
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.state;

  let state = OFF;
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: KEY } });
    const value = (row?.value ?? {}) as Partial<MaintenanceState>;
    const rawUntil = typeof value.until === 'string' ? value.until : null;
    // An expiry that has passed switches itself off, so a forgotten "back in 10
    // minutes" cannot strand the platform.
    const expired = Boolean(rawUntil && new Date(rawUntil).getTime() <= now);
    state = {
      enabled: Boolean(value.enabled) && !expired,
      message: typeof value.message === 'string' ? value.message : '',
      until: expired ? null : rawUntil,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    };
  } catch (error) {
    console.error('[platform] maintenance state unavailable, serving normally:', error);
    state = OFF;
  }

  cache = { state, at: now };
  return state;
}

/** Flip the switch. Returns the stored state and appends a change record. */
export async function setMaintenance(
  patch: { enabled: boolean; message?: string; until?: string | null },
  updatedBy: string | null,
): Promise<MaintenanceState> {
  const current = await readRow();
  const value: StoredValue = {
    enabled: Boolean(patch.enabled),
    message: (patch.message || '').slice(0, 500),
    until: patch.until ?? null,
    updatedBy,
    updatedAt: new Date().toISOString(),
  };
  const log: MaintenanceChange[] = [
    ...(Array.isArray(current.log) ? current.log : []),
    { enabled: value.enabled, message: value.message, until: value.until, by: updatedBy, at: value.updatedAt! },
  ].slice(-LOG_LIMIT);
  await prisma.platformSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, value: { ...value, log } as unknown as object, updatedBy },
    update: { value: { ...value, log } as unknown as object, updatedBy },
  });
  invalidateMaintenanceCache();
  return value;
}

/** Recent flips of the switch, newest first. Empty when it was never touched. */
export async function getMaintenanceLog(): Promise<MaintenanceChange[]> {
  try {
    const log = (await readRow()).log;
    if (!Array.isArray(log)) return [];
    return [...log].reverse();
  } catch (error) {
    console.error('[platform] maintenance log unavailable:', error);
    return [];
  }
}

async function readRow(): Promise<Partial<StoredValue>> {
  const row = await prisma.platformSetting.findUnique({ where: { key: KEY } });
  return (row?.value ?? {}) as Partial<StoredValue>;
}
