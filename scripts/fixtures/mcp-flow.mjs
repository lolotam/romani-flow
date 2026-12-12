import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CLIENT_ID, REDIRECT_URI } from './mcp.mjs';

/**
 * The helpers of the MCP tests.
 *
 * They drive the connector the way a real client does: over HTTP, with a
 * browser session, a proof of the page and a PKCE challenge.
 */

export const VERIFIER = 'synthetic-code-verifier-that-is-long-enough-for-the-flow';
export const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

export function form(fields) {
  return Object.entries(fields)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

/** Reads the hidden fields of a rendered page. */
export function fieldsOf(html) {
  const out = {};
  const pattern = /name="([^"]+)" value="([^"]*)"/g;
  let match = pattern.exec(html);
  while (match) {
    out[match[1]] = match[2];
    match = pattern.exec(html);
  }
  return out;
}

/** The value of a cookie of a response. */
export function cookieOf(response, name) {
  const cookies = response.headers.getSetCookie?.() ?? [];
  for (const entry of cookies) {
    const [pair] = entry.split(';');
    const [key, ...rest] = pair.split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

/**
 * Runs the whole authorization flow and returns the access token.
 *
 * Every step is a real request against the running server.
 */
export async function link(f, options = {}) {
  const clientId = options.clientId ?? CLIENT_ID;
  const redirectUri = options.redirectUri ?? REDIRECT_URI;
  const scope = options.scope ?? 'documents.read whatsapp.read';
  const account = options.user ?? 'admin';

  if (options.register !== false) {
    const registration = await f.request('/api/mcp/oauth/register', {
      method: 'POST',
      body: { client_id: clientId, client_name: 'Synthetic assistant', redirect_uris: [redirectUri] },
      user: null,
    });
    assertStatus(registration, 201, 'The client registers.');
  }

  const consent = await f.request(
    `/api/mcp/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&state=synthetic-state` +
      `&code_challenge=${encodeURIComponent(CHALLENGE)}&code_challenge_method=S256&scope=${encodeURIComponent(scope)}` +
      `&resource=${encodeURIComponent(`${f.base}/api/mcp`)}`,
    { user: account },
  );
  assertStatus(consent, 200, 'The consent page is rendered.');
  const fields = fieldsOf(consent.text);
  const csrfCookie = cookieOf(consent, 'romani_mcp_csrf');

  const approval = await f.request('/api/mcp/oauth/authorize/confirm', {
    method: 'POST',
    raw: true,
    body: form({
      link_state: fields.link_state,
      csrf_token: fields.csrf_token,
    }),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: f.base,
    },
    cookies: { romani_mcp_csrf: csrfCookie },
    redirect: 'manual',
    user: account,
  });
  assertStatus(approval, 302, 'The approval redirects with the code.');

  const location = new URL(approval.headers.get('location'));
  const code = location.searchParams.get('code');

  const token = await f.request('/api/mcp/oauth/token', {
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
  assertStatus(token, 200, 'The token endpoint answers with a token.');
  assert.equal(token.headers.get('cache-control'), 'no-store');

  return { token: token.json.access_token, code, redirectUri, clientId, scope: token.json.scope };
}

/** Calls a tool through the MCP client of the SDK. */
export async function callTool(f, accessToken, name, args = {}) {
  const client = new Client({ name: 'synthetic-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${f.base}/api/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const result = await client.callTool({ name, arguments: args });
    return { tools, result };
  } catch (error) {
    // A refusal of the endpoint is a refusal of the request, not a crash.
    return { tools: null, result: null, error };
  } finally {
    await client.close().catch(() => {});
  }
}

/** The payload of the answer of a tool. */
export function payloadOf(result) {
  return JSON.parse(result.content[0].text);
}

function assertStatus(response, status, message) {
  if (response.status !== status) {
    throw new Error(`${message} Expected ${status}, got ${response.status}: ${response.text.slice(0, 400)}`);
  }
}
