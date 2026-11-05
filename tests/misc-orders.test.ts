import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getAllPackages,
  getPackageById,
  setPackageTrackingNumber,
  setPackageHidden,
  deletePackage,
  getDb,
} from '../src/db.ts';
import { createServer } from '../src/server.ts';
import type { AddressInfo } from 'node:net';

let server: ReturnType<typeof createServer>;
let baseUrl = '';

beforeEach(async () => {
  initDb(':memory:');
  server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterEach(async () => {
  closeDb();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('untracked orders are created as Misc and update description from email without changing status', () => {
  // 1. Initial order confirmation without tracking (e.g. Alza order)
  const initial = reconcilePackage({
    threadId: 'th-alza-1',
    messageId: 'msg-alza-1',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '1066044082',
      merchant: 'Alza.cz',
      itemSummary: '1x LED žárovka Tesla',
      status: 'ordered',
      lastEventText: 'Objednávka přijata ke zpracování',
    },
  });

  assert.strictEqual(initial.isMisc, true);
  assert.strictEqual(initial.status, 'ordered');
  assert.strictEqual(initial.lastEventText, 'Objednávka přijata ke zpracování');

  // 2. Pickup email arrives: "Balík je připraven k vyzvednutí v AlzaBoxu (PIN: 8492)"
  const pickup = reconcilePackage({
    threadId: 'th-alza-2',
    messageId: 'msg-alza-2',
    receivedAtIso: '2026-11-02T14:30:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '1066044082',
      merchant: 'Alza.cz',
      itemSummary: '1x LED žárovka Tesla',
      status: 'ordered',
      lastEventText: 'Připraveno k vyzvednutí v AlzaBoxu (PIN: 8492)',
    },
  });

  // Description / note must be updated, but status must NOT be auto-delivered!
  assert.strictEqual(pickup.id, initial.id);
  assert.strictEqual(pickup.isMisc, true);
  assert.strictEqual(pickup.status, 'ordered', 'Status remains manual, never auto-delivered');
  assert.strictEqual(pickup.lastEventText, 'Připraveno k vyzvednutí v AlzaBoxu (PIN: 8492)');

  // 3. User manually assigns carrier tracking number
  const assigned = setPackageTrackingNumber(initial.id!, '9400111899562549887712');
  assert.strictEqual(assigned, true);

  const upgraded = getPackageById(initial.id!);
  assert.ok(upgraded);
  assert.strictEqual(upgraded.isMisc, false, 'No longer misc once tracked');
  assert.strictEqual(upgraded.trackingNumber, '9400111899562549887712');
  assert.strictEqual(upgraded.status, 'shipped');
});

test('server endpoints support tracking assignment and delete', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-misc-test',
    messageId: 'msg-misc-test',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: 'ORDER-999',
      merchant: 'IKEA',
      itemSummary: 'Desk Lamp',
      status: 'ordered',
    },
  });

  assert.strictEqual(pkg.isMisc, true);

  // POST /api/packages/:id/tracking -> Assign tracking number
  const trackRes = await fetch(`${baseUrl}/api/packages/${pkg.id}/tracking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trackingNumber: '1Z9999999999999999' }),
  });
  assert.strictEqual(trackRes.status, 200);

  const updated = getPackageById(pkg.id!);
  assert.strictEqual(updated?.isMisc, false);
  assert.strictEqual(updated?.trackingNumber, '1Z9999999999999999');

  // DELETE /api/packages/:id -> Delete package
  const delRes = await fetch(`${baseUrl}/api/packages/${pkg.id}`, {
    method: 'DELETE',
  });
  assert.strictEqual(delRes.status, 200);
  assert.strictEqual(getPackageById(pkg.id!), null);
});

test('dashboard renders Active, Misc / Manual, and Delivered sections cleanly', async () => {
  // 1 Active tracked shipment
  reconcilePackage({
    threadId: 'th-act',
    messageId: 'msg-act',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'AP00100104770983',
      merchant: 'AliExpress',
      itemSummary: 'DualShock USB Type C',
      status: 'shipped',
    },
  });

  // 1 Misc order
  reconcilePackage({
    threadId: 'th-misc',
    messageId: 'msg-misc',
    receivedAtIso: '2026-11-01T11:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '1066044082',
      merchant: 'Alza.cz',
      itemSummary: '1x LED žárovka Tesla',
      status: 'ordered',
      lastEventText: 'PIN: 1234 pro vyzvednutí',
    },
  });

  const res = await fetch(`${baseUrl}/`);
  assert.strictEqual(res.status, 200);
  const html = await res.text();

  assert.ok(html.includes('Active Shipments (1)'), 'Must include Active Shipments section');
  assert.ok(html.includes('Misc / Manual Orders (1)'), 'Must include Misc / Manual Orders section');
  assert.ok(html.includes('DualShock USB Type C'), 'Active shipment displayed');
  assert.ok(html.includes('1x LED žárovka Tesla'), 'Misc item displayed');
  assert.ok(html.includes('PIN: 1234 pro vyzvednutí'), 'Email update note displayed in Misc table');
  assert.ok(html.includes('+ Track'), '+ Track button rendered for misc items');
});

test('"+ Track" keeps the replaced (invalid) code as an alternate', () => {
  const pkg = reconcilePackage({
    threadId: 'th-alza-box',
    messageId: 'msg-alza-box',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, orderId: '1066044082', trackingNumber: 'ALZA12345678', merchant: 'Alza.cz', status: 'shipped' },
  });
  // 17TRACK could not track the code → Misc
  getDb().prepare('UPDATE packages SET is_misc = 1 WHERE id = ?').run(pkg.id!);

  assert.strictEqual(setPackageTrackingNumber(pkg.id!, 'Z1234567890'), true);
  const updated = getPackageById(pkg.id!)!;
  assert.strictEqual(updated.trackingNumber, 'Z1234567890');
  assert.deepStrictEqual(updated.altTrackingNumbers, ['ALZA12345678']);
  assert.strictEqual(updated.isMisc, false);

  // Re-assigning the old code swaps them back without duplicating
  assert.strictEqual(setPackageTrackingNumber(pkg.id!, 'ALZA12345678'), true);
  const swapped = getPackageById(pkg.id!)!;
  assert.strictEqual(swapped.trackingNumber, 'ALZA12345678');
  assert.deepStrictEqual(swapped.altTrackingNumbers, ['Z1234567890']);
});

test('server endpoints move a package to Manual and hide/unhide it', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-ui', messageId: 'msg-ui', receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', itemSummary: 'Charger', status: 'shipped' },
  });
  assert.strictEqual(pkg.isMisc, false);

  const post = (path: string, body: unknown) =>
    fetch(`${baseUrl}/api/packages/${pkg.id}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const toManual = await post('/misc', { isMisc: true });
  assert.strictEqual(toManual.status, 200);
  assert.strictEqual(getPackageById(pkg.id!)?.isMisc, true);
  assert.strictEqual(getPackageById(pkg.id!)?.miscPinned, true, 'the move is pinned against carrier sync');

  // Back to Active, and the pin goes with it
  await post('/misc', { isMisc: false });
  assert.strictEqual(getPackageById(pkg.id!)?.isMisc, false);
  assert.strictEqual(getPackageById(pkg.id!)?.miscPinned, false);

  const hide = await post('/hidden', { hidden: true });
  assert.strictEqual(hide.status, 200);
  assert.strictEqual(getPackageById(pkg.id!)?.isHidden, true);
  // Hiding is not deleting: the row is still there and still carries its code
  assert.strictEqual(getPackageById(pkg.id!)?.trackingNumber, 'LR296447985NL');

  await post('/hidden', { hidden: false });
  assert.strictEqual(getPackageById(pkg.id!)?.isHidden, false);

  const missing = await fetch(`${baseUrl}/api/packages/99999/hidden`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: true }),
  });
  assert.strictEqual(missing.status, 404);
});

