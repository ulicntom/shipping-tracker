import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getUnregisteredPackages,
  getActiveTrackedPackages,
  markPackageRegistered,
  updatePackageFromCarrier,
  getPackageById,
} from '../src/db.ts';

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
});

test('getUnregisteredPackages and markPackageRegistered track registration state', () => {
  // Package without tracking number (ordered only)
  reconcilePackage({
    threadId: 'th-1',
    messageId: 'msg-1',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, status: 'ordered', merchant: 'Amazon' },
  });

  // Package with tracking number
  const pkg2 = reconcilePackage({
    threadId: 'th-2',
    messageId: 'msg-2',
    receivedAtIso: '2026-11-01T11:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z9999999999999999',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  const unregistered = getUnregisteredPackages();
  assert.strictEqual(unregistered.length, 1);
  assert.strictEqual(unregistered[0].tracking_number, '1Z9999999999999999');
  assert.strictEqual(unregistered[0].carrier, 'UPS');

  markPackageRegistered('1Z9999999999999999');

  const afterReg = getUnregisteredPackages();
  assert.strictEqual(afterReg.length, 0);

  const active = getActiveTrackedPackages();
  assert.strictEqual(active.length, 1);
  assert.strictEqual(active[0].tracking_number, '1Z9999999999999999');
});

test('updatePackageFromCarrier updates package location, status, and delivery estimate', () => {
  const initial = reconcilePackage({
    threadId: 'th-3',
    messageId: 'msg-3',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      carrier: 'USPS',
      status: 'shipped',
    },
  });

  const updated = updatePackageFromCarrier({
    trackingNumber: '9400100000000000000000',
    status: 'out_for_delivery',
    latestLocation: 'Austin, TX Distribution Center',
    lastEventText: 'Out for delivery by 6:00 PM',
    estimatedDeliveryIso: '2026-11-02T18:00:00.000Z',
  });

  assert.strictEqual(updated, true);

  const pkg = getPackageById(initial.id!);
  assert.ok(pkg);
  assert.strictEqual(pkg.status, 'out_for_delivery');
  assert.strictEqual(pkg.statusRank, 3);
  assert.strictEqual(pkg.latestLocation, 'Austin, TX Distribution Center');
  assert.strictEqual(pkg.lastEventText, 'Out for delivery by 6:00 PM');
  assert.strictEqual(pkg.estimatedDeliveryIso, '2026-11-02T18:00:00.000Z');
});

test('updatePackageFromCarrier prevents status downgrade', () => {
  const initial = reconcilePackage({
    threadId: 'th-4',
    messageId: 'msg-4',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z8888888888888888',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  // Carrier reports delivered
  updatePackageFromCarrier({
    trackingNumber: '1Z8888888888888888',
    status: 'delivered',
    lastEventText: 'Delivered',
  });

  const deliveredPkg = getPackageById(initial.id!);
  assert.strictEqual(deliveredPkg!.status, 'delivered');
  assert.strictEqual(deliveredPkg!.statusRank, 4);

  // Attempt to update with an earlier status like 'shipped' (rank 2)
  const updated = updatePackageFromCarrier({
    trackingNumber: '1Z8888888888888888',
    status: 'shipped',
    lastEventText: 'Delayed scan notice',
  });

  assert.strictEqual(updated, true);

  const pkg = getPackageById(initial.id!);
  assert.ok(pkg);
  assert.strictEqual(pkg.status, 'delivered', 'Must not regress from delivered to shipped');
  assert.strictEqual(pkg.statusRank, 4);
  assert.strictEqual(pkg.lastEventText, 'Delayed scan notice');
});

test('updatePackageFromCarrier returns false for unknown tracking numbers', () => {
  const res = updatePackageFromCarrier({
    trackingNumber: 'UNKNOWN-12345',
    status: 'shipped',
  });
  assert.strictEqual(res, false);
});
