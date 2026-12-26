// ─── ERROR EVENT PERSISTENCE ─────────────────────────────────────────────────
// "Which errors happened, and who hit them" is answerable today only if Sentry is
// configured, and even then the platform console cannot show the caller. This
// module writes every server fault into its own table with the acting account
// attached, so the operator console has the answer without a third-party account.
//
// Three deliberate constraints:
//   • fire-and-forget — the caller is already inside the error handler; a failed
//     audit write must never change the response a client receives.
//   • throttled — one broken route under load must not spend the whole database
//     budget on logging itself. Excess rows are counted, not queued.
//   • relation-free — organizationId/userId are plain strings (see schema.prisma)
//     so purging a tenant can never orphan a required relation and take the error
//     feed down with it.

import { prisma } from '../db/client.js';

export interface ErrorActor {
  id?: string | null;
  email?: string | null;
  role?: string | null;
  organizationId?: string | null;
  organizationName?: string | null;
}

export interface ErrorEventInput {
  method: string;
  path: string;
  statusCode: number;
  message: string;
  stack?: string | null;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  actor?: ErrorActor | null;
}

const WINDOW_MS = 1000;
const MAX_PER_WINDOW = 25;
const MESSAGE_CAP = 500;
const STACK_CAP = 4000;

let windowStartedAt = 0;
let windowWrites = 0;
let droppedWrites = 0;

/** Observability for ops/tests: how many error rows the throttle discarded. */
export function errorEventWriteStats(): { windowWrites: number; dropped: number } {
  return { windowWrites, dropped: droppedWrites };
}

/** Reset the throttle window — used by tests that assert on the cap. */
export function resetErrorEventThrottle(): void {
  windowStartedAt = 0;
  windowWrites = 0;
  droppedWrites = 0;
}

/**
 * Persist a server-side failure. Never awaits, never throws, never returns a
 * promise the caller has to handle. Only 5xx is stored: 4xx responses are normal
 * client behaviour and would drown the feed.
 */
export function recordErrorEvent(input: ErrorEventInput): void {
  if (!input || input.statusCode < 500) return;

  const now = Date.now();
  if (now - windowStartedAt >= WINDOW_MS) {
    windowStartedAt = now;
    windowWrites = 0;
  }
  if (windowWrites >= MAX_PER_WINDOW) {
    droppedWrites += 1;
    return;
  }
  windowWrites += 1;

  const actor = input.actor || {};
  prisma.errorEvent
    .create({
      data: {
        method: String(input.method || 'UNKNOWN').slice(0, 10),
        path: String(input.path || '').slice(0, 300),
        statusCode: input.statusCode,
        message: String(input.message || 'Unknown error').slice(0, MESSAGE_CAP),
        stack: input.stack ? String(input.stack).slice(0, STACK_CAP) : null,
        requestId: input.requestId ? String(input.requestId).slice(0, 80) : null,
        ip: input.ip ? String(input.ip).slice(0, 64) : null,
        userAgent: input.userAgent ? String(input.userAgent).slice(0, 250) : null,
        userId: actor.id ?? null,
        userEmail: actor.email ?? null,
        userRole: actor.role ?? null,
        organizationId: actor.organizationId ?? null,
        organizationName: actor.organizationName ?? null,
      },
    })
    .catch((error) => {
      // The database is frequently the thing that just failed, so this is the
      // one log line that must not depend on it succeeding.
      console.error('[errors] could not persist error event:', (error as Error)?.message);
    });
}

/**
 * Trim stored errors to a retention window. Rows are operational telemetry, not
 * business records, so they must not grow forever.
 */
export async function pruneErrorEvents(days = 14): Promise<number> {
  const cutoff = new Date(Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000);
  const result = await prisma.errorEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return result.count;
}

/**
 * The slice of an Express request the error handler needs. Structural on purpose: the
 * attribution rules (who gets attached, which path is stored, what counts as a fault)
 * are the part worth testing, and they should not require booting Express to do it.
 */
export interface ErrorRequestLike {
  method?: string;
  url?: string;
  originalUrl?: string;
  ip?: string | null;
  headers?: Record<string, unknown> | undefined;
  requestId?: string | null;
  user?: { id?: string | null; email?: string | null; role?: string | null; organizationId?: string | null } | null;
}

/**
 * Turn a failed request into a stored fault with the caller attached. Used by the
 * central error handler so that "which errors happened, and who hit them" is answered
 * by the request that produced the failure rather than by a caller assembling the
 * record by hand (which is how a field silently goes missing).
 */
export function recordRequestError(req: ErrorRequestLike, err: Error, statusCode: number): void {
  const userAgent = req.headers?.['user-agent'];
  recordErrorEvent({
    method: req.method || 'UNKNOWN',
    // Full URL including the query string: the console filters on a substring, and the
    // parameters are frequently what identifies which screen produced the fault.
    path: req.originalUrl || req.url || '',
    statusCode,
    message: err?.message || 'Unknown error',
    stack: err?.stack ?? null,
    requestId: req.requestId ?? null,
    ip: req.ip ?? null,
    userAgent: typeof userAgent === 'string' ? userAgent : null,
    actor: req.user
      ? {
          id: req.user.id ?? null,
          email: req.user.email ?? null,
          role: req.user.role ?? null,
          organizationId: req.user.organizationId ?? null,
        }
      : null,
  });
}
