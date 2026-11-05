import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless login sessions for the dashboard. A cookie holds `<expiryMs>.<hmac>`, signed with a
 * key derived from DASHBOARD_PASSWORD: nothing is stored server side, so a session survives a
 * Render redeploy (which wipes the DB), and changing the password signs every device out.
 */

export const SESSION_COOKIE = 'st_session';
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time password comparison (hashing first makes the lengths equal). */
export function passwordMatches(supplied: string, password: string): boolean {
  return timingSafeEqual(sha256(supplied), sha256(password));
}

function signature(expiresAtMs: number, password: string): string {
  const key = sha256(`shipping-tracker session v1\0${password}`);
  return createHmac('sha256', key).update(String(expiresAtMs)).digest('base64url');
}

export function issueSessionToken(password: string, nowMs = Date.now()): string {
  const expiresAtMs = nowMs + SESSION_TTL_MS;
  return `${expiresAtMs}.${signature(expiresAtMs, password)}`;
}

/** Expiry time of a valid, unexpired token; null for anything else. */
export function verifySessionToken(token: string | undefined, password: string, nowMs = Date.now()): number | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const expiresAtMs = Number(token.slice(0, dot));
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) return null;
  const supplied = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signature(expiresAtMs, password));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  return expiresAtMs;
}

/** A session past half its lifetime is re-issued, so a device used now and then never signs out. */
export function shouldRenewSession(expiresAtMs: number, nowMs = Date.now()): boolean {
  return expiresAtMs - nowMs < SESSION_TTL_MS / 2;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function clearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
