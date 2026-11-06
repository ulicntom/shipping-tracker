import { getTokens, saveTokens } from './db.ts';

/** Google OAuth2 (read-only Gmail) for the dashboard's Connect Gmail login. */

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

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

function storedRefreshToken(): string | undefined {
  try {
    return getTokens()?.refreshToken || undefined;
  } catch {
    return undefined; // Undecryptable (e.g. key rotated): the new login replaces it
  }
}

/**
 * Exchanges an authorization code for tokens and stores them encrypted in SQLite. When Google
 * issues no refresh token, the previously stored one is kept.
 */
export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  client: { clientId: string; clientSecret: string }
): Promise<void> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });

  if (!res.ok) {
    throw new Error(`Token exchange failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  saveTokens({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || storedRefreshToken() || process.env.GMAIL_REFRESH_TOKEN || '',
    expiresAtMs: Date.now() + (data.expires_in || 3600) * 1000,
  });
}
