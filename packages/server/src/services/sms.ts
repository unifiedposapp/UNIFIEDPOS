// ─── Transactional SMS sender ────────────────────────────────────────────────
// Mirrors services/email.ts: a single degrade-safe entry point that NEVER throws
// and NEVER returns secret material. Used to text a purchase receipt (or its
// digital e-receipt link) to a customer at checkout.
//
// Provider: Twilio Programmable Messaging over its REST API through the global
// fetch — no new dependency. When TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN /
// TWILIO_FROM_NUMBER are not all present the sender is a safe no-op that reports
// reason 'no-provider', exactly like the email service when no provider is set.

export type SmsProvider = 'twilio' | 'none';

export interface SmsMessage {
  /** Destination mobile number in E.164 where possible, e.g. +15551234567. */
  to: string;
  body: string;
}

export interface SmsResult {
  delivered: boolean;
  provider: string;
  reason?: string;
  id?: string;
}

type EnvLike = Record<string, string | undefined>;

/** Which SMS backend the environment selects. Blank/missing keys mean 'none'. */
export function resolveSmsProvider(env: EnvLike = process.env): SmsProvider {
  const sid = String(env.TWILIO_ACCOUNT_SID || '').trim();
  const token = String(env.TWILIO_AUTH_TOKEN || '').trim();
  const from = String(env.TWILIO_FROM_NUMBER || '').trim();
  if (sid && token && from) return 'twilio';
  return 'none';
}

/** True when a real SMS provider is configured (used to gate UI affordances). */
export function isSmsConfigured(env: EnvLike = process.env): boolean {
  return resolveSmsProvider(env) !== 'none';
}

/**
 * Send an SMS through the configured provider. Never throws — returns a result so
 * callers can degrade safely and tell the cashier why nothing was sent.
 */
export async function sendSms(msg: SmsMessage, env: EnvLike = process.env): Promise<SmsResult> {
  const provider = resolveSmsProvider(env);
  if (provider === 'none') {
    console.warn(`[sms] No provider configured — not sending receipt text to ${msg.to}.`);
    return { delivered: false, provider: 'none', reason: 'no-provider' };
  }
  const to = String(msg.to || '').trim();
  if (!to) return { delivered: false, provider, reason: 'missing-recipient' };
  try {
    const sid = env.TWILIO_ACCOUNT_SID as string;
    const token = env.TWILIO_AUTH_TOKEN as string;
    const from = env.TWILIO_FROM_NUMBER as string;
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const form = new URLSearchParams({ To: to, From: from, Body: msg.body });
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      },
    );
    if (!res.ok) return { delivered: false, provider: 'twilio', reason: `twilio-http-${res.status}` };
    const data: any = await res.json().catch(() => ({}));
    return { delivered: true, provider: 'twilio', id: data?.sid };
  } catch (e: any) {
    // Network/parse failure — swallow so an SMS outage can never crash a request.
    console.error('[sms] send failed:', e?.message || e);
    return { delivered: false, provider, reason: 'error' };
  }
}
