import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { createId } from '../repositories/base.js';
import { randomToken, sha256 } from './crypto.js';
import { getMcpRuntimeConfig } from './config.js';
import type { McpPrincipal } from './types.js';

/**
 * The handoff of one file from the assistant to the browser of the operator.
 *
 * The assistant cannot upload a file itself, so it prepares a handoff and the
 * operator uploads the file in the browser. The handoff carries the file that
 * is expected, and it is bound to the account that prepared it: the upload is
 * performed by that account, in that account's session, and the reference is
 * claimed exactly once.
 */

export interface UploadHandoff {
  handoffId: string;
  uploadUrl: string;
  expiresAt: string;
}

export interface UploadHandoffRow {
  id: string;
  workspace_id: string;
  account_id: string;
  issuer: string;
  subject: string;
  client_id: string;
  status: string;
  upload_id: string | null;
  file_name: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  created_at: string;
  expires_at: string;
  claimed_at: string | null;
  used_at: string | null;
  token_hash: string;
}

export function createUploadHandoff(
  db: Db,
  config: AppConfig,
  principal: McpPrincipal,
  input: { file_name: string; mime_type: string; size_bytes: number },
): UploadHandoff {
  const runtime = getMcpRuntimeConfig(config);
  const id = createId();
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO mcp_upload_handoffs (id, workspace_id, account_id, issuer, subject, client_id, status, upload_id, file_name, mime_type, size_bytes, created_at, expires_at, claimed_at, used_at, token_hash)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
  ).run(
    id,
    principal.scope.workspaceId,
    principal.user.id,
    principal.identity.issuer,
    principal.identity.subject,
    principal.identity.clientId,
    input.file_name,
    input.mime_type,
    input.size_bytes,
    now.toISOString(),
    expiresAt,
    sha256(token),
  );
  return {
    handoffId: id,
    uploadUrl: `${runtime.publicBaseUrl}/api/mcp/upload-handoff/${id}?token=${encodeURIComponent(token)}`,
    expiresAt,
  };
}

/** Reads a handoff by its token. The token alone never grants a write. */
export function getUploadHandoff(db: Db, handoffId: string, token: string): UploadHandoffRow | null {
  const row = db.prepare(`SELECT * FROM mcp_upload_handoffs WHERE id = ?`).get(handoffId) as
    | UploadHandoffRow
    | undefined;
  if (!row) return null;
  if (row.token_hash !== sha256(token)) return null;
  return row;
}

/** Records the upload of the file. The stored size is the size that was read. */
export function markUploadHandoffUploaded(
  db: Db,
  handoffId: string,
  input: { uploadId: string; sizeBytes: number; mimeType: string },
): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE mcp_upload_handoffs SET status = 'uploaded', upload_id = ?, size_bytes = ?, mime_type = ?, used_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .run(input.uploadId, input.sizeBytes, input.mimeType, now, handoffId, now);
  return Number(result.changes) === 1;
}

/**
 * Claims the reference of an uploaded file for one account.
 *
 * The claim is atomic and scoped: the update only succeeds for the handoff of
 * that workspace and that account, and only while it is still waiting. Two
 * callers that race for the same handoff get exactly one of them.
 */
export function claimUploadHandoff(
  db: Db,
  principal: McpPrincipal,
  handoffId: string,
): UploadHandoffRow & { upload_id: string } {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE mcp_upload_handoffs SET status = 'claimed', claimed_at = ?
       WHERE id = ? AND workspace_id = ? AND account_id = ? AND issuer = ? AND subject = ?
         AND client_id = ? AND status = 'uploaded' AND expires_at > ?`,
    )
    .run(now, handoffId, principal.scope.workspaceId, principal.user.id, principal.identity.issuer,
      principal.identity.subject, principal.identity.clientId, now);

  if (Number(result.changes) !== 1) {
    const row = db
      .prepare(`SELECT * FROM mcp_upload_handoffs WHERE id = ? AND workspace_id = ? AND account_id = ?`)
      .get(handoffId, principal.scope.workspaceId, principal.user.id) as UploadHandoffRow | undefined;
    if (!row) {
      throw Object.assign(new Error('Upload handoff not found.'), {
        code: 'upload_handoff_not_found',
        status: 404,
      });
    }
    if (row.status === 'expired' || new Date(row.expires_at).getTime() <= Date.now()) {
      throw Object.assign(new Error('Upload handoff expired.'), {
        code: 'upload_handoff_expired',
        status: 410,
      });
    }
    throw Object.assign(new Error('Upload handoff already used.'), {
      code: 'upload_handoff_used',
      status: 409,
    });
  }

  const row = db.prepare(`SELECT * FROM mcp_upload_handoffs WHERE id = ?`).get(handoffId) as unknown as UploadHandoffRow;
  if (!row?.upload_id) {
    releaseUploadHandoff(db, principal, handoffId);
    throw Object.assign(new Error('Upload handoff is not ready.'), {
      code: 'upload_handoff_not_ready',
      status: 409,
    });
  }
  return { ...row, upload_id: row.upload_id };
}

/**
 * Gives a claim back when the work it was claimed for failed.
 *
 * The handoff returns to the state it was in before the claim, so a corrected
 * attempt can use it again.
 */
export function releaseUploadHandoff(db: Db, principal: McpPrincipal, handoffId: string): void {
  db.prepare(
    `UPDATE mcp_upload_handoffs SET status = 'uploaded', claimed_at = NULL
     WHERE id = ? AND workspace_id = ? AND account_id = ? AND status = 'claimed'`,
  ).run(handoffId, principal.scope.workspaceId, principal.user.id);
}

/** Marks a claimed handoff as consumed. */
export function completeUploadHandoff(db: Db, principal: McpPrincipal, handoffId: string): void {
  const completed = db.prepare(
    `UPDATE mcp_upload_handoffs SET status = 'consumed', used_at = ?
     WHERE id = ? AND workspace_id = ? AND account_id = ? AND status = 'claimed'`,
  ).run(new Date().toISOString(), handoffId, principal.scope.workspaceId, principal.user.id);
  if (Number(completed.changes) !== 1) {
    throw Object.assign(new Error('Upload handoff is no longer claimed.'), { status: 409, code: 'upload_handoff_used' });
  }
}
