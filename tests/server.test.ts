import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import { gmailSearchUrl, trackingUrl } from '../src/views.ts';
import { initDb, closeDb, reconcilePackage, recordPackageEmail, linkSameParcel } from '../src/db.ts';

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
  // Every cell carries its column header, which the phone layout shows as a label
  assert.ok(html.includes('<td data-label="Tracking / Reference">'));
  assert.ok(!html.includes('<td>'));
});

test('each package lists its emails with Gmail links, and offers a Gmail search', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-ship',
    receivedAtIso: '2026-11-02T12:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: '1Z9999999999999999', orderId: 'ORD-4242', merchant: 'Amazon', status: 'shipped' },
  });
  recordPackageEmail(pkg.id!, {
    gmailMessageId: 'msg-1',
    threadId: '18c0ffee',
    subject: 'Shipped <script>alert(1)</script>',
    sender: 'Amazon <ship@amazon.com>',
    receivedAtIso: '2026-11-02T12:00:00.000Z',
    cleanBody: '',
  });
  // A package without recorded emails still gets the search
  reconcilePackage({
    threadId: 'th-other',
    receivedAtIso: '2026-11-03T12:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: '1Z8888888888888888', merchant: 'Alza', status: 'shipped' },
  });

  const html = await (await fetch(`${baseUrl}/`)).text();

  assert.ok(html.includes('<summary>✉ 1 email</summary>'));
  assert.ok(html.includes('href="https://mail.google.com/mail/u/0/#all/18c0ffee"'));
  assert.ok(html.includes('Shipped &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(html.includes(`href="${gmailSearchUrl(['1Z9999999999999999', 'ORD-4242'])}"`));
  assert.ok(html.includes(`<div class="emails">✉ <a href="${gmailSearchUrl(['1Z8888888888888888'])}"`));
});

test('the Gmail search looks for every code and the order, quoted', () => {
  assert.strictEqual(
    gmailSearchUrl(['AB123', null, 'AB123', 'ORD "7"']),
    'https://mail.google.com/mail/u/0/#search/' + encodeURIComponent('"AB123" OR "ORD 7"')
  );
  assert.strictEqual(gmailSearchUrl([null, '']), null);
});

