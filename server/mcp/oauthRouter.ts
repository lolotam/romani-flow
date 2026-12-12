import { Router, type Request, type Response } from 'express';
import express from 'express';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { readSession, sessionToken } from '../middleware/auth.js';
import { findAdminById } from '../repositories/adminUsers.js';
import { getMcpRuntimeConfig, mcpAuthorizationServerMetadata } from './config.js';
import { getOAuthClient } from './clients.js';
import { MCP_CSRF_COOKIE, isSameOrigin, issueCsrfToken, sessionFingerprint, verifyCsrfToken } from './csrf.js';
import { randomToken, sha256 } from './crypto.js';
import { parseScopes } from './identity.js';
import { isWorkspaceSuspended } from '../repositories/workspaces.js';
import { atomic } from '../notifications/whatsapp/repository.js';
import { clientLabelKey } from './connections.js';
import type { McpLocalIssuer } from './localIssuer.js';
import { errorPage, escapeHtml, page } from './html.js';
import {
  CODE_CHALLENGE_PATTERN,
  isApprovedRedirect,
  isBoundedState,
  issuerRedirect,
  single,
  workspaceName,
  type LinkStateRow,
} from './oauthParams.js';
import { createRegistrationHandler, registrationBody } from './oauthRegistration.js';
import { createTokenHandler } from './oauthToken.js';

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
 *
 * The resource of the deployment and its issuer belong together: the
 * authorization request and the token exchange both carry the canonical
 * resource, and every answer of the authorization endpoint names the issuer.
 */

