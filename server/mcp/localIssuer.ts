import { SignJWT } from 'jose';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';

/**
 * The authorization server of Romani, for the local mode.
 *
 * The keys live in the memory of the process: they are generated when the
 * server starts and are never written to a disk. A restart therefore
 * invalidates the tokens that were issued before it, and the client obtains a
 * new one through the ordinary authorization flow.
 */
export interface McpLocalIssuer {
  issuer: string;
  publicKey: KeyObject;
  jwks(): { keys: unknown[] };
  signAccessToken(input: {
    subject: string;
    clientId: string;
    scopes: string[];
    resource: string;
  }): Promise<string>;
}

const KEY_ID = 'romani-mcp-1';

export function createLocalIssuer(issuer: string): McpLocalIssuer {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  jwk.kid = KEY_ID;
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  return {
    issuer,
    publicKey,
    jwks: () => ({ keys: [jwk] }),
    async signAccessToken({ subject, clientId, scopes, resource }) {
      return await new SignJWT({ scope: scopes.join(' '), client_id: clientId })
        .setProtectedHeader({ alg: 'RS256', kid: KEY_ID })
        .setIssuer(issuer)
        .setSubject(subject)
        .setAudience(resource)
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(privateKey);
    },
  };
}
