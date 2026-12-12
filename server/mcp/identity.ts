import { createId } from '../repositories/base.js';
import type { Db } from '../db/connection.js';
import { findAdminById } from '../repositories/adminUsers.js';
import { isWorkspaceSuspended } from '../repositories/workspaces.js';
import type { McpIdentity, McpPrincipal, McpScopeName } from './types.js';

export interface McpLinkRow {
  id: string;
  workspace_id: string;
  account_id: string;
  issuer: string;
  subject: string;
  client_id: string;
  scopes_json: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

export function parseScopes(value: unknown): McpScopeName[] {
  if (typeof value !== 'string') return [];
  const allowed = new Set<McpScopeName>([
    'documents.read',
    'documents.write',
    'settings.read',
    'settings.write',
    'whatsapp.read',
    'whatsapp.write',
    'whatsapp.send.confirmation',
  ]);
  return [...new Set(value.split(/\s+/).map((s) => s.trim()).filter(Boolean))]
    .filter((s): s is McpScopeName => allowed.has(s as McpScopeName));
}

/**
 * The scopes of a stored link.
 *
 * The scopes of a link are stored as a list, while the scopes of a token are
 * a space separated string. Both are read here.
 */
export function parseStoredScopes(value: unknown): McpScopeName[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is McpScopeName => typeof entry === 'string') as McpScopeName[];
  }
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is McpScopeName => typeof entry === 'string') as McpScopeName[];
    }
  } catch {
    // The value is not a list; it is the space separated form of a token.
  }
  return parseScopes(value);
}

export function hasScope(principal: McpPrincipal, scope: McpScopeName): boolean {
  return principal.identity.scopes.includes(scope);
}

export function assertScope(principal: McpPrincipal, scope: McpScopeName): void {
  if (!hasScope(principal, scope)) {
    throw Object.assign(new Error('Missing MCP scope.'), { status: 403, code: 'mcp_scope_denied' });
  }
}

export function assertRole(principal: McpPrincipal, role: 'owner' | 'admin' | 'editor' | 'viewer'): void {
  const rank = new Map([['viewer', 0], ['editor', 1], ['admin', 2], ['owner', 2]]);
  const have = rank.get(principal.user.role) ?? -1;
  const need = rank.get(role)!;
  if (have < need) {
    throw Object.assign(new Error('Insufficient role.'), { status: 403, code: 'forbidden' });
  }
}

export function livePrincipal(db: Db, principal: McpPrincipal): McpPrincipal {
  const current = resolvePrincipal(db, principal.identity);
  if (current.linkId !== principal.linkId || current.user.id !== principal.user.id ||
      current.scope.workspaceId !== principal.scope.workspaceId) {
    throw Object.assign(new Error('MCP identity binding changed.'), { status: 403, code: 'mcp_link_required' });
  }
  return current;
}

export function getActiveLink(db: Db, identity: Pick<McpIdentity, 'issuer' | 'subject' | 'clientId'>): McpLinkRow | null {
  const row = db
    .prepare(
      `SELECT * FROM mcp_identity_links WHERE issuer = ? AND subject = ? AND client_id = ? AND revoked_at IS NULL`,
    )
    .get(identity.issuer, identity.subject, identity.clientId) as McpLinkRow | undefined;
  return row ?? null;
}

