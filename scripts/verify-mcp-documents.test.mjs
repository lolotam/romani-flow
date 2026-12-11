import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mcpApi } from './fixtures/mcp.mjs';
import { link, callTool, payloadOf } from './fixtures/mcp-flow.mjs';

/**
 * The documents and the browser upload of the connector.
 *
 * The assistant prepares an upload, the operator performs it in the browser,
 * and only then the document is created. The reference of the file is claimed
 * exactly once, and the bytes of the file are checked against the handoff.
 */

/** A complete PDF, a truncated one and a text file. */
const COMPLETE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
const TRUNCATED_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n', 'latin1');
const TEXT_FILE = Buffer.from('synthetic document body\n', 'utf8');

/** Builds a multipart body with one file. */
function multipart(fields, file) {
  const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
  let head = '';
  for (const [name, value] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return {
    body: Buffer.concat([Buffer.from(head, 'utf8'), file.buffer, Buffer.from(tail, 'utf8')]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** The path and the query of the upload link. */
function pathOf(url) {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

/** Prepares an upload and returns the handoff and the link of the browser upload. */
async function prepare(f, token, options = {}) {
  const { result } = await callTool(f, token, 'prepare_document_upload', {
    file_name: options.name ?? 'synthetic.pdf',
    mime_type: options.mime ?? 'application/pdf',
    size_bytes: options.size ?? COMPLETE_PDF.length,
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  return payloadOf(result);
}

/** Opens the upload page and returns the proof of the form. */
async function openUpload(f, uploadUrl, user = 'admin') {
  const page = await f.request(pathOf(uploadUrl), { user });
  const fields = {};
  const pattern = /name="([^"]+)" value="([^"]*)"/g;
  let match = pattern.exec(page.text);
  while (match) {
    fields[match[1]] = match[2];
    match = pattern.exec(page.text);
  }
  const cookie = (page.headers.getSetCookie?.() ?? [])
    .map((entry) => entry.split(';')[0])
    .find((entry) => entry.startsWith('romani_mcp_csrf='));
  return { page, fields, cookie: cookie ? cookie.split('=').slice(1).join('=') : '' };
}

test('the upload needs the session of the account that prepared it', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token);

    const anonymous = await f.request(pathOf(handoff.uploadUrl), { user: null });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.text, /Sign in/i);

    const other = await f.request(pathOf(handoff.uploadUrl), { user: 'viewer' });
    assert.equal(other.status, 403);
    assert.match(other.text, /another account/i);

    const owner = await f.request(pathOf(handoff.uploadUrl), { user: 'admin' });
    assert.equal(owner.status, 200);
    assert.match(owner.text, /Upload document to Romani/);
  }));

test('the upload needs the proof of the page and refuses a file that does not match', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token);
    const { page, fields, cookie } = await openUpload(f, handoff.uploadUrl);

    const withoutProof = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: COMPLETE_PDF,
    });
    const refused = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: withoutProof.body,
      headers: { 'content-type': withoutProof.contentType },
      user: 'admin',
    });
    assert.equal(refused.status, 403);

    const foreignOrigin = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: COMPLETE_PDF,
    });
    const crossed = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: foreignOrigin.body,
      headers: { 'content-type': foreignOrigin.contentType, origin: 'https://evil.example' },
      user: 'admin',
    });
    assert.equal(crossed.status, 403);

    const truncated = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: TRUNCATED_PDF,
    });
    const incomplete = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: truncated.body,
      headers: { 'content-type': truncated.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(incomplete.status, 400);
    assert.match(incomplete.text, /complete supported document/i);

    const mismatched = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: TEXT_FILE,
    });
    const wrongType = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: mismatched.body,
      headers: { 'content-type': mismatched.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(wrongType.status, 400);
    assert.match(wrongType.text, /not a complete supported document/i);

    const tooLarge = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: Buffer.concat([COMPLETE_PDF, Buffer.alloc(64)]),
    });
    const oversized = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: tooLarge.body,
      headers: { 'content-type': tooLarge.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(oversized.status, 400);
    assert.match(oversized.text, /larger than the prepared size/i);
  }));

test('a prepared browser upload is refused after the account loses editor access', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token);
    const { fields, cookie } = await openUpload(f, handoff.uploadUrl);
    f.db.prepare("UPDATE admin_users SET role='viewer' WHERE id=?").run('admin');
    const upload = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: COMPLETE_PDF,
    });
    const response = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST', raw: true, body: upload.body,
      headers: { 'content-type': upload.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(response.status, 403);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS total FROM pending_uploads').get().total, 0);
  }));

