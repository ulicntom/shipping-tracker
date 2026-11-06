import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getAllPackages,
  getDb,
  getPackageById,
  insertFromCarrier,
  setPackageMiscManual,
  markMiscByTracking,
  linkSameParcel,
  setPackageStatus,
} from '../src/db.ts';
import { createServer } from '../src/server.ts';
import type { AddressInfo } from 'node:net';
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
  // Assigning undefined would store the string "undefined"
  if (originalEmail === undefined) delete process.env.SEVENTEENTRACK_EMAIL;
  else process.env.SEVENTEENTRACK_EMAIL = originalEmail;
  if (originalPass === undefined) delete process.env.SEVENTEENTRACK_PASSWORD;
  else process.env.SEVENTEENTRACK_PASSWORD = originalPass;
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
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'secret';
  const updates = await sync17TrackBuyer(['YT2630200704530542', 'DR4631417236E', 'NEW123456']);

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

  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'secret';
  const updates = await sync17TrackBuyer(['4037624946', 'LR296447985NL', 'DR4631417236E']);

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
  assert.strictEqual(r2, '[MCHOSE] {102456}');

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

test('importDbPackagesTo17Track registers, tags remarks, and archives delivered', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';

  // Seed two packages: one active (shipped), one delivered
  reconcilePackage({
    threadId: 'th-import-1',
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

  assert.strictEqual(getAllPackages().length, 2);
});

test('syncCarrierStatuses updates active packages from 17TRACK consumer account', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'test@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';

  // Insert active package in SQLite
  reconcilePackage({
    threadId: 'pkg-th-1',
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

test('sync labels and archives an earlier handover code instead of applying its status', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  for (const [msg, trackingNumber] of [['m1', 'AP00100104770983'], ['m2', 'DR4631417236E']]) {
    reconcilePackage({
      threadId: 'th-ali',
      receivedAtIso: msg === 'm1' ? '2026-10-28T10:00:00Z' : '2026-10-30T10:00:00Z',
      shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber, merchant: 'AliExpress', itemSummary: 'DualShock board', status: 'shipped' },
    });
  }

  const calls: Array<{ method: string; param: any }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method: body.method, param: body.param });
    if (body.method === 'GetTrackInfoList') {
      return Response.json({
        Code: 0,
        Json: [
          { FTrackInfoId: 'id-ap', FTrackNo: 'AP00100104770983', FTrackStateType: 2, FPackageState: 40 },
          { FTrackInfoId: 'id-dr', FTrackNo: 'DR4631417236E', FTrackStateType: 2, FPackageState: 10 },
        ],
      });
    }
    return Response.json({ Code: 0, Json: {} });
  };

  await syncCarrierStatuses();

  const [pkg] = getAllPackages();
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E');
  assert.strictEqual(pkg.status, 'shipped', 'the old code reporting "delivered" must not move the package');
  const remark = calls.find((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === 'id-ap');
  assert.strictEqual(remark?.param.Remark, '[AliExpress] DualShock board {3077428918307671} [moved to DR4631417236E]');
  assert.ok(calls.some((c) => c.method === 'SetTrackArchived' && c.param.TrackInfoIds[0] === 'id-ap'));
  assert.ok(!calls.some((c) => c.method === 'SetTrackArchived' && c.param.TrackInfoIds[0] === 'id-dr'));
});

test('rehydrate re-links an archived "[moved to X]" code as an alternate instead of a new package', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.method === 'GetTrackInfoList' && body.param.IsArchived === false) {
      return Response.json({ Code: 0, Json: [{ FTrackNo: 'DR4631417236E', FRemark: '[AliExpress] DualShock board', FTrackStateType: 2, FPackageState: 10 }] });
    }
    if (body.method === 'GetTrackInfoList') {
      return Response.json({ Code: 0, Json: [{ FTrackNo: 'AP00100104770983', FRemark: '[AliExpress] DualShock board [moved to DR4631417236E]', FPackageState: 40 }] });
    }
    return Response.json({ Code: 0, Json: {} });
  };

  const res = await rehydrateFrom17Track();

  assert.strictEqual(res.rehydrated, 1);
  const [pkg, ...rest] = getAllPackages();
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E');
  assert.deepStrictEqual(pkg.altTrackingNumbers, ['AP00100104770983']);
  assert.strictEqual(pkg.merchant, 'AliExpress');
  assert.strictEqual(pkg.itemSummary, 'DualShock board');
  assert.strictEqual(pkg.status, 'shipped');
});

