import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpApi, CLIENT_ID, OTHER_CLIENT_ID, REDIRECT_URI } from './fixtures/mcp.mjs';
import { link, callTool, form, fieldsOf, cookieOf, CHALLENGE, VERIFIER } from './fixtures/mcp-flow.mjs';
import { revokeOAuthClient } from '../server/mcp/clients.ts';

/**
 * The authorization flow of the connector, end to end over real HTTP.
 *
 * The test registers a client, approves the link in the browser of an
 * account, exchanges the code for a token, calls a tool with it, and revokes
 * the link. It uses a synthetic issuer and no real provider.
 */

test('a client registers, links an account and calls a tool with the token', () =>
  mcpApi(async (f) => {
    const { token } = await link(f);

    const linkRow = f.db
      .prepare('SELECT * FROM mcp_identity_links WHERE client_id = ? AND revoked_at IS NULL')
      .get(CLIENT_ID);
    assert.ok(linkRow, 'The approval creates the link of the identity.');
    assert.equal(linkRow.account_id, 'admin');
    assert.equal(linkRow.workspace_id, 'ws_legacy');

    const { tools, result } = await callTool(f, token, 'list_documents', { limit: 5 });
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes('list_documents'));
    assert.ok(names.includes('create_document'));
    assert.ok(names.includes('prepare_whatsapp_message'));
    assert.equal(result.isError, undefined);
    const payload = JSON.parse(result.content[0].text);
    assert.ok(Array.isArray(payload.items));
  }));

test('the metadata names the one issuer that may mint a token', () =>
  mcpApi(async (f) => {
    const metadata = await f.request('/api/mcp/.well-known/oauth-protected-resource', { user: null });
    assert.equal(metadata.status, 200);
    assert.equal(metadata.json.resource, `${f.base}/api/mcp`);
    assert.deepEqual(metadata.json.authorization_servers, [`${f.base}/api/mcp/oauth`]);

    const server = await f.request('/api/mcp/oauth/.well-known/oauth-authorization-server', { user: null });
    assert.equal(server.status, 200);
    assert.equal(server.json.issuer, `${f.base}/api/mcp/oauth`);
    assert.equal(server.json.token_endpoint, `${f.base}/api/mcp/oauth/token`);
    assert.equal(server.json.jwks_uri, `${f.base}/api/mcp/oauth/jwks`);
    // The registration endpoint is published only when the deployment opened
    // a registration without a client id. That flow is off by default, so the
    // metadata does not offer it.
    assert.equal(Object.hasOwn(server.json, 'registration_endpoint'), false);

    const jwks = await f.request('/api/mcp/oauth/jwks', { user: null });
    assert.equal(jwks.status, 200);
    assert.equal(jwks.json.keys.length, 1);
  }));

test('a redirect URI that is not registered is refused', () =>
  mcpApi(async (f) => {
    await f.request('/api/mcp/oauth/register', {
      method: 'POST',
      body: { client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI] },
      user: null,
    });

    for (const redirectUri of [
      'https://assistant.example/callback/other',
      'https://assistant.example/callback?x=1',
      'https://evil.example/callback',
    ]) {
      const consent = await f.request(
        `/api/mcp/oauth/authorize?response_type=code&client_id=${CLIENT_ID}` +
          `&redirect_uri=${encodeURIComponent(redirectUri)}&state=s` +
          `&code_challenge=${encodeURIComponent(CHALLENGE)}&code_challenge_method=S256` +
          `&resource=${encodeURIComponent(`${f.base}/api/mcp`)}`,
      );
      assert.equal(consent.status, 400, redirectUri);
      assert.match(consent.text, /not registered/i);
    }
  }));

test('registration accepts configured callbacks and preserves administrative revocation', () =>
  mcpApi(async (f) => {
    const register = (redirectUris) => f.request('/api/mcp/oauth/register', {
      method: 'POST',
      body: { client_id: CLIENT_ID, redirect_uris: redirectUris },
    });

    assert.equal((await register([])).status, 400);
    assert.equal((await register([REDIRECT_URI])).status, 201);
    assert.equal((await register([REDIRECT_URI])).status, 201);
    assert.equal(revokeOAuthClient(f.db, CLIENT_ID), true);
    assert.equal((await register([REDIRECT_URI])).status, 409);
  }));

test('a client that is not allowed may not register or link', () =>
  mcpApi(async (f) => {
    const registration = await f.request('/api/mcp/oauth/register', {
      method: 'POST',
      body: { client_id: 'unknown-client', redirect_uris: [REDIRECT_URI] },
      user: null,
    });
    assert.equal(registration.status, 400);

    const consent = await f.request(
      `/api/mcp/oauth/authorize?response_type=code&client_id=unknown-client` +
        `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${encodeURIComponent(CHALLENGE)}&code_challenge_method=S256`,
    );
    assert.equal(consent.status, 400);
  }));

