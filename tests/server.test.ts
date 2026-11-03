import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import { trackingUrl } from '../src/views.ts';
import { initDb, closeDb, reconcilePackage } from '../src/db.ts';

// Background work started by requests (e.g. the post-login sync) must never reach real services.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
  if (url.includes('gmail.googleapis.com')) return Response.json({ messages: [] });
  throw new Error(`Unexpected network call in tests: ${url}`);
};

let server: ReturnType<typeof createServer>;
let baseUrl = '';

beforeEach(async () => {
  initDb(':memory:');
  server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    })
  );
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

test('trackingUrl links any code to its 17TRACK page', () => {
  assert.strictEqual(
    trackingUrl('1Z9999999999999999'),
    'https://t.17track.net/en#nums=1Z9999999999999999'
  );
  assert.strictEqual(
    trackingUrl('9400111899562549887712'),
    'https://t.17track.net/en#nums=9400111899562549887712'
  );
  assert.strictEqual(
    trackingUrl('123456789012'),
    'https://t.17track.net/en#nums=123456789012'
  );
  assert.strictEqual(
    trackingUrl('1234567890'),
    'https://t.17track.net/en#nums=1234567890'
  );
  assert.strictEqual(trackingUrl(''), null);
});

test('GET / renders dashboard with packages', async () => {
  reconcilePackage({
    threadId: 'th-1',
    messageId: 'msg-1',
    receivedAtIso: '2026-11-02T12:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z9999999999999999',
      carrier: 'UPS',
      merchant: 'Amazon',
      itemSummary: 'Mechanical Keyboard',
      status: 'shipped',
    },
  });

  const res = await fetch(`${baseUrl}/`);
  assert.strictEqual(res.status, 200);
  const html = await res.text();

  assert.ok(html.includes('Package Tracker'));
  assert.ok(html.includes('Mechanical Keyboard'));
  assert.ok(html.includes('1Z9999999999999999'));
  assert.ok(html.includes('Amazon'));
  assert.ok(html.includes('UPS'));
});

test('GET / renders syntactically valid client-side scripts', async () => {
  const res = await fetch(`${baseUrl}/`);
  assert.strictEqual(res.status, 200);
  const html = await res.text();

  const scriptMatches = [...html.matchAll(/<script[\s\S]*?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0, 'Expected at least one <script> tag in dashboard');

  for (const [fullTag, scriptContent] of scriptMatches) {
    assert.doesNotThrow(() => {
      new vm.Script(scriptContent);
    }, `Script syntax error in: ${fullTag.slice(0, 100)}...`);
  }
});

test('GET /api/packages returns JSON array', async () => {
  reconcilePackage({
    threadId: 'th-2',
    messageId: 'msg-2',
    receivedAtIso: '2026-11-02T14:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400123456789012345678',
      carrier: 'USPS',
      merchant: 'Target',
      itemSummary: 'Coffee Beans',
      status: 'shipped',
    },
  });

  const res = await fetch(`${baseUrl}/api/packages`);
  assert.strictEqual(res.status, 200);
  const json = (await res.json()) as Array<{ trackingNumber: string; status: string }>;

  assert.strictEqual(json.length, 1);
  assert.strictEqual(json[0].trackingNumber, '9400123456789012345678');
  assert.strictEqual(json[0].status, 'shipped');
});

test('POST /api/packages/:id/status manually updates package status', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-manual-1',
    messageId: 'msg-manual-1',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'TEST123456',
      carrier: 'Carrier',
      status: 'shipped',
    },
  });

  const res = await fetch(`${baseUrl}/api/packages/${pkg.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'delivered' }),
  });

  assert.strictEqual(res.status, 200);
  const json = (await res.json()) as { success: boolean; status: string };
  assert.strictEqual(json.success, true);
  assert.strictEqual(json.status, 'delivered');

  const getRes = await fetch(`${baseUrl}/api/packages`);
  const list = (await getRes.json()) as Array<{ id: number; status: string }>;
  const updated = list.find((p) => p.id === pkg.id);
  assert.strictEqual(updated?.status, 'delivered');

  // Verify dashboard renders Revert button for delivered package
  const dashRes = await fetch(`${baseUrl}/`);
  const html = await dashRes.text();
  assert.ok(html.includes('btn-revert'));
  assert.ok(html.includes('revertStatus(this)'));

  // Revert back to shipped
  const revertRes = await fetch(`${baseUrl}/api/packages/${pkg.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'shipped' }),
  });
  assert.strictEqual(revertRes.status, 200);
  const revertJson = (await revertRes.json()) as { success: boolean; status: string };
  assert.strictEqual(revertJson.status, 'shipped');

  const checkRes = await fetch(`${baseUrl}/api/packages`);
  const checkList = (await checkRes.json()) as Array<{ id: number; status: string }>;
  const reverted = checkList.find((p) => p.id === pkg.id);
  assert.strictEqual(reverted?.status, 'shipped');
});

