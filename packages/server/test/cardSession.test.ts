import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cards from '../src/routes/cards';
import { prisma } from '../src/db/client';
import { getJwtSecret } from '../src/services/crypto';
import { SESSION_COOKIE, signSessionToken } from '../src/services/session';

const app = express().use(cookieParser()).use('/api/cards', cards).use('/api/v1/cards', cards);
const user = { id: 'user', email: 'staff@example.test', role: 'STAFF', authVersion: 0 };

// Session verification resolves the account row, so stub it for every request.
beforeEach(() => {
  vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ isActive: true, authVersion: 0 } as never);
});
afterEach(() => vi.restoreAllMocks());

it('stops non-session tokens and missing tenant context before card or mandate reads', async () => {
  const methods = vi.spyOn(prisma.cardMethod, 'findMany').mockResolvedValue([]);
  const mandates = vi.spyOn(prisma.paymentMandate, 'findMany').mockResolvedValue([]);
  const receipt = jwt.sign({ scope: 'receipt-share', oid: 'order', org: 'org' }, getJwtSecret(), { expiresIn: '30d' });
  const challenge = jwt.sign({ scope: 'mfa', id: user.id }, getJwtSecret(), { expiresIn: '5m' });
  for (const path of ['/api/cards', '/api/v1/cards/mandates']) {
    await request(app).get(path).auth(receipt, { type: 'bearer' }).expect(401);
    await request(app).get(path).set('Cookie', `${SESSION_COOKIE}=${challenge}`).expect(401);
    await request(app).get(path).auth(signSessionToken(user), { type: 'bearer' }).expect(403);
  }
  expect(methods).not.toHaveBeenCalled();
  expect(mandates).not.toHaveBeenCalled();
});

it('keeps both primary and related reads scoped to the signed organization', async () => {
  const methods = vi.spyOn(prisma.cardMethod, 'findMany').mockResolvedValue([]);
  const mandates = vi.spyOn(prisma.paymentMandate, 'findMany').mockResolvedValue([]);
  const session = signSessionToken(user, 'org', 'employee');
  await request(app).get('/api/cards').auth(session, { type: 'bearer' }).expect(200);
  await request(app).get('/api/v1/cards/mandates').set('Cookie', `${SESSION_COOKIE}=${session}`).expect(200);
  expect(methods).toHaveBeenCalledTimes(2);
  expect(mandates).toHaveBeenCalledTimes(1);
  for (const [args] of [...methods.mock.calls, ...mandates.mock.calls]) {
    expect(args?.where).toMatchObject({ organizationId: 'org' });
  }
});
