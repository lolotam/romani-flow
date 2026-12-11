import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';
import { loadConfig } from '../server/config.ts';
import { openDatabase } from '../server/db/connection.ts';
import { runMigrations } from '../server/db/migrator.ts';
import { claimUploadHandoff, createUploadHandoff, releaseUploadHandoff } from '../server/mcp/uploadHandoff.ts';
import { claimConfirmation, createWhatsAppConfirmation, expireIfNeeded, finalizeConfirmation, recoverInterruptedConfirmations } from '../server/mcp/confirmation.ts';
import { isRegisteredRedirect, registerOAuthClient, validateRedirectUri } from '../server/mcp/clients.ts';
import { issueCsrfToken, verifyCsrfToken } from '../server/mcp/csrf.ts';
import { detectFileType, validateUploadedFile } from '../server/mcp/fileValidation.ts';
import { signPayload, verifyPayload } from '../server/mcp/crypto.ts';
import { upsertLink, resolvePrincipal, revokeLinks } from '../server/mcp/identity.ts';
import { createVerifier } from '../server/mcp/auth.ts';

/**
 * The units of the MCP connector.
 *
 * The behaviour that needs a server is covered by the other suites; here the
 * parts that decide something are checked on their own.
 */

function makeConfig(overrides = {}) {
  return loadConfig({
    JWT_SECRET: randomBytes(32).toString('hex'),
    NODE_ENV: 'test',
    ROMANI_MCP_ENABLED: 'true',
    ROMANI_MCP_AUTH_MODE: 'local',
    ROMANI_MCP_ISSUER: 'http://127.0.0.1:43123/api/mcp/oauth',
    ROMANI_MCP_RESOURCE: 'http://127.0.0.1:43123/api/mcp',
    ROMANI_MCP_ALLOWED_CLIENT_IDS: 'chatgpt',
    ROMANI_MCP_CLIENT_REDIRECT_URIS: '{"chatgpt":["https://assistant.example/callback"]}',
    ROMANI_PUBLIC_BASE_URL: 'http://127.0.0.1:43123',
    ROMANI_MCP_ACTION_SECRET: randomBytes(32).toString('hex'),
    ...overrides,
  });
}

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'romani-mcp-unit-'));
  const db = openDatabase(join(dir, 'test.db'));
  runMigrations(db, join(process.cwd(), 'server', 'db', 'migrations'));
  db.prepare(`INSERT OR IGNORE INTO workspaces (id,name,created_at,updated_at) VALUES ('ws1','WS','2026-01-01','2026-01-01')`).run();
  db.prepare(`INSERT INTO admin_users (id,workspace_id,name,email,password_hash,role,is_active,created_at,updated_at) VALUES ('u1','ws1','Owner','owner@example.invalid','x','owner',1,'2026-01-01','2026-01-01')`).run();
  return { db, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('the identity link binds to the workspace of the account and resolves it live', () => {
  const { db, close } = makeDb();
  const config = makeConfig();
  const identity = {
    issuer: config.mcpIssuer,
    subject: 'sub-1',
    clientId: 'chatgpt',
    scopes: ['documents.read'],
    tokenExpiresAt: null,
  };
  const linkId = upsertLink(db, { workspaceId: 'ws1', accountId: 'u1' }, identity);
  assert.ok(linkId);

  const principal = resolvePrincipal(db, identity);
  assert.equal(principal.user.id, 'u1');
  assert.equal(principal.scope.workspaceId, 'ws1');
  const scoped = resolvePrincipal(db, { ...identity, scopes: ['documents.read', 'documents.write'] });
  assert.deepEqual(scoped.identity.scopes, ['documents.read']);

  // A deactivated account fails closed.
  db.prepare(`UPDATE admin_users SET is_active=0 WHERE id='u1'`).run();
  assert.throws(() => resolvePrincipal(db, identity), /not active/);

  // The revocation of the link takes effect at once.
  db.prepare(`UPDATE admin_users SET is_active=1 WHERE id='u1'`).run();
  const revoked = revokeLinks(db, { workspaceId: 'ws1', accountId: 'u1' });
  assert.equal(revoked, 1);
  assert.throws(() => resolvePrincipal(db, identity), /link not found/i);
  close();
});

test('an access token must have an expiration even if its signature is valid', async () => {
  const config = makeConfig();
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const verifier = createVerifier(config, { localPublicKey: publicKey });
  const claimSet = () => new SignJWT({ client_id: 'chatgpt', scope: 'documents.read' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(config.mcpIssuer)
    .setAudience(config.mcpResource)
    .setSubject('synthetic-grant');
  const valid = await claimSet().setExpirationTime('5m').sign(privateKey);
  assert.equal((await verifier(valid)).identity.subject, 'synthetic-grant');
  const incomplete = await claimSet().sign(privateKey);
  await assert.rejects(verifier(incomplete), /Invalid MCP access token/);
});

test('the claim of an upload handoff belongs to exactly one caller', () => {
  const { db, close } = makeDb();
  const config = makeConfig();
  const principal = {
    identity: { issuer: config.mcpIssuer, subject: 's', clientId: 'chatgpt', scopes: ['documents.write'], tokenExpiresAt: null },
    user: { id: 'u1' },
    scope: { workspaceId: 'ws1', accountId: 'u1' },
    linkId: 'l1',
  };
  const handoff = createUploadHandoff(db, config, principal, {
    file_name: 'doc.pdf',
    mime_type: 'application/pdf',
    size_bytes: 100,
  });
  db.prepare(`INSERT INTO pending_uploads (id,workspace_id,file_name,file_path,file_size,mime_type,created_at,draft_user_id,draft_scope) VALUES ('up1','ws1','doc.pdf','x',10,'application/pdf','2026-01-01','u1','mcp:${handoff.handoffId}')`).run();
  db.prepare(`UPDATE mcp_upload_handoffs SET status='uploaded', upload_id='up1' WHERE id=?`).run(handoff.handoffId);

  const claimed = claimUploadHandoff(db, principal, handoff.handoffId);
  assert.equal(claimed.upload_id, 'up1');

  // The second caller does not get the reference.
  assert.throws(() => claimUploadHandoff(db, principal, handoff.handoffId), /already used/i);

  // A failed work gives the reference back.
  releaseUploadHandoff(db, principal, handoff.handoffId);
  const again = claimUploadHandoff(db, principal, handoff.handoffId);
  assert.equal(again.upload_id, 'up1');

  // Another account of the workspace never reaches the reference.
  const other = { ...principal, user: { id: 'u2' }, scope: { workspaceId: 'ws1', accountId: 'u2' } };
  assert.throws(() => claimUploadHandoff(db, other, handoff.handoffId), /not found/i);
  releaseUploadHandoff(db, principal, handoff.handoffId);
  db.prepare('UPDATE mcp_upload_handoffs SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', handoff.handoffId);
  assert.throws(() => claimUploadHandoff(db, principal, handoff.handoffId), /expired/i);
  close();
});

test('a confirmation is claimed once and an interrupted one is reported as unknown', () => {
  const { db, close } = makeDb();
  const config = makeConfig();
  db.prepare(`INSERT INTO whatsapp_recipients (id,workspace_id,label,phone,enabled,created_at,updated_at) VALUES ('r1','ws1','Synthetic','+96550000000',1,'2026-01-01','2026-01-01')`).run();
  const principal = {
    identity: { issuer: config.mcpIssuer, subject: 's', clientId: 'chatgpt', scopes: ['whatsapp.send.confirmation'], tokenExpiresAt: null },
    user: { id: 'u1' },
    scope: { workspaceId: 'ws1', accountId: 'u1' },
    linkId: 'l1',
  };

  const confirmation = createWhatsAppConfirmation(db, config, principal, 'r1', 'hello');
  const claimed = claimConfirmation(db, confirmation.confirmationId);
  assert.equal(claimed?.claimed, true);
  assert.equal(claimed?.row.status, 'dispatching');
  assert.ok(claimed?.row.attempted_at);

  // The second claim does not happen.
  const again = claimConfirmation(db, confirmation.confirmationId);
  assert.equal(again?.claimed, false);

  finalizeConfirmation(db, confirmation.confirmationId, 'accepted', {
    providerMessageId: 'mid',
    clearMessage: true,
  });
  const row = db
    .prepare(`SELECT status, message_text FROM mcp_whatsapp_confirmations WHERE id=?`)
    .get(confirmation.confirmationId);
  assert.equal(row.status, 'accepted');
  assert.equal(row.message_text, '');

  // An approval that was interrupted by a restart stays consumed.
  const second = createWhatsAppConfirmation(db, config, principal, 'r1', 'hello again');
  claimConfirmation(db, second.confirmationId);
  const recovered = recoverInterruptedConfirmations(db);
  assert.equal(recovered, 1);
  const interrupted = db
    .prepare(`SELECT status, failure_code FROM mcp_whatsapp_confirmations WHERE id=?`)
    .get(second.confirmationId);
  assert.equal(interrupted.status, 'unknown');
  assert.equal(interrupted.failure_code, 'interrupted');

  // A confirmation that was never confirmed expires.
  const third = createWhatsAppConfirmation(db, config, principal, 'r1', 'hello once more');
  db.prepare(`UPDATE mcp_whatsapp_confirmations SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?`).run(third.confirmationId);
  const expired = expireIfNeeded(
    db,
    db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(third.confirmationId),
  );
  assert.equal(expired.status, 'expired');
  close();
});

test('a client may only use the redirect URIs it registered', () => {
  const { db, close } = makeDb();
  registerOAuthClient(db, {
    clientId: 'chatgpt',
    clientName: 'Synthetic assistant',
    redirectUris: ['https://assistant.example/callback'],
  });
  assert.equal(isRegisteredRedirect(db, 'chatgpt', 'https://assistant.example/callback'), true);
  assert.equal(isRegisteredRedirect(db, 'chatgpt', 'https://assistant.example/callback/other'), false);
  assert.equal(isRegisteredRedirect(db, 'chatgpt', 'https://evil.example/callback'), false);
  assert.equal(isRegisteredRedirect(db, 'other-client', 'https://assistant.example/callback'), false);

  assert.equal(validateRedirectUri('https://assistant.example/callback'), 'https://assistant.example/callback');
  assert.equal(validateRedirectUri('http://127.0.0.1:1234/callback'), 'http://127.0.0.1:1234/callback');
  assert.equal(validateRedirectUri('http://assistant.example/callback'), null);
  assert.equal(validateRedirectUri('https://assistant.example/callback#fragment'), null);
  assert.equal(validateRedirectUri('/callback'), null);
  close();
});

test('the proof of a form belongs to one account and one session', () => {
  const secret = randomBytes(32).toString('hex');
  const token = issueCsrfToken(secret, 'u1', 'session-a');
  assert.equal(verifyCsrfToken(secret, token, 'u1', 'session-a'), true);
  assert.equal(verifyCsrfToken(secret, token, 'u2', 'session-a'), false);
  assert.equal(verifyCsrfToken(secret, token, 'u1', 'session-b'), false);
  assert.equal(verifyCsrfToken('other-secret', token, 'u1', 'session-a'), false);
  assert.equal(verifyCsrfToken(secret, `${token}x`, 'u1', 'session-a'), false);
});

test('a signed payload of another kind is refused', () => {
  const secret = randomBytes(32).toString('hex');
  const token = signPayload({ kind: 'csrf', exp: Date.now() + 1000 }, secret);
  assert.ok(verifyPayload(token, secret, 'csrf'));
  assert.equal(verifyPayload(token, secret, 'other'), null);
  assert.equal(verifyPayload(token, 'other-secret', 'csrf'), null);
  const expired = signPayload({ kind: 'csrf', exp: Date.now() - 1 }, secret);
  assert.equal(verifyPayload(expired, secret, 'csrf'), null);
});

test('the content of a file decides its type', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
  const truncated = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n', 'latin1');
  assert.equal(detectFileType(pdf), 'application/pdf');
  assert.equal(detectFileType(truncated), null);

  const base = {
    declaredMimeType: 'application/pdf',
    declaredSizeBytes: pdf.length,
    maxBytes: 1024,
    allowedTypes: ['application/pdf', 'text/plain'],
  };
  assert.equal(validateUploadedFile({ ...base, buffer: pdf }).ok, true);
  assert.equal(validateUploadedFile({ ...base, buffer: truncated }).ok, false);
  assert.equal(validateUploadedFile({ ...base, buffer: Buffer.alloc(0) }).ok, false);
  assert.equal(
    validateUploadedFile({ ...base, buffer: Buffer.concat([pdf, Buffer.alloc(8)]) }).ok,
    false,
  );

  const text = { ...base, declaredMimeType: 'text/plain', declaredSizeBytes: 5 };
  assert.equal(validateUploadedFile({ ...text, buffer: Buffer.from('hello') }).ok, true);
  assert.equal(
    validateUploadedFile({ ...text, buffer: Buffer.from([0, 1, 2, 3, 0]) }).ok,
    false,
  );
});
