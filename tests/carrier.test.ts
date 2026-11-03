import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, reconcilePackage, getAllPackages, getDb } from '../src/db.ts';
import {
  rsaEncryptPassword,
  login17TrackBuyer,
  sync17TrackBuyer,
  syncCarrierStatuses,
  reset17TrackBuyerSession,
  importDbPackagesTo17Track,
  rehydrateFrom17Track,
  format17TrackRemark,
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
            FTrackInfoId: 'id-yt263',
            FTrackNo: 'YT2630200704530542',
            FPackageState: 10,
            FFirstCarrier: 190008,
            FTrackStateType: 2,
            FLastEvent: JSON.stringify({
              z: 'Departed from facility',
              a: '2026-10-30T10:00:00Z',
              c: 'Shenzhen',
              d: 'China',
            }),
          },
          {
            FTrackInfoId: 'id-dr463',
            FTrackNo: 'DR4631417236E',
            FPackageState: 40,
            FFirstCarrier: 3221,
            FTrackStateType: 2,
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

  // Assert NEW123456 was registered with TrackNos array
  const addCall = apiCalls.find((c) => c.method === 'AddTrackNo');
  assert.ok(addCall);
  assert.deepStrictEqual(addCall.param.TrackNos, ['NEW123456']);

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
  assert.strictEqual(drUpdate.carrier, 'Czech Post');
  assert.strictEqual(drUpdate.status, 'delivered');

  // Assert delivered package was archived with TrackInfoIds array
  const archiveCall = apiCalls.find((c) => c.method === 'SetTrackArchived');
  assert.ok(archiveCall);
  assert.deepStrictEqual(archiveCall.param.TrackInfoIds, ['id-dr463']);
});

test('sync17TrackBuyer moves invalid numbers to Misc and skips items 17TRACK is still searching', async () => {
  const track = (trackingNumber: string, threadId: string) =>
    reconcilePackage({
      threadId,
      messageId: `msg-${threadId}`,
      receivedAtIso: '2026-11-01T10:00:00Z',
      shipment: { isShipping: true, trackingNumber, merchant: 'Alza.cz', status: 'shipped' },
    });
  track('4037624946', 'th-invalid');
  track('LR296447985NL', 'th-searching');
  // An old handover code that went invalid must not move its package (primary is DR463...)
  track('DR4631417236E', 'th-primary');

  const apiCalls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    apiCalls.push(body.method);
    if (body.method === 'GetTrackInfoList') {
      const items = [
        // Real shape of an invalid entry: carrier not detected, candidates listed, no state
        { FTrackInfoId: 'id-inv', FTrackNo: '4037624946', FTrackStateType: 0, FFirstCarrier: 0, FFirstCarrierOptions: '[100001, 100002]', FLastEvent: '' },
        { FTrackInfoId: 'id-old', FTrackNo: 'AP00100104770983', FTrackStateType: 0, FLastEvent: '' },
        { FTrackInfoId: 'id-srch', FTrackNo: 'LR296447985NL', FTrackStateType: 2, FFirstCarrier: 14044, FLastEvent: '' },
        { FTrackInfoId: 'id-dr', FTrackNo: 'DR4631417236E', FTrackStateType: 2, FPackageState: 10, FFirstCarrier: 190625, FSecondCarrier: 3221, FLastEvent: '' },
      ];
      return new Response(JSON.stringify({ Code: 0, Json: items }), { status: 200 });
    }
    return new Response(JSON.stringify({ Code: 0 }), { status: 200 });
  };

  const updates = await sync17TrackBuyer(['4037624946', 'LR296447985NL', 'DR4631417236E'], 'user@test.com', 'secret');

  assert.deepStrictEqual(updates.map((u) => u.trackingNumber), ['DR4631417236E']);
  assert.strictEqual(updates[0].carrier, 'AliExpress → Czech Post');
  assert.ok(!apiCalls.includes('AddTrackNo'));
  assert.ok(!apiCalls.includes('SetTrackArchived'));

  const byTracking = new Map(getAllPackages().map((p) => [p.trackingNumber, p]));
  assert.strictEqual(byTracking.get('4037624946')?.isMisc, true);
  assert.strictEqual(byTracking.get('LR296447985NL')?.isMisc, false);
  assert.strictEqual(byTracking.get('DR4631417236E')?.isMisc, false);
});

