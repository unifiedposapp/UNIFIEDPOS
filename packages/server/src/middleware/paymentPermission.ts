import type { NextFunction, Response } from 'express';
import { prisma } from '../db/client.js';
import type { AuthRequest } from './auth.js';

export function requirePaymentPermission(action: 'REFUND' | 'VOID') {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const { id: userId, employeeId, organizationId } = req.user ?? {};
    try {
      // Read the current assignment so role changes take effect even for existing sessions.
      const authorized = userId && employeeId && organizationId && await prisma.employee.findFirst({
        where: {
          id: employeeId,
          userId,
          organizationId,
          isActive: true,
          role: {
            organizationId,
            isActive: true,
            OR: [
              { name: 'OWNER', isSystem: true },
              { permissions: { some: { permission: { resource: 'PAYMENT', action } } } },
            ],
          },
        },
        select: { id: true },
      });
      if (!authorized) {
        res.status(403).json({ success: false, error: 'Insufficient permissions' });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
