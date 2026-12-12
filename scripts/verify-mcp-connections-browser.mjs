import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { build } from 'vite';
import { mcpApi } from './fixtures/mcp.mjs';

/**
 * The MCP connections of the settings, in a real browser.
 *
 * The built application is served by the fixture of the connector, so the page
 * under test is the real one: the same component, the same translations and
 * the same API. The suite walks the states an operator meets — the address of
 * the server and its copy, the guide of every host, the history of the links,
 * the visibility of the roles, the disabled service and both languages.
 *
 * No provider is reached and no message is sent: the fixture keeps its fake
 * transport, and the browser only ever talks to the loopback origin.
 */

const SPA_DIR = resolve('.tmp-mcp-connections-spa');
const MCP = '/api/mcp';
const OAUTH = `${MCP}/oauth`;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const GRANTED_AT = '2026-01-02T00:00:00.000Z';
const USED_AT = '2026-01-02T01:00:00.000Z';

/** The hosts of the fixture, with the callback of every profile. */
const HOSTS = {
  claude: [CLAUDE_CALLBACK],
  chatgpt: [CHATGPT_CALLBACK],
};

async function loadPlaywright() {
  const specifier = process.env.PLAYWRIGHT_MODULE_PATH
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href
    : 'playwright';
  const playwright = await import(specifier);
  return playwright.chromium;
}

/** Copies the built application into the directory the fixture serves. */
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

/** The value of the session cookie of an account. */
function cookieValue(header) {
  const separator = header.indexOf('=');
  return separator < 0 ? '' : header.slice(separator + 1);
}

/**
 * A grant of the connector, with the recorded use that belongs to it.
 *
 * The grant belongs to the issuer of the fixture, so the page names the
 * integration of the client instead of a generic label.
 */