test('hidden packages leave the three tables and come back from the Hidden section', async () => {
  reconcilePackage({
    threadId: 'th-shown', messageId: 'msg-shown', receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'YT2630200704530542', merchant: 'MCHOSE', itemSummary: 'Visible mouse', status: 'shipped' },
  });
  const buried = reconcilePackage({
    threadId: 'th-hidden', messageId: 'msg-hidden', receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', itemSummary: 'Buried charger', status: 'shipped' },
  });

  let html = await (await fetch(baseUrl + '/')).text();
  assert.ok(html.includes('Active Shipments (2)'));
  assert.ok(!html.includes('Hidden ('), 'no Hidden section while nothing is hidden');

  assert.ok(setPackageHidden(buried.id!, true));
  html = await (await fetch(baseUrl + '/')).text();
  assert.ok(html.includes('Active Shipments (1)'), 'the hidden row leaves the Active count');
  assert.ok(html.includes('Hidden (1)'), 'and is reachable from the Hidden section');
  assert.ok(html.includes('Buried charger'), 'its details are still rendered, inside that section');
  assert.ok(html.includes('unhideRow'), 'with a way back');
  // The visible one keeps its normal actions, and every row can be hidden
  assert.ok(html.includes('moveToManual'));
  assert.ok(html.includes('hideRow'));
});

