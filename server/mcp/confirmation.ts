import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import { createId } from '../repositories/base.js';
import { randomToken, sha256 } from './crypto.js';
import { getMcpRuntimeConfig } from './config.js';
import type { McpPrincipal } from './types.js';
import { atomic } from '../notifications/whatsapp/repository.js';

/**
 * The confirmation of a WhatsApp message.
 *
 * A confirmation is prepared by an assistant, but the message is only sent when
 * a human confirms it in the browser. The state of the confirmation is durable,
 * so the message is sent at most once: the approval is claimed atomically
 * before the provider is called, and an approval that was interrupted stays
 * consumed and is reported as unknown.
 */

export type ConfirmationStatus =
  | 'pending'
  | 'dispatching'
  | 'accepted'
  | 'rejected'
  | 'unknown'
  | 'expired'
  | 'cancelled';

export type ConfirmationRow = {
  id: string;
  workspace_id: string;
  account_id: string;
  issuer: string;
  subject: string;
  client_id: string;
  recipient_id: string;
  recipient_phone: string;
  recipient_label: string;
  message_text: string;
  status: string;
  failure_code: string | null;
  provider_message_id: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  dispatched_at: string | null;
  attempted_at: string | null;
  completed_at: string | null;
  confirmation_token_hash: string;
};

/** The lifetime of a prepared confirmation. */
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export function createWhatsAppConfirmation(
  db: Db,
  config: AppConfig,
  principal: McpPrincipal,
  recipientId: string,
  text: string,
) {
  const runtime = getMcpRuntimeConfig(config);
  const recipient = db
    .prepare(`SELECT id, label, phone, enabled FROM whatsapp_recipients WHERE id = ? AND workspace_id = ?`)
    .get(recipientId, principal.scope.workspaceId) as
    | { id: string; label: string; phone: string; enabled: number }
    | undefined;
  if (!recipient) throw Object.assign(new Error('Recipient not found.'), { code: 'recipient_not_found', status: 404 });
  if (Number(recipient.enabled) !== 1) {
    throw Object.assign(new Error('Recipient is disabled.'), { code: 'recipient_disabled', status: 409 });
  }

  const id = createId();
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS).toISOString();
  db.prepare(
    `INSERT INTO mcp_whatsapp_confirmations
     (id, workspace_id, account_id, issuer, subject, client_id, recipient_id, recipient_phone, recipient_label, message_text, status, failure_code, provider_message_id, created_at, expires_at, decided_at, dispatched_at, attempted_at, completed_at, confirmation_token_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, ?)`,
  ).run(
    id,
    principal.scope.workspaceId,
    principal.user.id,
    principal.identity.issuer,
    principal.identity.subject,
    principal.identity.clientId,
    recipient.id,
    String(recipient.phone),
    String(recipient.label),
    text,
    now.toISOString(),
    expiresAt,
    sha256(token),
  );

  return {
    confirmationId: id,
    confirmationUrl: `${runtime.publicBaseUrl}/api/mcp/confirm/${id}?token=${encodeURIComponent(token)}`,
    expiresAt,
    recipient: { id: recipient.id, label: recipient.label, phone: recipient.phone },
    messagePreview: text,
  };
}

export function getWhatsAppConfirmationStatus(db: Db, principal: McpPrincipal, confirmationId: string) {
  const row = db
    .prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id = ? AND workspace_id = ? AND account_id = ?`)
    .get(confirmationId, principal.scope.workspaceId, principal.user.id) as ConfirmationRow | undefined;
  if (!row) throw Object.assign(new Error('Confirmation not found.'), { code: 'not_found', status: 404 });
  return {
    confirmationId: row.id,
    status: row.status,
    recipient: { id: row.recipient_id, label: row.recipient_label, phone: row.recipient_phone },
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    dispatchedAt: row.dispatched_at,
    attemptedAt: row.attempted_at,
    completedAt: row.completed_at,
    failureCode: row.failure_code,
    providerMessageId: row.provider_message_id,
  };
}

export function getConfirmationByToken(db: Db, id: string, token: string): ConfirmationRow | null {
  const row = db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id = ?`).get(id) as
    | ConfirmationRow
    | undefined;
  if (!row) return null;
  if (row.confirmation_token_hash !== sha256(token)) return null;
  return row;
}

