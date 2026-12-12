import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { insertRow } from '../server/repositories/base.ts';
import { addWorkspaceB, LEG } from './fixtures/workspace-b.mjs';
import { cookieOf, payloadOf } from './fixtures/mcp-flow.mjs';
import {
  accessToken, approveCode, authorize, browserPost, callback, confirm, connectionsApi, exchange, mcpPost, register,
  CHATGPT_CALLBACK, CLAUDE_CALLBACK, ISSUER_METADATA, LEGACY_CALLBACK, LEGACY_CLIENT, MCP, OAUTH,
  RESOURCE_METADATA, SPA_MARKER, STATE,
} from './fixtures/mcp-connections.mjs';

const RESOURCE_ALIAS = `${MCP}/.well-known/oauth-protected-resource`;
const ISSUER_ALIAS = `${OAUTH}/.well-known/oauth-authorization-server`;
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const DCR = { redirect_uris: [CHATGPT_CALLBACK], token_endpoint_auth_method: 'none' };

function metadata(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/i);
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/i);
  assert.equal(response.text.includes(SPA_MARKER), false);
  return response.json;
}

function assertChallenge(f, response, invalidToken = false) {
  assert.equal(response.status, 401);
  const header = response.headers.get('www-authenticate') ?? '';
  assert.match(header, /^Bearer\b/i);
  const advertised = header.match(/\bresource_metadata="([^"]+)"/)?.[1];
  assert.equal(advertised, f.base + RESOURCE_METADATA);
  if (invalidToken) assert.match(header, /\berror="invalid_token"/);
  return new URL(advertised).pathname;
}

function registered(response, id, redirects) {
  assert.equal(response.status, 201, 'The approved public profile must enroll');
  assert.equal(response.json?.client_id, id);
  assert.deepEqual([...response.json.redirect_uris].sort(), [...redirects].sort());
  assert.equal(response.json.token_endpoint_auth_method, 'none');
  assert.deepEqual(response.json.grant_types, ['authorization_code']);
  assert.deepEqual(response.json.response_types, ['code']);
  assert.equal(Object.hasOwn(response.json, 'client_secret'), false);
}

function count(f, table) {
  return f.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
}

function assertLocalOAuthError(result, label) {
  assert.ok(result.status >= 400 && result.status < 500, `${label}: expected client error, received ${result.status}`);
  assert.equal(result.headers.has('location'), false, label);
}

function assertAuthorizationError(f, response, label) {
  if (!response.headers.has('location')) {
    assertLocalOAuthError(response, label);
    return;
  }
  const params = callback(response);
  assert.ok(params.has('error'), `${label}: expected a redirected OAuth error`);
  assert.equal(params.has('code'), false, label);
  assert.deepEqual(params.getAll('iss'), [f.base + OAUTH]);
  assert.deepEqual(params.getAll('state'), [STATE]);
}

async function tokenFor(f, options) {
  return accessToken(await exchange(f, await approveCode(f, options)), options?.scope);
}

test('an anonymous MCP POST advertises canonical discovery and never lists tools', () => connectionsApi(async (f) => {
  const response = await mcpPost(f, TOOLS_LIST);
  assert.equal(response.json?.result, undefined);
  const advertised = assertChallenge(f, response);
  assert.equal(metadata(await f.request(advertised, { user: null })).resource, f.base + MCP);
}));