test('a package moved to Manual keeps its tracking number, visibly, and can go back', async () => {
  const pkg = reconcilePackage({
    threadId: 'th-keep', messageId: 'msg-keep', receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true, trackingNumber: 'DR4631417236E', altTrackingNumbers: ['AP00100104770983'],
      orderId: '3077428918307671', merchant: 'AliExpress', itemSummary: 'DualShock port', status: 'shipped',
    },
  });

  await fetch(`${baseUrl}/api/packages/${pkg.id}/misc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isMisc: true }),
  });

  // The code is still on the row...
  const row = getPackageById(pkg.id!);
  assert.strictEqual(row?.isMisc, true);
  assert.strictEqual(row?.trackingNumber, 'DR4631417236E');

  // ...and the Manual table shows it rather than collapsing the row to its order ID
  const html = await (await fetch(baseUrl + '/')).text();
  const manual = html.slice(html.indexOf('Misc / Manual Orders'), html.indexOf('Delivered ('));
  assert.ok(manual.includes('DR4631417236E'), manual);
  assert.ok(manual.includes('t.17track.net'), 'with its 17TRACK link');
  assert.ok(manual.includes('AP00100104770983'), 'and its alternate code');
  assert.ok(manual.includes('3077428918307671'), 'and its order ID');
  // A coded Manual order gets both: replace the code, or go back to Active keeping it
  assert.ok(manual.includes('moveToActive'), manual);
  assert.ok(manual.includes('promptAddTracking'), 'replacing the code stays available');
  assert.ok(manual.includes('↻ Code'), 'labelled as a replacement, not as adding a first code');
  assert.ok(manual.includes('data-tracking="DR4631417236E"'), 'the prompt is seeded with the current code');

  // A Manual order with no code keeps "+ Track"
  const bare = reconcilePackage({
    threadId: 'th-bare', messageId: 'msg-bare', receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, orderId: '1066044082', merchant: 'Alza.cz', itemSummary: 'Keyboard', status: 'ordered' },
  });
  assert.strictEqual(bare.isMisc, true);
  const html2 = await (await fetch(baseUrl + '/')).text();
  // Isolate that row: the Manual table also holds the coded one from above
  const bareRow = html2.split('<tr>').find((r) => r.includes('Keyboard'))!;
  assert.ok(bareRow.includes('+ Track'), 'a codeless Manual order still offers a first code');
  assert.ok(!bareRow.includes('↻ Code'), 'it has no code to replace');
  assert.ok(!bareRow.includes('→ Active'), 'and none to carry back to Active');
});
