import http from 'node:http';
import { initDb } from './db.ts';
import { buildAuthUrl, exchangeCodeForTokens, getOAuthClient } from './oauth.ts';

/**
 * `npm run auth`: one-time local Gmail authorization. Opens nothing itself; prints a URL, waits for
 * Google's redirect on 127.0.0.1, and stores the encrypted tokens in SQLite.
 */

const client = getOAuthClient();
if (!client) {
  console.error('\x1b[31mError: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in your .env file.\x1b[0m');
  console.error('See .env.example for guidance.');
  process.exit(1);
}

const port = Number(process.env.AUTH_PORT) || 3000;
const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
const authUrl = buildAuthUrl(client.clientId, redirectUri);

initDb();

function finish(res: http.ServerResponse, status: number, html: string, exitCode: number): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
  server.close();
  process.exit(exitCode);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
  if (reqUrl.pathname !== '/oauth2callback') {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const error = reqUrl.searchParams.get('error');
  if (error) {
    console.error('\x1b[31mAuthentication failed:\x1b[0m', error);
    return finish(res, 400, '<h1>Authentication Failed</h1>', 1);
  }

  const code = reqUrl.searchParams.get('code');
  if (!code) {
    res.writeHead(400, { 'Content-Type': 'text/html' });
    res.end('<h1>Missing code parameter</h1>');
    return;
  }

  try {
    console.log('Exchanging authorization code for tokens...');
    const { refreshToken } = await exchangeCodeForTokens(code, redirectUri, client);

    if (refreshToken) {
      console.log('\x1b[32m✔ GMAIL_REFRESH_TOKEN (optional, for Render env vars):\x1b[0m');
      console.log(`\x1b[36m${refreshToken}\x1b[0m\n`);
    } else {
      console.warn(
        '\x1b[33mWarning: Google did not return a refresh_token. If you already authorized this app, revoke access in your Google Account security settings and re-run.\x1b[0m'
      );
    }
    console.log('\x1b[32m✔ Tokens encrypted and saved to SQLite. Start the server with: npm start\x1b[0m');
    finish(res, 200, '<h1>Authentication successful</h1><p>You can close this tab and return to the terminal.</p>', 0);
  } catch (err) {
    console.error('\x1b[31mError during token exchange:\x1b[0m', err);
    finish(res, 500, '<h1>Token Exchange Error</h1><p>See the terminal for details.</p>', 1);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('\nGoogle OAuth2 Authorization');
  console.log('On a remote headless machine, forward the port first:');
  console.log(`  \x1b[33mssh -L ${port}:localhost:${port} user@your-vps\x1b[0m\n`);
  console.log('Open this URL in your browser to authorize read-only Gmail access:\n');
  console.log(`\x1b[36m${authUrl}\x1b[0m\n`);
  console.log(`Waiting for the callback on ${redirectUri} ...\n`);
});
