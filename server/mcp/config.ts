import type { AppConfig, McpAuthMode } from '../config.js';

export interface McpRuntimeConfig {
  enabled: boolean;
  /** Who owns the authorization server. Never inferred. */
  mode: McpAuthMode | null;
  issuer: string;
  resource: string;
  allowedClientIds: string[];
  clientRedirectUris: AppConfig['mcpClientRedirectUris'];
  publicBaseUrl: string;
  jwksUri: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  actionSecret: string;
}

/** The path Romani mounts its own authorization server under. */
export const MCP_OAUTH_PATH = '/api/mcp/oauth';

const SCOPES_SUPPORTED = [
  'documents.read',
  'documents.write',
  'settings.read',
  'settings.write',
  'whatsapp.read',
  'whatsapp.write',
  'whatsapp.send.confirmation',
];

/** Strips a trailing slash so a URL can be joined with a path. */
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export function getMcpRuntimeConfig(config: AppConfig): McpRuntimeConfig {
  const issuer = trimTrailingSlash(config.mcpIssuer);
  const resource = trimTrailingSlash(config.mcpResource);
  const publicBaseUrl = trimTrailingSlash(config.publicBaseUrl);
  const local = config.mcpAuthMode === 'local';
  const oauthBase = `${publicBaseUrl}${MCP_OAUTH_PATH}`;

  return {
    enabled: config.mcpEnabled && local,
    mode: config.mcpAuthMode,
    issuer,
    resource,
    allowedClientIds: [...config.mcpAllowedClientIds],
    clientRedirectUris: config.mcpClientRedirectUris,
    publicBaseUrl,
    // Only a local authorization server publishes its own keys. An external
    // issuer is verified against the JWKS the operator configured.
    jwksUri: local ? `${oauthBase}/jwks` : config.mcpJwksUri,
    authorizationEndpoint: local ? `${oauthBase}/authorize` : '',
    tokenEndpoint: local ? `${oauthBase}/token` : '',
    registrationEndpoint: local ? `${oauthBase}/register` : '',
    actionSecret: config.mcpActionSecret,
  };
}

/**
 * The protected-resource metadata (RFC 9728).
 *
 * It always names the single issuer that is allowed to mint tokens for this
 * resource. In external mode that issuer is the external authorization server;
 * in local mode it is Romani's own authorization server.
 */
export function mcpResourceMetadata(config: McpRuntimeConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [...SCOPES_SUPPORTED],
    bearer_methods_supported: ['header'],
    resource_name: 'Romani MCP',
  };
}

/**
 * The authorization-server metadata (RFC 8414) of Romani's own OAuth server.
 *
 * It is only published in local mode: an external issuer publishes its own.
 */
export function mcpAuthorizationServerMetadata(config: McpRuntimeConfig) {
  return {
    issuer: config.issuer,
    authorization_endpoint: config.authorizationEndpoint,
    token_endpoint: config.tokenEndpoint,
    jwks_uri: config.jwksUri,
    registration_endpoint: config.registrationEndpoint,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES_SUPPORTED],
  };
}

/** The scopes a Romani MCP access token may carry. */
export const MCP_SCOPES_SUPPORTED = SCOPES_SUPPORTED;
