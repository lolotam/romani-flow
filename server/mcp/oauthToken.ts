import type { Request, Response } from 'express';
import type { Db } from '../db/connection.js';
import { findAdminById } from '../repositories/adminUsers.js';
import { isWorkspaceSuspended } from '../repositories/workspaces.js';
import { atomic } from '../notifications/whatsapp/repository.js';
import { parseScopes, revokeLinks, upsertLink } from './identity.js';
import { sha256 } from './crypto.js';
import type { McpRuntimeConfig } from './config.js';
import type { McpLocalIssuer } from './localIssuer.js';
import { CODE_VERIFIER_PATTERN, isApprovedRedirect } from './oauthParams.js';

/**
 * The token endpoint.
 *
 * The exchange is a public request: it carries no session of Romani, only
 * the code and the proof of the client. The resource of the deployment and
 * its issuer belong together, so a request that names another resource, or
 * another scope, or another issuer is refused before the code is claimed.
 */
export function createTokenHandler(
  db: Db,
  runtime: McpRuntimeConfig,
  issuer: McpLocalIssuer,
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';
    const code = typeof body.code === 'string' ? body.code : '';
    const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
    const clientId = typeof body.client_id === 'string' ? body.client_id : '';
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';

    if (grantType !== 'authorization_code') {
      res.status(400).json({ error: 'unsupported_grant_type' });
      return;
    }
    // The resource of the deployment belongs to its issuer. A request that
    // names another one, or none at all, never reaches the code.
    if (typeof body.resource !== 'string' || body.resource !== runtime.resource) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'The resource does not match this server.',
      });
      return;
    }

    const row = db.prepare(`SELECT * FROM mcp_auth_codes WHERE code_hash = ?`).get(sha256(code)) as
      | {
          workspace_id: string;
          account_id: string;
          client_id: string;
          redirect_uri: string;
          code_challenge: string;
          scopes_json: string;
          subject: string;
          issuer: string;
          expires_at: string;
          used_at: string | null;
        }
      | undefined;
    if (!row || row.used_at) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    if (row.client_id !== clientId || row.redirect_uri !== redirectUri) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    // The registration is honoured at the token endpoint as well.
    if (!isApprovedRedirect(db, runtime, clientId, redirectUri)) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    if (!CODE_VERIFIER_PATTERN.test(codeVerifier) || sha256(codeVerifier) !== row.code_challenge) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    // The stored issuer has to be the issuer of this deployment.
    if (row.issuer !== runtime.issuer) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    // The scope of the exchange has to be the scope that was approved. A
    // request that asks for another one is refused, and the code stays
    // usable for the scope it was granted with.
    if (body.scope !== undefined) {
      if (typeof body.scope !== 'string') {
        res.status(400).json({ error: 'invalid_scope' });
        return;
      }
      const approved = new Set<string>(parseScopes((JSON.parse(row.scopes_json) as string[]).join(' ')));
      const requested = new Set(body.scope.trim().split(/\s+/).filter(Boolean));
      if (requested.size !== approved.size || [...requested].some((entry) => !approved.has(entry))) {
        res.status(400).json({
          error: 'invalid_scope',
          error_description: 'The requested scope differs from the approved one.',
        });
        return;
      }
    }

    const account = findAdminById(db, row.account_id);
    if (!account?.is_active || account.workspace_id !== row.workspace_id ||
        isWorkspaceSuspended(db, row.workspace_id)) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    const scopes = parseScopes((JSON.parse(row.scopes_json) as string[]).join(' '));
    const scope = { workspaceId: row.workspace_id, accountId: row.account_id };
    const exchanged = atomic(db, () => {
      const claim = db.prepare(`UPDATE mcp_auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`)
        .run(new Date().toISOString(), sha256(code));
      if (Number(claim.changes) !== 1) return false;
      revokeLinks(db, scope, { clientId });
      upsertLink(db, scope, { issuer: runtime.issuer, subject: row.subject, clientId, scopes });
      return true;
    });
    if (!exchanged) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }

    const accessToken = await issuer.signAccessToken({
      subject: row.subject,
      clientId: row.client_id,
      scopes,
      resource: runtime.resource,
    });
    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 900,
      scope: scopes.join(' '),
    });
  };
}