test('path-inserted metadata is JSON and matches the retained aliases', () => connectionsApi(async (f) => {
  const read = async (url) => metadata(await f.request(url, { user: null }));
  const legacyResource = await read(RESOURCE_ALIAS);
  const legacyIssuer = await read(ISSUER_ALIAS);
  const [resource, issuer] = await Promise.all([read(RESOURCE_METADATA), read(ISSUER_METADATA)]);
  assert.deepEqual(resource, legacyResource);
  assert.deepEqual(issuer, legacyIssuer);
  assert.equal(resource.resource, f.base + MCP);
  assert.deepEqual(resource.authorization_servers, [f.base + OAUTH]);
  assert.deepEqual(resource.bearer_methods_supported, ['header']);
  assert.equal(issuer.issuer, resource.authorization_servers[0]);
  assert.equal(issuer.authorization_endpoint, f.base + OAUTH + '/authorize');
  assert.equal(issuer.token_endpoint, f.base + OAUTH + '/token');
  assert.equal(issuer.jwks_uri, f.base + OAUTH + '/jwks');
  assert.deepEqual(issuer.response_types_supported, ['code']);
  assert.deepEqual(issuer.grant_types_supported, ['authorization_code']);
  assert.deepEqual(issuer.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(issuer.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(issuer.authorization_response_iss_parameter_supported, true);
}));

test('disabled public MCP paths return 404 ahead of the SPA fallback', () => connectionsApi(async (f) => {
  const spa = await f.request('/synthetic-client-route', { user: null });
  assert.equal(spa.status, 200);
  assert.ok(spa.text.includes(SPA_MARKER));
  const samples = [[RESOURCE_METADATA], [ISSUER_METADATA], [RESOURCE_ALIAS], [ISSUER_ALIAS], [MCP],
    [MCP, 'POST'], [`${OAUTH}/authorize`], [`${OAUTH}/jwks`], [`${OAUTH}/register`, 'POST'],
    [`${OAUTH}/token`, 'POST'], [`${MCP}/links/revoke`]];
  for (const [url, method] of samples) {
    const result = await f.request(url, { method, user: null });
    assert.equal(result.status, 404, url);
    assert.equal(result.text.includes(SPA_MARKER), false, url);
  }
}, { enabled: false }));

test('enabled stateless MCP responds 405 to GET without providing anonymous discovery', () => connectionsApi(async (f) => {
  const result = await f.request(MCP, { user: null, headers: { accept: 'text/event-stream' } });
  assert.equal(result.status, 405);
  assert.equal(result.text.includes(SPA_MARKER), false);
}));

test('default-off DCR preserves manual registration and omits automatic registration metadata', () => connectionsApi(async (f) => {
  registered(await register(f, { client_id: 'claude', redirect_uris: [CLAUDE_CALLBACK] }), 'claude', [CLAUDE_CALLBACK]);
  assert.equal((await register(f, DCR)).status, 400);
  assert.equal(count(f, 'mcp_oauth_clients'), 1);
  const issuer = metadata(await f.request(ISSUER_ALIAS, { user: null }));
  assert.equal(Object.hasOwn(issuer, 'registration_endpoint'), false);
}));

test('opted-in no-ID registration assigns one stable public client and discards untrusted metadata', () => connectionsApi(async (f) => {
  const marker = 'synthetic-submitted-client-name';
  const request = { ...DCR, client_name: marker, logo_uri: 'https://metadata.example.invalid/logo' };
  const first = await register(f, request);
  registered(first, 'chatgpt', [CHATGPT_CALLBACK]);
  registered(await register(f, DCR), 'chatgpt', [CHATGPT_CALLBACK]);
  assert.equal(count(f, 'mcp_oauth_clients'), 1);
  const issuer = metadata(await f.request(ISSUER_ALIAS, { user: null }));
  assert.equal(issuer.registration_endpoint, f.base + OAUTH + '/register');
  const record = f.db.prepare('SELECT client_name FROM mcp_oauth_clients WHERE client_id = ?').get('chatgpt');
  assert.equal(record.client_name === marker || first.text.includes(marker) || first.text.includes(request.logo_uri), false);

  f.db.prepare('UPDATE mcp_oauth_clients SET revoked_at = ? WHERE client_id = ?')
    .run('2026-01-01T00:00:00.000Z', 'chatgpt');
  assert.equal((await register(f, DCR)).status, 409);
  assert.equal(count(f, 'mcp_oauth_clients'), 1);
}, { dcr: true }));

test('registration refuses unapproved sets, retries with revoked profiles, and unsupported methods', () => connectionsApi(async (f) => {
  const mutations = [
    { redirect_uris: [] },
    { redirect_uris: [CLAUDE_CALLBACK], client_name: 'chatgpt' },
    { redirect_uris: [CHATGPT_CALLBACK, CLAUDE_CALLBACK] },
    { redirect_uris: [CHATGPT_CALLBACK, CHATGPT_CALLBACK] },
    { client_id: '', redirect_uris: [CHATGPT_CALLBACK] },
    { client_id: null },
    { token_endpoint_auth_method: undefined },
    { token_endpoint_auth_method: 'client_secret_basic' },
    { grant_types: ['authorization_code', 'refresh_token'] },
    { response_types: ['token'] },
    { scope: 'documents.read offline_access' },
  ];
  for (const mutation of mutations) {
    assert.equal((await register(f, { ...DCR, ...mutation })).status, 400);
  }
  assert.equal(count(f, 'mcp_oauth_clients'), 0);
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  assert.equal((await register(f, { client_id: LEGACY_CLIENT, redirect_uris: [] })).status, 400);
  f.db.prepare('UPDATE mcp_oauth_clients SET revoked_at = ? WHERE client_id = ?')
    .run('2026-01-01T00:00:00.000Z', LEGACY_CLIENT);
  assert.equal((await register(f)).status, 409);
}, { dcr: true }));

test('valid consent preserves opaque state and identifies the issuer on the exact callback', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const consent = await approveCode(f);
  assert.deepEqual(consent.params.getAll('iss'), [f.base + OAUTH]);
  assert.deepEqual(consent.params.getAll('state'), [STATE]);
  assert.equal(consent.params.has('error'), false);
  assert.equal(count(f, 'mcp_identity_links'), 0, 'Consent alone is not a grant');
  accessToken(await exchange(f, consent));
  assert.equal(count(f, 'mcp_identity_links'), 1);
}));