/** Marks a confirmation that was never confirmed as expired. */
export function expireIfNeeded(db: Db, row: ConfirmationRow): ConfirmationRow {
  if (row.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare(
      `UPDATE mcp_whatsapp_confirmations SET status='expired', completed_at=?, message_text='' WHERE id=? AND status='pending'`,
    ).run(new Date().toISOString(), row.id);
    return (db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(row.id) as ConfirmationRow) ?? row;
  }
  return row;
}

/**
 * Claims a confirmation for the one attempt it is allowed to make.
 *
 * The claim is atomic: the update only succeeds while the confirmation is still
 * pending, so two confirmations that race produce exactly one attempt.
 */
export function claimConfirmation(db: Db, id: string): { row: ConfirmationRow; claimed: boolean } | null {
  return atomic(db, () => {
    const row = db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(id) as
      | ConfirmationRow
      | undefined;
    if (!row) return null;
    if (row.status !== 'pending') return { row, claimed: false };
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      db.prepare(
        `UPDATE mcp_whatsapp_confirmations SET status='expired', completed_at=?, message_text='' WHERE id=? AND status='pending'`,
      ).run(new Date().toISOString(), id);
      const expired = db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(id) as ConfirmationRow;
      return { row: expired, claimed: false };
    }
    const now = new Date().toISOString();
    const result = db
      .prepare(
        `UPDATE mcp_whatsapp_confirmations SET status='dispatching', decided_at=?, dispatched_at=?, attempted_at=? WHERE id=? AND status='pending'`,
      )
      .run(now, now, now, id);
    const current = db.prepare(`SELECT * FROM mcp_whatsapp_confirmations WHERE id=?`).get(id) as ConfirmationRow;
    return { row: current, claimed: Number(result.changes) === 1 && current.status === 'dispatching' };
  });
}

/**
 * Reports the confirmations that were interrupted by a restart.
 *
 * A confirmation that was claimed and never finished may or may not have
 * reached the provider. It stays consumed and is reported as unknown, so it is
 * never sent a second time.
 */
export function recoverInterruptedConfirmations(db: Db): number {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE mcp_whatsapp_confirmations SET status='unknown', failure_code='interrupted', completed_at=?, message_text=''
       WHERE status='dispatching'`,
    )
    .run(now);
  return Number(result.changes);
}

export function cancelPendingConfirmations(db: Db, workspaceId: string): void {
  db.prepare(
    `UPDATE mcp_whatsapp_confirmations SET status='cancelled', completed_at=?, message_text=''
     WHERE workspace_id=? AND status='pending'`,
  ).run(new Date().toISOString(), workspaceId);
}

/** Retire expired payloads in bounded batches even when nobody reopens the page. */
export function expirePendingConfirmations(db: Db, now = new Date()): void {
  const cutoff = now.toISOString();
  db.prepare(
    `UPDATE mcp_whatsapp_confirmations SET status='expired', completed_at=?, message_text=''
     WHERE id IN (SELECT id FROM mcp_whatsapp_confirmations WHERE status='pending' AND expires_at<=? LIMIT 200)`,
  ).run(cutoff, cutoff);
}

export function finalizeConfirmation(
  db: Db,
  id: string,
  status: 'accepted' | 'rejected' | 'unknown',
  fields?: { failureCode?: string | null; providerMessageId?: string | null; clearMessage?: boolean },
) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE mcp_whatsapp_confirmations SET status=?, failure_code=?, provider_message_id=COALESCE(?, provider_message_id), completed_at=?, message_text=CASE WHEN ? THEN '' ELSE message_text END WHERE id=?`,
  ).run(
    status,
    fields?.failureCode ?? null,
    fields?.providerMessageId ?? null,
    now,
    fields?.clearMessage ? 1 : 0,
    id,
  );
}