test('the uploaded file becomes a document and its reference is used once', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token);
    const { fields, cookie } = await openUpload(f, handoff.uploadUrl);

    const upload = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: COMPLETE_PDF,
    });
    const uploaded = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: upload.body,
      headers: { 'content-type': upload.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(uploaded.status, 200, uploaded.text);

    const pending = f.db.prepare('SELECT * FROM pending_uploads').all();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].draft_user_id, 'admin');
    assert.equal(pending[0].draft_scope, `mcp:${handoff.handoffId}`);
    assert.equal(pending[0].file_size, COMPLETE_PDF.length);

    const args = {
      upload_handoff_id: handoff.handoffId,
      beneficiary_type: 'employee',
      employee_id: f.employee.id,
      document_type_id: f.documentType.id,
      ministry_id: f.ministry.id,
      title: 'Synthetic document',
      expiry_date: '2030-01-01',
    };
    const created = await callTool(f, token, 'create_document', args);
    assert.equal(created.result.isError, undefined, created.result.content[0].text);
    const document = payloadOf(created.result).item;
    assert.ok(document.id);
    assert.equal(document.file_size, COMPLETE_PDF.length);

    const row = f.db.prepare('SELECT * FROM documents WHERE id = ?').get(document.id);
    assert.equal(row.file_path, pending[0].file_path);
    assert.equal(row.mime_type, 'application/pdf');

    // The reference of the file is consumed, so a second document cannot use it.
    const second = await callTool(f, token, 'create_document', args);
    assert.equal(second.result.isError, true);
    const refusal = payloadOf(second.result);
    assert.equal(refusal.error.code, 'upload_handoff_used');
  }));

test('a failed creation gives the reference back for a corrected attempt', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token);
    const { fields, cookie } = await openUpload(f, handoff.uploadUrl);

    const upload = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.pdf',
      type: 'application/pdf',
      buffer: COMPLETE_PDF,
    });
    await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: upload.body,
      headers: { 'content-type': upload.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });

    const args = {
      upload_handoff_id: handoff.handoffId,
      beneficiary_type: 'employee',
      employee_id: f.employee.id,
      document_type_id: 'missing-document-type',
      ministry_id: f.ministry.id,
      title: 'Synthetic document',
    };
    const failed = await callTool(f, token, 'create_document', args);
    assert.equal(failed.result.isError, true);

    const handoffRow = f.db
      .prepare('SELECT status FROM mcp_upload_handoffs WHERE id = ?')
      .get(handoff.handoffId);
    assert.equal(handoffRow.status, 'uploaded', 'The reference is free again.');

    const corrected = await callTool(f, token, 'create_document', {
      ...args,
      document_type_id: f.documentType.id,
    });
    assert.equal(corrected.result.isError, undefined, corrected.result.content[0].text);

    const consumed = f.db
      .prepare('SELECT status FROM mcp_upload_handoffs WHERE id = ?')
      .get(handoff.handoffId);
    assert.equal(consumed.status, 'consumed');
  }));

test('a file that is prepared as text but carries binary content is refused', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const handoff = await prepare(f, token, {
      name: 'synthetic.txt',
      mime: 'text/plain',
      size: TEXT_FILE.length,
    });
    const { fields, cookie } = await openUpload(f, handoff.uploadUrl);

    const binary = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0x05]);
    const upload = multipart({ csrf_token: fields.csrf_token }, {
      name: 'synthetic.txt',
      type: 'text/plain',
      buffer: binary,
    });
    const refused = await f.request(pathOf(handoff.uploadUrl), {
      method: 'POST',
      raw: true,
      body: upload.body,
      headers: { 'content-type': upload.contentType },
      cookies: { romani_mcp_csrf: cookie },
      user: 'admin',
    });
    assert.equal(refused.status, 400);
    assert.match(refused.text, /does not match the prepared file type/i);
  }));

test('a file type that the deployment does not allow is refused before the upload', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const refused = await callTool(f, token, 'prepare_document_upload', {
      file_name: 'synthetic.exe',
      mime_type: 'application/x-msdownload',
      size_bytes: 1024,
    });
    assert.equal(refused.result.isError, true);
    const payload = payloadOf(refused.result);
    assert.equal(payload.error.code, 'invalid_file_type');
  }));

test('a document of another workspace is never returned', () =>
  mcpApi(async (f) => {
    const { token } = await link(f, { scope: 'documents.read documents.write' });
    const listed = await callTool(f, token, 'list_documents', {});
    const items = payloadOf(listed.result).items;
    assert.ok(items.every((item) => item.workspace_id === 'ws_legacy'));
  }));
