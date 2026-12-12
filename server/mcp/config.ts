import type { AppConfig, McpAuthMode } from '../config.js';
import {
  configuredAsProfile,
  MCP_HOSTED_PROFILES,
  type McpRegistrationMode,
} from './profiles.js';

/**
 * A hosted profile this deployment actually supports.
 *
 * It is a hosted profile only when the deployment points its client id at
 * exactly the callback set of the profile. The modes are the ways the client
 * may be enrolled: by hand, with the public id of the profile, or by a
 * registration without a client id, which only an opted-in profile allows.
 */
export interface McpHostedProfileRuntime {
  clientId: string;
  providerKey: string;
  labelKey: string;
  redirectUris: readonly string[];
  modes: readonly McpRegistrationMode[];
}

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
  /** The hosted profiles of this deployment. */
  hostedProfiles: readonly McpHostedProfileRuntime[];
  /** Whether a client may enroll itself without a client id. */
  dynamicRegistrationEnabled: boolean;
  /** The canonical discovery document of the protected resource. */
  resourceMetadataUrl: string;
  /** The canonical discovery document of the authorization server. */
  authorizationServerMetadataUrl: string;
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

/**
 * What every scope allows.
 *
 * The text is public and describes the permission, never the account or the
 * data behind it.
 */
const SCOPE_DESCRIPTIONS: Record<string, string> = {
  'documents.read': 'Read the documents of this workspace.',
  'documents.write': 'Create and change the documents of this workspace.',
  'settings.read': 'Read the reminder and email settings of this workspace.',
  'settings.write': 'Change the reminder and email settings of this workspace.',
  'whatsapp.read': 'Read the WhatsApp recipients of this workspace.',
  'whatsapp.write': 'Change the WhatsApp recipients of this workspace.',
  'whatsapp.send.confirmation': 'Prepare WhatsApp messages that a human confirms before they are sent.',
};

/** Strips a trailing slash so a URL can be joined with a path. */
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * The canonical discovery document of a target.
 *
 * The path of the target is inserted into the well-known path, so the
 * document sits next to the resource it describes and not under a fixed
 * prefix that may not match the deployment.
 */
function discoveryUrl(base: string, target: string, kind: string): string {
  let path = '/';
  try {
    path = new URL(target).pathname.replace(/\/+$/, '');
  } catch {
    path = '';
  }
  return `${trimTrailingSlash(base)}/.well-known/${kind}${path}`;
}

/** The hosted profiles of a deployment, with the modes they support. */
function activeProfiles(config: AppConfig): McpHostedProfileRuntime[] {
  const profiles: McpHostedProfileRuntime[] = [];
  for (const profile of MCP_HOSTED_PROFILES) {
    if (!config.mcpAllowedClientIds.includes(profile.clientId)) continue;
    const configured = config.mcpClientRedirectUris.get(profile.clientId) ?? [];
    if (!configuredAsProfile(profile.clientId, configured)) continue;
    const modes: McpRegistrationMode[] = ['manual'];
    if (config.mcpDcrClientIds.includes(profile.clientId)) modes.push('dcr');
    profiles.push({
      clientId: profile.clientId,
      providerKey: profile.providerKey,
      labelKey: profile.labelKey,
      redirectUris: profile.redirectUris,
      modes,
    });
  }
  return profiles;
}

export function getMcpRuntimeConfig(config: AppConfig): McpRuntimeConfig {
  const issuer = trimTrailingSlash(config.mcpIssuer);
  const resource = trimTrailingSlash(config.mcpResource);
  const publicBaseUrl = trimTrailingSlash(config.publicBaseUrl);
  const local = config.mcpAuthMode === 'local';
  const oauthBase = `${publicBaseUrl}${MCP_OAUTH_PATH}`;
  const hostedProfiles = activeProfiles(config);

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
    hostedProfiles,
    // A registration without a client id is only open for an opted-in profile.
    dynamicRegistrationEnabled: hostedProfiles.some((profile) => profile.modes.includes('dcr')),
    resourceMetadataUrl: discoveryUrl(publicBaseUrl, resource, 'oauth-protected-resource'),
    authorizationServerMetadataUrl: discoveryUrl(publicBaseUrl, issuer, 'oauth-authorization-server'),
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
 *
 * The registration endpoint appears only when a registration without a client
 * id is really open, so a client never tries a flow the server refuses.
 */
export function mcpAuthorizationServerMetadata(config: McpRuntimeConfig) {
  const metadata: Record<string, unknown> = {
    issuer: config.issuer,
    authorization_endpoint: config.authorizationEndpoint,
    token_endpoint: config.tokenEndpoint,
    jwks_uri: config.jwksUri,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES_SUPPORTED],
    // The issuer travels with every answer of the authorization endpoint, so
    // a client can tell which server answered it.
    authorization_response_iss_parameter_supported: true,
  };
  if (config.dynamicRegistrationEnabled) metadata.registration_endpoint = config.registrationEndpoint;
  return metadata;
}

/** The scopes a Romani MCP access token may carry. */
export const MCP_SCOPES_SUPPORTED = SCOPES_SUPPORTED;

/** What every supported scope allows, for the public setup of the service. */
export function mcpScopeDescriptions(): { name: string; description: string }[] {
  return SCOPES_SUPPORTED.map((name) => ({ name, description: SCOPE_DESCRIPTIONS[name] ?? '' }));
}
