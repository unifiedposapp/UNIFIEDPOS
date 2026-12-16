import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db/client.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { idempotencyMiddleware } from '../src/middleware/idempotency.js';
import realtimeRoutes from '../src/routes/realtime.js';
import ssoRoutes from '../src/routes/sso.js';
import { getJwtSecret } from '../src/services/crypto.js';

vi.mock('../src/db/client.js', () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    employee: { findUnique: vi.fn() },
    ssoConnection: { findUnique: vi.fn() },
    idempotencyKey: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock('../src/services/audit.js', () => ({ createAuditEvent: vi.fn() }));
vi.mock('../src/services/sso.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/sso.js')>(),
  verifyOidcState: () => ({ connectionId: 'c1', nonce: 'n1', redirectUri: 'https://pos.example.test/api/sso/callback' }),
  connectionClientSecret: async () => 'test-secret',
  oidcDiscover: async () => ({ issuer: 'https://idp.example.test', token_endpoint: 'https://idp.example.test/token' }),
  oidcExchangeCode: async () => ({ id_token: 'accepted' }),
  oidcVerifyIdToken: async () => ({ email: 'user@example.test', email_verified: true }),
  samlParseAssertion: () => ({ nameId: 'user@example.test' }),
}));

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(idempotencyMiddleware());
app.use('/api/sso', ssoRoutes);
app.use('/api/realtime', realtimeRoutes);
app.post('/protected', authMiddleware, (_req, res) => { res.sendStatus(204); });

const account = { id: 'u1', email: 'user@example.test', role: 'ADMIN', isActive: false, authVersion: 0 };
const membership = { id: 'e1', organizationId: 'o1' };
// resolveOrProvisionUser reads the membership through the included relation.
const row = (overrides: Record<string, unknown> = {}) => ({ ...account, employee: membership, ...overrides });
const session = () => jwt.sign(
  { id: account.id, email: account.email, role: account.role, organizationId: membership.organizationId },
  getJwtSecret(), { expiresIn: '5m' }
);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(prisma.user.findUnique).mockResolvedValue(row() as never);
});

describe.each(['OIDC', 'SAML'])('%s callback eligibility', (providerType) => {
  function callback() {
    vi.mocked(prisma.ssoConnection.findUnique).mockResolvedValue({
      id: 'c1', providerType, organizationId: 'o1', enabled: true, clientId: 'client', issuer: 'https://idp.example.test',
    } as never);
    return providerType === 'OIDC'
      ? request(app).get('/api/sso/callback?state=state&code=code')
      : request(app).post('/api/sso/callback').type('form').send({ RelayState: 'state', SAMLResponse: 'accepted' });
  }

  it.each([membership, null])('rejects an inactive account with membership %j before issuing cookies or provisioning', async (employee) => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(row({ employee }) as never);
    const res = await callback();
    expect(res.headers['set-cookie']).toBeUndefined();
    if (providerType === 'OIDC') expect(res.status).toBe(403);
    else expect(res.headers.location).toMatch(/\/login\?sso=error$/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('still issues cookies for an active member', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(row({ isActive: true }) as never);
    const res = await callback();
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/\?sso=ok$/);
    expect(res.headers['set-cookie']).toBeDefined();
  });
});

it('rejects an inactive session on the realtime stream and status endpoints', async () => {
  const token = session();
  for (const path of ['stream', 'status']) {
    await request(app).get(`/api/realtime/${path}`).query({ token }).expect(401);
  }
});

it('does not return a cached response to an inactive bearer session', async () => {
  const token = session();
  vi.mocked(prisma.idempotencyKey.findUnique).mockResolvedValue({
    expiresAt: new Date(Date.now() + 60_000), status: 'COMPLETED', responseBody: '{"private":true}',
  } as never);
  await request(app).post('/protected').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'previous').expect(401);
  expect(prisma.idempotencyKey.findUnique).not.toHaveBeenCalled();
});
