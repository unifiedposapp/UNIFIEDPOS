import jwt from 'jsonwebtoken';
import { prisma } from '../db/client.js';
import { getJwtSecret } from './crypto.js';

type SessionIdentity = { id: string; email: string; role: string; sessionVersion: number };
type SessionClaims = Omit<SessionIdentity, 'sessionVersion'> & {
  sessionVersion?: number;
  organizationId?: string;
  employeeId?: string;
};

export function signSessionToken(user: SessionIdentity, organizationId?: string, employeeId?: string): string {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, sessionVersion: user.sessionVersion, organizationId, employeeId },
    getJwtSecret(),
    { expiresIn: (process.env.JWT_EXPIRES_IN || '8h') as jwt.SignOptions['expiresIn'] },
  );
}

export function verifySessionToken(token: string): SessionClaims | null {
  try {
    const claims = jwt.verify(token, getJwtSecret());
    if (
      typeof claims !== 'object' || claims.scope !== undefined ||
      typeof claims.id !== 'string' || !claims.id ||
      typeof claims.email !== 'string' || typeof claims.role !== 'string'
    ) return null;
    return claims as SessionClaims;
  } catch {
    return null;
  }
}

export async function isCurrentSession(claims: SessionClaims): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: claims.id },
    select: { isActive: true, sessionVersion: true },
  });
  // Tokens issued before versioning continue to work until this account is disabled.
  return !!user?.isActive && user.sessionVersion === (claims.sessionVersion === undefined ? 0 : claims.sessionVersion);
}
