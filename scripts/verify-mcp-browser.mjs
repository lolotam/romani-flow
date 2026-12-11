/**
 * The browser confirmation of the MCP connector.
 *
 * A real browser opens the confirmation page of a prepared WhatsApp message,
 * reads the message and confirms it. The message is sent by the fake provider
 * of the fixture, so no real message ever leaves the machine.
 *
 * The run fails when the browser cannot be started, when the page does not
 * show the message, when the message is not escaped, or when the provider was
 * not called exactly once.
 */

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { mcpApi } from './fixtures/mcp.mjs';
import { link, callTool, payloadOf } from './fixtures/mcp-flow.mjs';
import { setSetting } from '../server/repositories/settings.ts';

const SCOPE = 'whatsapp.read whatsapp.write whatsapp.send.confirmation';
const PHONE = '+99900000002';

async function loadPlaywright() {
  const specifier = process.env.PLAYWRIGHT_MODULE_PATH
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href
    : 'playwright';
  const playwright = await import(specifier);
  return playwright.chromium;
}

async function run() {
  await mcpApi(async (f) => {
    setSetting(f.db, { workspaceId: 'ws_legacy' }, 'whatsapp.enabled', true);
    f.db
      .prepare(
        'INSERT INTO whatsapp_recipients(id,workspace_id,label,phone,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run('recipient-1', 'ws_legacy', 'Synthetic manager', PHONE, 1, '2026-01-01', '2026-01-01');

    const { token } = await link(f, { user: 'owner', scope: SCOPE });
    const prepared = await callTool(f, token, 'prepare_whatsapp_message', {
      recipient_id: 'recipient-1',
      text: 'Synthetic message <script>alert(1)</script> for the browser',
    });
    assert.equal(prepared.result.isError, undefined, prepared.result.content[0].text);
    const confirmation = payloadOf(prepared.result);
    assert.equal(f.calls.length, 0, 'Nothing is sent before the confirmation.');

    const chromium = await loadPlaywright();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const [cookieName, cookieValue] = f.cookieFor('owner').split('=');
      await context.addCookies([
        { name: cookieName, value: cookieValue, url: f.base, httpOnly: true, sameSite: 'Lax' },
      ]);
      const page = await context.newPage();

      await page.goto(confirmation.confirmationUrl, { waitUntil: 'domcontentloaded' });
      const body = await page.textContent('body');
      assert.ok(body.includes('Confirm WhatsApp message'), 'The page asks for the confirmation.');
      assert.ok(body.includes('Synthetic manager'), 'The page names the recipient.');
      assert.ok(body.includes('Synthetic message'), 'The page shows the message.');
      assert.ok(
        body.includes('<script>alert(1)</script>'),
        'The message is shown as text and not as markup.',
      );
      assert.equal(
        await page.locator('script').count(),
        0,
        'The message does not become a script of the page.',
      );

      const [submitted] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === 'POST' &&
          response.url() === confirmation.confirmationUrl),
        page.click('button[type="submit"]'),
      ]);
      assert.equal(submitted.status(), 200, await submitted.text());
      await page.waitForFunction(() => document.body.innerText.includes('Message sent'), null, {
        timeout: 15000,
      });

      assert.equal(f.calls.length, 1, 'The provider is called exactly once.');
      assert.equal(f.calls[0].phone, PHONE);
      assert.ok(f.calls[0].text.includes('Synthetic message'));

      const row = f.db
        .prepare('SELECT status FROM mcp_whatsapp_confirmations WHERE id = ?')
        .get(confirmation.confirmationId);
      assert.equal(row.status, 'accepted');

      // A reload of the page does not send a second message.
      await page.reload({ waitUntil: 'domcontentloaded' });
      const after = await page.textContent('body');
      assert.ok(after.includes('accepted'), 'The page reports the state of the confirmation.');
      assert.equal(f.calls.length, 1, 'The provider is still called exactly once.');
    } finally {
      await browser.close();
    }
  });
}

run().then(
  () => {
    console.log('[BROWSER SUITE] The browser confirmation passed.');
    process.exit(0);
  },
  (error) => {
    console.error('[BROWSER SUITE] The browser confirmation failed:', error);
    process.exit(1);
  },
);
