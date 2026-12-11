import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpApi } from './fixtures/mcp.mjs';
import { link, callTool, payloadOf, form, fieldsOf, cookieOf } from './fixtures/mcp-flow.mjs';
import { setSetting } from '../server/repositories/settings.ts';
import { expirePendingConfirmations } from '../server/mcp/confirmation.ts';

/**
 * The WhatsApp confirmation of the connector.
 *
 * The message is only sent when a human confirms it in the browser, the
 * approval is durable, and the provider is called at most once — also when two
 * confirmations race and when the server restarts between the approval and the
 * send.
 */

const SCOPE = 'whatsapp.read whatsapp.write whatsapp.send.confirmation';
const PHONE = '+99900000002';

/** Adds a recipient of the workspace. */
function addRecipient(f, { id = 'recipient-1', enabled = 1, phone = PHONE } = {}) {
  setSetting(f.db, { workspaceId: 'ws_legacy' }, 'whatsapp.enabled', true);
  f.db
    .prepare(
      'INSERT INTO whatsapp_recipients(id,workspace_id,label,phone,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(id, 'ws_legacy', 'Synthetic manager', phone, enabled, '2026-01-01', '2026-01-01');
  return id;
}

/** Prepares a message and returns the confirmation with its token. */
async function prepare(f, token, options = {}) {
  const { result } = await callTool(f, token, 'prepare_whatsapp_message', {
    recipient_id: options.recipientId ?? 'recipient-1',
    text: options.text ?? 'Synthetic message',
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  const confirmation = payloadOf(result);
  const url = new URL(confirmation.confirmationUrl);
  return {
    ...confirmation,
    path: `${url.pathname}${url.search}`,
    token: url.searchParams.get('token'),
  };
}

/** Opens the confirmation page and returns the proof of its form. */
async function openConfirmation(f, confirmation, user = 'owner') {
  const page = await f.request(confirmation.path, { user });
  return {
    page,
    fields: fieldsOf(page.text),
    cookie: cookieOf(page, 'romani_mcp_csrf'),
  };
}

/** Confirms the message in the browser. */
async function confirm(f, confirmation, { user = 'owner', proof } = {}) {
  const opened = proof ?? (await openConfirmation(f, confirmation, user));
  return f.request(confirmation.path, {
    method: 'POST',
    raw: true,
    body: form({ csrf_token: opened.fields.csrf_token }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: f.base },
    cookies: { romani_mcp_csrf: opened.cookie },
    user,
  });
}

test('preparing a message sends nothing', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    assert.equal(f.calls.length, 0, 'No message is sent while it is prepared.');
    const row = f.db
      .prepare('SELECT status, message_text FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'pending');
    assert.equal(row.message_text, 'Synthetic message');
  }));

test('workspace erase cancels a prepared message even after sending is enabled again', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    const proof = await openConfirmation(f, confirmation);
    const erased = await f.request('/api/backup/erase', { method: 'POST', user: 'owner' });
    assert.equal(erased.status, 200);
    const disabled = await callTool(f, token, 'prepare_whatsapp_message', {
      recipient_id: 'recipient-1', text: 'Synthetic follow-up',
    });
    assert.equal(payloadOf(disabled.result).error.code, 'whatsapp_disabled');
    setSetting(f.db, { workspaceId: 'ws_legacy' }, 'whatsapp.enabled', true);
    const response = await confirm(f, confirmation, { proof });
    assert.match(response.text, /cancelled/);
    assert.equal(f.calls.length, 0);
    const row = f.db.prepare('SELECT message_text FROM mcp_whatsapp_confirmations WHERE id=?').get(confirmation.confirmationId);
    assert.equal(row.message_text, '');
  }));

test('the expiry sweep erases a pending message without an incoming request', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    expirePendingConfirmations(f.db, new Date(Date.parse(confirmation.expiresAt) + 1));
    const row = f.db.prepare('SELECT status, message_text FROM mcp_whatsapp_confirmations WHERE id=?').get(confirmation.confirmationId);
    assert.deepEqual({ ...row }, { status: 'expired', message_text: '' });
    assert.equal(f.calls.length, 0);
  }));

test('the confirmation page needs the session of the account that prepared it', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    const ownedPage = await f.request(confirmation.path, { user: 'owner' });
    assert.equal(ownedPage.headers.get('cache-control'), 'no-store');
    assert.equal(ownedPage.headers.get('referrer-policy'), 'same-origin');

    const anonymous = await f.request(confirmation.path, { user: null });
    assert.equal(anonymous.status, 401);

    const other = await f.request(confirmation.path, { user: 'viewer' });
    assert.equal(other.status, 403);

    const owner = await f.request(confirmation.path, { user: 'owner' });
    assert.equal(owner.status, 200);
    assert.match(owner.text, /Confirm WhatsApp message/);
    assert.equal(f.calls.length, 0);
  }));

