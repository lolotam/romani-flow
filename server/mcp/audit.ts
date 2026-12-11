import { createId } from '../repositories/base.js';
import type { Db } from '../db/connection.js';
import type { McpAuditEvent } from './types.js';

export function recordMcpAudit(db: Db, event: McpAuditEvent): void {
  db.prepare(
    `INSERT INTO mcp_audit_events (id, workspace_id, account_id, issuer, subject, client_id, tool_name, outcome, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    createId(),
    event.workspaceId,
    event.accountId ?? null,
    event.issuer ?? null,
    event.subject ?? null,
    event.clientId ?? null,
    event.toolName,
    event.outcome,
    JSON.stringify(event.details ?? {}),
    new Date().toISOString(),
  );
}
