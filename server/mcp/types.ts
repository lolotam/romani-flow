import type { AdminUser } from '../repositories/adminUsers.js';
import type { Scope } from '../repositories/base.js';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/connection.js';
import type { DocumentService } from '../services/documentService.js';
import type { WhatsAppReminders } from '../notifications/whatsapp/service.js';

export type McpScopeName =
  | 'documents.read'
  | 'documents.write'
  | 'settings.read'
  | 'settings.write'
  | 'whatsapp.read'
  | 'whatsapp.write'
  | 'whatsapp.send.confirmation';

export interface McpIdentity {
  issuer: string;
  subject: string;
  clientId: string;
  scopes: McpScopeName[];
  tokenExpiresAt: string | null;
}

export interface McpPrincipal {
  identity: McpIdentity;
  user: AdminUser;
  scope: Scope;
  linkId: string;
}

export interface McpAuditEvent {
  workspaceId: string;
  accountId?: string | null;
  issuer?: string | null;
  subject?: string | null;
  clientId?: string | null;
  toolName: string;
  outcome: string;
  details: Record<string, unknown>;
}

/** Everything the tools of the connector work with. */
export interface McpDeps {
  config: AppConfig;
  db: Db;
  documents: DocumentService;
  reminders: WhatsAppReminders;
}
