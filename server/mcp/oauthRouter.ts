import { Router, type Request } from 'express';
import express from 'express';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { readSession, sessionToken } from '../middleware/auth.js';
import { findAdminById } from '../repositories/adminUsers.js';
import { getMcpRuntimeConfig, mcpAuthorizationServerMetadata } from './config.js';
import { getOAuthClient, isRegisteredRedirect, registerOAuthClient, validateRedirectUri } from './clients.js';
import { MCP_CSRF_COOKIE, isSameOrigin, issueCsrfToken, sessionFingerprint, verifyCsrfToken } from './csrf.js';
import { randomToken, sha256 } from './crypto.js';
import { parseScopes, revokeLinks, upsertLink } from './identity.js';
import { isWorkspaceSuspended } from '../repositories/workspaces.js';
import { atomic } from '../notifications/whatsapp/repository.js';
import type { McpLocalIssuer } from './localIssuer.js';
import { errorPage, escapeHtml, page } from './html.js';

/**
 * The authorization server of Romani.
 *
 * It exists in the local mode only. In the external mode the tokens come from
 * an external issuer and Romani never mints one.
 *
 * A client registers its redirect URIs once. The authorization endpoint accepts
 * a redirect URI only when it is registered for that client, and it matches it
 * exactly. The token endpoint checks the registration again, so a redirect URI
 * that was removed after the approval cannot be used to fetch a token.
 */

const LINK_STATE_TTL_MS = 10 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

interface LinkStateRow {
  state: string;
  workspace_id: string;
  account_id: string;
  code_challenge: string;
  nonce: string;
  scopes_json: string;
  session_hash: string;
  issuer: string;
  client_id: string;
  redirect_uri: string;
  expires_at: string;
  created_at: string;
}

/** The session of the request, together with the token that binds a form to it. */
function sessionOf(config: AppConfig, req: Request): { id: string; token: string } | null {
  const session = readSession(config, req);
  const token = sessionToken(config, req);
  if (!session || !token) return null;
  return { id: session.id, token };
}

/**
 * Checks the proof of a form.
 *
 * The token has to be in the form and in the cookie, both have to be the same,
 * and the signature has to bind it to the account and the session of the
 * request.
 */
function formIsProven(
  config: AppConfig,
  req: Request,
  accountId: string,
  sessionTokenValue: string,
): boolean {
  const field = (req.body as Record<string, unknown> | undefined)?.csrf_token;
  const cookie = req.cookies?.[MCP_CSRF_COOKIE];
  if (typeof field !== 'string' || typeof cookie !== 'string') return false;
  if (field.length === 0 || field !== cookie) return false;
  return verifyCsrfToken(config.mcpActionSecret, field, accountId, sessionTokenValue);
}

