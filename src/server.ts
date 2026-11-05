import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  initDb,
  getAllPackages,
  setPackageStatus,
  setPackageTrackingNumber,
  setPackageOrderId,
  setPackageMiscManual,
  setPackageHidden,
  deletePackage,
  getTokens,
} from './db.ts';
import { importDbPackagesTo17Track, rehydrateFrom17Track } from './carrier.ts';
import { syncPipeline } from './pipeline.ts';
import { buildAuthUrl, exchangeCodeForTokens, getOAuthClient } from './oauth.ts';
import { escapeHtml, renderDashboardHtml } from './views.ts';
import { isPackageStatus } from './types.ts';

const SYNC_INTERVAL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

/** HTTP Basic auth gate. Enabled only when DASHBOARD_PASSWORD is set (any username is accepted). */
function isAuthorized(req: http.IncomingMessage): boolean {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) return true;
  const [scheme, encoded] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Basic' || !encoded) return false;
  const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
  const supplied = decoded.slice(decoded.indexOf(':') + 1);
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(supplied), digest(password));
}

// One-time OAuth `state` values issued by /auth/google, mapped to their expiry time.
const pendingOAuthStates = new Map<string, number>();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function issueOAuthState(): string {
  const now = Date.now();
  for (const [state, expiresAt] of pendingOAuthStates) {
    if (expiresAt < now) pendingOAuthStates.delete(state);
  }
  const state = randomBytes(16).toString('hex');
  pendingOAuthStates.set(state, now + OAUTH_STATE_TTL_MS);
  return state;
}

function consumeOAuthState(state: string | null): boolean {
  if (!state) return false;
  const expiresAt = pendingOAuthStates.get(state);
  pendingOAuthStates.delete(state);
  return expiresAt !== undefined && expiresAt >= Date.now();
}

