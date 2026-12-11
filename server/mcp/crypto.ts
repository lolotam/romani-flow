import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function fromB64url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  if (aa.length !== bb.length) return false;
  return timingSafeEqual(aa, bb);
}

export interface SignedPayload {
  v: 1;
  kind: string;
  exp: number;
  [key: string]: unknown;
}

export function signPayload(payload: Omit<SignedPayload, 'v'>, secret: string): string {
  const body = b64url(JSON.stringify({ v: 1, ...payload }));
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyPayload<T extends SignedPayload>(token: string, secret: string, kind: string): T | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromB64url(body).toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || record.kind !== kind) return null;
  if (typeof record.exp !== 'number' || record.exp <= Date.now()) return null;
  return record as T;
}
