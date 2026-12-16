import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/client.js';
import orders from '../src/routes/orders.js';
import payments from '../src/routes/payments.js';
import terminal from '../src/routes/terminal.js';
import { getJwtSecret } from '../src/services/crypto.js';
import { refundCharge } from '../src/services/paymentProvider.js';
import { cancelIntent, refundIntent } from '../src/services/terminal.js';

vi.mock('../src/services/eventBus.js', () => ({ emitEvent: vi.fn() }));
vi.mock(import('../src/services/paymentProvider.js'), async (original) => ({
  ...await original(),
  refundCharge: vi.fn().mockResolvedValue({ status: 'SUCCEEDED', provider: 'stripe', reference: 'test-refund' }),
}));
vi.mock(import('../src/services/terminal.js'), async (original) => ({
  ...await original(),
  cancelIntent: vi.fn(),
  refundIntent: vi.fn(),
}));

describe.skipIf(process.env.RUN_DB_TESTS !== '1')('payment reversal authorization', () => {
  const app = express().use(express.json())
    .use('/payments', payments).use('/orders', orders).use('/terminal', terminal);
  const organizationId = randomUUID();
  const userId = randomUUID();
  const employeeId = randomUUID();
  const roleId = randomUUID();
  const orderId = randomUUID();
  const paymentId = randomUUID();
  const voidPaymentId = randomUUID();
  const permission = (action: 'REFUND' | 'VOID') => ({ resource: 'PAYMENT', action });
  const post = (url: string) => request(app).post(url).set('Authorization', `Bearer ${token}`);
  const refund = () => post('/payments/refund').send({ paymentId, amount: 5 });
  const voidPayment = () => post(`/payments/${voidPaymentId}/void`);
  let token: string;

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: organizationId, name: 'Reversal authorization test' } });
    await prisma.role.create({ data: { id: roleId, organizationId, name: 'Reversal operator' } });
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.invalid`, password: 'unused', name: 'Operator', role: 'MANAGER' } });
    await prisma.employee.create({ data: { id: employeeId, userId, organizationId, roleId } });
    await prisma.order.create({ data: { id: orderId, organizationId, orderNumber: orderId, totalAmount: 10, status: 'COMPLETED' } });
    await prisma.payment.createMany({ data: [
      { id: paymentId, orderId, amount: 10, method: 'CARD', provider: 'stripe', reference: 'test-charge' },
      { id: voidPaymentId, orderId, amount: 10, method: 'CARD', status: 'AUTHORIZED', reference: 'test-hold' },
    ] });
    // A session claim has to look like one the login flow would mint: identity, the
    // account email and a lifetime, since the verifier checks all three.
    token = jwt.sign({ id: userId, email: `${userId}@test.invalid`, employeeId, organizationId, role: 'MANAGER' }, getJwtSecret(), { expiresIn: '5m' });
  });

  afterAll(async () => {
    await prisma.$transaction([
      prisma.auditEvent.deleteMany({ where: { organizationId } }),
      prisma.accountingEntry.deleteMany({ where: { organizationId } }),
      prisma.refund.deleteMany({ where: { organizationId } }),
      prisma.order.deleteMany({ where: { organizationId } }),
      prisma.employee.deleteMany({ where: { organizationId } }),
      prisma.role.deleteMany({ where: { organizationId } }),
      prisma.user.deleteMany({ where: { id: userId } }),
      prisma.organization.deleteMany({ where: { id: organizationId } }),
    ]);
    await prisma.$disconnect();
  });

  async function grant(action: 'REFUND' | 'VOID') {
    const row = await prisma.permission.upsert({
      where: { resource_action: permission(action) },
      create: permission(action),
      update: {},
    });
    await prisma.rolePermission.create({ data: { roleId, permissionId: row.id } });
  }

  it('blocks reversals before provider calls or writes, and checks separate grants on each request', async () => {
    expect((await refund()).status).toBe(403);
    expect((await voidPayment()).status).toBe(403);
    expect((await post(`/orders/${orderId}/refund`).send({ amount: 5 })).status).toBe(403);
    expect((await post(`/terminal/payments/${paymentId}/refund`).send({ amount: 5 })).status).toBe(403);
    expect((await post(`/terminal/payments/${voidPaymentId}/cancel`)).status).toBe(403);
    expect(refundCharge).not.toHaveBeenCalled();
    expect(refundIntent).not.toHaveBeenCalled();
    expect(cancelIntent).not.toHaveBeenCalled();
    expect(await prisma.refund.count({ where: { organizationId } })).toBe(0);
    expect(await prisma.accountingEntry.count({ where: { organizationId } })).toBe(0);
    expect(await prisma.payment.findUnique({ where: { id: voidPaymentId } })).toMatchObject({ status: 'AUTHORIZED' });

    await grant('REFUND');
    expect((await voidPayment()).status).toBe(403);
    await prisma.role.update({ where: { id: roleId }, data: { isActive: false } });
    expect((await refund()).status).toBe(403);
    await prisma.role.update({ where: { id: roleId }, data: { isActive: true } });
    expect((await refund()).status).toBe(201);
    expect(refundCharge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reference: 'test-charge', amount: 5 }));
    expect(await prisma.payment.findUnique({ where: { id: paymentId } })).toMatchObject({ status: 'PARTIALLY_REFUNDED' });

    await prisma.rolePermission.deleteMany({ where: { roleId } });
    await grant('VOID');
    expect((await refund()).status).toBe(403);
    expect((await voidPayment()).status).toBe(200);
    expect(await prisma.payment.findUnique({ where: { id: voidPaymentId } })).toMatchObject({ status: 'VOIDED' });
  });
});
