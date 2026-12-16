import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/client';
import orders from '../src/routes/orders';
import payments from '../src/routes/payments';
import { getJwtSecret } from '../src/services/crypto';
import { refundCharge } from '../src/services/paymentProvider';

vi.mock('../src/services/paymentProvider', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/paymentProvider')>(),
  refundCharge: vi.fn().mockResolvedValue({ status: 'SUCCEEDED', reference: 'test-refund' }),
}));

const app = express();
app.use(express.json());
app.use('/api/orders', orders);
app.use('/api/payments', payments);

const orgIds: string[] = [];
const userIds: string[] = [];

afterAll(async () => {
  if (!orgIds.length) return;
  const where = { organizationId: { in: orgIds } };
  try {
    await prisma.$transaction([
      prisma.auditEvent.deleteMany({ where }),
      prisma.businessEvent.deleteMany({ where }),
      prisma.accountingEntry.deleteMany({ where }),
      prisma.refund.deleteMany({ where }),
      prisma.order.deleteMany({ where }),
      prisma.employee.deleteMany({ where }),
      prisma.role.deleteMany({ where }),
      prisma.organization.deleteMany({ where: { id: { in: orgIds } } }),
      prisma.user.deleteMany({ where: { id: { in: userIds } } }),
    ]);
  } finally {
    await prisma.$disconnect();
  }
});

it.runIf(process.env.RUN_DB_TESTS === '1')('requires current tenant refund grants before reversing a payment or posting a refund', async () => {
  for (const name of ['Refund test', 'Foreign refund test']) {
    orgIds.push((await prisma.organization.create({ data: { name } })).id);
  }
  const [organizationId, foreignOrgId] = orgIds;
  const user = await prisma.user.create({
    data: { email: `${randomUUID()}@refund.test`, name: 'Refund test', password: 'unused', role: 'MANAGER' },
  });
  userIds.push(user.id);
  const localRole = await prisma.role.create({ data: { name: 'Refund test', organizationId } });
  const employee = await prisma.employee.create({
    data: { userId: user.id, organizationId, roleId: localRole.id },
  });
  const order = await prisma.order.create({
    data: { organizationId, orderNumber: randomUUID(), status: 'PAID', totalAmount: 50 },
  });
  const payment = await prisma.payment.create({
    data: { orderId: order.id, method: 'CARD', amount: 50, reference: 'test-charge' },
  });
  const token = jwt.sign({
    id: user.id, email: user.email, role: user.role, employeeId: employee.id, organizationId,
    authVersion: user.authVersion,
  }, getJwtSecret(), { expiresIn: '5m' });
  const orderRefund = () => request(app).post(`/api/orders/${order.id}/refund`).auth(token, { type: 'bearer' }).send({ amount: 10 });
  const paymentRefund = () => request(app).post('/api/payments/refund').auth(token, { type: 'bearer' }).send({ paymentId: payment.id, amount: 10 });
  const changeRole = (roleId: string | null) => prisma.employee.update({ where: { id: employee.id }, data: { roleId } });
  const grant = async (roleId: string, resource: string, action: string) => {
    const permission = await prisma.permission.upsert({
      where: { resource_action: { resource, action } }, update: {}, create: { resource, action },
    });
    return prisma.rolePermission.create({ data: { roleId, permissionId: permission.id } });
  };

  await orderRefund().expect(403);
  await paymentRefund().expect(403);

  const foreignRole = await prisma.role.create({ data: { name: 'Refund test', organizationId: foreignOrgId } });
  await grant(foreignRole.id, 'ORDER', 'REFUND');
  await changeRole(foreignRole.id);
  await orderRefund().expect(403);

  await changeRole(localRole.id);
  const orderGrant = await grant(localRole.id, 'ORDER', 'REFUND');
  await prisma.role.update({ where: { id: localRole.id }, data: { isActive: false } });
  await orderRefund().expect(403);
  expect(refundCharge).not.toHaveBeenCalled();
  expect(await prisma.refund.count({ where: { organizationId } })).toBe(0);
  expect(await prisma.accountingEntry.count({ where: { organizationId } })).toBe(0);

  await prisma.role.update({ where: { id: localRole.id }, data: { isActive: true } });
  await orderRefund().expect(200);
  await paymentRefund().expect(403);
  await prisma.rolePermission.delete({ where: { id: orderGrant.id } });
  await orderRefund().expect(403);
  await grant(localRole.id, 'orders', 'refund');
  await orderRefund().expect(200);
  await grant(localRole.id, 'PAYMENT', 'REFUND');
  await paymentRefund().expect(201);

  await changeRole(null);
  await orderRefund().expect(403);
  await prisma.user.update({ where: { id: user.id }, data: { role: 'OWNER' } });
  await orderRefund().expect(200);

  expect(refundCharge).toHaveBeenCalledTimes(4);
  expect(await prisma.refund.count({ where: { orderId: order.id, status: 'PROCESSED' } })).toBe(4);
  expect(await prisma.accountingEntry.count({ where: { organizationId, type: 'REFUND' } })).toBe(4);
});
