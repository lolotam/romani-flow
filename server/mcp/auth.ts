import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { KeyObject } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { getMcpRuntimeConfig } from './config.js';
import type { McpIdentity } from './types.js';
import { parseScopes } from './identity.js';

export interface VerifiedMcpToken {
  identity: McpIdentity;
  payload: JWTPayload;
}

export class McpAuthError extends Error {
  constructor(message: string, readonly status = 401, readonly code = 'mcp_auth_failed') {
    super(message);
    this.name = 'McpAuthError';
  }
}

export type JwksResolver = ReturnType<typeof createRemoteJWKSet>;

export function createVerifier(config: AppConfig, options?: { jwks?: JwksResolver; localPublicKey?: KeyObject }) {
  const runtime = getMcpRuntimeConfig(config);
  // Only an external issuer is verified against a remote key set. The local
  // authorization server signs with the key of this process.
  const resolver =
    options?.jwks ?? (runtime.mode === 'external' ? createRemoteJWKSet(new URL(runtime.jwksUri)) : null);
  const claims = { issuer: runtime.issuer, audience: runtime.resource, requiredClaims: ['exp'] };

  return async function verifyAccessToken(token: string): Promise<VerifiedMcpToken> {
    if (!runtime.enabled) throw new McpAuthError('MCP is disabled.', 404, 'mcp_disabled');
    if (!runtime.mode) throw new McpAuthError('MCP is not configured.', 503, 'mcp_not_configured');

    let payload: JWTPayload;
    try {
      if (options?.localPublicKey) {
        ({ payload } = await jwtVerify(token, options.localPublicKey, claims));
      } else if (resolver) {
        ({ payload } = await jwtVerify(token, resolver, claims));
      } else {
        throw new McpAuthError('MCP issuer verification is not configured.', 503, 'mcp_not_configured');
      }
    } catch (err) {
      if (err instanceof McpAuthError) throw err;
      throw new McpAuthError('Invalid MCP access token.', 401, 'mcp_invalid_token');
    }

    const subject = typeof payload.sub === 'string' ? payload.sub : '';
    if (!subject) throw new McpAuthError('MCP token subject is missing.', 401, 'mcp_invalid_token');

    const clientId = pickClientId(payload);
    if (!clientId || !runtime.allowedClientIds.includes(clientId)) {
      throw new McpAuthError('MCP client is not allowed.', 403, 'mcp_client_denied');
    }

    const scopes = parseScopes(typeof payload.scope === 'string' ? payload.scope : Array.isArray(payload.scp) ? payload.scp.join(' ') : '');
    if (scopes.length === 0) throw new McpAuthError('MCP token has no supported scopes.', 403, 'mcp_scope_denied');

    return {
      identity: {
        issuer: runtime.issuer,
        subject,
        clientId,
        scopes,
        tokenExpiresAt: typeof payload.exp === 'number' ? new Date(payload.exp * 1000).toISOString() : null,
      },
      payload,
    };
  };
}

function pickClientId(payload: JWTPayload): string {
  const candidates = [payload.client_id, payload.cid, payload.azp];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
