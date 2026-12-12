import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { addWorkspaceB, B, LEG } from './fixtures/workspace-b.mjs';
import {
  accessToken, approveCode, connectionsApi, exchange, mcpPost, register,
  CLAUDE_CALLBACK, HISTORY, ISSUER_METADATA, MCP, OAUTH, RESOURCE_METADATA,
} from './fixtures/mcp-connections.mjs';

const GRANTED = '2026-01-02T00:00:00.000Z';
const USED = '2026-01-02T01:00:00.000Z';
const OTHER_USE = '2026-01-02T02:00:00.000Z';
const REVOKED = '2026-01-02T03:00:00.000Z';
const LAST_SEEN = '2026-01-03T00:00:00.000Z';
const DETAILS_SENTINEL = 'synthetic-private-audit-detail';
const CLIENT_NAME_SENTINEL = 'synthetic-untrusted-registration-name';

function grant(f, fields = {}) {
  const id = fields.id ?? `private-grant-${randomUUID()}`;
  const row = {
    id, workspace: LEG.workspaceId, account: 'owner', issuer: f.base + OAUTH,
    subject: `private-subject-${id}`, clientId: 'fixture-unverified-client',
    grantedAt: GRANTED, revokedAt: null, lastSeenAt: GRANTED,
    ...fields,
  };
  f.db.prepare(`INSERT INTO mcp_identity_links
    (id, workspace_id, account_id, issuer, subject, client_id, scopes_json,
     created_at, updated_at, revoked_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, '["documents.read"]', ?, ?, ?, ?)`)
    .run(row.id, row.workspace, row.account, row.issuer, row.subject, row.clientId,
      row.grantedAt, row.lastSeenAt, row.revokedAt, row.lastSeenAt);
  return row;
}

