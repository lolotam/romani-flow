import type { AdminUser } from '../repositories/adminUsers.js';
import type { Scope } from '../repositories/base.js';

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