test('format17TrackRemark formats clean labels and enforces 200 character limit', () => {
  // With merchant and item summary
  const r1 = format17TrackRemark({
    merchant: 'AliExpress',
    itemSummary: 'Baseus 100W Mini Fast Charger',
  });
  assert.strictEqual(r1, '[AliExpress] Baseus 100W Mini Fast Charger');

  // With merchant and order ID (no item summary)
  const r2 = format17TrackRemark({
    merchant: 'MCHOSE',
    orderId: '102456',
  });
  assert.strictEqual(r2, '[MCHOSE] Order #102456');

  // Long text truncated to 200 chars
  const longText = 'A'.repeat(300);
  const r3 = format17TrackRemark({
    merchant: 'Store',
    itemSummary: longText,
  });
  assert.ok(r3.length <= 200);
  assert.ok(r3.endsWith('...'));

  // Strips newlines
  const r4 = format17TrackRemark({
    merchant: 'Store\nName',
    itemSummary: 'Line1\nLine2\r\nLine3',
  });
  assert.strictEqual(r4, '[Store Name] Line1 Line2 Line3');
});

test('importDbPackagesTo17Track registers, tags remarks, archives delivered, and marks registered in SQLite', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';

  // Seed two packages: one active (shipped), one delivered
  reconcilePackage({
    threadId: 'th-import-1',
    messageId: 'msg-import-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'TRACK_ACTIVE_1',
      merchant: 'AliExpress',
      itemSummary: 'Fast Charger',
      status: 'shipped',
    },
  });

  const pkg2 = reconcilePackage({
    threadId: 'th-import-2',
    messageId: 'msg-import-2',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'TRACK_DELIVERED_2',
      merchant: 'Uniqlo',
      itemSummary: 'Socks & Chinos',
      status: 'shipped',
    },
  });
  getDb().prepare("UPDATE packages SET status = 'delivered' WHERE id = ?").run(pkg2.id!);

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
        // Return empty initially for active list
        return new Response(JSON.stringify({ Code: 0, Json: [] }), { status: 200 });
      }

      if (body.method === 'AddTrackNo') {
        const num = body.param?.TrackNos?.[0];
        const fakeId = 'id-' + num;
        return new Response(
          JSON.stringify({
            Code: 0,
            Json: {
              Items: [{ FTrackInfoId: fakeId, FTrackNo: num }],
            },
          }),
          { status: 200 }
        );
      }

      if (body.method === 'SetTrackRemark') {
        return new Response(JSON.stringify({ Code: 0, Json: {} }), { status: 200 });
      }

      if (body.method === 'SetTrackArchived') {
        return new Response(JSON.stringify({ Code: 0, Json: {} }), { status: 200 });
      }
    }

    return new Response('{}', { status: 200 });
  };

  const importResult = await importDbPackagesTo17Track({ includeDelivered: true });

  assert.strictEqual(importResult.total, 2);
  assert.strictEqual(importResult.registered, 2);
  assert.strictEqual(importResult.remarksUpdated, 2);
  assert.strictEqual(importResult.archived, 1);
  assert.strictEqual(importResult.errors.length, 0);

  // Verify remarks were formatted properly
  const remarkCalls = apiCalls.filter((c) => c.method === 'SetTrackRemark');
  assert.strictEqual(remarkCalls.length, 2);
  assert.ok(remarkCalls.some((c) => c.param.Remark === '[AliExpress] Fast Charger'));
  assert.ok(remarkCalls.some((c) => c.param.Remark === '[Uniqlo] Socks & Chinos'));

  // Verify delivered package was archived
  const archiveCalls = apiCalls.filter((c) => c.method === 'SetTrackArchived');
  assert.strictEqual(archiveCalls.length, 1);
  assert.deepStrictEqual(archiveCalls[0].param.TrackInfoIds, ['id-TRACK_DELIVERED_2']);

  // Verify trackerRegistered is 1 in SQLite
  const allPkgs = getAllPackages();
  assert.strictEqual(allPkgs.length, 2);
  assert.strictEqual(allPkgs[0].trackerRegistered, true);
  assert.strictEqual(allPkgs[1].trackerRegistered, true);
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
          FFirstCarrier: 190008,
            FTrackStateType: 2,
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

