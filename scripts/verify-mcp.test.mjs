import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../server/config.ts';
import { openDatabase } from '../server/db/connection.ts';
import { runMigrations } from '../server/db/migrator.ts';
import { createUploadHandoff, getUploadHandoff, getOwnedUploadedHandoff, markUploadHandoffConsumed } from '../server/mcp/uploadHandoff.ts';
import { createWhatsAppConfirmation, claimConfirmation, finalizeConfirmation, expireIfNeeded } from '../server/mcp/confirmation.ts';
import { upsertLink, resolvePrincipal } from '../server/mcp/identity.ts';

function makeConfig(overrides = {}) {
  return loadConfig({
    JWT_SECRET: randomBytes(32).toString('hex'),
    NODE_ENV: 'test',
    ROMANI_MCP_ENABLED: 'true',
    ROMANI_MCP_ISSUER: 'http://127.0.0.1:43123/issuer',
    ROMANI_MCP_RESOURCE: 'http://127.0.0.1:43123/api/mcp',
    ROMANI_MCP_ALLOWED_CLIENT_IDS: 'chatgpt',
    ROMANI_PUBLIC_BASE_URL: 'http://127.0.0.1:43123',
    ROMANI_MCP_ACTION_SECRET: randomBytes(32).toString('hex'),
    ...overrides,
  });
}

test('MCP identity link binds to workspace account and resolves live principal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'romani-mcp-'));
  const db = openDatabase(join(dir, 'test.db'));
  runMigrations(db, join(process.cwd(), 'server', 'db', 'migrations'));
  const config = makeConfig();
  // seed workspace/user
  db.prepare(`INSERT OR IGNORE INTO workspaces (id,name,created_at,updated_at) VALUES ('ws1','WS','2026-01-01','2026-01-01')`).run();
  db.prepare(`INSERT INTO admin_users (id,workspace_id,name,email,password_hash,role,is_active,created_at,updated_at) VALUES ('u1','ws1','Owner','owner@example.com','x','owner',1,'2026-01-01','2026-01-01')`).run();

  const identity = { issuer: config.mcpIssuer, subject: 'sub-1', clientId: 'chatgpt', scopes: ['documents.read'], tokenExpiresAt: null };
  const linkId = upsertLink(db, { workspaceId: 'ws1', accountId: 'u1' }, identity);
  assert.ok(linkId);
  const principal = resolvePrincipal(db, identity);
  assert.equal(principal.user.id, 'u1');
  assert.equal(principal.scope.workspaceId, 'ws1');

  // deactivated user fails closed
  db.prepare(`UPDATE admin_users SET is_active=0 WHERE id='u1'`).run();
  assert.throws(() => resolvePrincipal(db, identity), /not active/);

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('MCP upload handoff is one-time and scoped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'romani-mcp-'));
  const db = openDatabase(join(dir, 'test.db'));
  runMigrations(db, join(process.cwd(), 'server', 'db', 'migrations'));
  const config = makeConfig();
  db.prepare(`INSERT OR IGNORE INTO workspaces (id,name,created_at,updated_at) VALUES ('ws1','WS','2026-01-01','2026-01-01')`).run();
  db.prepare(`INSERT INTO admin_users (id,workspace_id,name,email,password_hash,role,is_active,created_at,updated_at) VALUES ('u1','ws1','Owner','owner@example.com','x','owner',1,'2026-01-01','2026-01-01')`).run();
  const principal = /** @type {any} */ ({ identity: { issuer: config.mcpIssuer, subject: 's', clientId: 'chatgpt', scopes: ['documents.write'], tokenExpiresAt: null }, user: { id: 'u1' }, scope: { workspaceId: 'ws1', accountId: 'u1' }, linkId: 'l1' });
  const handoff = createUploadHandoff(db, config, principal, { file_name: 'doc.pdf', mime_type: 'application/pdf', size_bytes: 100 });
  const token = new URL(handoff.uploadUrl).searchParams.get('token');
  assert.ok(token);
  const row = getUploadHandoff(db, handoff.handoffId, token);
  assert.equal(row.status, 'pending');
  // simulate uploaded
  db.prepare(`INSERT INTO pending_uploads (id,workspace_id,file_name,file_path,file_size,mime_type,created_at,draft_user_id,draft_scope) VALUES ('up1','ws1','doc.pdf','x','10','application/pdf','2026-01-01','u1','mcp:${handoff.handoffId}')`).run();
  db.prepare(`UPDATE mcp_upload_handoffs SET status='uploaded', upload_id='up1' WHERE id=?`).run(handoff.handoffId);
  const consumed = getOwnedUploadedHandoff(db, principal, handoff.handoffId);
  assert.equal(consumed.uploadId, 'up1');
  markUploadHandoffConsumed(db, principal, handoff.handoffId);
  assert.throws(() => getOwnedUploadedHandoff(db, principal, handoff.handoffId));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('MCP WhatsApp confirmation is single-use and expires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'romani-mcp-'));
  const db = openDatabase(join(dir, 'test.db'));
  runMigrations(db, join(process.cwd(), 'server', 'db', 'migrations'));
  const config = makeConfig();
  db.prepare(`INSERT OR IGNORE INTO workspaces (id,name,created_at,updated_at) VALUES ('ws1','WS','2026-01-01','2026-01-01')`).run();
  db.prepare(`INSERT INTO admin_users (id,workspace_id,name,email,password_hash,role,is_active,created_at,updated_at) VALUES ('u1','ws1','Owner','owner@example.com','x','owner',1,'2026-01-01','2026-01-01')`).run();
  db.prepare(`INSERT INTO whatsapp_recipients (id,workspace_id,label,phone,enabled,created_at,updated_at) VALUES ('r1','ws1','Ali','+96550000000',1,'2026-01-01','2026-01-01')`).run();
  const principal = /** @type {any} */ ({ identity: { issuer: config.mcpIssuer, subject: 's', clientId: 'chatgpt', scopes: ['whatsapp.send.confirmation'], tokenExpiresAt: null }, user: { id: 'u1' }, scope: { workspaceId: 'ws1', accountId: 'u1' }, linkId: 'l1' });
  const conf = createWhatsAppConfirmation(db, config, principal, 'r1', 'hello');
  const claimed = claimConfirmation(db, conf.confirmationId);
  assert.equal(claimed?.claimed, true);
  assert.equal(claimed?.row.status, 'dispatching');
  const again = claimConfirmation(db, conf.confirmationId);
  assert.equal(again?.claimed, false);
  assert.equal(again?.row.status, 'dispatching'); // at-most-one attempt; still dispatching until finalized
  finalizeConfirmation(db, conf.confirmationId, 'accepted', { providerMessageId: 'mid', clearMessage: true });
  const row = db.prepare(`SELECT status, message_text FROM mcp_whatsapp_confirmations WHERE id=?`).get(conf.confirmationId);
  assert.equal(row.status, 'accepted');
  assert.equal(row.message_text, '');

  // expiry
  const conf2 = createWhatsAppConfirmation(db, config, principal, 'r1', 'hello2');
  db.prepare(`UPDATE mcp_whatsapp_confirmations SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?`).run(conf2.confirmationId);
  const expired = expireIfNeeded(db, db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(conf2.confirmationId));
  assert.equal(expired.status, 'expired');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