test('the confirmation sends the message exactly once', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    const confirmed = await confirm(f, confirmation);
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.match(confirmed.text, /Message sent/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].phone, PHONE);
    assert.equal(f.calls[0].text, 'Synthetic message');

    const row = f.db
      .prepare('SELECT status, provider_message_id, attempted_at FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'accepted');
    assert.equal(row.provider_message_id, 'synthetic-1');
    assert.ok(row.attempted_at);

    // A second confirmation of the same page does not send a second message.
    const again = await confirm(f, confirmation);
    assert.equal(f.calls.length, 1, 'The provider is called once.');
    assert.notEqual(again.status, 200);
  }));

test('two confirmations that race produce one message', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    const opened = await openConfirmation(f, confirmation);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => confirm(f, confirmation, { proof: opened })),
    );
    assert.equal(f.calls.length, 1, 'The provider is called exactly once.');

    const accepted = results.filter((response) => /Message sent/.test(response.text));
    assert.equal(accepted.length, 1);
    const row = f.db
      .prepare('SELECT status FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'accepted');
  }));

test('a recipient that was disabled in the meantime refuses the message', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    f.db.prepare('UPDATE whatsapp_recipients SET enabled = 0 WHERE id = ?').run('recipient-1');
    const confirmed = await confirm(f, confirmation);
    assert.equal(confirmed.status, 409);
    assert.match(confirmed.text, /recipient_disabled/);
    assert.equal(f.calls.length, 0, 'The provider is not called.');

    const row = f.db
      .prepare('SELECT status, failure_code FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'rejected');
    assert.equal(row.failure_code, 'recipient_disabled');
  }));

test('a recipient whose number changed refuses the message', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    f.db.prepare('UPDATE whatsapp_recipients SET phone = ? WHERE id = ?').run('+99900000009', 'recipient-1');
    const confirmed = await confirm(f, confirmation);
    assert.equal(confirmed.status, 409);
    assert.match(confirmed.text, /recipient_changed/);
    assert.equal(f.calls.length, 0);
  }));

test('a demoted account refuses the message at the moment of the send', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    const proof = await openConfirmation(f, confirmation);

    f.db.prepare('UPDATE admin_users SET role = ? WHERE id = ?').run('viewer', 'owner');
    const oldPage = await f.request(confirmation.path, { user: 'owner' });
    assert.equal(oldPage.status, 403);
    assert.doesNotMatch(oldPage.text, /Synthetic message/);
    const confirmed = await confirm(f, confirmation, { proof });
    assert.equal(confirmed.status, 409);
    assert.match(confirmed.text, /forbidden/);
    assert.equal(f.calls.length, 0);
  }));

test('a revoked link refuses the message at the moment of the send', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);
    const proof = await openConfirmation(f, confirmation);

    f.db.prepare('UPDATE mcp_identity_links SET revoked_at = ? WHERE client_id = ?').run(
      new Date().toISOString(),
      'chatgpt',
    );
    const confirmed = await confirm(f, confirmation, { proof });
    assert.equal(confirmed.status, 409);
    assert.equal(f.calls.length, 0);
  }));

test('a confirmation that was interrupted by a restart stays consumed', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    // The server was interrupted after the approval was claimed.
    f.db
      .prepare("UPDATE mcp_whatsapp_confirmations SET status = 'dispatching', attempted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), confirmation.confirmationId);

    await f.restart();

    const row = f.db
      .prepare('SELECT status, failure_code FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'unknown');
    assert.equal(row.failure_code, 'interrupted');

    // The interrupted confirmation is never sent again.
    const page = await f.request(confirmation.path, { user: 'owner' });
    assert.equal(page.status, 200);
    assert.match(page.text, /unknown/);
    assert.doesNotMatch(page.text, /Confirm and send/);

    const confirmed = await confirm(f, confirmation);
    assert.equal(f.calls.length, 0, 'The provider is not called after a restart.');
  }));

test('an expired confirmation is refused', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    f.db
      .prepare("UPDATE mcp_whatsapp_confirmations SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), confirmation.confirmationId);

    const confirmed = await confirm(f, confirmation);
    assert.equal(f.calls.length, 0);
    const row = f.db
      .prepare('SELECT status FROM mcp_whatsapp_confirmations WHERE id = ?')
      .get(confirmation.confirmationId);
    assert.equal(row.status, 'expired');
  }));

test('the status of a confirmation is readable by the assistant', () =>
  mcpApi(async (f) => {
    addRecipient(f);
    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const confirmation = await prepare(f, token);

    const before = await callTool(f, token, 'get_whatsapp_confirmation_status', {
      confirmation_id: confirmation.confirmationId,
    });
    assert.equal(before.result.isError, undefined);
    assert.equal(payloadOf(before.result).status, 'pending');

    await confirm(f, confirmation);

    const after = await callTool(f, token, 'get_whatsapp_confirmation_status', {
      confirmation_id: confirmation.confirmationId,
    });
    assert.equal(payloadOf(after.result).status, 'accepted');
    assert.equal(payloadOf(after.result).providerMessageId, 'synthetic-1');
  }));