test('rehydrateFrom17Track restores packages and remarks into empty database on cold start', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }

    if (url.includes('orderapi/call')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'GetTrackInfoList' && body.param?.IsArchived === false) {
        return new Response(
          JSON.stringify({
            Code: 0,
            Json: [
              {
                FTrackNo: 'ACTIVE_123',
                FRemark: '[MCHOSE] L7 Wireless Mouse',
                FFirstCarrier: 190008,
            FTrackStateType: 2,
                FPackageState: 10,
                FLastEvent: JSON.stringify({
                  z: 'In transit',
                  a: '2026-11-01T12:00:00Z',
                  c: 'Shenzhen',
                }),
              },
              { FTrackNo: 'INVALID_789', FRemark: '[Alza.cz] Kabel', FTrackStateType: 0, FLastEvent: '' },
            ],
          }),
          { status: 200 }
        );
      }
      if (body.method === 'GetTrackInfoList' && body.param?.IsArchived === true) {
        return new Response(
          JSON.stringify({
            Code: 0,
            Json: [
              {
                FTrackNo: 'ARCHIVED_456',
                FRemark: '[Uniqlo] Socks & Pants',
                FFirstCarrier: 7041,
                FTrackStateType: 2,
                FPackageState: 40,
              },
              // Archived by an import because SQLite had it delivered; 17TRACK never tracked it
              { FTrackNo: 'ARCHIVED_UNTRACKED', FRemark: '[GTS Alive s.r.o.] balík', FTrackStateType: 0, FPackageState: 0 },
            ],
          }),
          { status: 200 }
        );
      }
    }

    return new Response('{}', { status: 200 });
  };

  const res = await rehydrateFrom17Track();
  assert.strictEqual(res.rehydrated, 4);

  const pkgs = getAllPackages();
  assert.strictEqual(pkgs.length, 4);

  const activePkg = pkgs.find((p) => p.trackingNumber === 'ACTIVE_123');
  assert.ok(activePkg);
  assert.strictEqual(activePkg.merchant, 'MCHOSE');
  assert.strictEqual(activePkg.itemSummary, 'L7 Wireless Mouse');
  assert.strictEqual(activePkg.carrier, 'YunExpress');
  assert.strictEqual(activePkg.status, 'shipped');
  assert.strictEqual(activePkg.lastEventText, 'In transit');

  const archivedPkg = pkgs.find((p) => p.trackingNumber === 'ARCHIVED_456');
  assert.ok(archivedPkg);
  assert.strictEqual(archivedPkg.merchant, 'Uniqlo');
  assert.strictEqual(archivedPkg.itemSummary, 'Socks & Pants');
  assert.strictEqual(archivedPkg.status, 'delivered');
  assert.strictEqual(archivedPkg.carrier, 'DHL Paket');

  // Archived means "this app considered it delivered", even without a 17TRACK result
  assert.strictEqual(pkgs.find((p) => p.trackingNumber === 'ARCHIVED_UNTRACKED')?.status, 'delivered');

  // An active number 17TRACK can't track comes back as a Misc order
  const invalidPkg = pkgs.find((p) => p.trackingNumber === 'INVALID_789');
  assert.strictEqual(invalidPkg?.isMisc, true);
  assert.strictEqual(invalidPkg?.merchant, 'Alza.cz');
});
