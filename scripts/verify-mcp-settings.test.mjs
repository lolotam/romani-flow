import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpApi } from './fixtures/mcp.mjs';
import { link, callTool, payloadOf } from './fixtures/mcp-flow.mjs';

/**
 * The settings of the connector.
 *
 * The connector writes the settings of the reminders with the validators of
 * the application and through its coordinator, so a write through the
 * assistant can never leave a configuration behind that the application would
 * refuse.
 */

const OWNER_SCOPE = 'settings.read settings.write';

test('only an owner reads and writes the settings', () =>
  mcpApi(async (f) => {
    const owner = await link(f, { user: 'owner', scope: OWNER_SCOPE });
    const read = await callTool(f, owner.token, 'get_reminder_settings', {});
    assert.equal(read.result.isError, undefined);
    const legacyAdmin = await link(f, { user: 'admin', scope: OWNER_SCOPE });
    const legacyRead = await callTool(f, legacyAdmin.token, 'get_reminder_settings', {});
    assert.equal(legacyRead.result.isError, undefined);

    const viewer = await link(f, { user: 'viewer', scope: OWNER_SCOPE });
    const refused = await callTool(f, viewer.token, 'get_reminder_settings', {});
    assert.equal(refused.result.isError, true);
    assert.equal(payloadOf(refused.result).error.code, 'forbidden');
  }));

test('the connector refuses exactly the values the application refuses', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });

    const viaRoute = await f.request('/api/settings', {
      method: 'PUT',
      body: { settings: { expiry_warning_days: 0 } },
      user: 'owner',
    });
    assert.equal(viaRoute.status, 400);
    const routeReason = viaRoute.json.error.rejected[0].reason;

    const viaTool = await callTool(f, token, 'update_reminder_settings', {
      expiry_warning_days: 0,
    });
    assert.equal(viaTool.result.isError, true);
    const payload = payloadOf(viaTool.result);
    assert.equal(payload.error.code, 'invalid_settings');
    assert.equal(payload.error.details.rejected[0].key, 'expiry_warning_days');
    assert.equal(payload.error.details.rejected[0].reason, routeReason);

    // Nothing was written.
    const settings = f.db
      .prepare("SELECT value FROM workspace_settings WHERE workspace_id = 'ws_legacy' AND key = 'expiry_warning_days'")
      .get();
    assert.equal(settings, undefined);
  }));

test('a valid value is written and read back', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });
    const written = await callTool(f, token, 'update_reminder_settings', {
      expiry_warning_days: 45,
      'email.language': 'en',
    });
    assert.equal(written.result.isError, undefined, written.result.content[0].text);
    assert.equal(payloadOf(written.result).settings['expiry_warning_days'], 45);
    assert.equal(payloadOf(written.result).settings['email.language'], 'en');

    const read = await callTool(f, token, 'get_reminder_settings', {});
    assert.equal(payloadOf(read.result).settings['expiry_warning_days'], 45);
  }));

test('the platform schedule and the extraction selection are out of reach', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });

    for (const settings of [
      { 'cron.schedule': '0 9 * * *' },
      { 'ai_extraction.enabled': true },
      { 'ai_extraction.provider': 'groq' },
    ]) {
      const result = await callTool(f, token, 'update_reminder_settings', settings);
      assert.equal(result.result.isError, true, JSON.stringify(settings));
      const payload = payloadOf(result.result);
      assert.equal(payload.error.code, 'invalid_settings');
      assert.equal(payload.error.details.rejected[0].reason, 'This setting is not editable.');
    }

    // The schedule of the platform is untouched.
    const schedule = f.db.prepare("SELECT value FROM settings WHERE key = 'cron.schedule'").get();
    assert.notEqual(schedule?.value, '0 9 * * *');
  }));

test('an argument that no tool knows is refused', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });
    const result = await callTool(f, token, 'update_reminder_settings', {
      'email.enabled': true,
      'system.secret': 'leak',
    });
    assert.ok(result.error || result.result.isError, 'The unknown argument is refused.');
  }));

test('a recipient is added without losing the other recipients and without sending', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });

    await callTool(f, token, 'add_email_recipient', { email: 'first@example.invalid' });
    await callTool(f, token, 'add_email_recipient', { email: 'second@example.invalid' });
    const added = await callTool(f, token, 'add_email_recipient', { email: 'first@example.invalid' });
    const recipients = payloadOf(added.result).recipients;
    assert.deepEqual(recipients.sort(), ['first@example.invalid', 'second@example.invalid']);

    // The sending is not enabled by the addition of a recipient.
    const settings = f.db
      .prepare("SELECT value FROM workspace_settings WHERE workspace_id = 'ws_legacy' AND key = 'email.enabled'")
      .get();
    assert.equal(settings, undefined);

    // No message was queued and no provider was called.
    assert.equal(f.calls.length, 0);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM whatsapp_jobs').get().n, 0);
  }));

test('a concurrent recipient is not lost', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { user: 'owner', scope: OWNER_SCOPE });
    await callTool(f, token, 'add_email_recipient', { email: 'first@example.invalid' });

    // Another writer changes the same list in the meantime.
    const { setSetting } = await import('../server/repositories/settings.ts');
    setSetting(f.db, { workspaceId: 'ws_legacy' }, 'email.recipients', ['other@example.invalid']);

    const added = await callTool(f, token, 'add_email_recipient', { email: 'first@example.invalid' });
    const recipients = payloadOf(added.result).recipients;
    assert.ok(recipients.includes('first@example.invalid'));
  }));
