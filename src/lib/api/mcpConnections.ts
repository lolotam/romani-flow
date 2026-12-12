import { request, type ApiEnvelope } from './http';

/**
 * The client of the grant history of the MCP connector.
 *
 * The history belongs to the session of the application: it is read with the
 * cookie of the account and never with the bearer of an assistant.
 */

/** The public setup of the connector, as the server publishes it. */
export interface McpConnectionsSetup {
  /** The address of the MCP endpoint. */
  mcpUrl: string;
  /** The issuer that mints the tokens. */
  issuer: string;
  /** The discovery document of the protected resource. */
  resourceMetadataUrl: string;
  /** The discovery document of the authorization server. */
  authorizationServerMetadataUrl: string;
  /** The endpoint the assistant opens to ask for a consent. */
  authorizationEndpoint: string;
  /** The endpoint that exchanges a code for a token. */
  tokenEndpoint: string;
  /** Published only when a registration without a client id is open. */
  registrationEndpoint?: string;
  /** What every supported scope allows. */
  scopes: { name: string; description: string }[];
  /** The hosts Romani supports, with the ways they may be enrolled. */
  hosts: {
    id: string;
    providerKey: string;
    labelKey: string;
    modes: ('manual' | 'dcr')[];
    /** Published for a host that is enrolled by hand. */
    clientId?: string;
    redirectUri?: string;
  }[];
}

/** One row of the history. */
export interface McpConnectionRow {
  /** The key of the label of the registered client. */
  clientLabelKey: string;
  /** The account the grant belongs to. Only a workspace view names it. */
  accountLabel?: string;
  grantState: 'granted' | 'revoked';
  grantedAt: string;
  revokedAt: string | null;
  lastRecordedToolAt: string | null;
}

export interface McpConnectionsPayload {
  /** Whether the connector is switched on. */
  enabled: boolean;
  /** The public setup, or null while the connector is off. */
  setup: McpConnectionsSetup | null;
  /** Whether the rows show the workspace or only the account itself. */
  visibility: 'workspace' | 'self';
  items: McpConnectionRow[];
  hasMore: boolean;
}

/**
 * Reads one page of the history.
 *
 * The page is one based, and the answer of the server is the whole truth:
 * the rows that are not on the page stay on the server.
 */
export async function fetchMcpConnections(
  page = 1,
  signal?: AbortSignal,
): Promise<ApiEnvelope<McpConnectionsPayload>> {
  const query = page > 1 ? `?page=${page}` : '';
  return request<McpConnectionsPayload>(`/api/me/mcp-connections${query}`, { signal });
}
