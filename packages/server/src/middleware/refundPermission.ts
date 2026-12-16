import type { NextFunction, Response } from 'express';
import { prisma } from '../db/client.js';
import type { AuthRequest } from './auth.js';

export function requireRefundPermission(resource: 'ORDER' | 'PAYMENT') {
  // The demo seed uses the older plural/lowercase order permission.
  const grants: { resource: string; action: string }[] = [{ resource, action: 'REFUND' }];
  if (resource === 'ORDER') grants.push({ resource: 'orders', action: 'refund' });

  return function refundPermission(req: AuthRequest, res: Response, next: NextFunction): void {
    const user = req.user;
    const deny = () => res.status(403).json({ success: false, error: 'Insufficient permissions' });
    if (!user?.id || !user.employeeId || !user.organizationId) {
      deny();
      return;
    }

    prisma.employee.findFirst({
      where: {
        id: user.employeeId,
        userId: user.id,
        organizationId: user.organizationId,
        isActive: true,
        user: { isActive: true },
        OR: [
          {
            role: {
              organizationId: user.organizationId,
              isActive: true,
              OR: [
                { name: 'OWNER', isSystem: true },
                { permissions: { some: { permission: { OR: grants } } } },
              ],
            },
          },
          // Self-registration creates an owner without assigning a Role row.
          { roleId: null, user: { role: 'OWNER' } },
        ],
      },
      select: { id: true },
    }).then((employee) => {
      if (employee) next();
      else deny();
    }).catch(next);
  };
}