function mock17Track(lists: { active: any[]; archived: any[] }, addId?: string) {
  const calls: Array<{ method: string; param: any }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method: body.method, param: body.param });
    if (body.method === 'GetTrackInfoList') {
      return Response.json({ Code: 0, Json: body.param.IsArchived ? lists.archived : lists.active });
    }
    if (body.method === 'AddTrackNo' && addId) {
      return Response.json({ Code: 0, Json: { Items: [{ FTrackInfoId: addId, FTrackNo: body.param.TrackNos[0] }] } });
    }
    return Response.json({ Code: 0, Json: {} });
  };
  return calls;
}

test('regular sync sets the remark on a newly registered code and fixes an outdated one', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  reconcilePackage({
    threadId: 'th-new', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', itemSummary: 'L7 Wireless Mouse', status: 'shipped' },
  });
  reconcilePackage({
    threadId: 'th-old', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', itemSummary: 'Baseus 100W charger', status: 'shipped' },
  });

  const calls = mock17Track(
    {
      active: [
        { FTrackInfoId: 'id-lr', FTrackNo: 'LR296447985NL', FRemark: 'Online Order', FTrackStateType: 2, FPackageState: 10 },
      ],
      archived: [],
    },
    'id-yt'
  );

  await syncCarrierStatuses();

  const remarks = calls.filter((c) => c.method === 'SetTrackRemark').map((c) => [c.param.TrackInfoId, c.param.Remark]);
  assert.deepStrictEqual(remarks.sort(), [
    ['id-lr', '[AliExpress] Baseus 100W charger'],
    ['id-yt', '[MCHOSE] L7 Wireless Mouse'],
  ]);

  // Already correct remarks are left alone
  const again = mock17Track({
    active: [
      { FTrackInfoId: 'id-lr', FTrackNo: 'LR296447985NL', FRemark: '[AliExpress] Baseus 100W charger', FTrackStateType: 2, FPackageState: 10 },
      { FTrackInfoId: 'id-yt', FTrackNo: 'YT2630200704530542', FRemark: '[MCHOSE] L7 Wireless Mouse', FTrackStateType: 2, FPackageState: 10 },
    ],
    archived: [],
  });
  await syncCarrierStatuses();
  assert.ok(!again.some((c) => c.method === 'SetTrackRemark'));
});

test('regular sync labels an already archived earlier code with "[moved to X]"', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  for (const [trackingNumber, at] of [['AP00100104267837', '2026-10-28T10:00:00Z'], ['DR4631417236E', '2026-10-30T10:00:00Z']]) {
    reconcilePackage({
      threadId: 'th-ali', receivedAtIso: at,
      shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber, merchant: 'AliExpress', itemSummary: 'DualShock board', status: 'shipped' },
    });
  }

  const calls = mock17Track({
    active: [{ FTrackInfoId: 'id-dr', FTrackNo: 'DR4631417236E', FRemark: '[AliExpress] DualShock board {3077428918307671}', FTrackStateType: 2, FPackageState: 10 }],
    archived: [{ FTrackInfoId: 'id-ap', FTrackNo: 'AP00100104267837', FRemark: '[AliExpress] DualShock board', FPackageState: 40 }],
  });

  await syncCarrierStatuses();

  const remark = calls.find((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === 'id-ap');
  assert.strictEqual(remark?.param.Remark, '[AliExpress] DualShock board {3077428918307671} [moved to DR4631417236E]');
  assert.ok(!calls.some((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === 'id-dr'), 'correct remark untouched');
  assert.strictEqual(getAllPackages()[0].status, 'shipped');
});

