import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, reconcilePackage, getAllPackages } from '../src/db.ts';

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
});

test('reconcilePackage inserts a new ordered package when no match exists', () => {
  const pkg = reconcilePackage({
    threadId: 'thread-1',
    messageId: 'msg-1',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '112-9999999-1234567',
      merchant: 'Amazon',
      itemSummary: 'Mechanical Keyboard',
      status: 'ordered',
    },
  });

  assert.ok(pkg.id);
  assert.strictEqual(pkg.threadId, 'thread-1');
  assert.strictEqual(pkg.orderId, '112-9999999-1234567');
  assert.strictEqual(pkg.merchant, 'Amazon');
  assert.strictEqual(pkg.status, 'ordered');
  assert.strictEqual(pkg.statusRank, 1);
  assert.strictEqual(pkg.trackingNumber, null);
  assert.strictEqual(pkg.orderedAtIso, '2026-11-01T10:00:00.000Z');
});

test('reconcilePackage updates existing package via thread_id when tracking number is assigned', () => {
  // 1. Initial Order Email
  const initial = reconcilePackage({
    threadId: 'thread-1',
    messageId: 'msg-1',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '112-9999999-1234567',
      merchant: 'Amazon',
      itemSummary: 'Mechanical Keyboard',
      status: 'ordered',
    },
  });

  // 2. Shipment Email in same thread with tracking number
  const shipped = reconcilePackage({
    threadId: 'thread-1',
    messageId: 'msg-2',
    receivedAtIso: '2026-11-02T12:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '1Z9999999999999999',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  assert.strictEqual(shipped.id, initial.id, 'Must update same package ID');
  assert.strictEqual(shipped.trackingNumber, '1Z9999999999999999');
  assert.strictEqual(shipped.carrier, 'UPS');
  assert.strictEqual(shipped.merchant, 'Amazon', 'Must preserve merchant');
  assert.strictEqual(shipped.itemSummary, 'Mechanical Keyboard', 'Must preserve item summary');
  assert.strictEqual(shipped.status, 'shipped');
  assert.strictEqual(shipped.statusRank, 2);
  assert.strictEqual(shipped.lastGmailMessageId, 'msg-2');
});

test('reconcilePackage prevents status regression on out-of-order emails', () => {
  // 1. Package already delivered
  const delivered = reconcilePackage({
    threadId: 'thread-2',
    messageId: 'msg-10',
    receivedAtIso: '2026-11-02T16:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      carrier: 'USPS',
      merchant: 'Best Buy',
      itemSummary: 'Headphones',
      status: 'delivered',
    },
  });

  assert.strictEqual(delivered.status, 'delivered');
  assert.strictEqual(delivered.statusRank, 4);

  // 2. An older receipt / confirmation email arrives out-of-order with status 'ordered'
  const outOfOrder = reconcilePackage({
    threadId: 'thread-2',
    messageId: 'msg-11',
    receivedAtIso: '2026-11-01T08:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      merchant: 'Best Buy',
      status: 'ordered',
    },
  });

  assert.strictEqual(outOfOrder.id, delivered.id);
  assert.strictEqual(outOfOrder.status, 'delivered', 'Status must not regress to ordered');
  assert.strictEqual(outOfOrder.statusRank, 4);
});

test('reconcilePackage matches by merchant + order_id across different thread IDs', () => {
  // 1. Initial email in thread A
  const p1 = reconcilePackage({
    threadId: 'thread-A',
    messageId: 'msg-A',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: 'ORDER-12345',
      merchant: 'Apple',
      itemSummary: 'MacBook Air',
      status: 'ordered',
    },
  });

  // 2. Shipping email sent as a new separate thread B from Apple with same orderId
  const p2 = reconcilePackage({
    threadId: 'thread-B',
    messageId: 'msg-B',
    receivedAtIso: '2026-11-02T11:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: 'order-12345', // Case-insensitive merchant lookup
      merchant: 'apple',
      trackingNumber: '1Z8888888888888888',
      carrier: 'UPS',
      status: 'shipped',
    },
  });

  assert.strictEqual(p2.id, p1.id, 'Must match via merchant + order_id');
  assert.strictEqual(p2.trackingNumber, '1Z8888888888888888');
  assert.strictEqual(p2.carrier, 'UPS');
  assert.strictEqual(p2.itemSummary, 'MacBook Air');
  assert.strictEqual(getAllPackages().length, 1);
});
