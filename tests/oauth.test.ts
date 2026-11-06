import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, saveTokens, getTokens } from '../src/db.ts';
import { getValidAccessToken } from '../src/oauth.ts';

const originalFetch = globalThis.fetch;
const ENV_KEYS = ['TOKEN_ENCRYPTION_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.GOOGLE_CLIENT_ID = 'my-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'my-client-secret';
  delete process.env.GMAIL_REFRESH_TOKEN;
  initDb(':memory:');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeDb();
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
});

test('getValidAccessToken returns cached token if > 60 seconds remain', async () => {
  saveTokens({
    accessToken: 'valid-access-token',
    refreshToken: 'refresh-token',
    expiresAtMs: Date.now() + 120000, // 2 minutes remaining
  });

  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  };

  const token = await getValidAccessToken();
  assert.strictEqual(token, 'valid-access-token');
  assert.strictEqual(fetchCalled, false);
});

test('getValidAccessToken refreshes token when expired or < 60 seconds remain', async () => {
  saveTokens({
    accessToken: 'expiring-access-token',
    refreshToken: 'my-refresh-token',
    expiresAtMs: Date.now() + 30000, // 30 seconds remaining (within 60s threshold)
  });

  let capturedUrl = '';
  let capturedBody = '';

  globalThis.fetch = async (url, options) => {
    capturedUrl = String(url);
    capturedBody = String(options?.body);
    return new Response(
      JSON.stringify({
        access_token: 'fresh-access-token-999',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const token = await getValidAccessToken();
  assert.strictEqual(token, 'fresh-access-token-999');
  assert.strictEqual(capturedUrl, 'https://oauth2.googleapis.com/token');
  assert.ok(capturedBody.includes('grant_type=refresh_token'));
  assert.ok(capturedBody.includes('client_id=my-client-id'));
  assert.ok(capturedBody.includes('refresh_token=my-refresh-token'));

  // Verify SQLite was updated with refreshed token
  const updatedTokens = getTokens();
  assert.ok(updatedTokens);
  assert.strictEqual(updatedTokens.accessToken, 'fresh-access-token-999');
  assert.strictEqual(updatedTokens.refreshToken, 'my-refresh-token');
  assert.ok(updatedTokens.expiresAtMs > Date.now() + 3500000);
});

test('getValidAccessToken throws if there is neither a stored token nor GMAIL_REFRESH_TOKEN', async () => {
  await assert.rejects(getValidAccessToken(), { name: 'Error', message: /No Gmail refresh token/ });
});

test('getValidAccessToken auto-bootstraps from GMAIL_REFRESH_TOKEN when the database is empty', async () => {
  process.env.GMAIL_REFRESH_TOKEN = 'bootstrap-refresh-token-123';
  let capturedBody = '';
  globalThis.fetch = async (_url, options) => {
    capturedBody = String(options?.body);
    return Response.json({ access_token: 'bootstrapped-access-token-456', expires_in: 3600, token_type: 'Bearer' });
  };

  assert.strictEqual(await getValidAccessToken(), 'bootstrapped-access-token-456');
  assert.ok(capturedBody.includes('refresh_token=bootstrap-refresh-token-123'));
  const saved = getTokens();
  assert.strictEqual(saved?.accessToken, 'bootstrapped-access-token-456');
  assert.strictEqual(saved?.refreshToken, 'bootstrap-refresh-token-123');
});

test('getValidAccessToken needs the OAuth client only to refresh', async () => {
  delete process.env.GOOGLE_CLIENT_ID;
  saveTokens({ accessToken: 'still-valid', refreshToken: 'r', expiresAtMs: Date.now() + 120_000 });
  assert.strictEqual(await getValidAccessToken(), 'still-valid');

  saveTokens({ accessToken: 'expired', refreshToken: 'r', expiresAtMs: Date.now() - 1 });
  await assert.rejects(getValidAccessToken(), /GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set/);
});
