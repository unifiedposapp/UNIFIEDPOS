import { prisma } from '../db/client.js';

export async function createAuditEvent(params: {
  // Null records an action of the platform itself - an operator sign-in, the off switch -
  // which belongs to no tenant and is therefore readable only from the console.
  organizationId: string | null;
  actorId?: string;
  deviceId?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  previousValue?: any;
  newValue?: any;
  metadata?: any;
}) {
  return prisma.auditEvent.create({ data: params });
}
