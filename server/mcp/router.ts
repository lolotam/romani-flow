import { Router } from 'express';
import express from 'express';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import type { StorageService } from '../services/storageService.js';
import type { DocumentService } from '../services/documentService.js';
import type { WhatsAppReminders } from '../notifications/whatsapp/service.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { getMcpRuntimeConfig, mcpResourceMetadata } from './config.js';
import { createVerifier, McpAuthError } from './auth.js';
import { resolvePrincipal, getActiveLink, upsertLink, parseScopes } from './identity.js';
import { recordMcpAudit } from './audit.js';
import { buildMcpServer } from './registry.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SignJWT } from 'jose';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';

import { requireAuth, tenantOf } from '../middleware/auth.js';
import { randomToken, sha256 } from './crypto.js';

import { claimConfirmation, finalizeConfirmation, expireIfNeeded, getConfirmationByToken } from './confirmation.js';

type Deps = { config: AppConfig; db: Db; storage: StorageService; documents: DocumentService; reminders: WhatsAppReminders };

type LocalIssuer = {
  issuer: string;
  jwks: () => { keys: any[] };
  signAccessToken: (input: { subject: string; clientId: string; scopes: string[]; resource: string }) => Promise<string>;
};

function createLocalIssuer(issuer: string): LocalIssuer & { publicKey: ReturnType<typeof createPublicKey> } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = createPublicKey(publicKey);
  const jwk = pub.export({ format: 'jwk' }) as any;
  jwk.kid = 'romani-mcp-1';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  return {
    issuer,
    publicKey: pub,
    jwks: () => ({ keys: [jwk] }),
    async signAccessToken({ subject, clientId, scopes, resource }) {
      return await new SignJWT({ scope: scopes.join(' '), client_id: clientId })
        .setProtectedHeader({ alg: 'RS256', kid: 'romani-mcp-1' })
        .setIssuer(issuer)
        .setSubject(subject)
        .setAudience(resource)
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(privateKey);
    },
  };
}

function html(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;line-height:1.5">${body}</body>`;
}
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch)); }