test('GET /api/health returns system status and package count', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.strictEqual(res.status, 200);
  const data = (await res.json()) as { status: string; packagesCount: number; uptimeSeconds: number };
  assert.strictEqual(data.status, 'ok');
  assert.strictEqual(typeof data.packagesCount, 'number');
  assert.strictEqual(typeof data.uptimeSeconds, 'number');
});

test('GET /auth/google redirects to Google OAuth endpoint', async () => {
  const originalId = process.env.GOOGLE_CLIENT_ID;
  const originalSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

  try {
    const res = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    const location = res.headers.get('location');
    assert.ok(location);
    assert.ok(location.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
    assert.ok(location.includes('client_id=test-client-id.apps.googleusercontent.com'));
    assert.ok(location.includes('redirect_uri='));
    assert.ok(location.includes('oauth2callback'));
  } finally {
    process.env.GOOGLE_CLIENT_ID = originalId;
    if (originalSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = originalSecret;
  }
});

test('GET /oauth2callback exchanges authorization code for tokens and redirects', async () => {
  const originalId = process.env.GOOGLE_CLIENT_ID;
  const originalSec = process.env.GOOGLE_CLIENT_SECRET;
  const originalFetch = globalThis.fetch;

  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-sec';

  // Mock Google token exchange
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'web-access-token-123',
          refresh_token: 'web-refresh-token-456',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input, init);
  };

  try {
    // A callback without a state issued by /auth/google is rejected
    const forged = await fetch(`${baseUrl}/oauth2callback?code=mock-auth-code&state=forged`, { redirect: 'manual' });
    assert.strictEqual(forged.status, 400);

    const start = await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    assert.ok(state);

    const res = await fetch(`${baseUrl}/oauth2callback?code=mock-auth-code&state=${state}`, { redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), '/?connected=1');

    // State is single-use
    const replay = await fetch(`${baseUrl}/oauth2callback?code=mock-auth-code&state=${state}`, { redirect: 'manual' });
    assert.strictEqual(replay.status, 400);
  } finally {
    process.env.GOOGLE_CLIENT_ID = originalId;
    process.env.GOOGLE_CLIENT_SECRET = originalSec;
    globalThis.fetch = originalFetch;
  }
});

test('DASHBOARD_PASSWORD enables Basic auth on every route except /api/health', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    assert.strictEqual((await fetch(`${baseUrl}/`)).status, 401);
    assert.strictEqual((await fetch(`${baseUrl}/api/packages`)).status, 401);
    assert.strictEqual((await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' })).status, 401);

    const wrong = 'Basic ' + Buffer.from('me:nope').toString('base64');
    assert.strictEqual((await fetch(`${baseUrl}/`, { headers: { Authorization: wrong } })).status, 401);

    const right = 'Basic ' + Buffer.from('me:hunter2').toString('base64');
    assert.strictEqual((await fetch(`${baseUrl}/`, { headers: { Authorization: right } })).status, 200);

    assert.strictEqual((await fetch(`${baseUrl}/api/health`)).status, 200);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('POST /api/packages/:id/status rejects unknown statuses', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-bad-status',
    messageId: 'msg-bad-status',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'TEST654321', carrier: 'Carrier', status: 'shipped' },
  });
  const res = await fetch(`${baseUrl}/api/packages/${pkg.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'teleported' }),
  });
  assert.strictEqual(res.status, 400);
});

test('GET /api/sync is not a sync trigger', async () => {
  const res = await fetch(`${baseUrl}/api/sync`);
  assert.strictEqual(res.status, 404);
});
