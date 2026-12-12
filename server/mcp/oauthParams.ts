import type { Response } from 'express';
import type { Db } from '../db/connection.js';
import { isRegisteredRedirect } from './clients.js';
import type { McpRuntimeConfig } from './config.js';

/**
 * The parameters of the authorization server.
 *
 * Every request of the endpoint is read strictly: a parameter that arrives
 * twice is ambiguous and the request is refused, a parameter that is missing
 * when it is required is refused as well. Nothing is guessed.
 */

/** A state travels back and forth unchanged, so it stays short and printable. */
export const STATE_MAX_LENGTH = 512;

/** The challenge of S256 is exactly 43 characters long. */
export const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The verifier of PKCE is 43 to 128 unreserved characters. */
export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

/** The row of a pending link request. */
export interface LinkStateRow {
  state: string;
  workspace_id: string;
  account_id: string;
  code_challenge: string;
  nonce: string;
  scopes_json: string;
  session_hash: string;
  issuer: string;
  client_id: string;
  redirect_uri: string;
  expires_at: string;
  created_at: string;
}

/**
 * One value of a parameter.
 *
 * A parameter that arrives twice is not one value: it is ambiguous and the
 * request is refused instead of guessing which one was meant.
 */
export function single(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Whether a state is short, printable and free of control characters. */
export function isBoundedState(value: string): boolean {
  if (value.length === 0 || value.length > STATE_MAX_LENGTH) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** The answer of the authorization endpoint that carries the issuer. */
export function issuerRedirect(
  res: Response,
  redirectUri: string,
  params: Record<string, string | undefined>,
): void {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    target.searchParams.set(key, value);
  }
  res.redirect(302, target.toString());
}

/**
 * Whether a list of values holds only the given one.
 *
 * An empty list is not a request for something else: it asks for the default.
 */
export function isOnlyValue(value: unknown, expected: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => entry === expected);
}

/**
 * The public view of a registered client.
 *
 * It carries no secret: the client is a public one and authenticates with the
 * proof of its request.
 */
export function publicClient(clientId: string, redirectUris: readonly string[]) {
  return {
    client_id: clientId,
    client_name: null,
    redirect_uris: [...redirectUris],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
    code_challenge_methods_supported: ['S256'],
  };
}

/** The name of the workspace of a grant, when it still exists. */
export function workspaceName(db: Db, workspaceId: string): string {
  const row = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as
    | { name: string }
    | undefined;
  return row?.name ?? workspaceId;
}

/**
 * Whether a redirect URI is registered for a client.
 *
 * The comparison is exact, and the registration has to be alive.
 */
export function isApprovedRedirect(
  db: Db,
  runtime: McpRuntimeConfig,
  clientId: string,
  redirectUri: string,
): boolean {
  return runtime.clientRedirectUris.get(clientId)?.includes(redirectUri) === true &&
    isRegisteredRedirect(db, clientId, redirectUri);
}
