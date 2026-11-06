import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getTrackedPackages,
  applyCarrierUpdate,
  getPackageById,
} from '../src/db.ts';

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
});

test('getTrackedPackages lists only packages with a tracking number', () => {
  // Package without tracking number (ordered only)
  reconcilePackage({
    threadId: 'th-1',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, status: 'ordered', merchant: 'Amazon' },
  });

  // Package with tracking number
  reconcilePackage({
    threadId: 'th-2',
    receivedAtIso: '2026-11-01T11:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z9999999999999999',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  const tracked = getTrackedPackages();
  assert.strictEqual(tracked.length, 1);
  assert.strictEqual(tracked[0].trackingNumber, '1Z9999999999999999');
  assert.strictEqual(tracked[0].carrier, 'UPS');
});

test('applyCarrierUpdate updates package location and status', () => {
  const initial = reconcilePackage({
    threadId: 'th-3',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      carrier: 'USPS',
      status: 'shipped',
    },
  });

  const updated = applyCarrierUpdate({
    trackingNumber: '9400100000000000000000',
    status: 'out_for_delivery',
    latestLocation: 'Austin, TX Distribution Center',
    lastEventText: 'Out for delivery by 6:00 PM',
  });

  assert.strictEqual(updated, 'changed');

  const pkg = getPackageById(initial.id!);
  assert.ok(pkg);
  assert.strictEqual(pkg.status, 'out_for_delivery');
  assert.strictEqual(pkg.latestLocation, 'Austin, TX Distribution Center');
  assert.strictEqual(pkg.lastEventText, 'Out for delivery by 6:00 PM');
});

test('applyCarrierUpdate prevents status downgrade', () => {
  const initial = reconcilePackage({
    threadId: 'th-4',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z8888888888888888',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  // Carrier reports delivered
  applyCarrierUpdate({
    trackingNumber: '1Z8888888888888888',
    status: 'delivered',
    lastEventText: 'Delivered',
  });

  const deliveredPkg = getPackageById(initial.id!);
  assert.strictEqual(deliveredPkg!.status, 'delivered');

  // Attempt to update with an earlier status like 'shipped' (rank 2)
  const updated = applyCarrierUpdate({
    trackingNumber: '1Z8888888888888888',
    status: 'shipped',
    lastEventText: 'Delayed scan notice',
  });

  assert.strictEqual(updated, 'changed');

  const pkg = getPackageById(initial.id!);
  assert.ok(pkg);
  assert.strictEqual(pkg.status, 'delivered', 'Must not regress from delivered to shipped');
  assert.strictEqual(pkg.lastEventText, 'Delayed scan notice');
});

test('applyCarrierUpdate reports unknown tracking numbers as unmatched', () => {
  const res = applyCarrierUpdate({
    trackingNumber: 'UNKNOWN-12345',
    status: 'shipped',
  });
  assert.strictEqual(res, 'unmatched');
});
