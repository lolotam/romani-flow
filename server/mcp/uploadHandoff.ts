import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { createId } from '../repositories/base.js';
import { randomToken, sha256 } from './crypto.js';
import { getMcpRuntimeConfig } from './config.js';
import type { McpPrincipal } from './types.js';

export interface UploadHandoff {
  handoffId: string;
  uploadUrl: string;
  expiresAt: string;
}

export function createUploadHandoff(db: Db, config: AppConfig, principal: McpPrincipal, input: { file_name: string; mime_type: string; size_bytes: number }): UploadHandoff {
  const runtime = getMcpRuntimeConfig(config);
  const id = createId();
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO mcp_upload_handoffs (id, workspace_id, account_id, issuer, subject, client_id, status, upload_id, file_name, mime_type, size_bytes, created_at, expires_at, used_at, token_hash)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(id, principal.scope.workspaceId, principal.user.id, principal.identity.issuer, principal.identity.subject, principal.identity.clientId,
    input.file_name, input.mime_type, input.size_bytes, now.toISOString(), expiresAt, sha256(token));
  return { handoffId: id, uploadUrl: `${runtime.publicBaseUrl}/api/mcp/upload-handoff/${id}?token=${encodeURIComponent(token)}`, expiresAt };
}

export function getUploadHandoff(db: Db, handoffId: string, token: string) {
  const row = db.prepare(`SELECT * FROM mcp_upload_handoffs WHERE id = ?`).get(handoffId) as any;
  if (!row) return null;
  if (row.token_hash !== sha256(token)) return null;
  return row;
}

export function markUploadHandoffUploaded(db: Db, handoffId: string, uploadId: string) {
  db.prepare(`UPDATE mcp_upload_handoffs SET status='uploaded', upload_id=?, used_at=? WHERE id=? AND status='pending'`).run(uploadId, new Date().toISOString(), handoffId);
}

export function getOwnedUploadedHandoff(db: Db, principal: McpPrincipal, handoffId: string): { uploadId: string; fileName: string; mimeType: string; sizeBytes: number } {
  const row = db.prepare(`SELECT * FROM mcp_upload_handoffs WHERE id = ? AND workspace_id = ? AND account_id = ?`).get(handoffId, principal.scope.workspaceId, principal.user.id) as any;
  if (!row) throw Object.assign(new Error('Upload handoff not found.'), { code: 'upload_handoff_not_found', status: 404 });
  if (row.status !== 'uploaded' || !row.upload_id) throw Object.assign(new Error('Upload handoff is not ready.'), { code: 'upload_handoff_not_ready', status: 409 });
  if (new Date(row.expires_at).getTime() <= Date.now()) throw Object.assign(new Error('Upload handoff expired.'), { code: 'upload_handoff_expired', status: 410 });
  return { uploadId: row.upload_id, fileName: row.file_name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes) };
}

export function markUploadHandoffConsumed(db: Db, principal: McpPrincipal, handoffId: string): void {
  const result = db.prepare(
    `UPDATE mcp_upload_handoffs SET status='consumed', used_at=? WHERE id=? AND workspace_id=? AND account_id=? AND status='uploaded'`,
  ).run(new Date().toISOString(), handoffId, principal.scope.workspaceId, principal.user.id);
  if (Number(result.changes) !== 1) {
    throw Object.assign(new Error('Upload handoff already used.'), { code: 'upload_handoff_used', status: 409 });
  }
}
