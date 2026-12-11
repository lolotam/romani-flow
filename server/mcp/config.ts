import type { AppConfig } from '../config.js';

export interface McpRuntimeConfig {
  enabled: boolean;
  issuer: string;
  resource: string;
  allowedClientIds: string[];
  publicBaseUrl: string;
  jwksUri: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  actionSecret: string;
}

export function getMcpRuntimeConfig(config: AppConfig): McpRuntimeConfig {
  const issuer = config.mcpIssuer.replace(/\/$/, '');
  const resource = config.mcpResource.replace(/\/$/, '');
  const publicBaseUrl = config.publicBaseUrl.replace(/\/$/, '');
  return {
    enabled: config.mcpEnabled,
    issuer,
    resource,
    allowedClientIds: [...config.mcpAllowedClientIds],
    publicBaseUrl,
    jwksUri: issuer ? `${issuer}/.well-known/jwks.json` : '',
    authorizationEndpoint: issuer ? `${issuer}/authorize` : '',
    tokenEndpoint: issuer ? `${issuer}/token` : '',
    actionSecret: config.mcpActionSecret,
  };
}

export function mcpResourceMetadata(config: McpRuntimeConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [
      'documents.read',
      'documents.write',
      'settings.read',
      'settings.write',
      'whatsapp.read',
      'whatsapp.write',
      'whatsapp.send.confirmation',
    ],
    bearer_methods_supported: ['header'],
    resource_name: 'Romani MCP',
  };
}
