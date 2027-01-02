import { Request, Response, NextFunction } from 'express';
import { query } from '../db.js';

export interface SessionUser {
  username: string;
  role: string;
  permissions: string[];
  mustChangePassword?: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: string;
  userObj?: SessionUser;
}

/**
 * Validates session token in Authorization header (`Bearer <token>`).
 * Deletes expired or orphaned sessions and populates `req.user` and `req.userObj`.
 */
export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  const tokenRaw = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const token = typeof tokenRaw === 'string' ? tokenRaw : '';
  if (!token) {
    res.status(401).json({ error: 'Unauthorized. No session token provided.' });
    return;
  }

  try {
    const { rows: sessionRows } = await query('SELECT * FROM sessions WHERE token=$1', [token]);
    const session = sessionRows[0];
    if (!session) {
      res.status(401).json({ error: 'Unauthorized. Invalid session token.' });
      return;
    }
    if (new Date() > new Date(session.expiresAt)) {
      await query('DELETE FROM sessions WHERE token=$1', [token]);
      res.status(401).json({ error: 'Unauthorized. Session expired.' });
      return;
    }
    const { rows: userRows } = await query(
      'SELECT username, role, permissions, "mustChangePassword" FROM users WHERE username=$1',
      [session.username]
    );
    if (userRows.length === 0) {
      await query('DELETE FROM sessions WHERE token=$1', [token]);
      res.status(401).json({ error: 'Unauthorized. Account no longer exists.' });
      return;
    }
    const user = userRows[0];
    req.user = session.username;
    req.userObj = {
      username: user.username,
      role: user.role || 'viewer',
      permissions: Array.isArray(user.permissions) ? user.permissions : [],
      mustChangePassword: Boolean(user.mustChangePassword),
    };
    next();
  } catch (err) {
    console.error('[Auth Middleware Error]:', err);
    res.status(500).json({ error: 'Authentication internal server error.' });
  }
}

export function requireOperator(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const role = req.userObj?.role;
  if (role !== 'admin' && role !== 'operator') {
    res.status(403).json({ error: 'Forbidden. Operator or Admin privileges required.' });
    return;
  }
  next();
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (req.userObj?.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden. Admin privileges required.' });
    return;
  }
  next();
}