export function createMcpRouter(deps: Deps): Router {
  const { config, db } = deps;
  const runtime = getMcpRuntimeConfig(config);
  const router = Router();

  if (!runtime.enabled) return router; // disabled-by-default; app mounts nothing sensitive

  const localIssuer = runtime.issuer.startsWith(config.publicBaseUrl) ? createLocalIssuer(runtime.issuer) : null;
  const verify = createVerifier(config, localIssuer ? { localPublicKey: localIssuer.publicKey } : undefined);

  // Protected resource metadata (RFC 9728 style discovery)
  router.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json(mcpResourceMetadata(runtime));
  });
  // mounted both under /api/mcp and can be mounted at root by caller
  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      issuer: runtime.issuer,
      authorization_endpoint: `${runtime.publicBaseUrl}/api/mcp/oauth/authorize`,
      token_endpoint: `${runtime.publicBaseUrl}/api/mcp/oauth/token`,
      jwks_uri: `${runtime.publicBaseUrl}/api/mcp/oauth/jwks`,
      registration_endpoint: `${runtime.publicBaseUrl}/api/mcp/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: mcpResourceMetadata(runtime).scopes_supported,
    });
  });
  router.get('/oauth/jwks', (_req, res) => {
    if (!localIssuer) { res.status(404).json({ error: 'jwks_not_available' }); return; }
    res.json(localIssuer.jwks());
  });

  // Dynamic client registration (minimal, allowlist-gated)
  router.post('/oauth/register', express.json({ limit: '32kb' }), (req, res) => {
    const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id : (typeof req.body?.client_name === 'string' ? req.body.client_name : '');
    const redirectUris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris.filter((v: unknown) => typeof v === 'string') : [];
    if (!clientId || !runtime.allowedClientIds.includes(clientId)) {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'client_id is not allowed' });
    }
    res.status(201).json({ client_id: clientId, redirect_uris: redirectUris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] });
  });

  // Browser-authenticated linking start (requires Romani session)
  router.get('/oauth/authorize', requireAuth(config, db), asyncHandler(async (req, res) => {
    const scope = tenantOf(req);
    const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : '';
    const redirectUri = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const codeChallenge = typeof req.query.code_challenge === 'string' ? req.query.code_challenge : '';
    const codeChallengeMethod = typeof req.query.code_challenge_method === 'string' ? req.query.code_challenge_method : '';
    const scopeStr = typeof req.query.scope === 'string' ? req.query.scope : '';
    if (!runtime.allowedClientIds.includes(clientId)) return res.status(400).type('html').send(html('MCP link error', '<h1>Client not allowed</h1>'));
    if (!redirectUri || !/^https?:\/\//.test(redirectUri)) return res.status(400).type('html').send(html('MCP link error', '<h1>Invalid redirect URI</h1>'));
    if (codeChallengeMethod !== 'S256' || codeChallenge.length < 43) return res.status(400).type('html').send(html('MCP link error', '<h1>PKCE S256 required</h1>'));
    const requestedScopes = parseScopes(scopeStr);
    const scopes = requestedScopes.length > 0 ? requestedScopes : (mcpResourceMetadata(runtime).scopes_supported as any);
    const linkState = randomToken(24);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
    db.prepare(`INSERT INTO mcp_link_states (state, workspace_id, account_id, code_verifier, nonce, issuer, client_id, redirect_uri, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(linkState, scope.workspaceId, req.user!.id, codeChallenge /* store challenge; verified at token */, state, runtime.issuer, clientId, redirectUri, expiresAt, now.toISOString());

    res.type('html').send(html('Link Romani MCP', `<h1>Link assistant to Romani</h1>
      <p>Signed in as <strong>${escapeHtml(req.user!.email)}</strong>. This will allow the selected assistant client to use approved Romani MCP tools for this workspace.</p>
      <p>Client: <code>${escapeHtml(clientId)}</code></p>
      <p>Scopes: <code>${escapeHtml(scopes.join(' '))}</code></p>
      <form method="post" action="/api/mcp/oauth/authorize/confirm">
        <input type="hidden" name="link_state" value="${escapeHtml(linkState)}" />
        <input type="hidden" name="scopes" value="${escapeHtml(scopes.join(' '))}" />
        <button type="submit" style="padding:10px 16px">Approve link</button>
      </form>`));
  }));

  router.post('/oauth/authorize/confirm', requireAuth(config, db), express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
    const scope = tenantOf(req);
    const linkState = typeof req.body?.link_state === 'string' ? req.body.link_state : '';
    const scopes = parseScopes(typeof req.body?.scopes === 'string' ? req.body.scopes : '');
    const row = db.prepare(`SELECT * FROM mcp_link_states WHERE state = ?`).get(linkState) as any;
    if (!row) return res.status(404).type('html').send(html('Link error', '<h1>Link request not found</h1>'));
    if (row.workspace_id !== scope.workspaceId || row.account_id !== req.user!.id) return res.status(403).type('html').send(html('Link error', '<h1>Link request does not belong to this session</h1>'));
    if (new Date(row.expires_at).getTime() <= Date.now()) return res.status(410).type('html').send(html('Link error', '<h1>Link request expired</h1>'));

    // Upsert identity link placeholder using a deterministic subject derived from account for this local issuer.
    // For external issuers, the real subject is established by token exchange; we store pending state.
    const subject = `account:${req.user!.id}`;
    const code = randomToken(32);
    const codeHash = sha256(code);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();
    db.prepare(`DELETE FROM mcp_link_states WHERE state=?`).run(linkState);
    db.prepare(`INSERT INTO mcp_auth_codes (code_hash, workspace_id, account_id, client_id, redirect_uri, code_challenge, scopes_json, subject, issuer, expires_at, created_at, used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(codeHash, row.workspace_id, row.account_id, row.client_id, row.redirect_uri, row.code_verifier, JSON.stringify(scopes), subject, row.issuer, expiresAt, now.toISOString());

    const redirect = new URL(row.redirect_uri);
    redirect.searchParams.set('code', code);
    if (row.nonce) redirect.searchParams.set('state', row.nonce);
    res.redirect(302, redirect.toString());
  }));

  // Token endpoint (authorization_code + PKCE S256) for local issuer mode
  router.post('/oauth/token', express.urlencoded({ extended: false }), asyncHandler(async (req, res) => {
    if (!localIssuer) return res.status(400).json({ error: 'unsupported_grant_type' });
    const grantType = typeof req.body?.grant_type === 'string' ? req.body.grant_type : '';
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const codeVerifier = typeof req.body?.code_verifier === 'string' ? req.body.code_verifier : '';
    const clientId = typeof req.body?.client_id === 'string' ? req.body.client_id : '';
    const redirectUri = typeof req.body?.redirect_uri === 'string' ? req.body.redirect_uri : '';
    if (grantType !== 'authorization_code') return res.status(400).json({ error: 'unsupported_grant_type' });
    const row = db.prepare(`SELECT * FROM mcp_auth_codes WHERE code_hash = ?`).get(sha256(code)) as any;
    if (!row) return res.status(400).json({ error: 'invalid_grant' });
    if (row.used_at) return res.status(400).json({ error: 'invalid_grant' });
    if (new Date(row.expires_at).getTime() <= Date.now()) return res.status(400).json({ error: 'invalid_grant' });
    if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return res.status(400).json({ error: 'invalid_grant' });
    const expectedChallenge = sha256(codeVerifier);
    if (expectedChallenge !== row.code_challenge) return res.status(400).json({ error: 'invalid_grant' });

    const scopes = JSON.parse(row.scopes_json) as string[];
    upsertLink(db, { workspaceId: row.workspace_id, accountId: row.account_id }, { issuer: runtime.issuer, subject: row.subject, clientId: row.client_id, scopes: scopes as any });
    db.prepare(`UPDATE mcp_auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`).run(new Date().toISOString(), sha256(code));
    const accessToken = await localIssuer.signAccessToken({ subject: row.subject, clientId: row.client_id, scopes, resource: runtime.resource });
    res.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 900, scope: scopes.join(' ') });
  }));

  // MCP Streamable HTTP endpoint (stateless)
  router.post('/', express.json({ limit: '1mb' }), asyncHandler(async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${runtime.publicBaseUrl}/api/mcp/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const token = auth.slice('Bearer '.length).trim();
    let verified;
    try { verified = await verify(token); }
    catch (error) {
      const e = error as McpAuthError;
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${runtime.publicBaseUrl}/api/mcp/.well-known/oauth-protected-resource"`);
      return res.status(e.status || 401).json({ error: e.code || 'unauthorized' });
    }
    let principal;
    try { principal = resolvePrincipal(db, verified.identity); }
    catch (error: any) {
      // No linked workspace known; do not write an audit row that violates FK constraints.
      return res.status(error?.status || 403).json({ error: error?.code || 'mcp_link_required' });
    }

    const server = buildMcpServer(principal, deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless JSON responses
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));

  // Human confirmation page for WhatsApp send (browser, no MCP bearer needed)
  router.get('/confirm/:id', asyncHandler(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getConfirmationByToken(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send(html('Confirmation not found', '<h1>Confirmation not found</h1>'));
    const current = expireIfNeeded(db, row);
    if (current.status !== 'pending') {
      return res.type('html').send(html('WhatsApp confirmation', `<h1>WhatsApp confirmation</h1><p>Status: <strong>${escapeHtml(current.status)}</strong></p>`));
    }
    res.type('html').send(html('Confirm WhatsApp message', `<h1>Confirm WhatsApp message</h1>
      <p>This will send one WhatsApp message from your connected Romani workspace. Nothing is sent until you confirm.</p>
      <p><strong>Recipient:</strong> ${escapeHtml(current.recipient_label)} (${escapeHtml(current.recipient_phone)})</p>
      <p><strong>Message:</strong></p><pre style="white-space:pre-wrap;border:1px solid #ddd;padding:12px;border-radius:8px">${escapeHtml(current.message_text)}</pre>
      <form method="post" action="/api/mcp/confirm/${encodeURIComponent(current.id)}?token=${encodeURIComponent(token)}">
        <button type="submit" style="padding:10px 16px">Confirm and send</button>
      </form>`));
  }));

  router.post('/confirm/:id', asyncHandler(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getConfirmationByToken(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send(html('Confirmation not found', '<h1>Confirmation not found</h1>'));
    const claimedResult = claimConfirmation(db, row.id);
    if (!claimedResult) return res.status(404).type('html').send(html('Confirmation not found', '<h1>Confirmation not found</h1>'));
    const claimed = claimedResult.row;
    if (!claimedResult.claimed) {
      return res.type('html').send(html('WhatsApp confirmation', `<h1>WhatsApp confirmation</h1><p>Status: <strong>${escapeHtml(claimed.status)}</strong></p>`));
    }

    // Resolve principal context from stored link and live checks
    const link = getActiveLink(db, { issuer: claimed.issuer, subject: claimed.subject, clientId: claimed.client_id });
    if (!link) {
      finalizeConfirmation(db, claimed.id, 'rejected', { failureCode: 'link_missing', clearMessage: true });
      return res.status(403).type('html').send(html('WhatsApp confirmation', '<h1>Link is no longer active</h1>'));
    }
    // minimal live principal
    const live = resolvePrincipal(db, { issuer: claimed.issuer, subject: claimed.subject, clientId: claimed.client_id, scopes: parseScopes(link.scopes_json), tokenExpiresAt: null });
    // resolvePrincipal already checks active/suspended
    if (live.scope.workspaceId !== claimed.workspace_id || live.user.id !== claimed.account_id) {
      finalizeConfirmation(db, claimed.id, 'rejected', { failureCode: 'account_mismatch', clearMessage: true });
      return res.status(403).type('html').send(html('WhatsApp confirmation', '<h1>Not allowed</h1>'));
    }

    // role/scope guard at mutation boundary
    if (!live.identity.scopes.includes('whatsapp.send.confirmation') || live.user.role !== 'owner') {
      finalizeConfirmation(db, claimed.id, 'rejected', { failureCode: 'forbidden', clearMessage: true });
      return res.status(403).type('html').send(html('WhatsApp confirmation', '<h1>Not allowed</h1>'));
    }

    const text = claimed.message_text;
    if (!text) {
      finalizeConfirmation(db, claimed.id, 'unknown', { failureCode: 'missing_message', clearMessage: true });
      return res.status(409).type('html').send(html('WhatsApp confirmation', '<h1>Message unavailable</h1>'));
    }

    try {
      const { MessageClient } = await import('../whatsapp/messageClient.js');
      const client = new MessageClient(config.whatsapp);
      const result = await client.sendText(claimed.recipient_phone, text);
      if (result.kind === 'provider_accepted') {
        finalizeConfirmation(db, claimed.id, 'accepted', { providerMessageId: result.messageId ?? null, clearMessage: true });
        recordMcpAudit(db, { workspaceId: live.scope.workspaceId, accountId: live.user.id, issuer: live.identity.issuer, subject: live.identity.subject, clientId: live.identity.clientId, toolName: 'confirm_whatsapp_send', outcome: 'accepted', details: { confirmation_id: claimed.id } });
        return res.type('html').send(html('WhatsApp confirmation', '<h1>Message sent</h1><p>The WhatsApp message was sent.</p>'));
      }
      if (result.kind === 'unknown') {
        finalizeConfirmation(db, claimed.id, 'unknown', { failureCode: result.code ?? 'unknown', providerMessageId: null, clearMessage: true });
        recordMcpAudit(db, { workspaceId: live.scope.workspaceId, accountId: live.user.id, issuer: live.identity.issuer, subject: live.identity.subject, clientId: live.identity.clientId, toolName: 'confirm_whatsapp_send', outcome: 'unknown', details: { confirmation_id: claimed.id, code: result.code } });
        return res.type('html').send(html('WhatsApp confirmation', '<h1>Send result unknown</h1><p>The provider did not confirm delivery. The message was not retried automatically.</p>'));
      }
      finalizeConfirmation(db, claimed.id, 'rejected', { failureCode: result.code ?? 'failed', clearMessage: true });
      return res.status(502).type('html').send(html('WhatsApp confirmation', `<h1>Message was not sent</h1><p>${escapeHtml(result.code ?? 'failed')}</p>`));
    } catch (error: any) {
      finalizeConfirmation(db, claimed.id, 'unknown', { failureCode: 'exception', clearMessage: true });
      recordMcpAudit(db, { workspaceId: live.scope.workspaceId, accountId: live.user.id, issuer: live.identity.issuer, subject: live.identity.subject, clientId: live.identity.clientId, toolName: 'confirm_whatsapp_send', outcome: 'unknown', details: { confirmation_id: claimed.id, error: String(error?.message ?? 'error') } });
      return res.status(500).type('html').send(html('WhatsApp confirmation', '<h1>Send result unknown</h1><p>The send attempt failed unexpectedly and was not retried automatically.</p>'));
    }
  }));

  return router;
}
