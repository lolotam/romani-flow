import type { Db } from '../db/connection.js';
import { getOAuthClient } from './clients.js';
import { mcpScopeDescriptions, type McpRuntimeConfig } from './config.js';
import { configuredAsProfile } from './profiles.js';

/**
 * The recorded use of a grant.
 *
 * Only a tool call that the server recorded as successful counts. A browser
 * handoff, a message that waits for a human and a failed call are not a use
 * of the connector, and neither is the moment the server last saw a token:
 * that moment proves nothing about a tool.
 *
 * The pairs are the ones the tools of the connector actually write.
 */
const RECORDED_TOOL_OUTCOMES: ReadonlyArray<readonly [string, string]> = [
  ['list_documents', 'ok'],
  ['create_category', 'ok'],
  ['create_document', 'created'],
  ['update_reminder_settings', 'ok'],
  ['update_email_settings', 'ok'],
  ['add_email_recipient', 'ok'],
  ['add_whatsapp_recipient', 'ok'],
  ['update_whatsapp_recipient', 'ok'],
];

/** The rows of one page of the history. */
export const MCP_HISTORY_PAGE_SIZE = 25;

/** The label of a client whose integration Romani cannot prove. */
export const MCP_GENERIC_LABEL = 'settings.mcpConnections.clients.generic';

/** The label of a grant whose account no longer exists. */
export const MCP_UNAVAILABLE_ACCOUNT_LABEL = 'settings.mcpConnections.accountUnavailable';

export interface McpHistoryItem {
  clientLabelKey: string;
  accountLabel?: string;
  grantState: 'granted' | 'revoked';
  grantedAt: string;
  revokedAt: string | null;
  lastRecordedToolAt: string | null;
}

export interface McpHistoryPage {
  items: McpHistoryItem[];
  hasMore: boolean;
}

/**
 * The profile a registered client proves.
 *
 * The registration has to exist, it must not be revoked, and its callback set
 * has to be exactly the callback set of the profile. Anything else keeps the
 * generic label: a stored name, a user agent or a claim of a model never
 * names an integration.
 */
export function trustedProfile(
  db: Db,
  runtime: McpRuntimeConfig,
  clientId: string,
): { labelKey: string; displayName: string; providerKey: string } | null {
  const client = getOAuthClient(db, clientId);
  if (!client || client.revoked_at) return null;
  const profile = configuredAsProfile(clientId, client.redirect_uris);
  if (!profile) return null;
  const active = runtime.hostedProfiles.find((entry) => entry.clientId === profile.clientId);
  if (!active) return null;
  return { labelKey: active.labelKey, displayName: active.providerKey, providerKey: active.providerKey };
}

/** The key of the label of a registered client. */
export function clientLabelKey(db: Db, runtime: McpRuntimeConfig, clientId: string): string {
  return trustedProfile(db, runtime, clientId)?.labelKey ?? MCP_GENERIC_LABEL;
}

/** The name of a registered client, as the consent page shows it. */
export function clientDisplayLabel(db: Db, runtime: McpRuntimeConfig, clientId: string): string {
  const profile = trustedProfile(db, runtime, clientId);
  if (!profile) return 'an assistant';
  return profile.providerKey === 'claude' ? 'Claude' : profile.providerKey === 'chatgpt' ? 'ChatGPT' : profile.providerKey;
}

/**
 * The public setup of the connector.
 *
 * It carries the addresses a client needs and the permissions the connector
 * may ask for, and nothing else: the registry of the clients, the secrets and
 * the internal identifiers stay on the server.
 */
export function mcpConnectionsSetup(runtime: McpRuntimeConfig): Record<string, unknown> {
  return {
    mcpUrl: runtime.resource,
    issuer: runtime.issuer,
    resourceMetadataUrl: runtime.resourceMetadataUrl,
    authorizationServerMetadataUrl: runtime.authorizationServerMetadataUrl,
    authorizationEndpoint: runtime.authorizationEndpoint,
    tokenEndpoint: runtime.tokenEndpoint,
    // The registration endpoint is published only when a registration without
    // a client id is really open.
    ...(runtime.dynamicRegistrationEnabled ? { registrationEndpoint: runtime.registrationEndpoint } : {}),
    scopes: mcpScopeDescriptions(),
    hosts: runtime.hostedProfiles.map((profile) => ({
      id: profile.clientId,
      providerKey: profile.providerKey,
      labelKey: profile.labelKey,
      modes: [...profile.modes],
      // Only a profile that is enrolled by hand needs its public id and its
      // callback: a client that registers itself knows both already.
      ...(profile.modes.includes('manual')
        ? { clientId: profile.clientId, redirectUri: profile.redirectUris[0] }
        : {}),
    })),
  };
}

