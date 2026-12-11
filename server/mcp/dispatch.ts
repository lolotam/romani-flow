import type { Db } from '../db/connection.js';
import type { AppConfig } from '../config.js';
import type { WhatsAppReminders } from '../notifications/whatsapp/service.js';
import { getWorkspaceInstance } from '../whatsapp/instance.js';
import { getActiveLink, parseStoredScopes, resolvePrincipal } from './identity.js';
import { finalizeConfirmation, type ConfirmationRow } from './confirmation.js';
import { recordMcpAudit } from './audit.js';

/**
 * The dispatch of a confirmed WhatsApp message.
 *
 * The approval was given some time ago, so everything that decides whether the
 * message may be sent is checked again here, at the moment of the send: the
 * link, the account, the role, the scope and the recipient. A recipient that
 * was disabled or changed in the meantime refuses the message before the
 * provider is called.
 *
 * The attempt happens at most once. The confirmation was claimed atomically
 * before this function is entered, so exactly one caller reaches the provider.
 */

export type DispatchResult = {
  status: 'accepted' | 'rejected' | 'unknown';
  failureCode: string | null;
  providerMessageId: string | null;
};

export interface DispatchDeps {
  config: AppConfig;
  db: Db;
  reminders: WhatsAppReminders;
}

function reject(code: string): DispatchResult {
  return { status: 'rejected', failureCode: code, providerMessageId: null };
}

/**
 * The recipient as it is right now.
 *
 * The recipient has to exist, has to be enabled and has to carry the phone
 * number the confirmation was prepared for. A changed number means the message
 * would reach somebody else, so it is refused.
 */
export function readLiveRecipient(
  db: Db,
  workspaceId: string,
  recipientId: string,
): { id: string; label: string; phone: string; enabled: number } | null {
  const row = db
    .prepare(`SELECT id, label, phone, enabled FROM whatsapp_recipients WHERE id = ? AND workspace_id = ?`)
    .get(recipientId, workspaceId) as
    | { id: string; label: string; phone: string; enabled: number }
    | undefined;
  return row ?? null;
}

export async function dispatchConfirmation(
  deps: DispatchDeps,
  row: ConfirmationRow,
): Promise<DispatchResult> {
  const { config, db, reminders } = deps;

  // The link of the identity has to exist right now.
  const link = getActiveLink(db, {
    issuer: row.issuer,
    subject: row.subject,
    clientId: row.client_id,
  });
  if (!link) return reject('link_missing');

  const scopes = parseStoredScopes(link.scopes_json);
  if (!scopes.includes('whatsapp.send.confirmation')) return reject('forbidden');

  // The account has to be active, in the same workspace, and allowed to send.
  let principal;
  try {
    principal = resolvePrincipal(db, {
      issuer: row.issuer,
      subject: row.subject,
      clientId: row.client_id,
      scopes,
      tokenExpiresAt: null,
    });
  } catch {
    return reject('link_missing');
  }
  if (principal.scope.workspaceId !== row.workspace_id || principal.user.id !== row.account_id) {
    return reject('account_mismatch');
  }
  const role = principal.user.role === 'admin' ? 'owner' : principal.user.role;
  if (role !== 'owner') return reject('forbidden');

  // The recipient has to be the recipient the confirmation was prepared for.
  const recipient = readLiveRecipient(db, row.workspace_id, row.recipient_id);
  if (!recipient) return reject('recipient_not_found');
  if (Number(recipient.enabled) !== 1) return reject('recipient_disabled');
  if (String(recipient.phone) !== row.recipient_phone) return reject('recipient_changed');

  const text = row.message_text;
  if (!text) {
    return { status: 'unknown', failureCode: 'missing_message', providerMessageId: null };
  }

  const instance = getWorkspaceInstance(db, row.workspace_id, config.whatsapp.instance);
  const transport = reminders.forWorkspace(
    { workspaceId: row.workspace_id, accountId: row.account_id },
    instance,
  ).transport;

  try {
    const outcome = await transport.sendText(recipient.phone, text);
    if (outcome.kind === 'provider_accepted') {
      return {
        status: 'accepted',
        failureCode: null,
        providerMessageId: outcome.messageId ?? null,
      };
    }
    if (outcome.kind === 'permanent_failed') {
      return { status: 'rejected', failureCode: outcome.code, providerMessageId: null };
    }
    // A retryable failure and an unknown outcome are both reported as unknown:
    // the message may or may not have reached the provider, and it is never
    // sent again.
    return { status: 'unknown', failureCode: outcome.code, providerMessageId: null };
  } catch {
    return { status: 'unknown', failureCode: 'provider_error', providerMessageId: null };
  }
}

/**
 * Dispatches a confirmation and records the outcome.
 *
 * The record is written after the attempt, so the outcome of the one attempt
 * is durable and the status of the confirmation is never left open.
 */
export async function dispatchAndFinalize(
  deps: DispatchDeps,
  row: ConfirmationRow,
): Promise<DispatchResult> {
  const result = await dispatchConfirmation(deps, row);
  finalizeConfirmation(deps.db, row.id, result.status, {
    failureCode: result.failureCode,
    providerMessageId: result.providerMessageId,
    clearMessage: true,
  });
  recordMcpAudit(deps.db, {
    workspaceId: row.workspace_id,
    accountId: row.account_id,
    issuer: row.issuer,
    subject: row.subject,
    clientId: row.client_id,
    toolName: 'confirm_whatsapp_send',
    outcome: result.status,
    details: { confirmation_id: row.id, failure_code: result.failureCode },
  });
  return result;
}
