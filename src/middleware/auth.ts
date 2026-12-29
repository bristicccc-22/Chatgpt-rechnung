import { Request, Response, NextFunction } from 'express';
import { getOrCreateUser } from '../db/users.ts';
import { verifyIncomingAuthToken } from '../server/supabaseAuth.ts';

export interface AuthenticatedTokenUser {
  uid: string;
  email?: string;
  email_verified?: boolean;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedTokenUser;
  dbUserId?: number;
  dbUserRole?: string;
}

export function hasVerifiedEmailClaim(
  decodedToken: { email?: unknown; email_verified?: unknown } | null | undefined
): boolean {
  return Boolean(
    decodedToken &&
      typeof decodedToken.email === 'string' &&
      decodedToken.email.trim().length > 0 &&
      decodedToken.email_verified === true
  );
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  try {
    const verified = await verifyIncomingAuthToken(token);
    if (!verified) {
      return res.status(401).json({ error: 'Unauthorized: Invalid token' });
    }
    if (!hasVerifiedEmailClaim(verified)) {
      return res
        .status(403)
        .json({ error: 'E-Mail-Adresse nicht verifiziert.' });
    }
    req.user = {
      uid: verified.uid,
      email: verified.email,
      email_verified: verified.email_verified,
    };
    const dbUser = await getOrCreateUser(verified.uid, verified.email);
    req.dbUserId = dbUser.id;
    req.dbUserRole = dbUser.role;
    next();
  } catch (error) {
    console.error('Error verifying Supabase auth token:', error);
    return res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
};