export function resolvePrincipal(db: Db, identity: McpIdentity): McpPrincipal {
  if (identity.tokenExpiresAt !== null && Date.parse(identity.tokenExpiresAt) <= Date.now()) {
    throw Object.assign(new Error('MCP token expired.'), { status: 401, code: 'mcp_invalid_token' });
  }
  const link = getActiveLink(db, identity);
  if (!link) {
    // A token whose grant was revoked, replaced or removed cannot authorize
    // anything. The transport answers it as an invalid token, so the client
    // asks for a fresh consent instead of retrying the same token.
    throw Object.assign(new Error('MCP identity link not found.'), { status: 401, code: 'mcp_invalid_token' });
  }
  const user = findAdminById(db, link.account_id);
  if (!user || !user.is_active) {
    throw Object.assign(new Error('Account is not active.'), { status: 401, code: 'mcp_account_inactive' });
  }
  if (user.workspace_id !== link.workspace_id) {
    throw Object.assign(new Error('Workspace binding mismatch.'), { status: 403, code: 'mcp_workspace_mismatch' });
  }
  if (isWorkspaceSuspended(db, user.workspace_id)) {
    throw Object.assign(new Error('Workspace is suspended.'), { status: 403, code: 'workspace_suspended' });
  }
  const now = new Date().toISOString();
  db.prepare(`UPDATE mcp_identity_links SET last_seen_at = ?, updated_at = ? WHERE id = ?`).run(now, now, link.id);
  const approvedScopes = parseStoredScopes(link.scopes_json);
  return {
    identity: { ...identity, scopes: identity.scopes.filter((scope) => approvedScopes.includes(scope)) },
    user,
    scope: { workspaceId: user.workspace_id, accountId: user.id },
    linkId: link.id,
  };
}

export function upsertLink(db: Db, scope: { workspaceId: string; accountId: string }, identity: Pick<McpIdentity, 'issuer' | 'subject' | 'clientId' | 'scopes'>): string {
  const now = new Date().toISOString();
  const existing = getActiveLink(db, identity);
  if (existing) {
    if (existing.workspace_id !== scope.workspaceId || existing.account_id !== scope.accountId) {
      throw Object.assign(new Error('Identity link belongs to another account.'), { status: 409, code: 'mcp_link_conflict' });
    }
    db.prepare(`UPDATE mcp_identity_links SET scopes_json = ?, updated_at = ?, revoked_at = NULL WHERE id = ?`).run(
      JSON.stringify(identity.scopes),
      now,
      existing.id,
    );
    return existing.id;
  }
  const id = createId();
  const accountId = String(scope.accountId);
  if (!accountId || accountId === 'undefined') throw Object.assign(new Error('Account scope is required.'), { status: 400, code: 'mcp_scope_invalid' });
  db.prepare(
    `INSERT INTO mcp_identity_links (id, workspace_id, account_id, issuer, subject, client_id, scopes_json, created_at, updated_at, revoked_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    id,
    scope.workspaceId,
    accountId,
    identity.issuer,
    identity.subject,
    identity.clientId,
    JSON.stringify(identity.scopes),
    now,
    now,
    now,
  );
  return id;
}

export function revokeLink(db: Db, scope: { workspaceId: string; accountId: string }, linkId: string): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(`UPDATE mcp_identity_links SET revoked_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND account_id = ? AND revoked_at IS NULL`)
    .run(now, now, linkId, scope.workspaceId, scope.accountId);
  return Number(result.changes) > 0;
}

/**
 * Revokes the links of an account.
 *
 * The revocation takes effect at once: the next operation of a revoked link
 * is refused, because the link is no longer active.
 */
export function revokeLinks(
  db: Db,
  scope: { workspaceId: string; accountId: string },
  options: { clientId?: string | null } = {},
): number {
  const now = new Date().toISOString();
  const clientId = options.clientId ?? null;
  const result = clientId
    ? db
        .prepare(
          `UPDATE mcp_identity_links SET revoked_at = ?, updated_at = ? WHERE workspace_id = ? AND account_id = ? AND client_id = ? AND revoked_at IS NULL`,
        )
        .run(now, now, scope.workspaceId, scope.accountId, clientId)
    : db
        .prepare(
          `UPDATE mcp_identity_links SET revoked_at = ?, updated_at = ? WHERE workspace_id = ? AND account_id = ? AND revoked_at IS NULL`,
        )
        .run(now, now, scope.workspaceId, scope.accountId);
  return Number(result.changes);
}