test('POST/DELETE /api/packages/:id/same-parcel link two rows and undo it', async () => {
  const ship = (threadId: string, trackingNumber: string, merchant: string) =>
    reconcilePackage({ threadId, receivedAtIso: '2026-11-02T12:00:00.000Z', shipment: { isShipping: true, trackingNumber, merchant, status: 'shipped' } }).id!;
  const order = ship('th-a', 'CNEU0012345678', 'Alza');
  const courier = ship('th-b', 'PPL1234567890', 'PPL');
  const post = (id: number, body: unknown) =>
    fetch(`${baseUrl}/api/packages/${id}/same-parcel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  assert.strictEqual((await post(order, {})).status, 400);
  assert.strictEqual((await post(order, { otherId: 999 })).status, 404);
  assert.strictEqual((await post(order, { otherId: courier, mainCode: 'NOPE12345' })).status, 400);

  const linked = await post(order, { otherId: courier, mainCode: 'PPL1234567890' });
  assert.strictEqual(linked.status, 200);
  assert.strictEqual((await linked.json()).package.id, courier);

  assert.strictEqual((await fetch(`${baseUrl}/api/packages/${order}/same-parcel`, { method: 'DELETE' })).status, 200);
  assert.strictEqual((await fetch(`${baseUrl}/api/packages/${order}/same-parcel`, { method: 'DELETE' })).status, 404);
});

test('a linked code is shown under its package: a sub-row on desktop, a line in the tracking cell on phones', async () => {
  const order = reconcilePackage({
    threadId: 'th-order',
    receivedAtIso: '2026-11-01T12:00:00.000Z',
    shipment: { isShipping: true, orderId: 'ALZ-555001', trackingNumber: 'CNEU0012345678', merchant: 'Alza', itemSummary: 'Headphones', status: 'shipped' },
  }).id!;
  const courier = reconcilePackage({
    threadId: 'th-courier',
    receivedAtIso: '2026-11-04T12:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'PPL1234567890', merchant: 'PPL', status: 'shipped' },
  }).id!;
  const email = { threadId: 'th', subject: '', sender: '', cleanBody: '' };
  recordPackageEmail(order, { ...email, gmailMessageId: 'm-order', subject: 'Order shipped', receivedAtIso: '2026-11-01T12:00:00.000Z' });
  recordPackageEmail(courier, { ...email, gmailMessageId: 'm-ppl', subject: 'PPL: on its way', receivedAtIso: '2026-11-04T12:00:00.000Z' });
  linkSameParcel(order, courier, 'PPL1234567890');

  const html = await (await fetch(`${baseUrl}/`)).text();

  assert.ok(html.includes('Tracking <strong>1</strong> packages'), 'a linked code is not a package of its own');
  assert.strictEqual(html.match(/<tr class="sub-row">/g)?.length, 1);
  assert.ok(html.includes('<div class="linked-leg narrow-only">↳ <a href="https://t.17track.net/en#nums=CNEU0012345678"'));
  assert.ok(html.includes(`data-id="${order}"`) && html.includes('onclick="unlinkParcel(this)"'));
  // Both emails, newest first, in the package's list; the search covers both codes and the order
  assert.ok(/✉ 2 emails<\/summary><ul><li>.*PPL: on its way.*<\/li><li>.*Order shipped/.test(html));
  assert.ok(html.includes(gmailSearchUrl(['PPL1234567890', 'CNEU0012345678', 'ALZ-555001'])!));
});

test('the dashboard loads its script from /app.js, which is valid JavaScript', async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(html.includes('<script src="/app.js" defer></script>'));
  // Inline scripts would need escaping inside the TS template string; keep them out of the page
  assert.ok(!/<script>/.test(html));

  const res = await fetch(`${baseUrl}/app.js`);
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/);
  const js = await res.text();
  assert.doesNotThrow(() => new vm.Script(js));
  const handlers = ['triggerSync', 'trigger17TrackSync', 'markDelivered', 'revertStatus', 'promptAddTracking', 'promptSetOrder'];
  handlers.push('moveToManual', 'moveToActive', 'hideRow', 'unhideRow', 'deleteOrder', 'sameParcel', 'unlinkParcel');
  for (const handler of handlers) {
    assert.ok(js.includes(`function ${handler}(`), handler);
  }

  const etag = res.headers.get('etag') ?? '';
  assert.ok(etag);
  assert.strictEqual((await fetch(`${baseUrl}/app.js`, { headers: { 'If-None-Match': etag } })).status, 304);
});

test('GET /api/packages returns JSON array', async () => {
  reconcilePackage({
    threadId: 'th-2',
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

async function signIn(password: string): Promise<Response> {
  return fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }).toString(),
    redirect: 'manual',
  });
}

test('DASHBOARD_PASSWORD gates every route except /api/health and /login', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    const page = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    assert.strictEqual(page.status, 302);
    assert.strictEqual(page.headers.get('location'), '/login');

    const api = await fetch(`${baseUrl}/api/packages`);
    assert.strictEqual(api.status, 401);
    assert.deepStrictEqual(await api.json(), { error: 'Authentication required' });

    assert.strictEqual((await fetch(`${baseUrl}/auth/google`, { redirect: 'manual' })).headers.get('location'), '/login');
    assert.strictEqual((await fetch(`${baseUrl}/api/sync`, { method: 'POST' })).status, 401);
    assert.strictEqual((await fetch(`${baseUrl}/api/health`)).status, 200);

    const login = await fetch(`${baseUrl}/login`);
    assert.strictEqual(login.status, 200);
    assert.ok((await login.text()).includes('name="password"'));
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('signing in sets a session cookie that opens the dashboard', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    const wrong = await signIn('nope');
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual(wrong.headers.get('set-cookie'), null);
    assert.ok((await wrong.text()).includes('Wrong password'));

    const right = await signIn('hunter2');
    assert.strictEqual(right.status, 303);
    assert.strictEqual(right.headers.get('location'), '/');
    const setCookie = right.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^st_session=\d+\.[\w-]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
    const cookie = setCookie.split(';')[0];

    const page = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie } });
    assert.strictEqual(page.status, 200);
    assert.ok((await page.text()).includes('action="/logout"'));
    assert.strictEqual((await fetch(`${baseUrl}/api/packages`, { headers: { Cookie: cookie } })).status, 200);

    // A fresh session is not re-issued on every request
    assert.strictEqual(page.headers.get('set-cookie'), null);

    const tampered = cookie.replace(/\.(.)/, (_, c) => '.' + (c === 'A' ? 'B' : 'A'));
    assert.strictEqual((await fetch(`${baseUrl}/api/packages`, { headers: { Cookie: tampered } })).status, 401);

    const logout = await fetch(`${baseUrl}/logout`, { method: 'POST', headers: { Cookie: cookie }, redirect: 'manual' });
    assert.strictEqual(logout.status, 303);
    assert.match(logout.headers.get('set-cookie') ?? '', /^st_session=; Path=\/; Max-Age=0/);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('a session cookie is marked Secure behind an HTTPS proxy', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    const res = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-Proto': 'https' },
      body: 'password=hunter2',
      redirect: 'manual',
    });
    assert.match(res.headers.get('set-cookie') ?? '', /; Secure$/);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('a Basic auth header is still accepted for scripts', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    const wrong = 'Basic ' + Buffer.from('me:nope').toString('base64');
    assert.strictEqual((await fetch(`${baseUrl}/api/packages`, { headers: { Authorization: wrong } })).status, 401);
    const right = 'Basic ' + Buffer.from('me:hunter2').toString('base64');
    assert.strictEqual((await fetch(`${baseUrl}/api/packages`, { headers: { Authorization: right } })).status, 200);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('state-changing requests from another origin are rejected', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-csrf',
    receivedAtIso: '2026-11-02T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'TEST777777', carrier: 'Carrier', status: 'shipped' },
  });
  const res = await fetch(`${baseUrl}/api/packages/${pkg.id}`, {
    method: 'DELETE',
    headers: { Origin: 'https://evil.example' },
  });
  assert.strictEqual(res.status, 403);

  const sameOrigin = await fetch(`${baseUrl}/api/packages/${pkg.id}/hidden`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hidden: true }),
  });
  assert.strictEqual(sameOrigin.status, 200);
});

test('POST /api/packages/:id/status rejects unknown statuses', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-bad-status',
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

test('the manifest, service worker and icons are served without signing in', async () => {
  process.env.DASHBOARD_PASSWORD = 'hunter2';
  try {
    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.strictEqual(manifestRes.status, 200);
    assert.strictEqual(manifestRes.headers.get('content-type'), 'application/manifest+json');
    const manifest = await manifestRes.json();
    assert.strictEqual(manifest.display, 'standalone');
    assert.strictEqual(manifest.start_url, '/');
    // Chrome needs a 192 and a 512 icon to offer installation
    const sizes = manifest.icons.map((i: { sizes: string }) => i.sizes);
    assert.ok(sizes.includes('192x192') && sizes.includes('512x512'));
    for (const icon of manifest.icons as Array<{ src: string; type: string }>) {
      const res = await fetch(`${baseUrl}${icon.src}`);
      assert.strictEqual(res.status, 200, icon.src);
      assert.strictEqual(res.headers.get('content-type'), icon.type, icon.src);
    }

    const css = await fetch(`${baseUrl}/style.css`);
    assert.strictEqual(css.status, 200, 'the sign-in page needs its stylesheet');
    assert.match(css.headers.get('content-type') ?? '', /^text\/css/);

    const sw = await fetch(`${baseUrl}/sw.js`);
    assert.strictEqual(sw.status, 200);
    assert.strictEqual(sw.headers.get('cache-control'), 'no-cache');
    const swText = await sw.text();
    assert.doesNotThrow(() => new vm.Script(swText));

    // The dashboard script stays behind the login
    assert.strictEqual((await fetch(`${baseUrl}/app.js`, { redirect: 'manual' })).status, 302);
    // Only listed files are served; anything else under /icons is an ordinary (gated) route
    assert.strictEqual((await fetch(`${baseUrl}/icons/%2e%2e/src/server.ts`, { redirect: 'manual' })).status, 302);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test('the dashboard links the manifest and stamps when it was rendered', async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'));
  const stamp = html.match(/data-rendered-at="([^"]+)"/)?.[1] ?? '';
  assert.ok(Math.abs(Date.parse(stamp) - Date.now()) < 60_000, stamp);
  assert.ok(html.includes('id="stale-banner"'));
});
