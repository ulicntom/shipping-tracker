import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getAllPackages,
  getPackageById,
  setPackageTrackingNumber,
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