function seedGrant(f, account, clientId = 'claude') {
  const issuer = `${f.base}${OAUTH}`;
  const subject = `subject-${account}`;
  f.db.prepare(
    `INSERT INTO mcp_identity_links
      (id, workspace_id, account_id, issuer, subject, client_id, scopes_json, created_at, updated_at, revoked_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, '["documents.read"]', ?, ?, NULL, ?)`,
  ).run(
    `grant-${account}`,
    'ws_legacy',
    account,
    issuer,
    subject,
    clientId,
    GRANTED_AT,
    GRANTED_AT,
    GRANTED_AT,
  );
  f.db.prepare(
    `INSERT INTO mcp_audit_events
      (id, workspace_id, account_id, issuer, subject, client_id, tool_name, outcome, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    'ws_legacy',
    account,
    issuer,
    subject,
    clientId,
    'list_documents',
    'ok',
    '{}',
    USED_AT,
  );
}

/** Opens the settings page of an account in a browser of its own. */
async function openSettings(browser, f, options) {
  const { user, language, viewport, permissions = [] } = options;
  const context = await browser.newContext({ viewport });
  if (permissions.length > 0) await context.grantPermissions(permissions, { origin: f.base });
  if (language) {
    await context.addInitScript((value) => {
      window.localStorage.setItem('language', value);
    }, language);
  }
  await context.addCookies([
    { name: 'romani_session', value: cookieValue(f.cookieFor(user)), url: f.base },
  ]);
  const page = await context.newPage();
  await page.goto(`${f.base}/settings`, { waitUntil: 'domcontentloaded' });
  return { context, page };
}

/** Opens the MCP section of the settings, on a wide or on a narrow screen. */
async function openMcpSection(page, viewport) {
  try {
    if (viewport.width < 1024) {
      // The narrow layout carries the sections in a select.
      await page.waitForSelector('#settings-section');
      await page.selectOption('#settings-section', 'mcp');
    } else {
      await page.getByRole('tab', { name: 'MCP connections' }).click();
    }
  } catch (error) {
    // The page that did not open is reported with the address it landed on
    // and with the text it shows.
    console.error('[BROWSER SUITE] address:', page.url());
    console.error((await page.locator('body').innerText()).slice(0, 1500));
    throw error;
  }
}

async function verifyReferenceLists(page, { language, mobile = false, editable }) {
  const [section, ...names] = language === 'ar'
    ? ['القوائم المرجعية', 'الشركات', 'المناصب', 'الوزارات', 'أنواع الوثائق']
    : ['Reference lists', 'Companies', 'Positions', 'Ministries', 'Document Types'];

  if (mobile) {
    const menu = page.locator('#settings-section');
    await menu.selectOption({ label: section });
    assert.equal(await menu.getByRole('option', { name: section, exact: true }).count(), 1);
    for (const name of names) {
      assert.equal(await menu.getByRole('option', { name, exact: true }).count(), 0);
    }
  } else {
    const trigger = page.getByRole('tab', { name: section, exact: true });
    await trigger.click();
    const outerMenu = page.getByRole('tablist').filter({ has: trigger });
    assert.equal(await outerMenu.count(), 1);
    for (const name of names) {
      assert.equal(await outerMenu.getByRole('tab', { name, exact: true }).count(), 0);
    }
  }

  const tabs = page.getByRole('tablist', { name: section, exact: true });
  await tabs.waitFor();
  assert.deepEqual(await tabs.getByRole('tab').allTextContents(), names);
  assert.equal(await tabs.getByRole('tab', { selected: true }).textContent(), names[0]);
  for (const name of names) {
    await tabs.getByRole('tab', { name, exact: true }).click();
    const panel = page.getByRole('tabpanel', { name, exact: true });
    await panel.waitFor();
    assert.equal((await panel.getByRole('textbox').count()) > 0, editable);
    if (mobile) {
      const box = await tabs.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
    }
  }
}

async function runEnabled(chromium, browser) {
  await mcpApi(async (f) => {
    copyTree(SPA_DIR, f.dir);
    // The client of the owner is registered with the callback of its profile.
    const registration = await f.request(`${OAUTH}/register`, {
      method: 'POST',
      user: null,
      body: { client_id: 'claude', redirect_uris: [CLAUDE_CALLBACK] },
    });
    assert.equal(registration.status, 201, 'The client registers.');
    seedGrant(f, 'owner');
    seedGrant(f, 'viewer');

    // The owner sees the workspace: the address, the guides and the history.
    const owner = await openSettings(browser, f, {
      user: 'owner',
      language: 'en',
      viewport: { width: 1280, height: 900 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = owner.page;
    await openMcpSection(page, { width: 1280, height: 900 });

    const address = page.getByText(`${f.base}${MCP}`, { exact: true });
    await address.waitFor();

    // The address is copied with the keyboard alone.
    await page.getByRole('button', { name: 'Copy the server address' }).focus();
    await page.keyboard.press('Enter');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied, `${f.base}${MCP}`, 'The copy button did not copy the address.');

    // The guide of every host is shown, with the mode that is supported.
    await page.getByText('Open the connectors of the assistant').waitFor();
    await page.getByText('In the plugins of the assistant').waitFor();
    await page.getByText('Claude', { exact: true }).first().waitFor();
    await page.getByText('ChatGPT', { exact: true }).first().waitFor();

    // The history names the integration, the moment of the grant and the
    // recorded use.
    const table = page.getByRole('table');
    await table.getByText('Claude', { exact: true }).first().waitFor();
    const headerText = await table.getByRole('row').nth(0).innerText();
    assert.ok(headerText.includes('Granted on'), `The columns are missing: ${headerText}`);
    assert.ok(
      headerText.includes('Last recorded tool use'),
      `The columns are missing: ${headerText}`,
    );
    const ownerRow = table.getByRole('row').nth(1);
    const ownerText = await ownerRow.innerText();
    assert.ok(ownerText.includes('Claude'), `The row of the owner is incomplete: ${ownerText}`);
    assert.ok(
      ownerText.includes('Still granted'),
      `The row of the owner hides the state of the grant: ${ownerText}`,
    );
    assert.ok(ownerText.includes('2026'), `The row of the owner hides the grant date: ${ownerText}`);
    assert.ok(!ownerText.includes('Unknown'), 'The row of the owner hides the recorded use.');
    // The moment is written for a human, not as the raw value of the server.
    assert.ok(
      !ownerText.includes('000Z'),
      `The moments of the row are not written for a human: ${ownerText}`,
    );

    // The revocation is the page of the server, and it revokes the links of
    // the account.
    const revoke = page.getByRole('link', { name: 'Open the revocation page' });
    assert.equal(await revoke.getAttribute('href'), '/api/mcp/links/revoke');
    await owner.context.close();

    // A member sees its own links only.
    const viewer = await openSettings(browser, f, {
      user: 'viewer',
      language: 'en',
      viewport: { width: 1280, height: 900 },
    });
    await openMcpSection(viewer.page, { width: 1280, height: 900 });
    const viewerTable = viewer.page.getByRole('table');
    await viewerTable.getByRole('row').nth(1).waitFor();
    assert.equal(
      await viewerTable.getByRole('row').count(),
      2,
      'A member must not see the links of another account.',
    );
    await verifyReferenceLists(viewer.page, { language: 'en', editable: false });
    await viewer.context.close();

    // The page in Arabic reads from right to left and names the section.
    const arabic = await openSettings(browser, f, {
      user: 'owner',
      language: 'ar',
      viewport: { width: 1280, height: 900 },
    });
    await arabic.page.waitForFunction(() => document.documentElement.dir === 'rtl');
    await arabic.page.getByRole('tab', { name: 'اتصالات MCP' }).click();
    await arabic.page.getByText(`${f.base}${MCP}`, { exact: true }).waitFor();
    await verifyReferenceLists(arabic.page, { language: 'ar', editable: true });
    await arabic.context.close();

    // The narrow layout keeps the address inside the screen.
    const phone = await openSettings(browser, f, {
      user: 'owner',
      language: 'en',
      viewport: { width: 390, height: 844 },
    });
    await openMcpSection(phone.page, { width: 390, height: 844 });
    const phoneAddress = phone.page.getByText(`${f.base}${MCP}`, { exact: true });
    await phoneAddress.waitFor();
    const box = await phoneAddress.boundingBox();
    assert.ok(box && box.x + box.width <= 391, `The address leaves the phone screen: ${JSON.stringify(box)}`);
    await verifyReferenceLists(phone.page, { language: 'en', mobile: true, editable: true });
    await phone.context.close();
  }, {
    env: {
      ROMANI_MCP_ALLOWED_CLIENT_IDS: `fixture-static,${Object.keys(HOSTS).join(',')}`,
      ROMANI_MCP_CLIENT_REDIRECT_URIS: JSON.stringify({
        'fixture-static': ['https://static-client.example.invalid/callback'],
        ...HOSTS,
      }),
    },
  });
}

async function runDisabled(browser) {
  await mcpApi(async (f) => {
    copyTree(SPA_DIR, f.dir);
    seedGrant(f, 'owner');
    const opened = await openSettings(browser, f, {
      user: 'owner',
      language: 'en',
      viewport: { width: 1280, height: 900 },
    });
    await openMcpSection(opened.page, { width: 1280, height: 900 });
    await opened.page.getByText('The MCP service is switched off').waitFor();
    // A disabled service offers no address and no action.
    assert.equal(
      await opened.page.getByRole('button', { name: 'Copy the server address' }).count(),
      0,
      'A disabled service must not offer the address of the server.',
    );
    await opened.context.close();
  }, {
    env: {
      ROMANI_MCP_ENABLED: 'false',
      ROMANI_MCP_ALLOWED_CLIENT_IDS: `fixture-static,${Object.keys(HOSTS).join(',')}`,
      ROMANI_MCP_CLIENT_REDIRECT_URIS: JSON.stringify({
        'fixture-static': ['https://static-client.example.invalid/callback'],
        ...HOSTS,
      }),
    },
  });
}

async function main() {
  fs.rmSync(SPA_DIR, { recursive: true, force: true });
  await build({
    configFile: resolve('vite.config.ts'),
    build: { outDir: SPA_DIR, emptyOutDir: true },
  });
  assert.ok(fs.existsSync(path.join(SPA_DIR, 'index.html')), 'The application build produced no page');

  const chromium = await loadPlaywright();
  const browser = await chromium.launch();
  try {
    await runEnabled(chromium, browser);
    await runDisabled(browser);
  } finally {
    await browser.close();
    fs.rmSync(SPA_DIR, { recursive: true, force: true });
  }
  console.log('[BROWSER SUITE] The MCP connections page passed.');
}

main().catch((error) => {
  console.error('[BROWSER SUITE] FAILED');
  console.error(error);
  process.exitCode = 1;
});
