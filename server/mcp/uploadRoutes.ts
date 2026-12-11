import { Router } from 'express';
import multer from 'multer';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import type { StorageService } from '../services/storageService.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { getUploadHandoff, markUploadHandoffUploaded } from './uploadHandoff.js';
import { recordMcpAudit } from './audit.js';
import { randomUUID } from 'node:crypto';

function detectMime(buffer: Buffer, declared: string): string | null {
  if (buffer.length >= 5 && buffer.subarray(0,5).toString('utf8') === '%PDF-') return 'application/pdf';
  if (buffer.length >= 8 && buffer[0]===0x89 && buffer[1]===0x50 && buffer[2]===0x4e && buffer[3]===0x47) return 'image/png';
  if (buffer.length >= 3 && buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.subarray(0,4).toString('ascii')==='RIFF' && buffer.subarray(8,12).toString('ascii')==='WEBP') return 'image/webp';
  if (buffer.length >= 6 && (buffer.subarray(0,6).toString('ascii')==='GIF87a' || buffer.subarray(0,6).toString('ascii')==='GIF89a')) return 'image/gif';
  // plain text/csv: reject obvious binary NUL bytes
  if (declared === 'text/plain' || declared === 'text/csv') {
    const sample = buffer.subarray(0, 512);
    for (const b of sample) if (b === 0) return null;
    return declared;
  }
  return null;
}

export function createMcpUploadHandoffRouter(config: AppConfig, db: Db, storage: StorageService): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });

  router.get('/:id', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getUploadHandoff(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><title>Romani upload</title><body><h1>Upload link not found</h1></body>');
    if (row.status !== 'pending') return res.status(409).type('html').send('<!doctype html><meta charset="utf-8"><title>Romani upload</title><body><h1>This upload link is no longer active</h1></body>');
    if (new Date(row.expires_at).getTime() <= Date.now()) return res.status(410).type('html').send('<!doctype html><meta charset="utf-8"><title>Romani upload</title><body><h1>This upload link has expired</h1></body>');
    const safeName = String(row.file_name).replace(/[<>"]/g, '');
    res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Romani document upload</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.5} .card{border:1px solid #ddd;border-radius:12px;padding:20px} button{padding:10px 16px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer}</style>
<div class="card"><h1>Upload document to Romani</h1><p>This one-time link uploads a file for the signed-in Romani assistant action. It does not send any WhatsApp message.</p>
<p><strong>Expected file name:</strong> ${escapeHtml(safeName)}</p>
<p><strong>Max size:</strong> ${Math.floor(config.maxUploadBytes / 1024 / 1024)} MB</p>
<form method="post" enctype="multipart/form-data" action="/api/mcp/upload-handoff/${encodeURIComponent(String(req.params.id))}?token=${encodeURIComponent(token)}">
<input type="file" name="file" required />
<p><button type="submit">Upload file</button></p></form></div>`);
  });

  router.post('/:id', upload.single('file'), asyncHandler(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getUploadHandoff(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send(errorHtml('Upload link not found.'));
    if (row.status !== 'pending') return res.status(409).type('html').send(errorHtml('This upload link is no longer active.'));
    if (new Date(row.expires_at).getTime() <= Date.now()) return res.status(410).type('html').send(errorHtml('This upload link has expired.'));
    const file = req.file;
    if (!file) return res.status(400).type('html').send(errorHtml('A file is required.'));
    if (file.size > row.size_bytes) return res.status(400).type('html').send(errorHtml('File is larger than the prepared size.'));

    const detected = detectMime(file.buffer, file.mimetype);
    if (!detected || !config.allowedFileTypes.includes(detected)) {
      return res.status(400).type('html').send(errorHtml('File type is not allowed or content does not match its type.'));
    }
    if (row.mime_type && detected !== row.mime_type) {
      return res.status(400).type('html').send(errorHtml('File content does not match the prepared file type.'));
    }
    const stored = await storage.save(row.workspace_id, { buffer: file.buffer, originalName: file.originalname, mimeType: detected });
    const now = new Date();
    const pendingId = randomUUID();
    db.prepare(
      `INSERT INTO pending_uploads (id, workspace_id, file_name, file_path, file_size, mime_type, created_at, draft_user_id, draft_scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(pendingId, row.workspace_id, stored.fileName, stored.relativePath, stored.size, stored.mimeType, now.toISOString(), row.account_id, 'mcp:' + row.id);
    const pending = { id: pendingId };
    markUploadHandoffUploaded(db, row.id, pending.id);
    recordMcpAudit(db, { workspaceId: row.workspace_id, accountId: row.account_id, issuer: row.issuer, subject: row.subject, clientId: row.client_id, toolName: 'upload_handoff', outcome: 'uploaded', details: { handoff_id: row.id, upload_id: pending.id } });
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Upload received</title><body style="font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px"><h1>Upload received</h1><p>You can return to ChatGPT/Claude and ask it to continue creating the document. The file reference is ready.</p></body>`);
  }));

  return router;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}
function errorHtml(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Upload error</title><body style="font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px"><h1>Upload could not be completed</h1><p>${escapeHtml(message)}</p></body>`;
}