test('declining the rendered form consumes consent, echoes state and issuer, and issues no code', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const page = await authorize(f);
  assert.equal(page.status, 200);
  const result = await confirm(f, page, undefined, 'decline');
  const params = callback(result);
  assert.equal(params.get('error'), 'access_denied');
  assert.deepEqual(params.getAll('iss'), [f.base + OAUTH]);
  assert.deepEqual(params.getAll('state'), [STATE]);
  assert.equal(params.has('code'), false);
  assert.equal(count(f, 'mcp_auth_codes'), 0);
  assert.equal(count(f, 'mcp_identity_links'), 0);
  assertLocalOAuthError(await confirm(f, page), 'Consumed consent');
}));

test('authorize requires an explicit canonical resource and keeps S256 and simple parameters', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  assert.equal((await authorize(f)).status, 200);
  for (const fields of [{ resource: undefined }, { resource: f.base + `${MCP}/` }, { resource: [f.base + MCP, f.base + MCP] },
    { response_type: undefined }, { response_type: ['code', 'code'] }, { code_challenge_method: 'plain' },
    { code_challenge: 'A'.repeat(44) }, { redirect_uri: `${LEGACY_CALLBACK}/` }, { scope: 'offline_access' }]) {
    const result = await authorize(f, fields);
    const label = `Invalid authorization parameter ${Object.keys(fields)[0]}`;
    if (Object.hasOwn(fields, 'redirect_uri')) assertLocalOAuthError(result, label);
    else assertAuthorizationError(f, result, label);
  }
}));

test('token exchange requires the canonical resource and does not claim a code on rejection', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  for (const resource of [undefined, f.base + `${MCP}/`, [f.base + MCP, f.base + MCP]]) {
    const consent = await approveCode(f);
    const result = await exchange(f, consent, { resource });
    assert.equal(result.status, 400, 'Missing, different, and repeated resources must be rejected');
    assert.equal(Object.hasOwn(result.json ?? {}, 'access_token'), false);
    assert.equal(result.headers.has('location'), false);
    accessToken(await exchange(f, consent));
  }
}));

