import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../server/db/migrator.ts';
import { insertRow } from '../../server/repositories/base.ts';
import { createApp } from '../../server/app.ts';
import { loadConfig, validateConfig } from '../../server/config.ts';
import { signSession } from '../../server/middleware/auth.ts';
import { Mailer } from '../../server/services/mailer.ts';
import { CronService } from '../../server/services/cronService.ts';
import { StorageService } from '../../server/services/storageService.ts';
import { DocumentService } from '../../server/services/documentService.ts';
import { WhatsAppReminders } from '../../server/notifications/whatsapp/service.ts';

/**
 * The fixture of the MCP connector.
 *
 * It starts a real HTTP server with the connector enabled in the local mode,
 * and it uses a fake provider, so a test never reaches a WhatsApp provider and
 * never sends a real message.
 */

export const CLIENT_ID = 'chatgpt';
export const OTHER_CLIENT_ID = 'claude';
export const REDIRECT_URI = 'https://assistant.example/callback';

/** Reserves a free port, so the public address of the server is known before it starts. */
export async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function mcpApi(run, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'romani-mcp-'));
  const db = new DatabaseSync(options.file ?? ':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  runMigrations(db, path.resolve('server/db/migrations'));

  for (const role of ['admin', 'owner', 'editor', 'viewer']) {
    db.prepare(
      "INSERT INTO admin_users(workspace_id, id,email,name,role,password_hash,created_at,updated_at) VALUES('ws_legacy', ?,?,?,?,?,'2026-01-01','2026-01-01')",
    ).run(role, `${role}@example.invalid`, 'Synthetic', role, 'not-a-login-fixture');
  }

  const company = insertRow(db, { workspaceId: 'ws_legacy' }, 'companies', {
    name: 'Synthetic company',
    name_ar: 'شركة اختبار',
  });
  const documentType = insertRow(db, { workspaceId: 'ws_legacy' }, 'document_types', {
    name: 'Synthetic',
    name_ar: 'اختبار',
  });
  const ministry = insertRow(db, { workspaceId: 'ws_legacy' }, 'ministries', {
    name: 'Synthetic ministry',
    name_ar: 'وزارة اختبار',
  });
  const employee = insertRow(db, { workspaceId: 'ws_legacy' }, 'employees', {
    name: 'موظف اختبار',
    company_id: company.id,
    mobile_no: '+99900000001',
    residency_expiry_date: '2030-01-01',
  });

  const calls = [];
  const transport = {
    status: async () => ({ configured: true, state: 'connected' }),
    sendText: async (phone, text) => {
      calls.push({ phone, text });
      return options.sendOutcome
        ? options.sendOutcome(calls.length)
        : { kind: 'provider_accepted', messageId: `synthetic-${calls.length}` };
    },
  };
  const reminders = new WhatsAppReminders(db, 'romani', transport);

  const storage = new StorageService(path.join(dir, 'uploads'));
  storage.ensureDirectories();
  const documents = new DocumentService(db, storage);
  const mailer = new Mailer(loadConfig({ NODE_ENV: 'test' }));
  const cron = new CronService(db, mailer);

  let current = null;
  /** The session cookies of the accounts. They stay the same, like a browser. */
  const cookies = new Map();

  const start = async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      NODE_ENV: 'test',
      JWT_SECRET: randomBytes(32).toString('hex'),
      DATA_DIR: dir,
      ROMANI_MCP_ENABLED: 'true',
      ROMANI_MCP_AUTH_MODE: options.authMode ?? 'local',
      ROMANI_MCP_ISSUER: `${base}/api/mcp/oauth`,
      ROMANI_MCP_RESOURCE: `${base}/api/mcp`,
      ROMANI_MCP_ALLOWED_CLIENT_IDS: `${CLIENT_ID},${OTHER_CLIENT_ID}`,
      ROMANI_MCP_CLIENT_REDIRECT_URIS: JSON.stringify({
        [CLIENT_ID]: [REDIRECT_URI],
        [OTHER_CLIENT_ID]: [REDIRECT_URI],
      }),
      ROMANI_PUBLIC_BASE_URL: base,
      ROMANI_MCP_ACTION_SECRET: randomBytes(32).toString('hex'),
      ...options.env,
    });
    validateConfig(config);
    const app = createApp({ config, db, mailer, cron, storage, documents, reminders, staticDir: dir });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    cookies.clear();
    current = { app, server, config, base, port };
    return current;
  };

  await start();

  /** The cookie of a session of one account. It stays the same, like a browser. */
  const cookieFor = (user = 'admin') => {
    if (!cookies.has(user)) {
      cookies.set(
        user,
        `${current.config.cookieName}=${signSession(current.config, {
          id: user,
          name: 'Synthetic',
          email: `${user}@example.invalid`,
          role: user,
        })}`,
      );
    }
    return cookies.get(user);
  };

  /** A request against the running server. */
  const request = async (
    url,
    { method = 'GET', body, headers = {}, user = 'admin', cookie, cookies, raw = false, redirect } = {},
  ) => {
    const parts = [];
    if (cookie !== undefined) {
      if (cookie) parts.push(cookie);
    } else if (user) {
      parts.push(cookieFor(user));
    }
    for (const [name, value] of Object.entries(cookies ?? {})) parts.push(`${name}=${value}`);
    const sessionCookie = parts.join('; ');
    const init = {
      method,
      redirect,
      headers: {
        ...(sessionCookie ? { cookie: sessionCookie } : {}),
        ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    };
    const response = await fetch(current.base + url, init);
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    let json = null;
    if (contentType.includes('application/json')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: response.status, headers: response.headers, text, json };
  };

  /** Stops the server and starts a new one on the same database. */
  const restart = async () => {
    await new Promise((resolve) => current.server.close(resolve));
    current.server.closeAllConnections?.();
    return start();
  };

  try {
    await run({
      db,
      dir,
      get base() {
        return current.base;
      },
      company,
      documentType,
      ministry,
      employee,
      calls,
      reminders,
      documents,
      storage,
      request,
      cookieFor,
      restart,
      context: () => current,
    });
  } finally {
    await cron.shutdown();
    await reminders.stop();
    if (current?.server) {
      current.server.closeAllConnections?.();
      await new Promise((resolve) => current.server.close(resolve));
    }
    db.close();
    if (!dir.startsWith(path.join(os.tmpdir(), 'romani-mcp-'))) throw Error('Unsafe fixture cleanup');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
