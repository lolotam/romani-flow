import { Router } from 'express';
import express from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import { readSession, sessionToken } from '../middleware/auth.js';
import { findAdminById } from '../repositories/adminUsers.js';
import { getMcpRuntimeConfig, mcpResourceMetadata } from './config.js';
import { createVerifier, McpAuthError } from './auth.js';
import { resolvePrincipal, revokeLinks } from './identity.js';
import { buildMcpServer } from './registry.js';
import { createLocalIssuer, type McpLocalIssuer } from './localIssuer.js';
import { createMcpOAuthRouter } from './oauthRouter.js';
import { createMcpConfirmationRouter } from './confirmRoutes.js';
import { recoverInterruptedConfirmations } from './confirmation.js';
import { atomic } from '../notifications/whatsapp/repository.js';
import { MCP_CSRF_COOKIE, isSameOrigin, issueCsrfToken, verifyCsrfToken } from './csrf.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpDeps } from './types.js';

/**
 * The MCP surface of Romani.
 *
 * The connector is disabled by default. When it is enabled, the router offers
 * the protected-resource metadata, the authorization server of the local mode,
 * the browser pages of the upload and the confirmation, and the MCP endpoint
 * itself.
 */
export function createMcpRouter(deps: McpDeps): Router {
  const { config, db } = deps;
  const runtime = getMcpRuntimeConfig(config);
  const router = Router();

  if (!runtime.enabled) return router;

  // A confirmation that was claimed before a restart is reported as unknown:
  // it may have reached the provider, so it is never sent again.
  recoverInterruptedConfirmations(db);

  const localIssuer: McpLocalIssuer | null =
    runtime.mode === 'local' ? createLocalIssuer(runtime.issuer) : null;
  const verify = createVerifier(
    config,
    localIssuer ? { localPublicKey: localIssuer.publicKey } : undefined,
  );

  /**
   * The challenge of the transport.
   *
   * It names the canonical discovery document of this resource, so a client
   * finds the metadata of the server it just reached.
   */
  const challenge = (error?: string): string =>
    `Bearer${error ? ` error="${error}",` : ''} resource_metadata="${runtime.resourceMetadataUrl}"`;

  // The metadata of the protected resource. It names the one issuer that is
  // allowed to mint a token for this resource.
  router.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json(mcpResourceMetadata(runtime));
  });

  if (localIssuer) {
    router.use('/oauth', createMcpOAuthRouter(config, db, localIssuer));
  }

  router.use('/', createMcpConfirmationRouter(config, db, deps));

  // The revocation of a link. The account that owns the link revokes it, and
  // the revocation takes effect at once.
  router.post(
    '/links/revoke',
    express.urlencoded({ extended: false }),
    asyncHandler(async (req, res) => {
      const session = readSession(config, req);
      const token = sessionToken(config, req);
      if (!session || !token) {
        res.status(401).json({ error: { code: 'unauthenticated', message: 'Authentication required.' } });
        return;
      }
      if (!isSameOrigin(req.headers.origin, req.headers.host)) {
        res.status(403).json({ error: { code: 'forbidden', message: 'The request did not come from this Romani installation.' } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const presented = typeof body.csrf_token === 'string' ? body.csrf_token : '';
      const cookie = req.cookies?.[MCP_CSRF_COOKIE];
      if (
        !presented ||
        typeof cookie !== 'string' ||
        presented !== cookie ||
        !verifyCsrfToken(config.mcpActionSecret, presented, session.id, token)
      ) {
        res.status(403).json({ error: { code: 'forbidden', message: 'The request is not proven.' } });
        return;
      }

      const account = findAdminById(db, session.id);
      if (!account || Number(account.is_active) !== 1) {
        res.status(401).json({ error: { code: 'unauthenticated', message: 'Authentication required.' } });
        return;
      }

      const clientId = typeof body.client_id === 'string' && body.client_id ? body.client_id : null;
      const revoked = atomic(db, () => {
        const scope = { workspaceId: account.workspace_id, accountId: account.id };
        db.prepare(`DELETE FROM mcp_link_states WHERE workspace_id = ? AND account_id = ? AND (? IS NULL OR client_id = ?)`)
          .run(scope.workspaceId, scope.accountId, clientId, clientId);
        db.prepare(`DELETE FROM mcp_auth_codes WHERE workspace_id = ? AND account_id = ? AND (? IS NULL OR client_id = ?)`)
          .run(scope.workspaceId, scope.accountId, clientId, clientId);
        return revokeLinks(db, scope, { clientId });
      });
      res.json({ data: { revoked }, error: null });
    }),
  );

  // The page that hands out the proof of a form for the link revocation.
  router.get('/links/revoke', (req, res) => {
    const session = readSession(config, req);
    const token = sessionToken(config, req);
    if (!session || !token) {
      res.status(401).json({ error: { code: 'unauthenticated', message: 'Authentication required.' } });
      return;
    }
    const csrf = issueCsrfToken(config.mcpActionSecret, session.id, token);
    res.cookie(MCP_CSRF_COOKIE, csrf, {
      httpOnly: false,
      sameSite: 'strict',
      secure: config.env === 'production',
      maxAge: 30 * 60 * 1000,
      path: '/',
    });
    res.type('html').send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Revoke MCP links</title></head><body style="font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px"><h1>Revoke the links of the assistants</h1><p>Every assistant that is linked to this account loses its access at once.</p><form method="post" action="/api/mcp/links/revoke"><input type="hidden" name="csrf_token" value="${csrf}" /><button type="submit">Revoke the links</button></form></body></html>`,
    );
  });

  // The transport is stateless: it answers a request with POST and offers
  // no stream of its own, so a GET is refused instead of hanging.
  router.get('/', (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'method_not_allowed' });
  });

  // The MCP endpoint. Every request carries an access token, and the token
  // names the identity that is linked to a Romani account.
  router.post('/', express.json({ limit: '1mb' }), asyncHandler(async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      res.setHeader('WWW-Authenticate', challenge());
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const token = auth.slice('Bearer '.length).trim();

    let verified;
    try {
      verified = await verify(token);
    } catch (error) {
      const failure = error as McpAuthError;
      const status = failure.status || 401;
      res.setHeader('WWW-Authenticate', status === 401 ? challenge('invalid_token') : challenge());
      res.status(status).json({ error: failure.code || 'unauthorized' });
      return;
    }

    let principal;
    try {
      principal = resolvePrincipal(db, verified.identity);
    } catch (error) {
      const failure = error as { status?: number; code?: string };
      const status = failure?.status || 403;
      // A grant that is gone, revoked or replaced cannot authorize a call,
      // even when its token is still a valid one. The client is told to ask
      // for a fresh consent.
      if (status === 401) {
        res.setHeader('WWW-Authenticate', challenge('invalid_token'));
        res.status(401).json({ error: failure?.code || 'mcp_invalid_token' });
        return;
      }
      res.status(status).json({ error: failure?.code || 'mcp_link_required' });
      return;
    }

    const server = buildMcpServer(principal, deps);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));

  return router;
}
