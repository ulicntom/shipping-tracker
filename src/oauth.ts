import { getTokens, saveTokens } from './db.ts';

/**
 * Google OAuth2 (read-only Gmail): the dashboard's Connect Gmail login, and the access tokens
 * every sync needs. Tokens are stored encrypted in SQLite; GMAIL_REFRESH_TOKEN bootstraps a
 * database that has none (e.g. right after a Render deploy).
 */

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function getOAuthClient(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function buildAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GMAIL_SCOPE);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return url.toString();
}

/**
 * POSTs to Google's token endpoint, stores the tokens and returns the access token. Google only
 * sometimes sends a new refresh token; otherwise `currentRefreshToken` is kept.
 */
async function requestTokens(params: Record<string, string>, currentRefreshToken: string, what: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) throw new Error(`${what} failed (${res.status} ${res.statusText}): ${await res.text()}`);

  const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  saveTokens({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || currentRefreshToken,
    expiresAtMs: Date.now() + (data.expires_in || 3600) * 1000,
  });
  return data.access_token;
}

/** A Gmail access token, refreshed when it expires within a minute. */
export async function getValidAccessToken(): Promise<string> {
  const tokens = getTokens();
  if (tokens && Date.now() < tokens.expiresAtMs - 60_000) return tokens.accessToken;

  const refreshToken = tokens?.refreshToken || process.env.GMAIL_REFRESH_TOKEN;
  if (!refreshToken) throw new Error('No Gmail refresh token: use Connect Gmail on the dashboard, or set GMAIL_REFRESH_TOKEN.');
  const client = getOAuthClient();
  if (!client) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set to refresh the Gmail token.');

  return requestTokens(
    { grant_type: 'refresh_token', client_id: client.clientId, client_secret: client.clientSecret, refresh_token: refreshToken },
    refreshToken,
    'Gmail token refresh'
  );
}

function storedRefreshToken(): string | undefined {
  try {
    return getTokens()?.refreshToken || undefined;
  } catch {
    return undefined; // Undecryptable (e.g. key rotated): the new login replaces it
  }
}

/** Exchanges the Connect Gmail login's authorization code for tokens and stores them. */
export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  client: { clientId: string; clientSecret: string }
): Promise<void> {
  await requestTokens(
    {
      grant_type: 'authorization_code',
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
    },
    storedRefreshToken() || process.env.GMAIL_REFRESH_TOKEN || '',
    'Token exchange'
  );
}
