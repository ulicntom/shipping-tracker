import http from 'node:http';
import { saveTokens, initDb } from '../src/db.ts';

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const port = 3000;
const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

if (!clientId || !clientSecret) {
  console.error('\x1b[31mError: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in your .env file.\x1b[0m');
  console.error('See .env.example for guidance.');
  process.exit(1);
}

// Initialize SQLite database
initDb();

const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', clientId);
authUrl.searchParams.set('redirect_uri', redirectUri);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.readonly');
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);

  if (reqUrl.pathname === '/oauth2callback') {
    const code = reqUrl.searchParams.get('code');
    const error = reqUrl.searchParams.get('error');

    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/html' });
      res.end(`<h1>Authentication Failed</h1><p>${error}</p>`);
      console.error('\x1b[31mAuthentication failed:\x1b[0m', error);
      server.close();
      process.exit(1);
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html' });
      res.end('<h1>Missing code parameter</h1>');
      return;
    }

    try {
      console.log('Exchanging authorization code for tokens...');
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });

      if (!tokenResponse.ok) {
        const errorText = await tokenResponse.text();
        throw new Error(`Token exchange failed (${tokenResponse.status}): ${errorText}`);
      }

      const data = (await tokenResponse.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };

      if (!data.refresh_token) {
        console.warn(
          '\x1b[33mWarning: Google did not return a refresh_token. If you already authorized this app, revoke access in your Google Account security settings and re-run with prompt=consent.\x1b[0m'
        );
      }

      saveTokens({
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAtMs: Date.now() + data.expires_in * 1000,
      });

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <div style="font-family: sans-serif; text-align: center; margin-top: 50px;">
          <h1 style="color: #2e7d32;">Authentication Successful!</h1>
          <p>OAuth tokens have been securely encrypted and stored in <code>tracker.sqlite</code>.</p>
          <p>You can close this tab and return to your terminal.</p>
        </div>
      `);

      console.log('\x1b[32mSuccess! Tokens securely saved to tracker.sqlite.\x1b[0m');
      console.log('You can now run: npm run fetch');
      server.close();
      process.exit(0);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html' });
      res.end(`<h1>Token Exchange Error</h1><p>${err instanceof Error ? err.message : String(err)}</p>`);
      console.error('\x1b[31mError during token exchange:\x1b[0m', err);
      server.close();
      process.exit(1);
    }
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('\n========================================');
  console.log('Google OAuth2 Local Authorization Flow');
  console.log('========================================');
  console.log('\nPlease open this URL in your browser to authorize Gmail access:\n');
  console.log(`\x1b[36m${authUrl.toString()}\x1b[0m\n`);
  console.log('Waiting for authorization callback on http://127.0.0.1:3000/oauth2callback ...\n');
});