test('sync archives "Not found" codes of delivered packages and Misc orders, leaving unknown codes alone', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  const isic = reconcilePackage({
    threadId: 'th-isic', receivedAtIso: '2026-10-21T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: '5043324665', merchant: 'ISIC (GTS Alive)', itemSummary: 'ISIC card', status: 'shipped' },
  });
  getDb().prepare("UPDATE packages SET status = 'delivered' WHERE id = ?").run(isic.id!); // marked delivered by hand
  const alza = reconcilePackage({
    threadId: 'th-alza', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: '4037864535', merchant: 'Alza.cz', itemSummary: 'LED žárovka', status: 'shipped' },
  });
  getDb().prepare('UPDATE packages SET is_misc = 1 WHERE id = ?').run(alza.id!); // 17TRACK can't track it

  // Shapes observed on the real account: FTrackStateType 0, no FPackageState, no remark
  const notFound = (id: string, num: string) => ({ FTrackInfoId: id, FTrackNo: num, FTrackStateType: 0, FRemark: null });
  const calls = mock17Track({
    active: [notFound('id-isic', '5043324665'), notFound('id-alza', '4037864535'), notFound('id-unknown', '4037624946')],
    archived: [],
  });

  // Only an Active, undelivered package keeps the sync talking to 17TRACK
  reconcilePackage({
    threadId: 'th-yt', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', status: 'shipped' },
  });
  await syncCarrierStatuses();

  const archived = calls.filter((c) => c.method === 'SetTrackArchived').map((c) => c.param.TrackInfoIds[0]);
  assert.ok(archived.includes('id-isic'));
  assert.ok(archived.includes('id-alza'));
  assert.ok(!archived.includes('id-unknown'), 'codes not in the DB are left alone');

  const remarkOf = (id: string) => calls.find((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === id)?.param.Remark;
  assert.strictEqual(remarkOf('id-isic'), '[ISIC (GTS Alive)] ISIC card');
  assert.strictEqual(remarkOf('id-alza'), '[Alza.cz] LED žárovka [misc]');

  assert.strictEqual(getPackageById(isic.id!)!.status, 'delivered');
  assert.strictEqual(getPackageById(alza.id!)!.isMisc, true);
});

test('rehydrate restores a "[misc]"-tagged archived code as a Misc order, not a delivered package', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  mock17Track({
    active: [],
    archived: [{ FTrackInfoId: 'id-alza', FTrackNo: '4037864535', FTrackStateType: 0, FRemark: '[Alza.cz] LED žárovka [misc]' }],
  });

  await rehydrateFrom17Track();

  const [pkg] = getAllPackages();
  assert.strictEqual(pkg.trackingNumber, '4037864535');
  assert.strictEqual(pkg.isMisc, true);
  assert.strictEqual(pkg.status, 'ordered');
  assert.strictEqual(pkg.merchant, 'Alza.cz');
  assert.strictEqual(pkg.itemSummary, 'LED žárovka');
});