function getOAuthRedirectUri(req: http.IncomingMessage): string {
  const proto =
    req.headers['x-forwarded-proto'] ||
    ('encrypted' in req.socket && (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
  const host = req.headers.host || 'localhost:3000';
  return `${proto}://${host}/oauth2callback`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isGmailConnected(): boolean {
  return Boolean(getTokens() || process.env.GMAIL_REFRESH_TOKEN);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function authErrorPage(title: string, detail = ''): string {
  return `<h1>${escapeHtml(title)}</h1>${detail ? `<p>${escapeHtml(detail)}</p>` : ''}<a href="/">Return to Dashboard</a>`;
}

class BadRequest extends Error {}

async function readJson<T>(req: http.IncomingMessage): Promise<Partial<T>> {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body || '{}') as Partial<T>;
  } catch {
    throw new BadRequest('Invalid JSON body');
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/health') {
    return sendJson(res, 200, {
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      packagesCount: getAllPackages().length,
      gmailConnected: isGmailConnected(),
      timestamp: new Date().toISOString(),
    });
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Package Tracker"', 'Content-Type': 'text/plain' });
    res.end('Authentication required');
    return;
  }

  if (route === 'GET /') {
    return sendHtml(res, 200, renderDashboardHtml(getAllPackages(), isGmailConnected()));
  }

  if (route === 'GET /api/packages') {
    return sendJson(res, 200, getAllPackages());
  }

  const pkgMatch = url.pathname.match(/^\/api\/packages\/([0-9]+)(?:\/(status|tracking|order|misc|hidden))?$/);
  if (pkgMatch) {
    const id = Number(pkgMatch[1]);
    const action = pkgMatch[2];

    // Manual status change: Mark Delivered / Revert
    if (req.method === 'POST' && action === 'status') {
      const { status = 'delivered' } = await readJson<{ status: string }>(req);
      if (!isPackageStatus(status)) return sendJson(res, 400, { error: `Invalid status: ${status}` });
      return setPackageStatus(id, status)
        ? sendJson(res, 200, { success: true, id, status })
        : sendJson(res, 404, { error: 'Package not found' });
    }

    // Assign a tracking number (promotes a Misc order to Active)
    if (req.method === 'POST' && action === 'tracking') {
      const trackingNumber = (await readJson<{ trackingNumber: string }>(req)).trackingNumber?.trim();
      if (!trackingNumber) return sendJson(res, 400, { error: 'trackingNumber is required' });
      return setPackageTrackingNumber(id, trackingNumber)
        ? sendJson(res, 200, { success: true, id, trackingNumber })
        : sendJson(res, 404, { error: 'Package not found, tracking number invalid, or already used by another package' });
    }

    // Link a package to an order by hand; rows of the same order merge into one
    if (req.method === 'POST' && action === 'order') {
      const orderId = (await readJson<{ orderId: string }>(req)).orderId?.trim();
      if (!orderId) return sendJson(res, 400, { error: 'orderId is required' });
      const merged = setPackageOrderId(id, orderId);
      return merged
        ? sendJson(res, 200, { success: true, package: merged })
        : sendJson(res, 404, { error: 'Package not found or order number invalid' });
    }

    // Move between Active and Manual by hand. The choice is pinned, so the next carrier sync does
    // not promote a trackable parcel straight back to Active.
    if (req.method === 'POST' && action === 'misc') {
      const { isMisc = true } = await readJson<{ isMisc: boolean }>(req);
      return setPackageMiscManual(id, Boolean(isMisc))
        ? sendJson(res, 200, { success: true, id, isMisc: Boolean(isMisc) })
        : sendJson(res, 404, { error: 'Package not found' });
    }

    // Hide from the dashboard without deleting: the row keeps syncing and can be brought back
    if (req.method === 'POST' && action === 'hidden') {
      const { hidden = true } = await readJson<{ hidden: boolean }>(req);
      return setPackageHidden(id, Boolean(hidden))
        ? sendJson(res, 200, { success: true, id, hidden: Boolean(hidden) })
        : sendJson(res, 404, { error: 'Package not found' });
    }

    if (req.method === 'DELETE' && !action) {
      return deletePackage(id)
        ? sendJson(res, 200, { success: true, id })
        : sendJson(res, 404, { error: 'Package not found' });
    }
  }

  if (route === 'POST /api/sync') {
    try {
      return sendJson(res, 200, { success: true, ...(await syncPipeline()) });
    } catch (err) {
      return sendJson(res, 500, { success: false, error: errorMessage(err) });
    }
  }

  if (route === 'POST /api/sync-17track') {
    try {
      return sendJson(res, 200, { success: true, ...(await importDbPackagesTo17Track({ includeDelivered: true })) });
    } catch (err) {
      return sendJson(res, 500, { success: false, error: errorMessage(err) });
    }
  }

  if (route === 'GET /auth/google') {
    const client = getOAuthClient();
    if (!client) return sendHtml(res, 500, authErrorPage('Google OAuth is not configured', 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.'));
    res.writeHead(302, { Location: buildAuthUrl(client.clientId, getOAuthRedirectUri(req), issueOAuthState()) });
    res.end();
    return;
  }

  if (route === 'GET /oauth2callback') {
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error) return sendHtml(res, 400, authErrorPage('Authentication Failed', error));
    if (!code) return sendHtml(res, 400, authErrorPage('Missing code parameter'));
    if (!consumeOAuthState(url.searchParams.get('state'))) {
      return sendHtml(res, 400, authErrorPage('Invalid or expired login state', 'Start again from the dashboard.'));
    }
    const client = getOAuthClient();
    if (!client) return sendHtml(res, 500, authErrorPage('Google OAuth is not configured'));

    try {
      await exchangeCodeForTokens(code, getOAuthRedirectUri(req), client);
    } catch (err) {
      return sendHtml(res, 500, authErrorPage('Authentication Error', errorMessage(err)));
    }
    console.log('[AUTH] Gmail connected via web login. Run `npm run print-token` to export the refresh token.');
    syncPipeline().catch((err) => console.error('[AUTH] Post-login sync error:', errorMessage(err)));
    res.writeHead(302, { Location: '/?connected=1' });
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

export function createServer(): http.Server {
  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return res.end();
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      console.error('[HTTP] Unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });
}

// ---------------------------------------------------------------------------
// Standalone daemon (npm start)
// ---------------------------------------------------------------------------

const isDirectExecution = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]);
if (isDirectExecution) {
  initDb();

  // Empty database on cold start (e.g. Render free tier): rebuild packages from the 17TRACK account
  if (getAllPackages().length === 0) {
    rehydrateFrom17Track().catch((err) => console.warn('[INIT] 17TRACK rehydration skipped:', errorMessage(err)));
  }

  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, '0.0.0.0', () => {
    console.log(`📦 Package Tracker running on http://localhost:${port} (sync every 30 minutes)`);
    if (!process.env.DASHBOARD_PASSWORD) {
      console.warn('[WARN] DASHBOARD_PASSWORD is not set: the dashboard and API are open to anyone who can reach this port.');
    }
    const runSync = (label: string) =>
      syncPipeline().catch((err) => console.error(`[${label}] Sync error:`, errorMessage(err)));
    runSync('INIT');
    setInterval(() => runSync('CRON'), SYNC_INTERVAL_MS);
  });
}
