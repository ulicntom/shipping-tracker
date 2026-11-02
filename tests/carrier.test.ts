import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, reconcilePackage, getAllPackages } from '../src/db.ts';
import {
  rsaEncryptPassword,
  login17TrackBuyer,
  sync17TrackBuyer,
  syncCarrierStatuses,
  reset17TrackBuyerSession,
} from '../src/carrier.ts';

const originalFetch = globalThis.fetch;
const originalEmail = process.env.SEVENTEENTRACK_EMAIL;
const originalPass = process.env.SEVENTEENTRACK_PASSWORD;

beforeEach(() => {
  initDb(':memory:');
  reset17TrackBuyerSession();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.SEVENTEENTRACK_EMAIL = originalEmail;
  process.env.SEVENTEENTRACK_PASSWORD = originalPass;
  reset17TrackBuyerSession();
  closeDb();
});

test('rsaEncryptPassword produces valid 344-character base64 block', () => {
  const enc = rsaEncryptPassword('test_password_123');
  assert.strictEqual(typeof enc, 'string');
  assert.strictEqual(enc.length, 344);
  assert.ok(/^[A-Za-z0-9+/=]+$/.test(enc));
});

test('login17TrackBuyer returns session cookies on successful sign-in', async () => {
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'vusr_token=token123; Path=/; Domain=.17track.net; HttpOnly');
      headers.append('set-cookie', 'vusr_guid=guid456; Path=/; Domain=.17track.net');
      return new Response(JSON.stringify({ code: 0 }), {
        status: 200,
        headers,
      });
    }
    return new Response(JSON.stringify({ Code: -6 }), { status: 400 });
  };

  const cookies = await login17TrackBuyer('test@example.com', 'password');
  assert.ok(cookies.length >= 1);
  assert.ok(cookies.some((c) => c.includes('vusr_token')));
});

test('login17TrackBuyer throws on invalid credentials', async () => {
  globalThis.fetch = async () => {
    return new Response(JSON.stringify({ code: -10010401, hint: 'account or password error' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await assert.rejects(
    async () => {
      await login17TrackBuyer('bad@example.com', 'wrong');
    },
    /17TRACK sign-in failed/
  );
});

test('sync17TrackBuyer registers untracked packages, parses updates, and archives delivered', async () => {
  const apiCalls: Array<{ method: string; param: any }> = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }

    if (url.includes('orderapi/call')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      apiCalls.push({ method: body.method, param: body.param });

      if (body.method === 'GetTrackInfoList') {
        const mockPackages = [
          {
            FTrackNo: 'YT2630200704530542',
            FPackageState: 10,
            FFirstCarrierName: 'YunExpress',
            FLastEvent: JSON.stringify({
              z: 'Departed from facility',
              a: '2026-10-30T10:00:00Z',
              c: 'Shenzhen',
              d: 'China',
            }),
          },
          {
            FTrackNo: 'DR4631417236E',
            FPackageState: 40,
            FFirstCarrierName: 'Česká pošta',
            FLastEvent: JSON.stringify({
              z: 'Delivered to address',
              a: '2026-10-31T14:30:00Z',
              c: 'Prague',
              d: 'Czechia',
            }),
          },
        ];
        return new Response(JSON.stringify({ Code: 0, Json: JSON.stringify(mockPackages) }), { status: 200 });
      }

      if (body.method === 'AddTrackNo') {
        return new Response(JSON.stringify({ Code: 0, Message: 'success' }), { status: 200 });
      }

      if (body.method === 'SetTrackArchived') {
        return new Response(JSON.stringify({ Code: 0, Message: 'success' }), { status: 200 });
      }
    }

    return new Response('{}', { status: 200 });
  };

  // Sync with a new untracked package 'NEW123456' plus existing ones
  const updates = await sync17TrackBuyer(
    ['YT2630200704530542', 'DR4631417236E', 'NEW123456'],
    'user@test.com',
    'secret'
  );

  // Assert NEW123456 was registered
  const addCall = apiCalls.find((c) => c.method === 'AddTrackNo');
  assert.ok(addCall);
  assert.strictEqual(addCall.param.TrackNo, 'NEW123456');

  // Assert updates were parsed
  assert.strictEqual(updates.length, 2);

  const ytUpdate = updates.find((u) => u.trackingNumber === 'YT2630200704530542');
  assert.ok(ytUpdate);
  assert.strictEqual(ytUpdate.carrier, 'YunExpress');
  assert.strictEqual(ytUpdate.status, 'shipped');
  assert.strictEqual(ytUpdate.lastEventText, 'Departed from facility');
  assert.strictEqual(ytUpdate.latestLocation, 'Shenzhen, China');
  assert.strictEqual(ytUpdate.lastEventTimeIso, '2026-10-30T10:00:00.000Z');

  const drUpdate = updates.find((u) => u.trackingNumber === 'DR4631417236E');
  assert.ok(drUpdate);
  assert.strictEqual(drUpdate.carrier, 'Česká pošta');
  assert.strictEqual(drUpdate.status, 'delivered');

  // Assert delivered package was archived to keep under 40-quota
  const archiveCall = apiCalls.find((c) => c.method === 'SetTrackArchived');
  assert.ok(archiveCall);
  assert.strictEqual(archiveCall.param.TrackNo, 'DR4631417236E');
  assert.strictEqual(archiveCall.param.IsArchived, true);
});

test('syncCarrierStatuses updates active packages from 17TRACK consumer account', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'test@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';

  // Insert active package in SQLite
  reconcilePackage({
    threadId: 'pkg-th-1',
    messageId: 'pkg-msg-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'YT2630200704530542',
      merchant: 'MCHOSE',
      status: 'shipped',
    },
  });

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }

    if (url.includes('orderapi/call')) {
      const mockPackages = [
        {
          FTrackNo: 'YT2630200704530542',
          FPackageState: 30, // Out for delivery
          FFirstCarrierName: 'YunExpress',
          FLastEvent: JSON.stringify({
            z: 'Out for delivery with courier',
            a: '2026-10-25T08:00:00Z',
            c: 'Prague',
            d: 'Czech Republic',
          }),
        },
      ];
      return new Response(JSON.stringify({ Code: 0, Json: JSON.stringify(mockPackages) }), { status: 200 });
    }

    return new Response('{}', { status: 200 });
  };

  const syncRes = await syncCarrierStatuses();
  assert.strictEqual(syncRes.checked, 1);
  assert.strictEqual(syncRes.updated, 1);

  const pkgs = getAllPackages();
  assert.strictEqual(pkgs.length, 1);
  assert.strictEqual(pkgs[0].status, 'out_for_delivery');
  assert.strictEqual(pkgs[0].statusRank, 3);
  assert.strictEqual(pkgs[0].lastEventText, 'Out for delivery with courier');
  assert.strictEqual(pkgs[0].latestLocation, 'Prague, Czech Republic');
});