const LINK_STATE_TTL_MS = 10 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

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

  router.post('/register', registrationBody, (req, res) => {
    if (!issuer) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    createRegistrationHandler(db, runtime)(req, res);
  });

  // The consent page of a link request.
  router.get('/authorize', (req, res) => {
    if (!issuer) {
      res.status(404).type('html').send(errorPage('Not found', 'This server does not issue tokens.'));
      return;
    }
    const query = req.query;

    const refuse = (title: string, message: string) =>
      res.status(400).type('html').send(errorPage(title, message));

    const clientId = single(query.client_id) ?? '';
    const redirectUri = single(query.redirect_uri) ?? '';

    // The destination has to be proven before anything is sent to it.
    if (!runtime.allowedClientIds.includes(clientId)) {
      return refuse('Link refused', 'This client is not allowed to use this connector.');
    }
    const client = getOAuthClient(db, clientId);
    if (!client || client.revoked_at) {
      return refuse('Link refused', 'This client did not register with this connector.');
    }
    if (!isApprovedRedirect(db, runtime, clientId, redirectUri)) {
      return refuse('Link refused', 'This redirect URI is not registered for this client.');
    }

    // From here on the destination is trusted, so a refusal travels to the
    // client instead of a page that the assistant cannot read.
    const state = single(query.state);
    const stateBounded = state === null || isBoundedState(state);
    const refuseAtClient = (error: string, description: string) => {
      issuerRedirect(res, redirectUri, {
        error,
        error_description: description,
        iss: runtime.issuer,
        state: stateBounded ? (state ?? undefined) : undefined,
      });
    };

    if (single(query.response_type) !== 'code') {
      return refuseAtClient('unsupported_response_type', 'Only the authorization code flow is supported.');
    }
    if (single(query.resource) !== runtime.resource) {
      return refuseAtClient('invalid_target', 'The request does not name the resource of this server.');
    }
    const codeChallenge = single(query.code_challenge) ?? '';
    if (single(query.code_challenge_method) !== 'S256' || !CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
      return refuseAtClient('invalid_request', 'The link request needs a PKCE challenge with the S256 method.');
    }
    if (!stateBounded) {
      return refuseAtClient('invalid_request', 'The state of the link request is not valid.');
    }
    const scopeText = single(query.scope) ?? '';
    const requested = scopeText.trim().split(/\s+/).filter(Boolean);
    const scopes = parseScopes(requested.length > 0 ? scopeText : 'documents.read');
    if (requested.some((scope) => !scopes.some((approved) => approved === scope))) {
      return refuseAtClient('invalid_scope', 'The request includes an unsupported scope.');
    }

    const session = sessionOf(config, req);
    if (!session) {
      res.status(401).type('html').send(
        errorPage('Sign in required', 'Sign in to Romani, then open the link of the assistant again.'),
      );
      return;
    }

    const account = findAdminById(db, session.id);
    if (!account?.is_active || isWorkspaceSuspended(db, account.workspace_id)) {
      res.status(403).type('html').send(errorPage('Link refused', 'The account is not part of a workspace.'));
      return;
    }

    const linkState = randomToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LINK_STATE_TTL_MS).toISOString();
    db.prepare(
      `INSERT INTO mcp_link_states (state, workspace_id, account_id, code_challenge, nonce, scopes_json, session_hash, issuer, client_id, redirect_uri, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      linkState,
      account.workspace_id,
      session.id,
      codeChallenge,
      state ?? '',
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

    const label = clientLabelKey(db, runtime, clientId);
    const callbackHost = new URL(redirectUri).host;
    res.type('html').send(
      page(
        'Link Romani MCP',
        `<h1>Link the assistant to Romani</h1>
         <p>This allows the selected assistant to use the approved Romani tools for this workspace.</p>
         <p>Client: <code>${escapeHtml(label)}</code></p>
         <p>Callback: <code>${escapeHtml(callbackHost)}</code></p>
         <p>Permissions: <code>${escapeHtml(scopes.join(' '))}</code></p>
         <p>Account: <strong>${escapeHtml(account.name)}</strong></p>
         <p>Workspace: <strong>${escapeHtml(workspaceName(db, account.workspace_id))}</strong></p>
         <form method="post" action="/api/mcp/oauth/authorize/confirm">
           <input type="hidden" name="link_state" value="${escapeHtml(linkState)}" />
           <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
           <button type="submit">Approve the link</button>
         </form>
         <form method="post" action="/api/mcp/oauth/authorize/decline">
           <input type="hidden" name="link_state" value="${escapeHtml(linkState)}" />
           <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
           <button type="submit" name="decision" value="decline">Decline the link</button>
         </form>`,
      ),
    );
  });

  /**
   * The shared proof of a consent decision.
   *
   * Both the approval and the refusal need the session of the request, the
   * origin of the site and the proof of the page. Without them the request is
   * refused locally, and nothing is sent to an unproven destination.
   */
  function provenConsent(
    req: Request,
    res: Response,
  ): { session: { id: string; token: string }; linkState: string } | null {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const linkState = typeof body.link_state === 'string' ? body.link_state : '';

    const session = sessionOf(config, req);
    if (!session) {
      res.status(401).type('html').send(errorPage('Sign in required', 'Sign in to Romani to answer the link request.'));
      return null;
    }
    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      res.status(403).type('html').send(errorPage('Request refused', 'The request did not come from this Romani installation.'));
      return null;
    }
    if (!formIsProven(config, req, session.id, session.token)) {
      res.status(403).type('html').send(errorPage('Request refused', 'The approval form is no longer valid. Open the link again.'));
      return null;
    }
    return { session, linkState };
  }

  /**
   * The row of a link request that belongs to the session of the request.
   *
   * A request of another account and a request that was already answered are
   * refused, and the refusal only travels to the client when the destination
   * of the request is still registered.
   */
  function consentRow(
    linkState: string,
    session: { id: string; token: string },
  ): LinkStateRow | null {
    const row = db.prepare(`SELECT * FROM mcp_link_states WHERE state = ?`).get(linkState) as
      | LinkStateRow
      | undefined;
    if (!row) return null;
    if (row.account_id !== session.id || row.session_hash !== sessionFingerprint(session.token)) return null;
    return row;
  }

  // The approval of a link request.
  router.post(
    '/authorize/confirm',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      if (!issuer) {
        res.status(404).type('html').send(errorPage('Not found', 'This server does not issue tokens.'));
        return;
      }
      const proven = provenConsent(req, res);
      if (!proven) return;
      const { session, linkState } = proven;

      const row = consentRow(linkState, session);
      if (!row) {
        res.status(404).type('html').send(errorPage('Link refused', 'This link request is not known.'));
        return;
      }
      // The registration is checked again at the approval, so a redirect URI
      // that was removed in the meantime is not used.
      if (!isApprovedRedirect(db, runtime, row.client_id, row.redirect_uri)) {
        res.status(400).type('html').send(errorPage('Link refused', 'This redirect URI is not registered for this client.'));
        return;
      }
      // The destination is proven, so a refusal travels to the client.
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        issuerRedirect(res, row.redirect_uri, {
          error: 'expired_request',
          error_description: 'The link request has expired.',
          iss: runtime.issuer,
          state: row.nonce || undefined,
        });
        return;
      }
      if (row.issuer !== runtime.issuer) {
        issuerRedirect(res, row.redirect_uri, {
          error: 'invalid_request',
          error_description: 'The link request belongs to another issuer.',
          iss: runtime.issuer,
          state: row.nonce || undefined,
        });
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

      issuerRedirect(res, row.redirect_uri, {
        code,
        iss: runtime.issuer,
        state: row.nonce || undefined,
      });
    }),
  );

  // The refusal of a link request. It consumes the request like the approval
  // does, so it cannot be answered a second time.
  router.post(
    '/authorize/decline',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      if (!issuer) {
        res.status(404).type('html').send(errorPage('Not found', 'This server does not issue tokens.'));
        return;
      }
      const proven = provenConsent(req, res);
      if (!proven) return;
      const { session, linkState } = proven;

      const row = consentRow(linkState, session);
      if (!row) {
        res.status(404).type('html').send(errorPage('Link refused', 'This link request is not known.'));
        return;
      }
      if (!isApprovedRedirect(db, runtime, row.client_id, row.redirect_uri)) {
        res.status(400).type('html').send(errorPage('Link refused', 'This redirect URI is not registered for this client.'));
        return;
      }
      const consumed = atomic(db, () =>
        Number(db.prepare('DELETE FROM mcp_link_states WHERE state = ?').run(linkState).changes) === 1,
      );
      if (!consumed) {
        res.status(404).type('html').send(errorPage('Link refused', 'This link request is no longer available.'));
        return;
      }
      issuerRedirect(res, row.redirect_uri, {
        error: 'access_denied',
        error_description: 'The link request was declined.',
        iss: runtime.issuer,
        state: row.nonce || undefined,
      });
    }),
  );

  // The token endpoint.
  router.post(
    '/token',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      if (!issuer) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      await createTokenHandler(db, runtime, issuer)(req, res);
    }),
  );

  return router;
}
