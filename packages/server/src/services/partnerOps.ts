// ─── PARTNER BOOKKEEPING (shared by routes and scheduled jobs) ──────────────
// services/revenueShare.ts holds the arithmetic and stays pure; routes/partners.ts
// is the interactive book. This is the DB leg both need: what the platform actually
// earned on a partner's merchants inside a window, the env policy around reserves
// and the upsert that must never re-write an accrual finance has already approved.
// The monthly residual job runs off exactly these functions, so the figure an ISO
// is paid is the figure the dashboard showed the day it was computed.
import { prisma } from '../db/client.js';
import { emitEvent } from './eventBus.js';
import { periodKey } from './processingPricing.js';
import {
  AGING_DAYS,
  DEFAULT_CHARGEBACK_FEE,
  DEFAULT_RESERVE_PERCENT,
  DORMANT_MONTHS,
  accrueResidual,
  isvShare,
  settleIsvRows,
  type MerchantCostInput,
  type PartnerLike,
} from './revenueShare.js';

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;

const envNum = (key: string, fallback: number): number => {
  const raw = process.env[key];
  const value = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

/** Clawback policy: a residual paid on a chargebacked month is money owed back. */
export function sharePolicy() {
  return {
    reservePercent: Math.min(50, Math.max(0, envNum('PARTNER_RESERVE_PERCENT', DEFAULT_RESERVE_PERCENT))),
    agingDays: Math.max(1, Math.trunc(envNum('PARTNER_AGING_DAYS', AGING_DAYS))),
    dormantMonths: Math.max(1, Math.trunc(envNum('PARTNER_DORMANT_MONTHS', DORMANT_MONTHS))),
    isvSharePercent: Math.min(100, Math.max(0, envNum('ISV_SHARE_PERCENT', 15))),
    chargebackFee: Math.max(0, envNum('PARTNER_CHARGEBACK_FEE', DEFAULT_CHARGEBACK_FEE)),
  };
}

export const toPartnerLike = (row: Record<string, any>): PartnerLike => ({
  ...row,
  payoutThreshold: row.payoutThreshold == null ? null : money(row.payoutThreshold),
});

/**
 * What the platform earned on each merchant in the window.
 *
 * The residual is a share of `CardCostLine.platformFee` — what we actually kept —
 * never a share of the merchant's volume. Volume comes from settled orders so the
 * tier ladder is judged on real processing, and chargebacks debited in the same
 * window are carried in as the clawback the service applies.
 */
export async function merchantCosts(organizationIds: string[], from: Date, to: Date): Promise<MerchantCostInput[]> {
  if (!organizationIds.length) return [];
  const [fees, volume, chargebacks, links] = await Promise.all([
    prisma.cardCostLine.groupBy({
      by: ['organizationId'],
      where: { organizationId: { in: organizationIds }, createdAt: { gte: from, lte: to } },
      _sum: { platformFee: true },
      _count: { _all: true },
    }),
    prisma.order.groupBy({
      by: ['organizationId'],
      where: {
        organizationId: { in: organizationIds },
        createdAt: { gte: from, lte: to },
        status: { in: ['PAID', 'PROCESSING', 'FULFILLED', 'COMPLETED', 'PARTIALLY_REFUNDED'] },
      },
      _sum: { totalAmount: true },
    }),
    prisma.chargeback.groupBy({
      by: ['organizationId'],
      where: { organizationId: { in: organizationIds }, filedAt: { gte: from, lte: to } },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    prisma.partnerMerchant.findMany({ where: { organizationId: { in: organizationIds } }, select: { organizationId: true, volumeBasis: true } }),
  ]);
  return organizationIds.map((organizationId) => {
    const fee = fees.find((f) => f.organizationId === organizationId);
    const vol = volume.find((v) => v.organizationId === organizationId);
    const cb = chargebacks.find((c) => c.organizationId === organizationId);
    return {
      organizationId,
      platformFee: money(fee?._sum.platformFee),
      grossVolume: money(vol?._sum.totalAmount),
      transactions: fee?._count._all ?? 0,
      // The count drives the per-case fee clawback, the amount drives the reversal of
      // the residual earned on those sales; conflating them over-penalises the partner.
      chargebacks: cb?._count._all ?? 0,
      chargebackAmount: money(cb?._sum.amount),
      // A merchant linked by more than one partner only earns for the one flagged
      // as the volume basis; nobody gets paid twice for the same processing.
      volumeBasis: links.filter((l) => l.organizationId === organizationId).every((l) => l.volumeBasis !== false),
    };
  });
}

/** The month that has actually closed: accruing the current one books a forecast. */
export function closedPeriod(now: Date = new Date()): string {
  return periodKey(new Date(now.getFullYear(), now.getMonth() - 1, 15));
}

export function periodBounds(period: string): { from: Date; to: Date } {
  const [year, month] = String(period).split('-').map(Number);
  return { from: new Date(Date.UTC(year, (month || 1) - 1, 1)), to: new Date(Date.UTC(year, month || 1, 0, 23, 59, 59)) };
}

/** Accruals a payout has already settled must not be re-written by a job. */
export const LOCKED_ACCRUAL_STATUSES = ['APPROVED', 'PAID', 'DISPUTED'];

export interface AccrueOutcome {
  recordsProcessed: number;
  period: string;
  partners: number;
  accrued: number;
  isvSettled: number;
  skippedLocked: number;
  zero: number;
  message?: string;
}

/**
 * Accrue every active partner's residual for a closed month.
 *
 * Idempotent: it upserts on (partner, period) and refuses to touch a row that
 * finance has already approved or paid, so a re-run after a late chargeback can
 * still be run safely at any time of day.
 */
export async function accrueClosedPeriod(period = closedPeriod(), opts: { now?: Date } = {}): Promise<AccrueOutcome> {
  const now = opts.now || new Date();
  const policy = sharePolicy();
  const { from, to } = periodBounds(period);
  const partners = await prisma.channelPartner.findMany({ where: { status: 'ACTIVE' }, orderBy: { createdAt: 'asc' }, take: 500 });
  const out: AccrueOutcome = { recordsProcessed: 0, period, partners: partners.length, accrued: 0, isvSettled: 0, skippedLocked: 0, zero: 0 };

  for (const partner of partners) {
    const links = await prisma.partnerMerchant.findMany({ where: { partnerId: partner.id }, select: { organizationId: true } });
    if (links.length) {
      const merchants = await merchantCosts([...new Set(links.map((l) => l.organizationId))], from, to);
      // A partner on a bespoke deal carries its own clawback fee / reserve; the
      // env policy is only the fallback for partners with no override stored.
      const partnerChargebackFee = partner.chargebackFee != null ? Number(partner.chargebackFee) : policy.chargebackFee;
      const partnerReservePercent = partner.reservePercent != null ? Number(partner.reservePercent) : policy.reservePercent;
      const row = accrueResidual({
        partner: toPartnerLike(partner as Record<string, any>),
        partnerId: partner.id,
        merchants,
        period,
        reservePercent: partnerReservePercent,
        chargebackFee: partnerChargebackFee,
        now,
      });
      const existing = await prisma.residualAccrual.findUnique({ where: { partnerId_period: { partnerId: partner.id, period } } });
      if (existing && LOCKED_ACCRUAL_STATUSES.includes(String(existing.status).toUpperCase())) {
        out.skippedLocked += 1;
        continue;
      }
      if (row.gross <= 0 && !existing) {
        // Nothing earned means nothing owed: no row, so the report does not fill
        // up with $0 accruals for partners who referred a dormant merchant.
        out.zero += 1;
        continue;
      }
      await prisma.residualAccrual.upsert({
        where: { partnerId_period: { partnerId: partner.id, period } },
        update: {
          organizationIds: row.organizationIds,
          volume: row.volume,
          qualifiedVolume: row.qualifiedVolume,
          bps: row.bps,
          gross: row.gross,
          chargebackDeductions: row.chargebackDeductions,
          reserveHeld: row.reserveHeld,
          net: row.net,
          currency: row.currency,
        },
        create: {
          partnerId: partner.id,
          period,
          organizationIds: row.organizationIds,
          volume: row.volume,
          qualifiedVolume: row.qualifiedVolume,
          bps: row.bps,
          gross: row.gross,
          chargebackDeductions: row.chargebackDeductions,
          reserveHeld: row.reserveHeld,
          net: row.net,
          currency: row.currency,
          status: 'CALCULATED',
        },
      });
      out.accrued += 1;
      out.recordsProcessed += 1;
    }

    // ISV marketplace share: settle whatever revenue events are still open.
    if (String(partner.kind).toUpperCase() === 'ISV' || Number(partner.revenueSharePercent) > 0) {
      const events = await prisma.isvRevenueEvent.findMany({ where: { partnerId: partner.id, period, settledAccrualId: null }, take: 2000 });
      if (!events.length) continue;
      const shared = isvShare({
        partner: toPartnerLike(partner as Record<string, any>),
        events: events.map((e) => ({ appCode: e.appCode, organizationId: e.organizationId, period: e.period, grossAmount: money(e.grossAmount), sharePercent: e.sharePercent, kind: e.kind, currency: e.currency, occurredAt: e.occurredAt })),
        defaultSharePercent: policy.isvSharePercent,
        period,
        now,
      });
      const net = money(shared.totalNet);
      if (net <= 0) continue;
      const settled = settleIsvRows(shared.rows);
      const accrual = await prisma.residualAccrual.upsert({
        where: { partnerId_period: { partnerId: partner.id, period } },
        update: { gross: { increment: shared.totalGross }, net: { increment: net }, qualifiedVolume: { increment: shared.totalGross }, organizationIds: [...new Set(events.map((e) => e.organizationId))] },
        create: {
          partnerId: partner.id,
          period,
          organizationIds: [...new Set(events.map((e) => e.organizationId))],
          volume: shared.totalGross,
          qualifiedVolume: shared.totalGross,
          bps: 0,
          gross: shared.totalGross,
          net,
          currency: 'USD',
          status: 'CALCULATED',
        },
      });
      // Stamping the events is what makes double-settlement impossible.
      await prisma.isvRevenueEvent.updateMany({ where: { id: { in: events.map((e) => e.id) } }, data: { settledAccrualId: accrual.id } });
      out.isvSettled += settled.length;
      out.recordsProcessed += 1;
    }
  }

  return {
    ...out,
    message: `${out.accrued} residual(s), ${out.isvSettled} ISV row(s) for ${period}${out.skippedLocked ? `, ${out.skippedLocked} locked row(s) left alone` : ''}.`,
  };
}

export interface AgingOutcome {
  recordsProcessed: number;
  overdue: number;
  amount: number;
  dormant: number;
  partners: number;
}

/**
 * Flag approved-but-unpaid residuals that have outstayed their terms, plus
 * partners whose merchants have gone quiet (a dormant book is a churn signal the
 * partner manager should see before the ISO asks why nobody called).
 */
export async function reviewAgingAccruals(opts: { now?: Date } = {}): Promise<AgingOutcome> {
  const now = opts.now || new Date();
  const policy = sharePolicy();
  const out: AgingOutcome = { recordsProcessed: 0, overdue: 0, amount: 0, dormant: 0, partners: 0 };
  // Notifications belong to a tenant, and a platform-level partner (organizationId
  // null) has none to notify — its book is reported on the platform dashboard.
  const partners = await prisma.channelPartner.findMany({ where: { status: 'ACTIVE' }, select: { id: true, organizationId: true, name: true }, take: 500 });
  const orgOf = new Map(partners.map((p) => [p.id, p.organizationId]));
  out.partners = partners.length;

  const accruals = await prisma.residualAccrual.findMany({
    where: { status: 'APPROVED', paidAt: null },
    orderBy: { approvedAt: 'asc' },
    take: 500,
  });
  const cutoff = new Date(now.getTime() - policy.agingDays * 86400000);
  for (const accrual of accruals) {
    if (accrual.approvedAt && new Date(accrual.approvedAt) > cutoff) continue;
    const organizationId = orgOf.get(accrual.partnerId);
    if (!organizationId) continue;
    await emitEvent({
      organizationId,
      event: 'partner.residual_overdue',
      data: {
        partnerId: accrual.partnerId,
        accrualId: accrual.id,
        period: accrual.period,
        net: money(accrual.net),
        currency: accrual.currency,
        daysOpen: Math.round((now.getTime() - new Date(accrual.approvedAt ?? now).getTime()) / 86400000),
      },
    });
    out.overdue += 1;
    out.amount = money(out.amount + money(accrual.net));
    out.recordsProcessed += 1;
  }

  if (!partners.length) return out;
  const periods = new Set<string>();
  for (let i = 0; i < policy.dormantMonths; i++) periods.add(periodKey(new Date(now.getFullYear(), now.getMonth() - i, 1)));
  const recent = await prisma.residualAccrual.findMany({
    where: { partnerId: { in: partners.map((p) => p.id) }, period: { in: [...periods] } },
    select: { partnerId: true },
  });
  const activePartners = new Set(recent.map((r) => r.partnerId));
  for (const partner of partners) {
    if (activePartners.has(partner.id)) continue;
    // A platform-level partner has no tenant inbox; its book shows on the platform
    // report instead, so there is nobody to alert here.
    if (!partner.organizationId) continue;
    const prior = await prisma.residualAccrual.count({ where: { partnerId: partner.id } });
    // Never-booked partners are new, not dormant — only an established book going
    // quiet is worth an alert.
    if (!prior) continue;
    await emitEvent({
      organizationId: partner.organizationId,
      event: 'partner.dormant',
      data: { partnerId: partner.id, name: partner.name, months: policy.dormantMonths },
    });
    out.dormant += 1;
    out.recordsProcessed += 1;
  }
  return out;
}
