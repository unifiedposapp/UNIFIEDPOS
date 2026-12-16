import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/client.js';
import orders from '../src/routes/orders.js';
import payments from '../src/routes/payments.js';
import { refundCharge } from '../src/services/paymentProvider.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    order: { findFirst: vi.fn() },
    payment: { findFirst: vi.fn() },
    registerSession: { findFirst: vi.fn(), findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    employee: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock('../src/services/paymentProvider.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/paymentProvider.js')>(),
  refundCharge: vi.fn(),
}));

const app = express();
app.use(express.json());
app.use('/orders', orders);
app.use('/payments', payments);

const paymentId = '10000000-0000-4000-8000-000000000001';
const order = { id: 'order-1', organizationId: 'org-1', sessionId: 'drawer-1', employeeId: 'cashier-1' };
const testSecret = 'refund-authorization-test-only';

function refund(path: string, role = 'CASHIER', employeeId = 'cashier-2') {
  const token = jwt.sign({ id: 'user-1', email: 'staff@acme.test', role, employeeId, organizationId: order.organizationId }, testSecret, { expiresIn: '5m' });
  return request(app).post(path).set('Authorization', `Bearer ${token}`).send({ paymentId, amount: 10 });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('JWT_SECRET', testSecret);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ isActive: true, authVersion: 0 } as Awaited<ReturnType<typeof prisma.user.findUnique>>);
  // The refund permission guard resolves dynamic role grants ahead of the handler.
  // This suite is about drawer ownership, so the caller is entitled throughout.
  vi.mocked(prisma.employee.findFirst).mockResolvedValue({ id: 'cashier-2' } as Awaited<ReturnType<typeof prisma.employee.findFirst>>);
  vi.mocked(prisma.order.findFirst).mockResolvedValue(order as Awaited<ReturnType<typeof prisma.order.findFirst>>);
  vi.mocked(prisma.payment.findFirst).mockResolvedValue({
    order, amount: 20, method: 'CARD', reference: 'test-payment', currency: 'USD', refunds: [],
  } as unknown as Awaited<ReturnType<typeof prisma.payment.findFirst>>);
  // Caller has no open drawer; the target order's session is checked separately.
  vi.mocked(prisma.registerSession.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.registerSession.findUnique).mockResolvedValue({ status: 'OPEN' } as Awaited<ReturnType<typeof prisma.registerSession.findUnique>>);
  vi.mocked(refundCharge).mockResolvedValue({ status: 'FAILED', provider: 'simulator' });
});

afterEach(() => vi.unstubAllEnvs());

describe('refund drawer ownership', () => {
  it.each(['/payments/refund', '/orders/order-1/refund'])('blocks a foreign open drawer at %s before side effects', async (path) => {
    const response = await refund(path);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('FOREIGN_REGISTER');
    expect(refundCharge).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['own open drawer', 'CASHIER', 'cashier-1', 'OPEN'],
    ['supervisor refund', 'MANAGER', 'cashier-2', 'OPEN'],
    ['foreign closed drawer', 'CASHIER', 'cashier-2', 'CLOSED'],
  ])('allows a payment refund to reach the provider for %s', async (_case, role, employee, status) => {
    vi.mocked(prisma.registerSession.findUnique).mockResolvedValue({ status } as Awaited<ReturnType<typeof prisma.registerSession.findUnique>>);
    const response = await refund('/payments/refund', role, employee);
    expect(response.status).toBe(502); // The mocked provider declined after authorization.
    expect(refundCharge).toHaveBeenCalledOnce();
  });
});
