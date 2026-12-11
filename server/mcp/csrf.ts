import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The CSRF protection of the browser pages of the MCP connector.
 *
 * The upload page and the confirmation page change something on the server, so
 * a request to them has to prove that it comes from a page Romani rendered.
 * The proof is a signed token that is bound to the account and to the session
 * that opened the page. The token travels twice: once as a hidden field of the
 * form and once as a cookie. A request that carries one of them but not the
 * other is refused.
 *
 * The signature is what makes the proof unforgeable; the double submission is
 * what makes it unborrowable.
 */

export const MCP_CSRF_COOKIE = 'romani_mcp_csrf';

const TOKEN_KIND = 'csrf';
const DEFAULT_TTL_MS = 30 * 60 * 1000;

export interface McpCsrfPayload {
  v: 1;
  kind: typeof TOKEN_KIND;
  accountId: string;
  sessionHash: string;
  nonce: string;
  exp: number;
}

function b64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * The fingerprint of a session.
 *
 * The token of a session never leaves the server, so the fingerprint is what
 * binds a CSRF token to exactly one session.
 */
export function sessionFingerprint(sessionToken: string): string {
  return createHash('sha256').update(sessionToken).digest('base64url');
}

/** Issues a CSRF token for one account and one session. */
export function issueCsrfToken(
  secret: string,
  accountId: string,
  sessionToken: string,
  ttlMs: number = DEFAULT_TTL_MS,
): string {
  const payload: McpCsrfPayload = {
    v: 1,
    kind: TOKEN_KIND,
    accountId,
    sessionHash: sessionFingerprint(sessionToken),
    nonce: randomBytes(12).toString('base64url'),
    exp: Date.now() + ttlMs,
  };
  const body = b64url(JSON.stringify(payload));
  return `${body}.${sign(body, secret)}`;
}

/**
 * Checks a CSRF token against the account and the session of the request.
 *
 * A token of another account, of another session, of another kind or an
 * expired one is refused.
 */
export function verifyCsrfToken(
  secret: string,
  token: string,
  accountId: string,
  sessionToken: string,
): boolean {
  if (typeof token !== 'string' || !token) return false;
  const [body, signature] = token.split('.');
  if (!body || !signature) return false;
  const expected = sign(body, secret);
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const payload = parsed as McpCsrfPayload;
  if (payload.v !== 1 || payload.kind !== TOKEN_KIND) return false;
  if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return false;
  if (payload.accountId !== accountId) return false;
  if (payload.sessionHash !== sessionFingerprint(sessionToken)) return false;
  return true;
}

/**
 * Whether the origin of a request is the origin of the server.
 *
 * A request without an origin is a request of a client that does not send one;
 * such a request has to carry the token of a page, so it is not refused here.
 */
export function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
