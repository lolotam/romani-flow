import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { mcpApi } from './mcp.mjs';
import { CHALLENGE, VERIFIER, cookieOf, form } from './mcp-flow.mjs';

export const MCP = '/api/mcp';
export const OAUTH = `${MCP}/oauth`;
export const RESOURCE_METADATA = `/.well-known/oauth-protected-resource${MCP}`;
export const ISSUER_METADATA = `/.well-known/oauth-authorization-server${OAUTH}`;
export const HISTORY = '/api/me/mcp-connections';
export const SPA_MARKER = 'synthetic-spa-fallback-marker';
export const LEGACY_CLIENT = 'fixture-static';
export const LEGACY_CALLBACK = 'https://static-client.example.invalid/callback';
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
export const STATE = 'synthetic-client-state+and=round-trip';
const CSRF_COOKIE = 'romani_mcp_csrf';

export async function connectionsApi(run, { enabled = true, dcr = false } = {}) {
  const redirects = {
    [LEGACY_CLIENT]: [LEGACY_CALLBACK],
    claude: [CLAUDE_CALLBACK],
    chatgpt: [CHATGPT_CALLBACK],
  };
  await mcpApi(async (f) => {
    writeFileSync(path.join(f.dir, 'index.html'), `<!doctype html><p>${SPA_MARKER}</p>`);
    const fetchOriginal = globalThis.fetch;
    let blockedRequests = 0;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== f.base) {
        blockedRequests += 1;
        throw new Error('Outbound fetch blocked by the MCP fixture');
      }
      return fetchOriginal(input, { ...init, redirect: 'manual' });
    };
    try {
      await run(f);
    } finally {
      globalThis.fetch = fetchOriginal;
      assert.equal(blockedRequests, 0, 'The fixture must make zero outbound fetch requests');
      assert.equal(f.calls.length, 0, 'The fixture must make zero provider send calls');
    }
  }, {
    env: {
      ROMANI_MCP_ENABLED: String(enabled),
      ROMANI_MCP_ALLOWED_CLIENT_IDS: Object.keys(redirects).join(','),
      ROMANI_MCP_CLIENT_REDIRECT_URIS: JSON.stringify(redirects),
      ...(dcr ? { ROMANI_MCP_DCR_CLIENT_IDS: 'chatgpt' } : {}),
      PLATFORM_ADMIN_EMAILS: 'editor@example.invalid',
    },
  });
}

export function register(f, body = { client_id: LEGACY_CLIENT, redirect_uris: [LEGACY_CALLBACK] }) {
  return f.request(`${OAUTH}/register`, { method: 'POST', user: null, body });
}

export function authorize(f, overrides = {}, user = 'owner') {
  const fields = {
    response_type: 'code',
    client_id: LEGACY_CLIENT,
    redirect_uri: LEGACY_CALLBACK,
    state: STATE,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    resource: f.base + MCP,
    ...overrides,
  };
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const item of [value].flat()) if (item !== undefined) query.append(key, item);
  }
  return f.request(`${OAUTH}/authorize?${query}`, { user });
}

export function browserPost(f, path, page, fields, { user = 'owner', origin = f.base, proof = true } = {}) {
  const hidden = Object.fromEntries([...page.text.matchAll(/<input\b([^>]*)>/gi)]
    .map(([, attrs]) => attributes(attrs))
    .filter(({ type, name }) => type === 'hidden' && name)
    .map(({ name, value }) => [name, value ?? '']));
  return f.request(path, {
    method: 'POST', user, raw: true,
    body: form({ ...hidden, ...fields }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
    cookies: proof ? { [CSRF_COOKIE]: cookieOf(page, CSRF_COOKIE) } : {},
  });
}

function attributes(markup) {
  return Object.fromEntries([...markup.matchAll(/\b([\w-]+)=["']([^"']*)["']/g)]
    .map(([, name, value]) => [name, value]));
}

export function confirm(f, page, options, decision = 'approve') {
  const values = decision === 'approve' ? ['approve', 'allow'] : ['decline', 'deny'];
  const forms = [...page.text.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
  for (const [, attrs, text] of forms) {
    const actionAttr = attributes(attrs).action;
    if (!actionAttr) continue;
    const action = new URL(actionAttr, f.base);
    const buttons = [...text.matchAll(/<button\b([^>]*)>/gi)].map(([, attrs]) => attributes(attrs));
    const button = buttons.find(({ name, value }) => name && values.includes(value));
    const suffix = action.pathname.split('/').at(-1);
    const implicitApproval = decision === 'approve' && suffix === 'confirm' && buttons.some(({ name }) => !name);
    if (button || values.includes(suffix) || implicitApproval) {
      assert.equal(action.origin, f.base);
      assert.ok(action.pathname.startsWith(`${OAUTH}/authorize/`));
      return browserPost(f, action.pathname + action.search, { ...page, text },
        button ? { [button.name]: button.value } : {}, options);
    }
  }
  assert.fail(`Consent must expose a usable ${decision} control`);
}

export function callback(response, expected = LEGACY_CALLBACK) {
  assert.ok([302, 303].includes(response.status), `Expected a callback redirect, received ${response.status}`);
  const location = new URL(response.headers.get('location'));
  const registered = new URL(expected);
  assert.equal(location.origin, registered.origin);
  assert.equal(location.pathname, registered.pathname);
  assert.equal(location.hash, registered.hash);
  return location.searchParams;
}

export async function approveCode(f, { user = 'owner', clientId = LEGACY_CLIENT, redirectUri = LEGACY_CALLBACK,
  scope, state = STATE } = {}) {
  const page = await authorize(f, { client_id: clientId, redirect_uri: redirectUri, scope, state }, user);
  assert.equal(page.status, 200, 'Valid authorization must render consent');
  const response = await confirm(f, page, { user });
  const params = callback(response, redirectUri);
  assert.equal(params.get('state'), state);
  const code = params.get('code');
  assert.ok(code, 'Approval returns an authorization code');
  return { code, params, clientId, redirectUri };
}

export function exchange(f, consent, overrides = {}) {
  const fields = {
    grant_type: 'authorization_code',
    code: consent.code,
    code_verifier: VERIFIER,
    client_id: consent.clientId,
    redirect_uri: consent.redirectUri,
    resource: f.base + MCP,
    ...overrides,
  };
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const item of [value].flat()) if (item !== undefined) body.append(key, item);
  }
  return f.request(`${OAUTH}/token`, { method: 'POST', user: null, raw: true, body: body.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

export function accessToken(response, scope = 'documents.read') {
  assert.equal(response.status, 200, 'Valid authorization code must exchange');
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/i);
  assert.equal(response.json?.token_type, 'Bearer');
  assert.equal(response.json?.scope, scope);
  assert.equal(response.json?.expires_in, 900);
  assert.equal(Object.hasOwn(response.json, 'refresh_token'), false);
  assert.ok(typeof response.json?.access_token === 'string' && response.json.access_token.length > 0);
  return response.json.access_token;
}

export function mcpPost(f, body, token, protocolVersion) {
  return f.request(MCP, {
    method: 'POST', user: null, body,
    headers: {
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    },
  });
}
