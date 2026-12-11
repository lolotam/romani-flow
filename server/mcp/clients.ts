import type { Db } from '../db/connection.js';

/**
 * The registered OAuth clients of Romani's own authorization server.
 *
 * A client registers its redirect URIs once. The authorization endpoint only
 * accepts a redirect URI that is registered for that client, and it matches it
 * exactly: a prefix, a suffix or a different host is a different URI.
 */

export interface McpOAuthClient {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris_json: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

/**
 * Checks a redirect URI of a registration.
 *
 * A redirect URI has to be absolute, without a fragment and without a
 * credential. Only `https` is accepted, except for a loopback address, which a
 * native client uses to receive the callback on its own machine.
 */
export function validateRedirectUri(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash) return null;
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return raw;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return raw;
  return null;
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]' || hostname === 'localhost';
}

function parseRedirectUris(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

export function getOAuthClient(db: Db, clientId: string): McpOAuthClient | null {
  const row = db.prepare(`SELECT * FROM mcp_oauth_clients WHERE client_id = ?`).get(clientId) as
    | ClientRow
    | undefined;
  if (!row) return null;
  return {
    client_id: row.client_id,
    client_name: row.client_name,
    redirect_uris: parseRedirectUris(row.redirect_uris_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
    revoked_at: row.revoked_at,
  };
}

/**
 * Registers a client, or replaces the registration of a known client.
 *
 * The registered redirect URIs are replaced as a whole, so a client that
 * registered two URIs and registers one again loses the other.
 */
export function registerOAuthClient(
  db: Db,
  input: { clientId: string; clientName: string | null; redirectUris: string[] },
): McpOAuthClient {
  const now = new Date().toISOString();
  const existing = getOAuthClient(db, input.clientId);
  const payload = JSON.stringify(input.redirectUris);
  if (existing) {
    db.prepare(
      `UPDATE mcp_oauth_clients SET client_name = ?, redirect_uris_json = ?, updated_at = ?, revoked_at = NULL WHERE client_id = ?`,
    ).run(input.clientName, payload, now, input.clientId);
  } else {
    db.prepare(
      `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, created_at, updated_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(input.clientId, input.clientName, payload, now, now);
  }
  const client = getOAuthClient(db, input.clientId);
  if (!client) throw new Error('client_registration_failed');
  return client;
}

/** Revokes a client registration. Its links stay, but no new link may be made. */
export function revokeOAuthClient(db: Db, clientId: string): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(`UPDATE mcp_oauth_clients SET revoked_at = ?, updated_at = ? WHERE client_id = ? AND revoked_at IS NULL`)
    .run(now, now, clientId);
  return Number(result.changes) > 0;
}

/**
 * Whether a redirect URI is registered for a client.
 *
 * The comparison is exact. A client that registered `https://a.example/cb` may
 * not use `https://a.example/cb/other` or `https://a.example/cb?x=1`.
 */
export function isRegisteredRedirect(db: Db, clientId: string, redirectUri: string): boolean {
  const client = getOAuthClient(db, clientId);
  if (!client || client.revoked_at) return false;
  return client.redirect_uris.includes(redirectUri);
}
