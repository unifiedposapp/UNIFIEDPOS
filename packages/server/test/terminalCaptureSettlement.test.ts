// A capture settles one instrument, not necessarily the whole bill. These cover the
// audit finding that POST /api/terminal/payments/:id/capture marked the order PAID
// whatever it was worth: the captured authorisation now has to cover the tip-adjusted
// total before the order is credited, and money refunded back is not money kept.
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import terminalRoutes from '../src/routes/terminal.js';
import { captureIntent } from '../src/services/terminal.js';

const ORDER_ID = '931e7837-0be5-469f-8ca9-6b87d33df63c';

const { prisma, tx } = vi.hoisted(() => {
  const tx = {
    payment: { update: vi.fn(), findMany: vi.fn() },
    order: { update: vi.fn() },
  };
  return {
    tx,
    prisma: {
      user: { findUnique: vi.fn() },
      payment: { findFirst: vi.fn() },
      // The route reads back inside the transaction, so the fake client is handed
      // to the callback instead of resolving an array of queued promises.
      $transaction: vi.fn(async (input: any) => (typeof input === 'function' ? input(tx) : input)),
    },
  };
});

vi.mock('../src/db/client.js', () => ({ prisma }));
vi.mock('../src/services/terminal.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  captureIntent: vi.fn(),
}));
vi.mock('../src/services/cardLedger.js', () => ({ recordCardCharge: vi.fn(async () => ({ gaps: [] })) }));
vi.mock('../src/utils/audit.js', () => ({ createAuditEvent: vi.fn() }));

const app = express();
app.use(express.json());
app.use('/api/terminal', terminalRoutes);

const secret = 'terminal-capture-fixture';

function capture(body: Record<string, unknown> = {}) {
  const token = jwt.sign(
    { id: 'staff-user', email: 'manager@example.test', role: 'MANAGER', organizationId: 'merchant-org', employeeId: 'employee-1' },
    secret, { expiresIn: '5m' }
  );
  return request(app).post(`/api/terminal/payments/pay-1/capture`).set('Authorization', `Bearer ${token}`).send(body);
}

function authorisedPayment(orderTotal: number) {
  return {
    id: 'pay-1',
    orderId: ORDER_ID,
    amount: 100,
    tipAmount: 0,
    status: 'AUTHORIZED',
    reference: 'pi_terminal_1',
    currency: 'USD',
    metadata: {},
    order: { id: ORDER_ID, orderNumber: 'T-1', tipAmount: 0, totalAmount: orderTotal, currency: 'USD' },
  };
}

function credited(...payments: Array<{ amount: number; status?: string; refundedAmount?: number }>) {
  tx.payment.findMany.mockResolvedValue(payments.map((p) => ({
    status: p.status ?? 'COMPLETED',
    amount: p.amount,
    metadata: p.refundedAmount ? { refundedAmount: p.refundedAmount } : {},
  })));
}

function orderStatusUpdates() {
  return tx.order.update.mock.calls.map(([args]) => args).filter((args) => args.data.status === 'PAID');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('JWT_SECRET', secret);
  prisma.user.findUnique.mockResolvedValue({ isActive: true, authVersion: 0 });
  tx.payment.update.mockResolvedValue({ id: 'pay-1', status: 'COMPLETED' });
  tx.order.update.mockResolvedValue({ id: ORDER_ID, status: 'CONFIRMED' });
});
afterEach(() => vi.unstubAllEnvs());

describe('terminal capture only settles what it covers', () => {
  it('leaves the order unpaid when the capture is a partial settlement', async () => {
    prisma.payment.findFirst.mockResolvedValue(authorisedPayment(200));
    vi.mocked(captureIntent).mockResolvedValue({ ok: true, data: { card: null } } as any);
    credited({ amount: 120 });

    const res = await capture({ tipAmount: 20 });

    expect(res.status).toBe(200);
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({ totalAmount: 220 }),
    });
    expect(orderStatusUpdates()).toEqual([]);
    expect(res.body.data.balanceDue).toBe(100);
  });

  it('marks the order paid when the capture covers the adjusted total', async () => {
    prisma.payment.findFirst.mockResolvedValue(authorisedPayment(100));
    vi.mocked(captureIntent).mockResolvedValue({ ok: true, data: { card: null } } as any);
    credited({ amount: 115 });

    const res = await capture({ tipAmount: 15 });

    expect(orderStatusUpdates()).toHaveLength(1);
    expect(res.body.data.balanceDue).toBe(0);
  });

  it('counts a second instrument already on the order', async () => {
    prisma.payment.findFirst.mockResolvedValue(authorisedPayment(200));
    vi.mocked(captureIntent).mockResolvedValue({ ok: true, data: { card: null } } as any);
    credited({ amount: 120 }, { amount: 100 });

    const res = await capture({ tipAmount: 20 });

    expect(orderStatusUpdates()).toHaveLength(1);
    expect(res.body.data.covered).toBe(220);
  });

  it('excludes money the merchant refunded back to the guest', async () => {
    prisma.payment.findFirst.mockResolvedValue(authorisedPayment(150));
    vi.mocked(captureIntent).mockResolvedValue({ ok: true, data: { card: null } } as any);
    // The 115 capture plus a 40 charge that was handed back and a 10 cash tender:
    // 125 kept against a 165 bill. Counting the refund at face value would read 165
    // and settle an order that is still owed 40.
    credited({ amount: 115 }, { amount: 40, status: 'PARTIALLY_REFUNDED', refundedAmount: 40 }, { amount: 10 });

    const res = await capture({ tipAmount: 15 });

    expect(orderStatusUpdates()).toEqual([]);
    expect(res.body.data.covered).toBe(125);
    expect(res.body.data.balanceDue).toBe(40);
  });

  it('still reports the capture when the processor declines', async () => {
    prisma.payment.findFirst.mockResolvedValue(authorisedPayment(100));
    vi.mocked(captureIntent).mockResolvedValue({ ok: false, message: 'Card declined', reason: 'CARD_DECLINED' } as any);

    const res = await capture({ tipAmount: 15 });

    expect(res.status).toBe(502);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