/**
 * One page of the grant history of a workspace.
 *
 * The query never leaves the workspace of the request, and an account that is
 * not an owner only ever sees its own grants. The last recorded use of a
 * grant is the latest successful tool call that belongs to the whole tuple of
 * the grant and that lies inside its lifetime.
 */
export function listGrantHistory(
  db: Db,
  runtime: McpRuntimeConfig,
  scope: { workspaceId: string; accountId: string | null },
  page: number,
): McpHistoryPage {
  // The allowlist of the recorded calls is written into the statement. The
  // names are server constants, so nothing a client sent can reach them.
  const outcomeFilter = RECORDED_TOOL_OUTCOMES
    .map(([tool, outcome]) => `(e.tool_name = '${tool}' AND e.outcome = '${outcome}')`)
    .join(' OR ');
  const accountFilter = scope.accountId ? 'AND l.account_id = ?' : '';

  // The placeholders follow the order of the statement: the workspace of the
  // audit, the workspace of the account, the workspace of the grant, then the
  // account of a member, then the page.
  const params: (string | number | null)[] = [
    scope.workspaceId,
    scope.workspaceId,
    scope.workspaceId,
  ];
  if (scope.accountId) params.push(scope.accountId);
  params.push(MCP_HISTORY_PAGE_SIZE + 1);
  params.push((page - 1) * MCP_HISTORY_PAGE_SIZE);

  const rows = db.prepare(
    `SELECT
       l.id AS id,
       l.account_id AS account_id,
       l.client_id AS client_id,
       l.issuer AS issuer,
       l.created_at AS created_at,
       l.revoked_at AS revoked_at,
       a.name AS account_name,
       (SELECT MAX(e.created_at) FROM mcp_audit_events e
          WHERE e.workspace_id = ?
            AND e.account_id = l.account_id
            AND e.issuer = l.issuer
            AND e.subject = l.subject
            AND e.client_id = l.client_id
            AND (${outcomeFilter})
            AND e.created_at >= l.created_at
            AND (l.revoked_at IS NULL OR e.created_at <= l.revoked_at)
       ) AS last_recorded_tool_at
     FROM mcp_identity_links l
     LEFT JOIN admin_users a
       ON a.id = l.account_id AND a.workspace_id = ?
     WHERE l.workspace_id = ? ${accountFilter}
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT ? OFFSET ?`,
  ).all(...params) as {
    id: string;
    account_id: string;
    client_id: string;
    issuer: string;
    created_at: string;
    revoked_at: string | null;
    account_name: string | null;
    last_recorded_tool_at: string | null;
  }[];

  const hasMore = rows.length > MCP_HISTORY_PAGE_SIZE;
  const page_rows = rows.slice(0, MCP_HISTORY_PAGE_SIZE);

  const items: McpHistoryItem[] = page_rows.map((row) => {
    const item: McpHistoryItem = {
      clientLabelKey: labelForLink(db, runtime, row),
      grantState: row.revoked_at ? 'revoked' : 'granted',
      grantedAt: row.created_at,
      revokedAt: row.revoked_at,
      lastRecordedToolAt: row.last_recorded_tool_at,
    };
    if (scope.accountId === null) {
      item.accountLabel = row.account_name ?? MCP_UNAVAILABLE_ACCOUNT_LABEL;
    }
    return item;
  });

  return { items, hasMore };
}

/**
 * The label of the client of a link.
 *
 * The link has to belong to the issuer of this deployment and to a client
 * whose registration proves the integration. A link of another issuer, a
 * revoked registration or a changed callback set keeps the generic label.
 */
function labelForLink(
  db: Db,
  runtime: McpRuntimeConfig,
  row: { client_id: string; issuer: string },
): string {
  if (row.issuer !== runtime.issuer) return MCP_GENERIC_LABEL;
  return clientLabelKey(db, runtime, row.client_id);
}
