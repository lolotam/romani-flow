import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { AppConfig } from '../config.js';
import { findAdminById, type AdminUser } from '../repositories/adminUsers.js';
import type { Scope } from '../repositories/base.js';
import type { Db } from '../db/connection.js';

/** Re-exported so request-bound code can type its scope without a second import. */
export type { Scope };

/**
 * Session authentication.
 *
 * A signed JWT lives in an httpOnly cookie, so the browser never exposes the
 * token to JavaScript and a cross-site request cannot read it.
 */

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
      /** Set by the selected auth middleware from the database, never from the request. */
      tenant?: Scope;
      db?: Db;
    }
  }
}

export function signSession(
  config: AppConfig,
  user: SessionUser,
): string {
  return jwt.sign(
    { sub: user.id, email: user.email, name: user.name, role: user.role },
    config.jwtSecret as string,
    { expiresIn: config.jwtTtlSeconds },
  );
}

export function setSessionCookie(config: AppConfig, res: Response, token: string): void {
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.env === 'production',
    maxAge: config.jwtTtlSeconds * 1000,
    path: '/',
  });
}

export function clearSessionCookie(config: AppConfig, res: Response): void {
  res.clearCookie(config.cookieName, { path: '/' });
}

/** Reads and verifies the session cookie. Returns null when there is no valid one. */
export function readSession(config: AppConfig, req: Request): SessionUser | null {
  const token = req.cookies?.[config.cookieName];
  if (typeof token !== 'string' || token.length === 0) return null;

  try {
    const payload = jwt.verify(token, config.jwtSecret as string) as {
      sub: string;
      email: string;
      name: string;
      role: string;
    };
    return {
      id: payload.sub,
      email: payload.email,
      name: payload.name,
      role: payload.role,
    };
  } catch {
    return null;
  }
}

/** The raw session token of a request, used to bind a one-time form to it. */
export function sessionToken(config: AppConfig, req: Request): string | null {
  const token = req.cookies?.[config.cookieName];
  return typeof token === 'string' && token.length > 0 ? token : null;
}

/** Rejects the request with 401 when no valid session is present. */
export function requireAuth(config: AppConfig, db: Db) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const session = readSession(config, req);
    if (!session) {
      res.status(401).json({
        data: null,
        error: { message: 'Authentication required.', code: 'unauthenticated' },
      });
      return;
    }

    // The session must still map to an active account. The role is read from
    // the database rather than from the token, so a demoted account loses its
    // privileges without waiting for the token to expire.
    const admin = findAdminById(db, session.id);
    if (!admin || admin.is_active !== 1) {
      clearSessionCookie(config, res);
      res.status(401).json({
        data: null,
        error: { message: 'Session is no longer valid.', code: 'unauthenticated' },
      });
      return;
    }

    const ws = db.prepare('SELECT id, suspended_at FROM workspaces WHERE id = ?').get(admin.workspace_id) as
      | { id: string; suspended_at: string | null }
      | undefined;

    if (!ws) {
      clearSessionCookie(config, res);
      res.status(401).json({
        data: null,
        error: { message: 'Workspace does not exist.', code: 'workspace_not_found' },
      });
      return;
    }

    if (ws.suspended_at) {
      res.status(403).json({
        data: null,
        error: { message: 'This workspace is suspended.', code: 'workspace_suspended' },
      });
      return;
    }

    req.user = { ...session, role: admin.role };
    req.tenant = { workspaceId: admin.workspace_id, accountId: admin.id };
    next();
  };
}

/**
 * The workspace of an authenticated request.
 *
 * Throws instead of falling back to any default: a route that reaches tenant
 * data without a resolved workspace is a bug, and must fail loudly.
 */
export function tenantOf(req: Request): Scope {
  if (!req.tenant?.workspaceId) throw new Error('tenant_not_resolved');
  return req.tenant;
}

export type WorkspaceRole = 'viewer' | 'editor' | 'owner';

/** The legacy administrator sits at the owner level, so existing sessions keep their access. */
const ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 1, editor: 2, owner: 3 };

export function requireRole(minimum: WorkspaceRole) {
  const required = ROLE_RANK[minimum];
  return (req: Request, res: Response, next: NextFunction): void => {
    const role = req.user?.role === 'admin' ? 'owner' : req.user?.role;
    const actual = ROLE_RANK[role as WorkspaceRole] ?? 0;
    if (actual < required) {
      res.status(403).json({
        data: null,
        error: { message: 'Administrator privileges are required.', code: 'forbidden' },
      });
      return;
    }
    next();
  };
}

/** Restricts a route to owner accounts (legacy admin included). */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  requireRole('owner')(req, res, next);
}

export function toSessionUser(admin: AdminUser): SessionUser {
  return { id: admin.id, email: admin.email, name: admin.name, role: admin.role };
}