test('Render state: "Set order #" on the orphan AP row merges it into the DR package', async () => {
  // DR row from email (with order + earlier AP code), AP row restored from 17TRACK without an order
  reconcilePackage({
    threadId: 'th-ali', receivedAtIso: '2026-11-03T11:51:00Z',
    shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber: 'AP00100104770983', merchant: 'AliExpress', status: 'shipped' },
  });
  const dr = reconcilePackage({
    threadId: 'th-ali', receivedAtIso: '2026-11-03T11:51:30Z',
    shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber: 'DR4631417236E', merchant: 'AliExpress', status: 'shipped' },
  });
  const apId = insertFromCarrierForTest('AP00100104267837', '2026-11-03T11:38:00Z');
  assert.strictEqual(getAllPackages().length, 2);

  const res = await fetch(`http://127.0.0.1:${port}/api/packages/${apId}/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: '3077428918307671' }),
  });
  assert.strictEqual(res.status, 200);

  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].id, dr.id);
  assert.strictEqual(all[0].trackingNumber, 'DR4631417236E');
  assert.deepStrictEqual([...all[0].altTrackingNumbers!].sort(), ['AP00100104267837', 'AP00100104770983']);
});

test('rehydrate restores order IDs from remarks and merges codes of the same order', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  mock17Track({
    active: [
      { FTrackInfoId: 'id-ap', FTrackNo: 'AP00100104267837', FRemark: '[AliExpress] DualShock board {3077428918307671}', FTrackStateType: 2, FPackageState: 10, FLastEvent: JSON.stringify({ z: 'Export', a: '2026-10-28T10:00:00Z' }) },
      { FTrackInfoId: 'id-dr', FTrackNo: 'DR4631417236E', FRemark: '[AliExpress] DualShock board {3077428918307671}', FTrackStateType: 2, FPackageState: 10, FLastEvent: JSON.stringify({ z: 'Customs cleared', a: '2026-11-03T12:38:00Z' }) },
      { FTrackInfoId: 'id-yt', FTrackNo: 'YT2630200704530542', FRemark: '[MCHOSE] L7 Mouse {MC#69229}', FTrackStateType: 2, FPackageState: 10 },
    ],
    archived: [],
  });

  await rehydrateFrom17Track();

  const all = getAllPackages();
  assert.strictEqual(all.length, 2);
  const ali = all.find((p) => p.merchant === 'AliExpress')!;
  assert.strictEqual(ali.orderId, '3077428918307671');
  assert.strictEqual(ali.trackingNumber, 'DR4631417236E');
  assert.deepStrictEqual(ali.altTrackingNumbers, ['AP00100104267837']);
  assert.strictEqual(ali.itemSummary, 'DualShock board');
  const mouse = all.find((p) => p.merchant === 'MCHOSE')!;
  assert.strictEqual(mouse.orderId, 'MC#69229');
  assert.strictEqual(mouse.itemSummary, 'L7 Mouse');
});

test('remarks: order number included, bare "[misc]" when nothing else is known, archived remarks kept current', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  assert.strictEqual(format17TrackRemark({ merchant: 'AliExpress', itemSummary: 'Charger', orderId: '3077416781427671' }), '[AliExpress] Charger {3077416781427671}');
  assert.ok(format17TrackRemark({ merchant: 'Store', itemSummary: 'A'.repeat(300), orderId: '12345' }).endsWith('... {12345}'));

  const bare = insertFromCarrierForTest('4037864535', '2026-11-03T10:00:00Z');
  getDb().prepare("UPDATE packages SET is_misc = 1, merchant = NULL, item_summary = NULL, status = 'ordered' WHERE id = ?").run(bare);
  const isic = insertFromCarrierForTest('5043324665', '2026-11-03T10:00:00Z');
  getDb().prepare("UPDATE packages SET status = 'delivered', merchant = 'GTS Alive', item_summary = 'ISIC card', order_id = '118952' WHERE id = ?").run(isic);
  // Keep the sync running
  reconcilePackage({
    threadId: 'th-yt', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', status: 'shipped' },
  });

  const calls = mock17Track({
    active: [{ FTrackInfoId: 'id-alza', FTrackNo: '4037864535', FTrackStateType: 0, FRemark: null }],
    // Archived earlier as a Misc order, since marked delivered by hand
    archived: [{ FTrackInfoId: 'id-isic', FTrackNo: '5043324665', FTrackStateType: 0, FRemark: '[GTS Alive] ISIC card [misc]' }],
  });
  await syncCarrierStatuses();

  const remarkOf = (id: string) => calls.find((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === id)?.param.Remark;
  assert.strictEqual(remarkOf('id-alza'), '[misc]');
  assert.strictEqual(remarkOf('id-isic'), '[GTS Alive] ISIC card {118952}', 'no longer [misc]: a cold start restores it as delivered');
});

function insertFromCarrierForTest(trackingNumber: string, lastEventTimeIso: string): number {
  return insertFromCarrier(
    { trackingNumber, status: 'shipped', lastEventTimeIso, updatedAtIso: lastEventTimeIso },
    { merchant: 'AliExpress', itemSummary: '1-10PC For DualShock 4 USB Type C Charging Port' }
  );
}

let port = 0;
let server: ReturnType<typeof createServer> | null = null;
beforeEach(async () => {
  server = createServer();
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
});

test('a new code 17TRACK lists as invalid gets a grace period; a Misc code that becomes trackable goes back to Active', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  const fresh = reconcilePackage({
    threadId: 'th-f', receivedAtIso: '2026-11-03T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'Z1234567890', merchant: 'Alza.cz', status: 'shipped' },
  });
  const old = reconcilePackage({
    threadId: 'th-o', receivedAtIso: '2026-10-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: '420722207887', merchant: 'GTS Alive', status: 'shipped' },
  });
  const misc = reconcilePackage({
    threadId: 'th-m', receivedAtIso: '2026-10-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'RR123456789CZ', merchant: 'Shop', status: 'shipped' },
  });
  getDb().prepare('UPDATE packages SET is_misc = 1 WHERE id = ?').run(misc.id!);

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const calls = mock17Track({
    active: [
      { FTrackInfoId: 'id-f', FTrackNo: 'Z1234567890', FTrackStateType: 0, FCreateTime: now },
      { FTrackInfoId: 'id-o', FTrackNo: '420722207887', FTrackStateType: 0, FCreateTime: '2026-10-01 10:00:00' },
      { FTrackInfoId: 'id-m', FTrackNo: 'RR123456789CZ', FTrackStateType: 2, FPackageState: 10, FCreateTime: '2026-10-01 10:00:00' },
    ],
    archived: [],
  });

  await syncCarrierStatuses();

  assert.strictEqual(getPackageById(fresh.id!)!.isMisc, false, 'just added: 17TRACK may not have found it yet');
  assert.strictEqual(getPackageById(old.id!)!.isMisc, true, 'invalid for days: untrackable');
  assert.strictEqual(getPackageById(misc.id!)!.isMisc, false, 'trackable now: back to Active');
  assert.strictEqual(getPackageById(misc.id!)!.status, 'shipped');
  assert.ok(!calls.some((c) => c.method === 'SetTrackArchived' && ['id-f', 'id-m'].includes(c.param.TrackInfoIds[0])));
});

test('remarks round-trip through a cold start without mangling items, orders or merchants', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  const cases = [
    { merchant: 'MCHOSE', itemSummary: 'L7 Mouse', orderId: 'MC#69229' },
    { merchant: 'Shop', itemSummary: 'USB cable #2', orderId: null },
    { merchant: 'Shop', itemSummary: 'Gift set', orderId: 'ORD 77821' },
    { merchant: 'A [EU] store', itemSummary: 'Lamp', orderId: '12345678' },
    { merchant: null, itemSummary: 'Socks', orderId: '0720009032610192351' },
  ];
  mock17Track({
    active: cases.map((c, i) => ({ FTrackInfoId: `id${i}`, FTrackNo: `TEST0000${i}X1`, FRemark: format17TrackRemark(c), FTrackStateType: 2, FPackageState: 10 })),
    archived: [{ FTrackInfoId: 'legacy', FTrackNo: 'LEGACY00001', FRemark: '[MCHOSE] Order #102456', FPackageState: 40 }],
  });

  await rehydrateFrom17Track();

  const byCode = Object.fromEntries(getAllPackages().map((p) => [p.trackingNumber, p]));
  const got = (i: number) => {
    const p = byCode[`TEST0000${i}X1`];
    return { merchant: p.merchant, itemSummary: p.itemSummary, orderId: p.orderId };
  };
  assert.deepStrictEqual(got(0), { merchant: 'MCHOSE', itemSummary: 'L7 Mouse', orderId: 'MC#69229' });
  assert.deepStrictEqual(got(1), { merchant: 'Shop', itemSummary: 'USB cable #2', orderId: null });
  assert.deepStrictEqual(got(2), { merchant: 'Shop', itemSummary: 'Gift set', orderId: 'ORD 77821' });
  assert.deepStrictEqual(got(3), { merchant: 'A (EU) store', itemSummary: 'Lamp', orderId: '12345678' });
  assert.deepStrictEqual(got(4), { merchant: null, itemSummary: 'Socks', orderId: '0720009032610192351' });
  assert.strictEqual(byCode['LEGACY00001'].orderId, '102456', 'old "Order #…" labels still parse');
});

test('a failed list call reports an error and leaves packages alone instead of moving them to Misc', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'test@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  reconcilePackage({
    threadId: 'th-fail',
    receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', status: 'shipped' },
  });

  const methods: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    methods.push(body.method);
    // An expired session: HTTP 200, non-zero code, no Json
    if (body.method === 'GetTrackInfoList') return Response.json({ Code: -6, Message: 'Not logged in' });
    return Response.json({ Code: 0, Json: {} });
  };

  const res = await syncCarrierStatuses();

  assert.ok(res.error, 'the carrier stage must report the failure to its caller');
  assert.match(res.error!, /code -6/);
  assert.strictEqual(res.updated, 0);
  assert.ok(!methods.includes('AddTrackNo'), 'an empty list must not be read as "this code is missing"');

  const [pkg] = getAllPackages();
  assert.strictEqual(pkg.isMisc, false, 'a failed list call must never move a tracked package to Misc');
  assert.strictEqual(pkg.status, 'shipped');
});

test('17TRACK repeating the data we already have counts as no change', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'test@example.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  reconcilePackage({
    threadId: 'th-stale',
    receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', status: 'shipped' },
  });

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('sign-in-by-password')) {
      const headers = new Headers();
      headers.append('set-cookie', 'session=abc123; Path=/');
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.method === 'GetTrackInfoList') {
      return Response.json({
        Code: 0,
        Json: body.param.IsArchived
          ? []
          : [
              {
                FTrackInfoId: 'id-yt',
                FTrackNo: 'YT2630200704530542',
                FTrackStateType: 2,
                FPackageState: 10,
                FLastEvent: JSON.stringify({ z: 'Arrived at sort facility', a: '2026-11-01 02:59', c: 'LIEGE, AVALON, BE' }),
              },
            ],
      });
    }
    return Response.json({ Code: 0, Json: {} });
  };

  const first = await syncCarrierStatuses();
  assert.strictEqual(first.updated, 1, 'the first sync writes the event');
  assert.strictEqual(first.error, undefined);

  // Same snapshot again: 17TRACK has not re-queried the carrier
  const second = await syncCarrierStatuses();
  assert.strictEqual(second.updated, 0, 'an identical snapshot must not be counted as an update');
  assert.strictEqual(second.checked, 1, 'the code was still checked');

  const [pkg] = getAllPackages();
  assert.strictEqual(pkg.latestLocation, 'LIEGE, AVALON, BE');
  assert.strictEqual(pkg.lastEventText, 'Arrived at sort facility');
});

test('a hand-made Manual order is not promoted back to Active by carrier sync', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  const id = reconcilePackage({
    threadId: 'th-pin', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', itemSummary: 'Charger', status: 'shipped' },
  }).id;

  // The user moves a perfectly trackable parcel to Manual by hand
  assert.ok(setPackageMiscManual(id!, true));
  assert.strictEqual(getPackageById(id!)?.isMisc, true);

  // 17TRACK happily tracks the code, which is exactly what used to drag the row back to Active
  const listed = [{ FTrackInfoId: 'id-pin', FTrackNo: 'LR296447985NL', FTrackStateType: 2, FPackageState: 10, FCompleteUpdate: '2026-11-05 14:44:30' }];
  mock17Track({ active: listed, archived: [] });
  await syncCarrierStatuses();

  const after = getPackageById(id!);
  assert.strictEqual(after?.isMisc, true, 'the manual move must survive a sync that can track the code');
  assert.strictEqual(after?.miscPinned, true);

  // Sync's own demotion stays unpinned, so a code becoming trackable can still auto-promote
  const other = reconcilePackage({
    threadId: 'th-auto', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', itemSummary: 'Mouse', status: 'shipped' },
  }).id;
  markMiscByTracking('YT2630200704530542');
  assert.strictEqual(getPackageById(other!)?.isMisc, true);
  mock17Track({
    active: [{ FTrackInfoId: 'id-auto', FTrackNo: 'YT2630200704530542', FTrackStateType: 2, FPackageState: 10 }],
    archived: [],
  });
  await syncCarrierStatuses();
  assert.strictEqual(getPackageById(other!)?.isMisc, false, 'an unpinned Misc order still returns to Active');
});

test('a pinned Manual order carries the [misc] tag so a cold start restores it as Manual', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  // The remark is the only per-code state that survives a Render deploy
  assert.strictEqual(
    format17TrackRemark({ merchant: 'Alza.cz', itemSummary: 'Keyboard', orderId: '1066044082', miscPinned: true }),
    '[Alza.cz] Keyboard {1066044082} [misc]'
  );
  assert.strictEqual(
    format17TrackRemark({ merchant: 'Alza.cz', itemSummary: 'Keyboard', orderId: '1066044082' }),
    '[Alza.cz] Keyboard {1066044082}'
  );

  // Cold start: the code is active and perfectly trackable, but tagged [misc]
  mock17Track({
    active: [{
      FTrackInfoId: 'id-cold', FTrackNo: 'LR296447985NL', FTrackStateType: 2, FPackageState: 10,
      FRemark: '[Alza.cz] Keyboard {1066044082} [misc]',
    }],
    archived: [],
  });
  await rehydrateFrom17Track();

  const [restored] = getAllPackages();
  assert.strictEqual(restored.isMisc, true, 'a [misc]-tagged active code comes back as a Manual order');
  assert.strictEqual(restored.miscPinned, true, 'and stays pinned, so the next sync does not undo it');
  assert.strictEqual(restored.merchant, 'Alza.cz');
});

// ---------------------------------------------------------------------------
// Linked codes ("Same parcel as…"): both stay tracked, the package's main code drives it
// ---------------------------------------------------------------------------

function linkedHandover(): { order: number; courier: number } {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  const order = reconcilePackage({
    threadId: 'th-order', receivedAtIso: '2026-11-01T10:00:00Z',
    shipment: { isShipping: true, orderId: 'ALZ-555001', trackingNumber: 'CNEU0012345678', merchant: 'Alza', itemSummary: 'Headphones', status: 'shipped' },
  }).id!;
  const courier = reconcilePackage({
    threadId: 'th-courier', receivedAtIso: '2026-11-04T10:00:00Z',
    shipment: { isShipping: true, trackingNumber: 'PPL1234567890', merchant: 'PPL', status: 'shipped' },
  }).id!;
  linkSameParcel(order, courier, 'PPL1234567890');
  return { order, courier };
}

test('a linked code keeps tracking, with a "[part of X]" remark, and its "delivered" never moves the package', async () => {
  const { order, courier } = linkedHandover();
  const calls = mock17Track({
    active: [
      { FTrackInfoId: 'id-cn', FTrackNo: 'CNEU0012345678', FRemark: '[Alza] Headphones {ALZ-555001}', FTrackStateType: 2, FPackageState: 40 },
      { FTrackInfoId: 'id-ppl', FTrackNo: 'PPL1234567890', FRemark: '', FTrackStateType: 2, FPackageState: 10 },
    ],
    archived: [],
  });

  await syncCarrierStatuses();

  const remarks = Object.fromEntries(calls.filter((c) => c.method === 'SetTrackRemark').map((c) => [c.param.TrackInfoId, c.param.Remark]));
  assert.strictEqual(remarks['id-cn'], '[Alza] Headphones [part of PPL1234567890]');
  assert.strictEqual(remarks['id-ppl'], '[Alza] Headphones {ALZ-555001}');
  assert.strictEqual(getPackageById(order)!.status, 'delivered', 'the handed-over leg shows its own state');
  assert.strictEqual(getPackageById(courier)!.status, 'shipped', 'the package follows its main code only');
});

test('a linked code is archived once its package is delivered', async () => {
  const { courier } = linkedHandover();
  setPackageStatus(courier, 'delivered');
  const calls = mock17Track({
    active: [{ FTrackInfoId: 'id-cn', FTrackNo: 'CNEU0012345678', FRemark: '[Alza] Headphones [part of PPL1234567890]', FTrackStateType: 2, FPackageState: 10 }],
    archived: [],
  });

  await syncCarrierStatuses();

  assert.ok(calls.some((c) => c.method === 'SetTrackArchived' && c.param.TrackInfoIds[0] === 'id-cn'));
  assert.ok(!calls.some((c) => c.method === 'SetTrackRemark' && c.param.TrackInfoId === 'id-cn'), 'its remark is already right');
});

test('a cold start links a "[part of X]" code to its package again', async () => {
  process.env.SEVENTEENTRACK_EMAIL = 'user@test.com';
  process.env.SEVENTEENTRACK_PASSWORD = 'password123';
  mock17Track({
    active: [
      { FTrackNo: 'CNEU0012345678', FRemark: '[Alza] Headphones [part of PPL1234567890]', FTrackStateType: 2, FPackageState: 10 },
      { FTrackNo: 'PPL1234567890', FRemark: '[Alza] Headphones {ALZ-555001}', FTrackStateType: 2, FPackageState: 30 },
    ],
    archived: [],
  });

  await rehydrateFrom17Track();

  const all = getAllPackages();
  const pkg = all.find((p) => p.trackingNumber === 'PPL1234567890')!;
  const linked = all.find((p) => p.trackingNumber === 'CNEU0012345678')!;
  assert.strictEqual(all.length, 2);
  assert.strictEqual(linked.parentId, pkg.id);
  assert.strictEqual(linked.orderId, null);
  assert.strictEqual(pkg.orderId, 'ALZ-555001');
  assert.strictEqual(pkg.status, 'out_for_delivery');
});

test('a linked code 17TRACK cannot track stays under its package instead of moving to Misc', () => {
  const { order } = linkedHandover();
  assert.strictEqual(markMiscByTracking('CNEU0012345678'), false);
  assert.strictEqual(getPackageById(order)!.isMisc, false);
});
