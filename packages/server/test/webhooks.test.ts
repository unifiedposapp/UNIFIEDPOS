import { Prisma } from '@prisma/client';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import webhookRoutes from '../src/routes/webhooks.js';

const { update } = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('../src/db/client.js', () => ({ prisma: { webhook: { update } } }));

const app = express();
app.use(express.json());
app.use('/api/webhooks', webhookRoutes);

const jwtSecret = 'test-only-webhook-signing-key';
const path = '/api/webhooks/webhook-1';

function updateWebhook(organizationId?: string) {
  const token = jwt.sign({ id: 'user-1', role: 'ADMIN', organizationId }, jwtSecret);
  return request(app).put(path).set('Authorization', `Bearer ${token}`);
}

beforeEach(() => {
  update.mockReset();
  vi.stubEnv('JWT_SECRET', jwtSecret);
});

afterEach(() => vi.unstubAllEnvs());

describe('webhook updates', () => {
  it('writes only editable fields and scopes the write to the authenticated organization', async () => {
    const saved = { id: 'webhook-1', organizationId: 'org-1', isActive: false, successCount: 3 };
    update.mockResolvedValue(saved);

    const res = await updateWebhook('org-1').send({ isActive: false, successCount: 0 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: saved });
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'webhook-1', organizationId: 'org-1' },
      data: { isActive: false },
    });
  });

  it('returns 404 when the scoped write finds no webhook', async () => {
    update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Record not found', {
      code: 'P2025',
      clientVersion: Prisma.prismaVersion.client,
    }));

    const res = await updateWebhook('org-1').send({ description: 'Updated label' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Webhook not found' });
  });

  it('requires an organization before writing', async () => {
    const res = await updateWebhook().send({ description: 'Updated label' });

    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('preserves the validation error response without writing', async () => {
    const res = await updateWebhook('org-1').send({ events: [] });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: 'Validation failed',
      details: [{ field: 'events' }],
    });
    expect(update).not.toHaveBeenCalled();
  });
});
