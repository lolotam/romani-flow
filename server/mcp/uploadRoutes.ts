import { Router } from 'express';
import multer from 'multer';
import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import type { DocumentService } from '../services/documentService.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { readSession, sessionToken } from '../middleware/auth.js';
import { getUploadHandoff, markUploadHandoffUploaded } from './uploadHandoff.js';
import { validateUploadedFile } from './fileValidation.js';
import { MCP_CSRF_COOKIE, isSameOrigin, issueCsrfToken, verifyCsrfToken } from './csrf.js';
import { errorPage, escapeHtml, page } from './html.js';
import { recordMcpAudit } from './audit.js';
import { assertRole, assertScope, resolvePrincipal } from './identity.js';
import type { UploadHandoffRow } from './uploadHandoff.js';
import { RepositoryError } from '../repositories/base.js';

/**
 * The browser upload of a file an assistant asked for.
 *
 * The link of the handoff is not enough to upload: the upload changes the
 * workspace of an account, so it is performed by that account, in that
 * account's session, and the request carries the proof of the page Romani
 * rendered. The bytes are checked against the handoff, so a file that is
 * truncated or that is not the prepared type never becomes a document.
 */

export function createMcpUploadHandoffRouter(
  config: AppConfig,
  db: Db,
  documents: DocumentService,
): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });

  /** The session of the account that prepared the handoff, or null. */
  const initiatingSession = (req: Parameters<typeof readSession>[1]): { id: string; token: string } | null => {
    const session = readSession(config, req);
    const token = sessionToken(config, req);
    if (!session || !token) return null;
    return { id: session.id, token };
  };

  function assertUploadAccess(row: UploadHandoffRow): void {
    const principal = resolvePrincipal(db, {
      issuer: row.issuer,
      subject: row.subject,
      clientId: row.client_id,
      scopes: ['documents.write'],
      tokenExpiresAt: null,
    });
    if (principal.user.id !== row.account_id || principal.scope.workspaceId !== row.workspace_id) {
      throw new Error('Upload identity changed.');
    }
    assertRole(principal, 'editor');
    assertScope(principal, 'documents.write');
  }

  router.get('/:id', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getUploadHandoff(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send(errorPage('Upload link not found', 'This upload link is not known.'));
    if (row.status !== 'pending') {
      return res.status(409).type('html').send(errorPage('Upload link is not active', 'This upload link is no longer active.'));
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return res.status(410).type('html').send(errorPage('Upload link expired', 'This upload link has expired.'));
    }

    // The upload belongs to the account that prepared it, so that account has
    // to be the one that opens the link.
    const session = initiatingSession(req);
    if (!session) {
      return res.status(401).type('html').send(errorPage('Sign in required', 'Sign in to Romani as the account that requested this upload, then open the link again.'));
    }
    if (session.id !== row.account_id) {
      return res.status(403).type('html').send(errorPage('Wrong account', 'This upload belongs to another account of the workspace.'));
    }
    try {
      assertUploadAccess(row);
    } catch {
      return res.status(403).type('html').send(errorPage('Upload refused', 'This account can no longer upload this file.'));
    }

    const csrf = issueCsrfToken(config.mcpActionSecret, session.id, session.token);
    res.cookie(MCP_CSRF_COOKIE, csrf, {
      httpOnly: false,
      sameSite: 'strict',
      secure: config.env === 'production',
      maxAge: 30 * 60 * 1000,
      path: '/',
    });

    res.type('html').send(
      page(
        'Romani document upload',
        `<h1>Upload document to Romani</h1><p>This one-time link uploads a file for the signed-in Romani assistant action. It does not send any WhatsApp message.</p>
<p><strong>Expected file name:</strong> ${escapeHtml(String(row.file_name ?? ''))}</p>
<p><strong>Expected type:</strong> ${escapeHtml(String(row.mime_type ?? ''))}</p>
<p><strong>Max size:</strong> ${Math.floor(config.maxUploadBytes / 1024 / 1024)} MB</p>
<form method="post" enctype="multipart/form-data" action="/api/mcp/upload-handoff/${encodeURIComponent(String(req.params.id))}?token=${encodeURIComponent(token)}">
<input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}" />
<input type="file" name="file" required />
<p><button type="submit">Upload file</button></p></form>`,
      ),
    );
  });

  router.post('/:id', (req, res, next) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const row = getUploadHandoff(db, String(req.params.id), token);
    if (!row) return res.status(404).type('html').send(errorPage('Upload link not found', 'This upload link is not known.'));
    if (row.status !== 'pending') {
      return res.status(409).type('html').send(errorPage('Upload link is not active', 'This upload link is no longer active.'));
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return res.status(410).type('html').send(errorPage('Upload link expired', 'This upload link has expired.'));
    }

    const session = initiatingSession(req);
    if (!session) {
      return res.status(401).type('html').send(errorPage('Sign in required', 'Sign in to Romani as the account that requested this upload, then upload again.'));
    }
    if (session.id !== row.account_id) {
      return res.status(403).type('html').send(errorPage('Wrong account', 'This upload belongs to another account of the workspace.'));
    }

    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      return res.status(403).type('html').send(errorPage('Request refused', 'The request did not come from this Romani installation.'));
    }
    try {
      assertUploadAccess(row);
    } catch {
      return res.status(403).type('html').send(errorPage('Upload refused', 'This account can no longer upload this file.'));
    }
    res.locals.uploadHandoff = { row, session, token };
    next();
  }, upload.single('file'), asyncHandler(async (req, res) => {
    const { row, session, token } = res.locals.uploadHandoff as {
      row: UploadHandoffRow;
      session: NonNullable<ReturnType<typeof initiatingSession>>;
      token: string;
    };

    const field = req.body?.csrf_token;
    const cookie = req.cookies?.[MCP_CSRF_COOKIE];
    const presented = typeof field === 'string' && typeof cookie === 'string' && field.length > 0 && field === cookie
      ? field
      : '';
    if (!presented || !verifyCsrfToken(config.mcpActionSecret, presented, session.id, session.token)) {
      return res.status(403).type('html').send(errorPage('Request refused', 'The upload form is no longer valid. Open the link again.'));
    }

    const file = req.file;
    if (!file) return res.status(400).type('html').send(errorPage('No file', 'A file is required.'));

    const check = validateUploadedFile({
      buffer: file.buffer,
      declaredMimeType: String(row.mime_type ?? ''),
      declaredSizeBytes: Number(row.size_bytes ?? 0),
      maxBytes: config.maxUploadBytes,
      allowedTypes: config.allowedFileTypes,
    });
    if (!check.ok) {
      return res.status(400).type('html').send(errorPage('Upload refused', check.reason ?? 'The file was refused.'));
    }

    // The file is staged with the owner of the handoff, so only that account
    // and that handoff can claim it.
    const uploads = await documents.stageUploads(
      { workspaceId: row.workspace_id, accountId: row.account_id },
      [{ buffer: file.buffer, originalname: file.originalname, mimetype: check.mimeType as string }],
      () => {
        const current = getUploadHandoff(db, row.id, token);
        if (current?.status !== 'pending' || Date.parse(current.expires_at) <= Date.now()) {
          throw new RepositoryError('Upload link is no longer active.', 'upload_handoff_used', 409);
        }
        try {
          assertUploadAccess(current);
        } catch {
          throw new RepositoryError('This account can no longer upload this file.', 'forbidden', 403);
        }
      },
      { userId: row.account_id, scope: `mcp:${row.id}` },
    );
    const upload = uploads[0];
    if (!upload) {
      return res.status(500).type('html').send(errorPage('Upload failed', 'The file could not be stored.'));
    }

    const marked = markUploadHandoffUploaded(db, row.id, {
      uploadId: upload.uploadId,
      sizeBytes: check.sizeBytes as number,
      mimeType: check.mimeType as string,
    });
    if (!marked) {
      await documents.abandonStagedUpload(
        { workspaceId: row.workspace_id, accountId: row.account_id },
        upload.uploadId,
        { userId: row.account_id, scope: `mcp:${row.id}` },
        () => {},
      );
      return res.status(409).type('html').send(errorPage('Upload link is not active', 'This upload link is no longer active.'));
    }

    recordMcpAudit(db, {
      workspaceId: row.workspace_id,
      accountId: row.account_id,
      issuer: row.issuer,
      subject: row.subject,
      clientId: row.client_id,
      toolName: 'upload_handoff',
      outcome: 'uploaded',
      details: { handoff_id: row.id, upload_id: upload.uploadId, size_bytes: check.sizeBytes },
    });

    res.type('html').send(
      page(
        'Upload received',
        '<h1>Upload received</h1><p>You can return to your assistant and ask it to continue creating the document. The file reference is ready.</p>',
      ),
    );
  }));

  return router;
}