export function createMcpOAuthRouter(
  config: AppConfig,
  db: Db,
  issuer: McpLocalIssuer | null,
): Router {
  const router = Router();
  const runtime = getMcpRuntimeConfig(config);

  // The metadata of the authorization server, at the path of the issuer.
  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    if (!issuer) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(mcpAuthorizationServerMetadata(runtime));
  });

  router.get('/jwks', (_req, res) => {
    if (!issuer) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(issuer.jwks());
  });

  function isApprovedRedirect(clientId: string, redirectUri: string): boolean {
    return runtime.clientRedirectUris.get(clientId)?.includes(redirectUri) === true &&
      isRegisteredRedirect(db, clientId, redirectUri);
  }

  router.post('/register', express.json({ limit: '32kb' }), (req, res) => {
    if (!issuer) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
    const clientName = typeof body.client_name === 'string' ? body.client_name.trim() : null;
    const approvedUris = runtime.clientRedirectUris.get(clientId);
    if (!approvedUris) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'The client id is not allowed.',
      });
      return;
    }
    const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris: string[] = [];
    for (const raw of rawUris) {
      const uri = validateRedirectUri(raw);
      if (!uri) {
        res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: 'A redirect URI is not a valid absolute URI.',
        });
        return;
      }
      if (!redirectUris.includes(uri)) redirectUris.push(uri);
    }
    if (redirectUris.length !== approvedUris.length || !redirectUris.every((uri) => approvedUris.includes(uri))) {
      res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description: 'The redirect URIs must match the configured client registration.',
      });
      return;
    }

    const client = registerOAuthClient(db, { clientId, clientName, redirectUris });
    if (client.revoked_at || client.redirect_uris.length !== approvedUris.length ||
        !client.redirect_uris.every((uri) => approvedUris.includes(uri))) {
      res.status(409).json({ error: 'invalid_client_metadata' });
      return;
    }
    res.status(201).json({
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      code_challenge_methods_supported: ['S256'],
    });
  });

  // The consent page of a link request.
  router.get('/authorize', (req, res) => {
    if (!issuer) {
      res.status(404).type('html').send(errorPage('Not found', 'This server does not issue tokens.'));
      return;
    }
    const query = req.query;
    const clientId = typeof query.client_id === 'string' ? query.client_id : '';
    const redirectUri = typeof query.redirect_uri === 'string' ? query.redirect_uri : '';
    const state = typeof query.state === 'string' ? query.state : '';
    const codeChallenge = typeof query.code_challenge === 'string' ? query.code_challenge : '';
    const codeChallengeMethod =
      typeof query.code_challenge_method === 'string' ? query.code_challenge_method : '';
    const responseType = typeof query.response_type === 'string' ? query.response_type : 'code';
    const scopeText = typeof query.scope === 'string' ? query.scope : '';

    const refuse = (title: string, message: string) =>
      res.status(400).type('html').send(errorPage(title, message));

    if (responseType !== 'code') return refuse('Link refused', 'Only the authorization code flow is supported.');
    if (!runtime.allowedClientIds.includes(clientId)) {
      return refuse('Link refused', 'This client is not allowed to use this connector.');
    }
    const client = getOAuthClient(db, clientId);
    if (!client || client.revoked_at) {
      return refuse('Link refused', 'This client did not register with this connector.');
    }
    if (!isApprovedRedirect(clientId, redirectUri)) {
      return refuse('Link refused', 'This redirect URI is not registered for this client.');
    }
    if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return refuse('Link refused', 'The link request needs a PKCE challenge with the S256 method.');
    }

    const session = sessionOf(config, req);
    if (!session) {
      res.status(401).type('html').send(
        errorPage('Sign in required', 'Sign in to Romani, then open the link of the assistant again.'),
      );
      return;
    }

    const requested = scopeText.trim().split(/\s+/).filter(Boolean);
    const scopes = parseScopes(requested.length > 0 ? scopeText : 'documents.read');
    if (requested.some((scope) => !scopes.some((approved) => approved === scope))) {
      return refuse('Link refused', 'The request includes an unsupported scope.');
    }

    const linkState = randomToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LINK_STATE_TTL_MS).toISOString();
    const account = findAdminById(db, session.id);
    if (!account?.is_active || isWorkspaceSuspended(db, account.workspace_id)) {
      res.status(403).type('html').send(errorPage('Link refused', 'The account is not part of a workspace.'));
      return;
    }
    db.prepare(
      `INSERT INTO mcp_link_states (state, workspace_id, account_id, code_challenge, nonce, scopes_json, session_hash, issuer, client_id, redirect_uri, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      linkState,
      account.workspace_id,
      session.id,
      codeChallenge,
      state,
      JSON.stringify(scopes),
      sessionFingerprint(session.token),
      runtime.issuer,
      clientId,
      redirectUri,
      expiresAt,
      now.toISOString(),
    );

    const csrf = issueCsrfToken(config.mcpActionSecret, session.id, session.token);
    res.cookie(MCP_CSRF_COOKIE, csrf, {
      httpOnly: false,
      sameSite: 'strict',
      secure: config.env === 'production',
      maxAge: 30 * 60 * 1000,
      path: '/',
    });

    res.type('html').send(
      page(
        'Link Romani MCP',
        `<h1>Link the assistant to Romani</h1>
         <p>Signed in as <strong>${escapeHtml(session.id)}</strong>. This allows the selected assistant to use the approved Romani tools for this workspace.</p>
         <p>Client: <code>${escapeHtml(clientId)}</code></p>
         <p>Scopes: <code>${escapeHtml(scopes.join(' '))}</code></p>
         <form method="post" action="/api/mcp/oauth/authorize/confirm">
           <input type="hidden" name="link_state" value="${escapeHtml(linkState)}" />
           <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
           <button type="submit">Approve the link</button>
         </form>`,
      ),
    );
  });

  // The approval of a link request.
  router.post(
    '/authorize/confirm',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      if (!issuer) {
        res.status(404).type('html').send(errorPage('Not found', 'This server does not issue tokens.'));
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const linkState = typeof body.link_state === 'string' ? body.link_state : '';

      const session = sessionOf(config, req);
      if (!session) {
        res.status(401).type('html').send(errorPage('Sign in required', 'Sign in to Romani to approve the link.'));
        return;
      }
      if (!isSameOrigin(req.headers.origin, req.headers.host)) {
        res.status(403).type('html').send(errorPage('Request refused', 'The request did not come from this Romani installation.'));
        return;
      }
      if (!formIsProven(config, req, session.id, session.token)) {
        res.status(403).type('html').send(errorPage('Request refused', 'The approval form is no longer valid. Open the link again.'));
        return;
      }

      const row = db.prepare(`SELECT * FROM mcp_link_states WHERE state = ?`).get(linkState) as
        | LinkStateRow
        | undefined;
      if (!row) {
        res.status(404).type('html').send(errorPage('Link refused', 'This link request is not known.'));
        return;
      }
      if (row.account_id !== session.id || row.session_hash !== sessionFingerprint(session.token)) {
        res.status(403).type('html').send(errorPage('Link refused', 'This link request belongs to another account.'));
        return;
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        res.status(410).type('html').send(errorPage('Link refused', 'This link request has expired.'));
        return;
      }
      // The registration is checked again at the approval, so a redirect URI
      // that was removed in the meantime is not used.
      if (!isApprovedRedirect(row.client_id, row.redirect_uri)) {
        res.status(400).type('html').send(errorPage('Link refused', 'This redirect URI is not registered for this client.'));
        return;
      }

      const code = randomToken(32);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + AUTH_CODE_TTL_MS).toISOString();
      const approved = atomic(db, () => {
        const claim = db.prepare('DELETE FROM mcp_link_states WHERE state = ?').run(linkState);
        if (Number(claim.changes) !== 1) return false;
        db.prepare(
          `INSERT INTO mcp_auth_codes (code_hash, workspace_id, account_id, client_id, redirect_uri, code_challenge, scopes_json, subject, issuer, expires_at, created_at, used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          sha256(code), row.workspace_id, row.account_id, row.client_id, row.redirect_uri,
          row.code_challenge, row.scopes_json, randomToken(32), row.issuer, expiresAt, now.toISOString(),
        );
        return true;
      });
      if (!approved) {
        res.status(404).type('html').send(errorPage('Link refused', 'This link request is no longer available.'));
        return;
      }

      const redirect = new URL(row.redirect_uri);
      redirect.searchParams.set('code', code);
      if (row.nonce) redirect.searchParams.set('state', row.nonce);
      res.redirect(302, redirect.toString());
    }),
  );

  // The token endpoint.
  router.post('/token', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
    if (!issuer) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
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
    if (!isApprovedRedirect(clientId, redirectUri)) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    if (sha256(codeVerifier) !== row.code_challenge) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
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
  }));

  return router;
}