test('same-origin browser proof, session binding, wrong PKCE and replay retain their existing guards', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const page = await authorize(f);
  assert.equal(page.status, 200);
  assert.ok(cookieOf(page, 'romani_mcp_csrf'));
  for (const options of [{ proof: false }, { origin: 'https://other-site.example.invalid' }, { user: 'viewer' }]) {
    assertLocalOAuthError(await confirm(f, page, options), 'Unproven consent');
  }
  const code = callback(await confirm(f, page)).get('code');
  assert.ok(code);
  assertLocalOAuthError(await confirm(f, page), 'Consent replay');
  const consent = { code, clientId: LEGACY_CLIENT, redirectUri: LEGACY_CALLBACK };
  const wrongVerifier = await exchange(f, consent, { code_verifier: 'Z'.repeat(50) });
  assert.equal(wrongVerifier.status, 400);
  assert.equal(wrongVerifier.json?.error, 'invalid_grant');
  const valid = await exchange(f, consent);
  accessToken(valid);
  assert.equal((await exchange(f, consent)).status, 400);
}));

test('expired consent, expired codes, and registration revocation retain their existing guards', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const expired = '2026-01-01T00:00:00.000Z';
  const page = await authorize(f);
  assert.equal(page.status, 200);
  f.db.prepare('UPDATE mcp_link_states SET expires_at = ?').run(expired);
  assertAuthorizationError(f, await confirm(f, page), 'Expired consent');

  const expiredCode = await approveCode(f);
  f.db.prepare('UPDATE mcp_auth_codes SET expires_at = ?').run(expired);
  assertLocalOAuthError(await exchange(f, expiredCode), 'Expired code');
  const validCode = await approveCode(f);
  f.db.prepare('UPDATE mcp_oauth_clients SET revoked_at = ? WHERE client_id = ?').run(expired, LEGACY_CLIENT);
  assertLocalOAuthError(await exchange(f, validCode), 'Registration revoked before exchange');
  assert.equal(count(f, 'mcp_identity_links'), 0);
}));

test('consent refuses a pending record tied to a different issuer', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const page = await authorize(f);
  assert.equal(page.status, 200);
  const stale = 'https://old-issuer.example.invalid/api/mcp/oauth';
  f.db.prepare('UPDATE mcp_link_states SET issuer = ?').run(stale);
  assertAuthorizationError(f, await confirm(f, page), 'Stale issuer at consent');
  assert.equal(count(f, 'mcp_auth_codes'), 0);
}));

test('exchange refuses a pending record tied to a different issuer', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const consent = await approveCode(f);
  f.db.prepare('UPDATE mcp_auth_codes SET issuer = ?').run('https://old-issuer.example.invalid/api/mcp/oauth');
  assertLocalOAuthError(await exchange(f, consent), 'Stale issuer at token');
  assert.equal(count(f, 'mcp_identity_links'), 0);
}));

test('token exchange declines scope changes while retaining the original grant scope', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const consent = await approveCode(f);
  const changed = await exchange(f, consent, { scope: 'documents.read settings.read' });
  assert.equal(changed.status, 400);
  assert.equal(Object.hasOwn(changed.json ?? {}, 'access_token'), false);
  accessToken(await exchange(f, consent));
}));

