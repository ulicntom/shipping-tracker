import http from 'node:http';
import { saveTokens, initDb } from './db.ts';

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const port = Number(process.env.AUTH_PORT) || 3000;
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
          '\x1b[33mWarning: Google did not return a refresh_token. If you already authorized this app, revoke access in Google Account security settings and re-run.\x1b[0m'
        );
      }

      saveTokens({
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAtMs: Date.now() + data.expires_in * 1000,
      });

      console.log('\x1b[32m✔ Authentication successful! Tokens saved to SQLite.\x1b[0m');
      if (data.refresh_token) {
        console.log('\n\x1b[32m--------------------------------------------------------\x1b[0m');
        console.log('\x1b[32m✔ GMAIL_REFRESH_TOKEN:\x1b[0m');
        console.log(`\x1b[36m${data.refresh_token}\x1b[0m`);
        console.log('\x1b[32m(Optional: Add this to your Render environment variables)\x1b[0m');
        console.log('\x1b[32m--------------------------------------------------------\x1b[0m\n');
      }

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <!DOCTYPE html>
        <html>
          <head><title>Authentication Successful</title></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; text-align: center; margin-top: 60px; background: #0f172a; color: #f8fafc;">
            <div style="max-width: 500px; margin: 0 auto; padding: 30px; background: #1e293b; border-radius: 12px; border: 1px solid #334155;">
              <h1 style="color: #4ade80; margin-bottom: 12px;">Authentication Successful!</h1>
              <p style="color: #94a3b8; line-height: 1.6;">OAuth tokens have been securely encrypted with AES-256-GCM and stored in <code>tracker.sqlite</code>.</p>
              <p style="color: #cbd5e1; margin-top: 20px;">You can now close this tab and return to your terminal.</p>
            </div>
          </body>
        </html>
      `);

      console.log('\x1b[32mSuccess! Tokens securely saved to tracker.sqlite.\x1b[0m');
      console.log('You can now start the server: npm start');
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
  console.log('\n======================================================');
  console.log('  Google OAuth2 Authorization CLI');
  console.log('======================================================');
  console.log('\nIf deploying on a remote headless VPS, forward port 3000:');
  console.log('  \x1b[33mssh -L 3000:localhost:3000 user@your-vps\x1b[0m\n');
  console.log('Open this URL in your browser to authorize Gmail access:\n');
  console.log(`\x1b[36m${authUrl.toString()}\x1b[0m\n`);
  console.log(`Waiting for authorization callback on http://127.0.0.1:${port}/oauth2callback ...\n`);
});