function audit(f, grantRow, overrides = {}) {
  const row = { ...grantRow, tool: 'list_documents', outcome: 'ok', at: USED, ...overrides };
  f.db.prepare(`INSERT INTO mcp_audit_events
    (id, workspace_id, account_id, issuer, subject, client_id, tool_name, outcome, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), row.workspace, row.account, row.issuer, row.subject, row.clientId,
      row.tool, row.outcome, JSON.stringify({ marker: DETAILS_SENTINEL }), row.at);
}

function noStore(response) {
  assert.match(response.headers.get('cache-control') ?? '', /\bprivate\b/i);
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/i);
}

function keys(object, expected) {
  assert.deepEqual(Object.keys(object).sort(), [...expected].sort());
}

function history(response) {
  assert.equal(response.status, 200, 'Signed-in MCP history must be mounted and readable');
  noStore(response);
  keys(response.json, ['data', 'error']);
  assert.equal(response.json.error, null);
  const { data } = response.json;
  keys(data, ['enabled', 'setup', 'visibility', 'items', 'hasMore']);
  assert.equal(typeof data.enabled, 'boolean');
  assert.equal(typeof data.hasMore, 'boolean');
  assert.ok(['workspace', 'self'].includes(data.visibility));
  assert.ok(Array.isArray(data.items));
  for (const row of data.items) {
    const expected = ['clientLabelKey', 'grantState', 'grantedAt', 'revokedAt', 'lastRecordedToolAt'];
    if (data.visibility === 'workspace' || Object.hasOwn(row, 'accountLabel')) expected.push('accountLabel');
    keys(row, expected);
    assert.ok(typeof row.clientLabelKey === 'string' && row.clientLabelKey.length > 0);
    assert.ok(['granted', 'revoked'].includes(row.grantState));
    assert.ok(Number.isFinite(Date.parse(row.grantedAt)));
    for (const value of [row.revokedAt, row.lastRecordedToolAt]) {
      assert.ok(value === null || Number.isFinite(Date.parse(value)));
    }
  }
  return data;
}

function error(response, status) {
  assert.equal(response.status, status, 'History must reject the request at its app-session boundary');
  noStore(response);
  keys(response.json, ['data', 'error']);
  assert.equal(response.json.data, null);
  keys(response.json.error, ['code', 'message']);
  assert.equal(typeof response.json.error.code, 'string');
  assert.equal(typeof response.json.error.message, 'string');
}

function redacted(response, markers) {
  for (const marker of markers) {
    assert.equal(response.text.includes(marker), false, 'History exposed a private fixture marker');
  }
}

function seedMembers(f) {
  addWorkspaceB(f);
  const names = { owner: 'Synthetic Owner', admin: 'Synthetic Legacy Admin', editor: 'Synthetic Editor', viewer: 'Synthetic Viewer' };
  const update = f.db.prepare('UPDATE admin_users SET name = ? WHERE id = ?');
  for (const [id, name] of Object.entries(names)) update.run(name, id);
  for (const account of Object.keys(names)) grant(f, { account });
  grant(f, { workspace: B.workspaceId, account: 'admin-b', grantedAt: OTHER_USE });
  return names;
}

test('enabled setup publishes only public configuration and distinguishes empty history', () => connectionsApi(async (f) => {
  const response = await f.request(HISTORY, { user: 'owner' });
  const data = history(response);
  assert.equal(data.enabled, true);
  assert.equal(data.visibility, 'workspace');
  assert.deepEqual(data.items, []);
  assert.equal(data.hasMore, false);
  assert.ok(data.setup && typeof data.setup === 'object' && !Array.isArray(data.setup));

  // The plan fixes envelope and row keys, and specifies setup by public contents.
  const publicPaths = [MCP, OAUTH, RESOURCE_METADATA, ISSUER_METADATA, `${OAUTH}/authorize`, `${OAUTH}/token`];
  const setupJson = JSON.stringify(data.setup);
  for (const publicPath of publicPaths) {
    assert.ok(setupJson.includes(JSON.stringify(f.base + publicPath)), `Missing public setup URL ${publicPath}`);
  }
  assert.match(setupJson, /documents\.read/);
  assert.equal(setupJson.includes(f.base + OAUTH + '/register'), false, 'DCR is off by default');
  assert.doesNotMatch(setupJson, /"(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|action[_-]?secret|session[_-]?cookie|headers|subject|details_json|redirect_uris)"\s*:/i);
  redacted(response, [f.context().config.jwtSecret, f.context().config.mcpActionSecret, f.cookieFor('owner'),
    'fixture-static', 'static-client.example.invalid', 'PLATFORM_ADMIN_EMAILS']);
}));

test('disabled setup returns null with retained grants and keeps the same session projection', () => connectionsApi(async (f) => {
  grant(f);
  grant(f, { account: 'viewer' });
  const data = history(await f.request(HISTORY, { user: 'viewer' }));
  assert.equal(data.enabled, false);
  assert.equal(data.setup, null);
  assert.equal(data.visibility, 'self');
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].lastRecordedToolAt, null);
}, { enabled: false }));

test('owner and legacy admin see their workspace, while editor and viewer see only themselves', () => connectionsApi(async (f) => {
  const names = seedMembers(f);
  for (const user of ['owner', 'admin', 'editor', 'viewer', 'admin-b']) {
    const response = await f.request(HISTORY, { user });
    const data = history(response);
    if (['owner', 'admin'].includes(user)) {
      assert.equal(data.visibility, 'workspace');
      assert.deepEqual(data.items.map((row) => row.accountLabel).sort(), Object.values(names).sort());
      redacted(response, ['Synthetic B', OTHER_USE]);
    } else if (user === 'admin-b') {
      assert.equal(data.visibility, 'workspace');
      assert.deepEqual(data.items.map((row) => row.accountLabel), ['Synthetic B']);
      redacted(response, [...Object.values(names), GRANTED]);
    } else {
      assert.equal(data.visibility, 'self');
      assert.equal(data.items.length, 1);
      redacted(response, [...Object.entries(names).filter(([id]) => id !== user).map(([, name]) => name), 'Synthetic B']);
    }
    redacted(response, ['@example.invalid']);
  }
}));

test('the same cookie follows a live demotion and workspace move', () => connectionsApi(async (f) => {
  seedMembers(f);
  const cookie = f.cookieFor('owner');
  const read = async () => history(await f.request(HISTORY, { cookie }));
  assert.equal((await read()).items.length, 4);
  f.db.prepare('UPDATE admin_users SET role = ? WHERE id = ?').run('viewer', 'owner');
  const demoted = await read();
  assert.equal(demoted.visibility, 'self');
  assert.equal(demoted.items.length, 1);
  f.db.prepare('UPDATE admin_users SET workspace_id = ? WHERE id = ?').run(B.workspaceId, 'owner');
  grant(f, { workspace: B.workspaceId, account: 'owner', grantedAt: OTHER_USE });
  const moved = await read();
  assert.equal(moved.visibility, 'self');
  assert.deepEqual(moved.items.map((row) => row.grantedAt), [OTHER_USE]);
  const owner = history(await f.request(HISTORY, { user: 'admin' }));
  assert.equal(owner.items.length, 4, 'A retained grant remains in its original workspace');
  assert.equal(owner.items.some((row) => row.accountLabel === 'Synthetic Owner'), false,
    'A retained grant must not join a moved account label from another workspace');
}));

test('anonymous requests and MCP bearer tokens alone cannot read app history', () => connectionsApi(async (f) => {
  assert.equal((await register(f)).status, 201);
  const token = accessToken(await exchange(f, await approveCode(f)));
  for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
    const response = await f.request(HISTORY, { user: null, headers });
    error(response, 401);
    redacted(response, [token]);
  }
}));

test('inactive, deleted, suspended and unrecognized live principals fail closed', () => connectionsApi(async (f) => {
  addWorkspaceB(f);
  const inactive = f.cookieFor('viewer');
  const deleted = f.cookieFor('editor');
  f.db.prepare('UPDATE admin_users SET is_active = 0 WHERE id = ?').run('viewer');
  f.db.prepare('DELETE FROM admin_users WHERE id = ?').run('editor');
  f.db.prepare('UPDATE workspaces SET suspended_at = ? WHERE id = ?').run(GRANTED, B.workspaceId);
  f.db.prepare('UPDATE admin_users SET role = ? WHERE id = ?').run('fixture-undefined-role', 'owner');
  for (const [cookie, status] of [[inactive, 401], [deleted, 401], [f.cookieFor('admin-b'), 403], [f.cookieFor('owner'), 403]]) {
    error(await f.request(HISTORY, { cookie }), status);
  }
}));

test('pagination rejects malformed pages and scope overrides without projecting rows', () => connectionsApi(async (f) => {
  seedMembers(f);
  for (const query of ['page=0', 'page=-1', 'page=1.5', 'page=1e2', 'page=9007199254740992',
    'page=1&page=2', 'page%5Bnumber%5D=1', 'workspaceId=ws_b', 'accountId=owner', 'limit=1000']) {
    const response = await f.request(`${HISTORY}?${query}`, { user: 'viewer' });
    error(response, 400);
    redacted(response, ['Synthetic B', 'Synthetic Owner']);
  }
}));

test('history pages are bounded, stable on ties, and independent of another workspace history', () => connectionsApi(async (f) => {
  addWorkspaceB(f);
  const expected = [];
  for (let i = 0; i < 52; i++) {
    const stamp = new Date(Date.parse(REVOKED) + i * 60_000).toISOString();
    const row = grant(f, { id: `page-grant-${String(i).padStart(2, '0')}`, revokedAt: stamp });
    expected.unshift(stamp);
    audit(f, row);
    for (let n = 0; n < 10; n++) audit(f, row, { outcome: 'error', at: OTHER_USE });
    const foreign = grant(f, { workspace: B.workspaceId, account: 'admin-b', grantedAt: OTHER_USE });
    audit(f, foreign, { at: LAST_SEEN });
  }
  const before = f.db.prepare('SELECT total_changes() AS changes').get().changes;
  for (const [index, query] of ['', '?page=2', '?page=3', '?page=4'].entries()) {
    const page = history(await f.request(HISTORY + query, { user: 'owner' }));
    assert.deepEqual(page.items.map((row) => row.revokedAt), expected.slice(index * 25, (index + 1) * 25));
    assert.ok(page.items.every((row) => row.grantedAt === GRANTED && row.lastRecordedToolAt === USED));
    assert.equal(page.hasMore, index < 2);
  }
  assert.equal(f.db.prepare('SELECT total_changes() AS changes').get().changes, before);
}));

test('last use is bounded by the full grant tuple, grant lifetime, and successful tool records', () => connectionsApi(async (f) => {
  addWorkspaceB(f);
  const active = grant(f, { lastSeenAt: LAST_SEEN });
  const linked = grant(f, { grantedAt: '2026-01-01T00:00:00.000Z', revokedAt: REVOKED, lastSeenAt: LAST_SEEN });
  audit(f, linked);
  audit(f, linked, { tool: 'create_document', outcome: 'created', at: OTHER_USE });
  for (const change of [{ workspace: B.workspaceId }, { account: 'editor' }, { issuer: 'https://other.example.invalid/issuer' },
    { subject: 'fixture-older-subject' }, { clientId: 'fixture-other-client' }, { outcome: 'forbidden' },
    { tool: 'upload_handoff', outcome: 'uploaded' }, { tool: 'confirm_whatsapp_send', outcome: 'accepted' }]) {
    audit(f, linked, { at: '2026-01-02T02:30:00.000Z', ...change });
  }
  audit(f, active, { at: '2026-01-01T22:00:00.000Z' });
  audit(f, linked, { at: LAST_SEEN });
  audit(f, linked, { account: null, at: '2026-01-02T02:45:00.000Z' });
  const unused = grant(f, { grantedAt: LAST_SEEN });
  const response = await f.request(HISTORY, { user: 'owner' });
  const data = history(response);
  assert.deepEqual(data.items.map(({ grantState, grantedAt, revokedAt, lastRecordedToolAt }) =>
    [grantState, grantedAt, revokedAt, lastRecordedToolAt]), [
    ['granted', unused.grantedAt, null, null],
    ['granted', active.grantedAt, null, null],
    ['revoked', linked.grantedAt, REVOKED, OTHER_USE],
  ]);
  redacted(response, [active.id, active.subject, linked.id, linked.subject, linked.clientId, DETAILS_SENTINEL]);
}));

test('transport discovery does not count as tool use, and a real read supplies the audit timestamp', () => connectionsApi(async (f) => {
  assert.equal((await register(f)).status, 201);
  const token = accessToken(await exchange(f, await approveCode(f)));
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await mcpPost(f, list, token)).status, 200);
  const before = history(await f.request(HISTORY, { user: 'owner' }));
  assert.equal(before.items.length, 1);
  assert.equal(before.items[0].lastRecordedToolAt, null);
  const read = await mcpPost(f, { ...list, method: 'tools/call', params: { name: 'list_documents', arguments: {} } }, token);
  assert.equal(read.status, 200);
  assert.equal(Boolean(read.json?.result.isError), false);
  const auditRow = f.db.prepare("SELECT created_at FROM mcp_audit_events WHERE tool_name = 'list_documents' AND outcome = 'ok'").get();
  assert.ok(auditRow);
  const response = await f.request(HISTORY, { user: 'owner' });
  const after = history(response);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].grantedAt, before.items[0].grantedAt);
  assert.equal(after.items[0].lastRecordedToolAt, auditRow.created_at);
  redacted(response, [token]);
}));

test('client labels ignore unverified stored names and missing registration', () => connectionsApi(async (f) => {
  const unregistered = grant(f, { clientId: 'claude' });
  const registered = grant(f, { clientId: 'chatgpt', grantedAt: OTHER_USE });
  f.db.prepare(`INSERT INTO mcp_oauth_clients
    (client_id, client_name, redirect_uris_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)`)
    .run(registered.clientId, CLIENT_NAME_SENTINEL, '["https://unverified.example.invalid/callback"]', GRANTED, GRANTED);
  const response = await f.request(HISTORY, { user: 'owner' });
  const { items } = history(response);
  assert.equal(items.length, 2);
  assert.equal(items[0].clientLabelKey, items[1].clientLabelKey, 'Unverified registrations use the same generic key');
  redacted(response, [CLIENT_NAME_SENTINEL, 'unverified.example.invalid', unregistered.subject, registered.subject]);
  assert.equal((await register(f, { client_id: 'claude', redirect_uris: [CLAUDE_CALLBACK] })).status, 201);
  const verified = history(await f.request(HISTORY, { user: 'owner' }));
  assert.equal(verified.items[0].clientLabelKey, items[0].clientLabelKey);
  assert.notEqual(verified.items[1].clientLabelKey, items[1].clientLabelKey, 'An exact approved registration identifies the integration');
}));
