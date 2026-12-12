/**
 * The hosted profiles of Romani's own authorization server.
 *
 * A hosted profile is one integration that Romani supports on purpose: it has
 * a server-assigned public client id, a fixed label, and exactly one callback
 * set that an operator has verified for the deployment. No other callback is
 * ever accepted for such an id, and the id is never reassigned to another
 * integration.
 *
 * A profile is only *active* when the deployment configures exactly its
 * callback set for its client id. A deployment that points the id somewhere
 * else has an ordinary static client, and that client keeps the generic label.
 */

/** The ways a client may be enrolled. */
export type McpRegistrationMode = 'manual' | 'dcr';

export interface McpHostedProfile {
  /** The server-assigned public client id of the profile. */
  readonly clientId: string;
  /** The integration the profile belongs to. */
  readonly providerKey: string;
  /** The key of the label the interface shows for this integration. */
  readonly labelKey: string;
  /** The exact callback set of the profile. */
  readonly redirectUris: readonly string[];
}

/**
 * The profiles Romani ships.
 *
 * The callback of every profile is the one the integration itself documents.
 * A profile is added here only after its callback was read from the vendor,
 * never from a request of a client.
 */
export const MCP_HOSTED_PROFILES: readonly McpHostedProfile[] = [
  {
    clientId: 'claude',
    providerKey: 'claude',
    labelKey: 'settings.mcpConnections.clients.claude',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  },
  {
    clientId: 'chatgpt',
    providerKey: 'chatgpt',
    labelKey: 'settings.mcpConnections.clients.chatgpt',
    redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  },
];

/** The label of a client whose integration Romani cannot prove. */
export const MCP_GENERIC_CLIENT_LABEL_KEY = 'settings.mcpConnections.clients.generic';

/** The profile of a client id, whether the deployment activates it or not. */
export function findHostedProfile(clientId: string): McpHostedProfile | null {
  return MCP_HOSTED_PROFILES.find((profile) => profile.clientId === clientId) ?? null;
}

/**
 * The profile whose callback set is exactly the given one.
 *
 * The comparison is exact and ignores the order, so a set that belongs to two
 * profiles at once stays ambiguous and is refused.
 */
export function hostedProfileForRedirects(redirectUris: readonly string[]): McpHostedProfile | null {
  if (redirectUris.length === 0) return null;
  const wanted = new Set(redirectUris);
  if (wanted.size !== redirectUris.length) return null;
  const matches = MCP_HOSTED_PROFILES.filter((profile) => {
    if (profile.redirectUris.length !== wanted.size) return false;
    return profile.redirectUris.every((uri) => wanted.has(uri));
  });
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Whether a configured callback set is exactly the callback set of a profile.
 *
 * The configured set of a deployment decides whether an id is a hosted
 * integration at all: an id that is pointed somewhere else is an ordinary
 * static client and keeps the generic label.
 */
export function configuredAsProfile(clientId: string, configured: readonly string[]): McpHostedProfile | null {
  const profile = findHostedProfile(clientId);
  if (!profile) return null;
  if (configured.length !== profile.redirectUris.length) return null;
  const wanted = new Set(configured);
  if (wanted.size !== configured.length) return null;
  return profile.redirectUris.every((uri) => wanted.has(uri)) ? profile : null;
}