test('the approval form needs the proof of the page and the origin of the site', () =>
  mcpApi(async (f) => {
    await f.request('/api/mcp/oauth/register', {
      method: 'POST',
      body: { client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI] },
      user: null,
    });
    const consent = await f.request(
      `/api/mcp/oauth/authorize?response_type=code&client_id=${CLIENT_ID}` +
        `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${encodeURIComponent(CHALLENGE)}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(`${f.base}/api/mcp`)}`,
    );
    const fields = fieldsOf(consent.text);

    const withoutProof = await f.request('/api/mcp/oauth/authorize/confirm', {
      method: 'POST',
      raw: true,
      body: form({ link_state: fields.link_state, scopes: 'documents.read' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: f.base },
      redirect: 'manual',
    });
    assert.equal(withoutProof.status, 403);

    const foreignOrigin = await f.request('/api/mcp/oauth/authorize/confirm', {
      method: 'POST',
      raw: true,
      body: form({ link_state: fields.link_state, scopes: 'documents.read', csrf_token: fields.csrf_token }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      redirect: 'manual',
    });
    assert.equal(foreignOrigin.status, 403);
  }));

test('a token is refused without a link, and the revocation of the link takes effect at once', () =>
  mcpApi(async (f) => {
    const { token } = await link(f);

    const before = await callTool(f, token, 'list_documents', {});
    assert.equal(before.result.isError, undefined);

    // The account revokes its own links.
    const page = await f.request('/api/mcp/links/revoke');
    assert.equal(page.status, 200);
    const proof = fieldsOf(page.text).csrf_token;
    const revoked = await f.request('/api/mcp/links/revoke', {
      method: 'POST',
      raw: true,
      body: form({ csrf_token: proof }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: f.base },
      cookies: { romani_mcp_csrf: cookieOf(page, 'romani_mcp_csrf') },
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.data.revoked, 1);

    const linkRow = f.db
      .prepare('SELECT revoked_at FROM mcp_identity_links WHERE client_id = ?')
      .get(CLIENT_ID);
    assert.ok(linkRow.revoked_at, 'The link is revoked.');

    const after = await callTool(f, token, 'list_documents', {});
    assert.ok(after.error, 'The revoked token is refused by the endpoint.');
    // A grant that was revoked cannot authorize a call, even while its token
    // is still a valid one: the endpoint answers with an invalid token.
    assert.equal(after.error.code, 401);
    assert.match(String(after.error.message), /mcp_invalid_token/);

    const replacement = await link(f);
    assert.equal(replacement.scope, 'documents.read whatsapp.read');
    const resumed = await callTool(f, replacement.token, 'list_documents', {});
    assert.equal(resumed.result.isError, undefined);
    const retired = await callTool(f, token, 'list_documents', {});
    assert.ok(retired.error, 'Reconnecting must not restore access to a retired token.');
  }));

test('the role of the linked account decides what the token may do', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, {
      user: 'viewer',
      scope: 'documents.read documents.write',
    });
    const linkRow = f.db
      .prepare('SELECT account_id, workspace_id FROM mcp_identity_links WHERE client_id = ?')
      .get(CLIENT_ID);
    assert.equal(linkRow.account_id, 'viewer');
    assert.equal(linkRow.workspace_id, 'ws_legacy');

    // A viewer reads the documents of the workspace of its link.
    const read = await callTool(f, token, 'list_documents', {});
    assert.equal(read.result.isError, undefined);

    // A viewer does not write.
    const write = await callTool(f, token, 'create_category', {
      name: 'Synthetic category',
      name_ar: 'فئة اختبار',
    });
    assert.equal(write.result.isError, true);
    const payload = JSON.parse(write.result.content[0].text);
    assert.equal(payload.error.code, 'forbidden');
  }));

test('the code of an approval is used once', () =>
  mcpApi(async (f) => {
    const { code, redirectUri, clientId } = await link(f);
    const replay = await f.request('/api/mcp/oauth/token', {
      method: 'POST',
      raw: true,
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: `${f.base}/api/mcp`,
      }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      user: null,
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, 'invalid_grant');
  }));

test('a code of another client or another redirect URI is refused', () =>
  mcpApi(async (f) => {
    const { code, clientId } = await link(f);
    const other = await f.request('/api/mcp/oauth/token', {
      method: 'POST',
      raw: true,
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        client_id: OTHER_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        resource: `${f.base}/api/mcp`,
      }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      user: null,
    });
    assert.equal(other.status, 400);
    assert.equal(other.json.error, 'invalid_grant');
  }));

test('the MCP endpoint refuses a request without a token', () =>
  mcpApi(async (f) => {
    const response = await f.request('/api/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      user: null,
    });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /oauth-protected-resource/);
  }));