test('the pinned SDK negotiates stateless HTTP, lists tools, and reads a synthetic tenant document', (t) => connectionsApi(async (f) => {
  const other = addWorkspaceB(f);
  const own = insertRow(f.db, LEG, 'documents', { title: 'Synthetic own document', employee_id: f.employee.id,
    document_type_id: f.documentType.id, expiry_date: '2030-01-01' });
  registered(await register(f, { client_id: 'claude', redirect_uris: [CLAUDE_CALLBACK] }), 'claude', [CLAUDE_CALLBACK]);
  const token = await tokenFor(f, { clientId: 'claude', redirectUri: CLAUDE_CALLBACK });
  const posts = [];
  const client = new Client({ name: 'romani-local-sdk-fixture', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(f.base + MCP), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch(input, init) {
      if (init?.method === 'POST') {
        posts.push({ method: JSON.parse(init.body).method, version: new Headers(init.headers).get('mcp-protocol-version') });
      }
      return fetch(input, init);
    },
  });
  try {
    await client.connect(transport);
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(transport.protocolVersion));
    assert.equal(transport.sessionId, undefined);
    const tools = await client.listTools();
    assert.ok(tools.tools.some(({ name }) => name === 'list_documents'));
    const read = await client.callTool({ name: 'list_documents', arguments: {} });
    assert.equal(Boolean(read.isError), false);
    const { items } = payloadOf(read);
    assert.ok(items.some(({ id }) => id === own.id));
    assert.equal(items.some(({ id }) => id === other.document.id), false);
    assert.deepEqual(posts.map(({ method }) => method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    assert.ok(posts.slice(2).every(({ version }) => version === transport.protocolVersion));
    t.diagnostic(`Local SDK negotiated MCP ${transport.protocolVersion}`);
  } finally {
    await client.close();
  }
}));

test('opted-in public registration can complete OAuth and list MCP tools locally', () => connectionsApi(async (f) => {
  registered(await register(f, DCR), 'chatgpt', [CHATGPT_CALLBACK]);
  const token = await tokenFor(f, { clientId: 'chatgpt', redirectUri: CHATGPT_CALLBACK });
  const response = await mcpPost(f, TOOLS_LIST, token);
  assert.equal(response.status, 200);
  assert.ok(response.json?.result.tools.some(({ name }) => name === 'list_documents'));
}, { dcr: true }));

test('an authenticated viewer still receives a tool role denial for an owner-only read', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const token = await tokenFor(f, { user: 'viewer', scope: 'documents.read settings.read' });
  const result = await mcpPost(f, { ...TOOLS_LIST, method: 'tools/call',
    params: { name: 'get_reminder_settings', arguments: {} } }, token);
  assert.equal(result.status, 200);
  assert.equal(result.json?.result.isError, true);
  assert.equal(JSON.parse(result.json.result.content[0].text).error.code, 'forbidden');
}));

test('account revocation invalidates a transport grant while leaving another account connected', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const original = await tokenFor(f);
  const unrelated = await tokenFor(f, { user: 'viewer' });
  assert.equal((await mcpPost(f, TOOLS_LIST, original)).status, 200);
  const path = `${MCP}/links/revoke`;
  const page = await f.request(path, { user: 'owner' });
  assert.equal(page.status, 200);
  assert.equal((await browserPost(f, path, page, {})).json?.data.revoked, 1);
  assert.equal((await mcpPost(f, TOOLS_LIST, unrelated)).status, 200);
  assertChallenge(f, await mcpPost(f, TOOLS_LIST, original), true);
  assert.equal((await mcpPost(f, TOOLS_LIST, await tokenFor(f))).status, 200);
  assertChallenge(f, await mcpPost(f, TOOLS_LIST, original), true);
}));

test('reauthorizing the same account/profile replaces its previous grant', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const first = await tokenFor(f);
  assert.equal((await mcpPost(f, TOOLS_LIST, first)).status, 200);
  const second = await tokenFor(f);
  assert.equal((await mcpPost(f, TOOLS_LIST, second)).status, 200);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM mcp_identity_links WHERE revoked_at IS NOT NULL').get().count, 1);
  assertChallenge(f, await mcpPost(f, TOOLS_LIST, first), true);
}));

test('a valid token whose synthetic grant no longer exists receives invalid_token', () => connectionsApi(async (f) => {
  registered(await register(f), LEGACY_CLIENT, [LEGACY_CALLBACK]);
  const token = await tokenFor(f);
  assert.equal((await mcpPost(f, TOOLS_LIST, token)).status, 200);
  assert.equal(f.db.prepare('DELETE FROM mcp_identity_links WHERE account_id = ? AND client_id = ?')
    .run('owner', LEGACY_CLIENT).changes, 1);
  assertChallenge(f, await mcpPost(f, TOOLS_LIST, token), true);
}));
