import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getAllPackages,
  getPackageById,
  applyCarrierUpdate,
  mergeSameOrderPackages,
  getDb,
  insertFromCarrier,
  linkSameParcel,
  unlinkParcel,
  deletePackage,
  setPackageOrderId,
} from '../src/db.ts';

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
});

test('reconcilePackage inserts a new ordered package when no match exists', () => {
  const pkg = reconcilePackage({
    threadId: 'thread-1',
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
  assert.strictEqual(pkg.trackingNumber, null);
});

test('reconcilePackage updates existing package via thread_id when tracking number is assigned', () => {
  // 1. Initial Order Email
  const initial = reconcilePackage({
    threadId: 'thread-1',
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
});

test('reconcilePackage prevents status regression on out-of-order emails', () => {
  // 1. Initial package shipped
  const initial = reconcilePackage({
    threadId: 'thread-2',
    receivedAtIso: '2026-11-02T16:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      carrier: 'USPS',
      merchant: 'Best Buy',
      itemSummary: 'Headphones',
      status: 'shipped',
    },
  });

  // Carrier (17TRACK) confirms delivery
  applyCarrierUpdate({
    trackingNumber: '9400100000000000000000',
    status: 'delivered',
  });

  const delivered = getPackageById(initial.id!)!;
  assert.strictEqual(delivered.status, 'delivered');

  // 2. An older receipt / confirmation email arrives out-of-order with status 'ordered'
  const outOfOrder = reconcilePackage({
    threadId: 'thread-2',
    receivedAtIso: '2026-11-01T08:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '9400100000000000000000',
      merchant: 'Best Buy',
      status: 'ordered',
    },
  });

  assert.strictEqual(outOfOrder.id, delivered.id);
  assert.strictEqual(outOfOrder.status, 'delivered', 'Must not regress from delivered to ordered');
  assert.strictEqual(outOfOrder.itemSummary, 'Headphones', 'Must preserve item summary');
});

test('reconcilePackage matches by merchant + order_id across different thread IDs', () => {
  // 1. Initial email in thread A
  const p1 = reconcilePackage({
    threadId: 'thread-A',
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

test('reconcilePackage merges two previously separate records when tracking and order ID are linked', () => {
  // Record 1: Order confirmation without tracking
  const orderRecord = reconcilePackage({
    threadId: 'uniqlo-order-thread',
    receivedAtIso: '2026-10-19T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '0720009032610192351',
      merchant: 'UNIQLO',
      itemSummary: '2x Colorful Socks, 1x Half-Zip Pullover',
      status: 'ordered',
    },
  });

  // Record 2: Carrier notification with tracking but initially without order ID
  const carrierRecord = reconcilePackage({
    threadId: 'cpost-thread',
    receivedAtIso: '2026-10-21T08:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'CE471904212DE',
      carrier: 'Česká pošta',
      status: 'out_for_delivery',
    },
  });

  assert.notStrictEqual(orderRecord.id, carrierRecord.id, 'Initially two separate records');
  assert.strictEqual(getAllPackages().length, 2);

  // Email 3: Handover email linking BOTH order ID and tracking number
  const merged = reconcilePackage({
    threadId: 'dhl-thread',
    receivedAtIso: '2026-10-22T09:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '0720009032610192351',
      trackingNumber: 'CE471904212DE',
      carrier: 'DHL',
      merchant: 'UNIQLO',
      status: 'out_for_delivery',
    },
  });

  const all = getAllPackages();
  assert.strictEqual(all.length, 1, 'Duplicate record must be deleted upon merging');
  assert.strictEqual(merged.trackingNumber, 'CE471904212DE');
  assert.strictEqual(merged.orderId, '0720009032610192351');
  assert.strictEqual(merged.merchant, 'UNIQLO');
  assert.strictEqual(merged.itemSummary, '2x Colorful Socks, 1x Half-Zip Pullover');
  assert.strictEqual(merged.status, 'shipped');
});

test('reconcilePackage archives previous tracking number into altTrackingNumbers on carrier handover', () => {
  // 1. Initial export leg (Cainiao)
  const initial = reconcilePackage({
    threadId: 'ali-export-thread',
    receivedAtIso: '2026-10-28T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3077428918307671',
      trackingNumber: 'AP00100104770983',
      carrier: 'Cainiao',
      merchant: 'AliExpress',
      itemSummary: 'DualShock 4 USB Board',
      status: 'shipped',
    },
  });

  assert.strictEqual(initial.trackingNumber, 'AP00100104770983');
  assert.deepStrictEqual(initial.altTrackingNumbers, []);

  // 2. Destination domestic handover (Czech Post code assigned for same order)
  const handover = reconcilePackage({
    threadId: 'ali-domestic-thread',
    receivedAtIso: '2026-10-30T12:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3077428918307671',
      trackingNumber: 'DR4631417236E',
      carrier: 'Česká pošta',
      merchant: 'AliExpress',
      status: 'shipped',
    },
  });

  assert.strictEqual(handover.id, initial.id);
  assert.strictEqual(handover.trackingNumber, 'DR4631417236E');
  assert.ok(handover.altTrackingNumbers?.includes('AP00100104770983'), 'Old tracking number must be preserved in altTrackingNumbers');
  assert.strictEqual(getAllPackages().length, 1);
});

test('reconcilePackage does not conflate different orders sharing the same thread_id', () => {
  // Order 1 (Diamond Stone)
  const order1 = reconcilePackage({
    threadId: 'digest-thread',
    receivedAtIso: '2026-10-22T08:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3076342289097671',
      trackingNumber: 'AP00841861653304',
      carrier: 'Cainiao',
      merchant: 'AliExpress',
      itemSummary: 'Diamond Stone No Base Bar',
      status: 'delivered',
    },
  });

  // Order 2 (Baseus Charger) sharing threadId from a digest email
  const order2 = reconcilePackage({
    threadId: 'digest-thread',
    receivedAtIso: '2026-10-22T08:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3077416781427671',
      trackingNumber: 'LR296447985NL',
      carrier: 'PostNL',
      merchant: 'AliExpress',
      itemSummary: 'Baseus 100W Mini Fast Charger',
      status: 'shipped',
    },
  });

  assert.notStrictEqual(order1.id, order2.id, 'Distinct order IDs must create separate package records');
  const all = getAllPackages();
  assert.strictEqual(all.length, 2);
  assert.strictEqual(order1.orderId, '3076342289097671');
  assert.strictEqual(order1.trackingNumber, 'AP00841861653304');
  assert.strictEqual(order2.orderId, '3077416781427671');
  assert.strictEqual(order2.trackingNumber, 'LR296447985NL');
});

test('mergeSameOrderPackages merges rows whose order IDs are equal or prefixes of each other', () => {
  const db = getDb();

  // Row 1: Shipping confirmation with tracking and truncated 19-digit prefix order ID
  db.prepare(`
    INSERT INTO packages (tracking_number, order_id, merchant, status, item_summary)
    VALUES ('CE471904212DE', '0720009032610192351', 'UNIQLO', 'out_for_delivery', '2x Colorful Socks, 1x Half-Zip Pullover')
  `).run();

  // Row 2: Delivery email with full order ID but no tracking
  db.prepare(`
    INSERT INTO packages (order_id, merchant, status, item_summary)
    VALUES ('0720009032610192351-3649415', 'UNIQLO', 'delivered', 'Your order has been delivered')
  `).run();

  // Row 3: Legacy email with earlier 18-digit truncated order ID
  db.prepare(`
    INSERT INTO packages (order_id, merchant, status, item_summary)
    VALUES ('072000903261019235', 'UNIQLO', 'shipped', 'Thank you for your UNIQLO purchase!')
  `).run();

  // Before merging: 3 rows
  assert.strictEqual(getAllPackages().length, 3);

  assert.strictEqual(mergeSameOrderPackages(), 2, 'Must merge both duplicate rows');

  // After merging: exactly 1 coherent package
  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].trackingNumber, 'CE471904212DE');
  assert.strictEqual(all[0].orderId, '0720009032610192351-3649415');
  assert.strictEqual(all[0].merchant, 'UNIQLO');
  assert.strictEqual(all[0].status, 'delivered');
});

test('reconciliation maintains strict multi-merchant isolation and never merges unrelated packages', () => {
  // 1. AliExpress Baseus charger
  const baseus = reconcilePackage({
    threadId: 'th-baseus',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3077416781427671',
      trackingNumber: 'LR296447985NL',
      carrier: 'PostNL',
      merchant: 'AliExpress',
      itemSummary: 'Mini Charger Baseus 100W',
      status: 'shipped',
    },
  });

  // 2. AliExpress DualShock USB board
  const dualshock = reconcilePackage({
    threadId: 'th-dualshock',
    receivedAtIso: '2026-10-21T11:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3077428918307671',
      trackingNumber: 'AP00100104770983',
      carrier: 'AliExpress',
      merchant: 'AliExpress',
      itemSummary: '1-10PC For DualShock 4 USB Type C Ch...',
      status: 'shipped',
    },
  });

  // 3. AliExpress Diamond stone
  const diamond = reconcilePackage({
    threadId: 'th-diamond',
    receivedAtIso: '2026-10-22T08:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '3076342289097671',
      trackingNumber: 'AP00841861653304',
      carrier: 'AliExpress',
      merchant: 'AliExpress',
      itemSummary: 'Diamond Stone No Base Bar',
      status: 'delivered',
    },
  });

  // 4. MCHOSE mouse
  const mchose = reconcilePackage({
    threadId: 'th-mchose',
    receivedAtIso: '2026-10-23T14:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: 'MC#69229',
      trackingNumber: 'YT2630200704530542',
      carrier: 'YunExpress',
      merchant: 'MCHOSE',
      itemSummary: 'Order MC#69229 confirmed',
      status: 'shipped',
    },
  });

  // 5. Uniqlo order confirmation + DHL shipment
  reconcilePackage({
    threadId: 'th-uniqlo-order',
    receivedAtIso: '2026-10-19T23:51:33.000Z',
    shipment: {
      isShipping: true,
      orderId: '0720009032610192351-3649415',
      merchant: 'UNIQLO',
      itemSummary: '2x Colorful Socks, 1x Half-Zip Pullover',
      status: 'ordered',
    },
  });

  const uniqloShipped = reconcilePackage({
    threadId: 'th-uniqlo-ship',
    receivedAtIso: '2026-10-21T09:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '0720009032610192351-3649415',
      trackingNumber: 'CE471904212DE',
      carrier: 'DHL Paket / Česká pošta',
      merchant: 'UNIQLO',
      itemSummary: 'Your UNIQLO Europe Ltd Arvato SE shipment is on its way',
      status: 'out_for_delivery',
    },
  });

  // 6. Alza LED bulb
  const alza = reconcilePackage({
    threadId: 'th-alza',
    receivedAtIso: '2026-11-02T02:32:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '1066044082',
      trackingNumber: '4037864535',
      carrier: 'Alza',
      merchant: 'Alza.cz',
      itemSummary: '1x LED žárovka Tesla',
      status: 'delivered',
    },
  });

  // 7. GTS Alive package via GLS to AlzaBox
  const gts = reconcilePackage({
    threadId: 'th-gls',
    receivedAtIso: '2026-10-21T10:35:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: '5043324665',
      carrier: 'GLS',
      merchant: 'GTS Alive s.r.o.',
      itemSummary: 'balík od GTS Alive s.r.o.',
      status: 'delivered',
    },
  });

  // 8. Bogus delivery status update with "N/A" tracking number attempting to match Baseus
  const bogusUpdate = reconcilePackage({
    threadId: 'th-bogus',
    receivedAtIso: '2026-11-03T13:38:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'N/A', // LLM returned placeholder
      orderId: '3077416781427671',
      carrier: 'AliExpress',
      merchant: 'AliExpress',
      itemSummary: 'Mini Charger Baseus 100W',
      status: 'exception',
      lastEventText: 'Import customs clearance complete',
      latestLocation: 'LIEGE, AVALON, BE',
    },
  });

  // Merge the whole table, as a cold start does
  mergeSameOrderPackages();

  const all = getAllPackages();

  // Exactly 7 packages should exist: 3 AliExpress, 1 MCHOSE, 1 Uniqlo, 1 Alza, 1 GTS Alive
  assert.strictEqual(all.length, 7, `Expected 7 isolated packages, got ${all.length}`);

  // Baseus package verification:
  const baseusInDb = all.find((p) => p.orderId === '3077416781427671');
  assert.ok(baseusInDb, 'Baseus package must exist');
  assert.strictEqual(baseusInDb.trackingNumber, 'LR296447985NL', 'Primary tracking must NOT become N/A');
  assert.strictEqual(baseusInDb.status, 'shipped', 'Status is driven by 17TRACK, not email');
  assert.strictEqual(baseusInDb.lastEventText, 'Import customs clearance complete');
  assert.strictEqual(baseusInDb.latestLocation, 'LIEGE, AVALON, BE');

  // Verify altTrackingNumbers does NOT contain Uniqlo (CE471904212DE), MCHOSE (YT2630200704530542), or order numbers
  const baseusAlts = baseusInDb.altTrackingNumbers || [];
  assert.ok(!baseusAlts.includes('CE471904212DE'), 'Baseus must not contain Uniqlo tracking number');
  assert.ok(!baseusAlts.includes('YT2630200704530542'), 'Baseus must not contain MCHOSE tracking number');
  assert.ok(!baseusAlts.includes('0720009032610192351-3649415'), 'Baseus must not contain Uniqlo order number');
  assert.ok(!baseusAlts.includes('N/A'), 'Baseus must not contain N/A');

  // Uniqlo package verification:
  const uniqloInDb = all.find((p) => p.merchant === 'UNIQLO');
  assert.ok(uniqloInDb, 'Uniqlo package must exist');
  assert.strictEqual(uniqloInDb.trackingNumber, 'CE471904212DE');
  assert.strictEqual(uniqloInDb.orderId, '0720009032610192351-3649415');

  // MCHOSE package verification:
  const mchoseInDb = all.find((p) => p.merchant === 'MCHOSE');
  assert.ok(mchoseInDb, 'MCHOSE package must exist');
  assert.strictEqual(mchoseInDb.trackingNumber, 'YT2630200704530542');
  assert.strictEqual(mchoseInDb.orderId, 'MC#69229');

  // GTS Alive package verification:
  const gtsInDb = all.find((p) => p.trackingNumber === '5043324665');
  assert.ok(gtsInDb, 'GTS Alive package must exist');
  assert.strictEqual(gtsInDb.merchant, 'GTS Alive s.r.o.');
});

test('reconcilePackage matches tracking numbers case-insensitively', () => {
  const first = reconcilePackage({
    threadId: 'th-case-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', status: 'shipped' },
  });
  const second = reconcilePackage({
    threadId: 'th-case-2',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'lr296447985nl', itemSummary: 'Baseus charger', status: 'shipped' },
  });
  assert.strictEqual(second.id, first.id);
  assert.strictEqual(getAllPackages().length, 1);
});

test('reconcilePackage joins a truncated long order ID to the full one and keeps the full ID', () => {
  const tracked = reconcilePackage({
    threadId: 'th-uq-ship',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'CE471904212DE',
      orderId: '0720009032610192351',
      merchant: 'UNIQLO',
      status: 'shipped',
    },
  });
  const delivered = reconcilePackage({
    threadId: 'th-uq-done',
    receivedAtIso: '2026-10-23T10:00:00.000Z',
    shipment: {
      isShipping: true,
      orderId: '0720009032610192351-3649415',
      merchant: 'UNIQLO',
      status: 'ordered',
      lastEventText: 'Your order has been delivered',
    },
  });
  assert.strictEqual(delivered.id, tracked.id);
  assert.strictEqual(delivered.orderId, '0720009032610192351-3649415');
  assert.strictEqual(delivered.status, 'shipped', 'emails never change status');
  assert.strictEqual(getAllPackages().length, 1);
});

test('untracked emails in one thread with different order IDs stay separate', () => {
  const a = reconcilePackage({
    threadId: 'th-shared',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: { isShipping: true, orderId: 'ORDER-11111', merchant: 'IKEA', status: 'ordered' },
  });
  const b = reconcilePackage({
    threadId: 'th-shared',
    receivedAtIso: '2026-10-22T10:00:00.000Z',
    shipment: { isShipping: true, orderId: 'ORDER-22222', merchant: 'IKEA', status: 'ordered' },
  });
  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(getAllPackages().length, 2);
});

test('merging an order never lets an exception outrank delivered', () => {
  const db = getDb();
  // A code 17TRACK flagged, and a codeless row of the same order marked delivered by hand
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status) VALUES ('UQ-123456', 'CE111111111DE', 'UNIQLO', 'exception')").run();
  db.prepare("INSERT INTO packages (order_id, merchant, status) VALUES ('UQ-123456', 'UNIQLO', 'delivered')").run();

  mergeSameOrderPackages();

  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].status, 'delivered');
  assert.strictEqual(all[0].trackingNumber, 'CE111111111DE');
});

test('one order with several tracking codes (cold-start rows + AliExpress email) becomes one package', () => {
  // Cold-start rehydration created one row per 17TRACK code, without order IDs
  const stale = { status: 'delivered' as const, updatedAtIso: '2026-10-28T08:00:00.000Z' };
  insertFromCarrier({ trackingNumber: 'AP00100104267837', ...stale, lastEventTimeIso: '2026-10-27T08:00:00.000Z' }, { merchant: 'AliExpress', itemSummary: '1-10PC For DualShock 4 USB Type C Ch...' });
  insertFromCarrier({ trackingNumber: 'AP00100104770983', status: 'shipped', lastEventTimeIso: '2026-10-29T08:00:00.000Z', updatedAtIso: '2026-10-29T08:00:00.000Z' }, { merchant: 'AliExpress', itemSummary: '1-10PC For DualShock 4 USB Type C Charging Port' });
  insertFromCarrier({ trackingNumber: 'DR4631417236E', status: 'shipped', lastEventTimeIso: '2026-11-03T11:38:00.000Z', updatedAtIso: '2026-11-03T11:38:00.000Z', lastEventText: 'Import customs clearance complete' }, { merchant: 'AliExpress', itemSummary: '1-10PC For DualShock 4 USB Type C Ch... Green BoardCable 040' });
  assert.strictEqual(getAllPackages().length, 3);

  // One AliExpress email lists all three codes for the order
  for (const trackingNumber of ['AP00100104267837', 'AP00100104770983', 'DR4631417236E']) {
    reconcilePackage({
      threadId: 'th-ali',
      receivedAtIso: '2026-11-03T11:38:00.000Z',
      shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber, merchant: 'AliExpress', status: 'shipped' },
    });
  }

  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  const [pkg] = all;
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E', 'code with the latest carrier event is the main one');
  assert.deepStrictEqual([...pkg.altTrackingNumbers!].sort(), ['AP00100104267837', 'AP00100104770983']);
  assert.strictEqual(pkg.orderId, '3077428918307671');
  assert.strictEqual(pkg.status, 'shipped', 'a stale/archived earlier code must not make it delivered');
  assert.strictEqual(pkg.itemSummary, '1-10PC For DualShock 4 USB Type C Ch... Green BoardCable 040');

  // A later email repeating an old code changes nothing
  reconcilePackage({
    threadId: 'th-ali-2',
    receivedAtIso: '2026-11-04T09:00:00.000Z',
    shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber: 'AP00100104267837', merchant: 'AliExpress', status: 'shipped' },
  });
  assert.strictEqual(getAllPackages().length, 1);
  assert.strictEqual(getAllPackages()[0].trackingNumber, 'DR4631417236E');
});

test('mergeSameOrderPackages folds existing same-order rows into one package', () => {
  const db = getDb();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'AP00100104267837', 'AliExpress', 'delivered', '2026-10-27T08:00:00Z')").run();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'AP00100104770983', 'AliExpress', 'shipped', '2026-10-29T08:00:00Z')").run();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'DR4631417236E', 'AliExpress', 'shipped', '2026-11-03T11:38:00Z')").run();

  assert.strictEqual(mergeSameOrderPackages(), 2);
  const [pkg, ...rest] = getAllPackages();
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E');
  assert.strictEqual(pkg.status, 'shipped');
});

test('a known tracking code reported as the order ID updates that package instead of creating a Misc row', () => {
  const uniqlo = reconcilePackage({
    threadId: 'th-uq', receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: { isShipping: true, orderId: '0720009032610192351-3649415', trackingNumber: 'CE471904212DE', merchant: 'UNIQLO', status: 'shipped' },
  });
  const post = reconcilePackage({
    threadId: 'th-cp', receivedAtIso: '2026-10-22T10:00:00.000Z',
    shipment: { isShipping: true, orderId: 'CE471904212DE', merchant: 'Unknown', itemSummary: 'MZ Obchodní balík', status: 'ordered' },
  });
  assert.strictEqual(post.id, uniqlo.id);
  assert.strictEqual(getAllPackages().length, 1);
  assert.strictEqual(post.orderId, '0720009032610192351-3649415');
  assert.strictEqual(post.merchant, 'UNIQLO');
});

test('an alternate code the extractor attributes wrongly cannot merge another order', () => {
  reconcilePackage({
    threadId: 'a', receivedAtIso: '2026-10-01T00:00:00Z',
    shipment: { isShipping: true, orderId: '3076342289097671', trackingNumber: 'AP00841861653304', merchant: 'AliExpress', status: 'shipped' },
  });
  reconcilePackage({
    threadId: 'b', receivedAtIso: '2026-10-02T00:00:00Z',
    shipment: {
      isShipping: true, orderId: '3077416781427671', trackingNumber: 'LR296447985NL', merchant: 'AliExpress', status: 'shipped',
      altTrackingNumbers: ['AP00841861653304', '3077416781427671'],
    },
  });
  const all = getAllPackages();
  assert.strictEqual(all.length, 2);
  const baseus = all.find((p) => p.orderId === '3077416781427671')!;
  assert.deepStrictEqual(baseus.altTrackingNumbers, [], 'neither the other order’s code nor its own order ID');
});

test('merging an orphan via an email alternate takes status from the code the email names', () => {
  insertFromCarrier(
    { trackingNumber: 'AP00100104267837', status: 'delivered', lastEventTimeIso: '2026-11-05T00:00:00Z' },
    { merchant: 'AliExpress', itemSummary: 'x' }
  );
  const pkg = reconcilePackage({
    threadId: 'c', receivedAtIso: '2026-11-03T00:00:00Z',
    shipment: {
      isShipping: true, orderId: '3077428918307671', trackingNumber: 'DR4631417236E', merchant: 'AliExpress', status: 'shipped',
      altTrackingNumbers: ['AP00100104267837'],
    },
  });
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E');
  assert.strictEqual(pkg.status, 'shipped', 'the stale code’s "delivered" must not stick');
  assert.strictEqual(getAllPackages().length, 1);
});

// ---------------------------------------------------------------------------
// "Same parcel as…": a carrier handover whose courier email names no order
// ---------------------------------------------------------------------------

/** The order's own row (first leg) and the courier's row (last leg, no order, courier as merchant). */
function handoverRows() {
  const order = reconcilePackage({
    threadId: 'th-order',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', orderId: 'ALZ-555001', trackingNumber: 'CNEU0012345678', merchant: 'Alza', itemSummary: 'Headphones' },
  });
  const courier = reconcilePackage({
    threadId: 'th-courier',
    receivedAtIso: '2026-11-04T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', trackingNumber: 'PPL1234567890', merchant: 'PPL' },
  });
  return { order: order.id!, courier: courier.id! };
}

test('linking two tracked rows keeps both codes: the main one is the package, the other its linked code', () => {
  const { order, courier } = handoverRows();

  const pkg = linkSameParcel(order, courier, 'PPL1234567890')!;

  assert.strictEqual(pkg.id, courier);
  assert.strictEqual(pkg.trackingNumber, 'PPL1234567890');
  assert.strictEqual(pkg.merchant, 'Alza', "the shop's name wins over the courier's");
  assert.strictEqual(pkg.orderId, 'ALZ-555001');
  assert.strictEqual(pkg.itemSummary, 'Headphones');
  const linked = getPackageById(order)!;
  assert.strictEqual(linked.parentId, courier);
  assert.strictEqual(linked.trackingNumber, 'CNEU0012345678', 'the linked code keeps its own code');
  assert.strictEqual(linked.orderId, null, 'the order belongs to the package now');
  assert.strictEqual(getAllPackages().length, 2);
});

test('a link is refused for a main code of neither row, or a row that is already linked', () => {
  const { order, courier } = handoverRows();
  assert.strictEqual(linkSameParcel(order, courier, 'NOPE12345'), null);
  assert.ok(linkSameParcel(order, courier, 'PPL1234567890'));
  const third = reconcilePackage({
    threadId: 'th-3',
    receivedAtIso: '2026-11-05T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', trackingNumber: 'DPD99887766', merchant: 'DPD' },
  });
  assert.strictEqual(linkSameParcel(third.id!, order), null);
});

test('linking a row without a code merges the two rows into one package', () => {
  const misc = reconcilePackage({
    threadId: 'th-order',
    receivedAtIso: '2026-11-01T10:00:00.000Z',
    shipment: { isShipping: true, status: 'ordered', orderId: 'ALZ-555001', merchant: 'Alza', itemSummary: 'Headphones' },
  });
  getDb().prepare('UPDATE packages SET misc_pinned = 1 WHERE id = ?').run(misc.id!);
  const courier = reconcilePackage({
    threadId: 'th-courier',
    receivedAtIso: '2026-11-04T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', trackingNumber: 'PPL1234567890', merchant: 'PPL' },
  });

  const pkg = linkSameParcel(misc.id!, courier.id!)!;

  assert.strictEqual(getAllPackages().length, 1);
  assert.strictEqual(pkg.trackingNumber, 'PPL1234567890');
  assert.strictEqual(pkg.merchant, 'Alza');
  assert.strictEqual(pkg.orderId, 'ALZ-555001');
  assert.strictEqual(pkg.isMisc, false);
  assert.strictEqual(pkg.miscPinned, false);
});

test('unlinking makes the linked code a package of its own again', () => {
  const { order, courier } = handoverRows();
  linkSameParcel(order, courier, 'PPL1234567890');
  assert.ok(unlinkParcel(order));
  assert.strictEqual(getPackageById(order)!.parentId, null);
  assert.strictEqual(unlinkParcel(courier), false, 'the package itself is not a linked code');
});

test("an email about the linked code updates its package but keeps the codes apart", () => {
  const { order, courier } = handoverRows();
  linkSameParcel(order, courier, 'PPL1234567890');

  const touched = reconcilePackage({
    threadId: 'th-order',
    receivedAtIso: '2026-11-05T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', orderId: 'ALZ-555001', trackingNumber: 'CNEU0012345678', merchant: 'Alza', itemSummary: 'Wireless headphones, black' },
  });

  assert.strictEqual(touched.id, order, "the email is recorded on the row whose code it names");
  assert.strictEqual(getAllPackages().length, 2);
  const pkg = getPackageById(courier)!;
  assert.strictEqual(pkg.itemSummary, 'Wireless headphones, black');
  assert.strictEqual(pkg.trackingNumber, 'PPL1234567890');
  assert.deepStrictEqual(pkg.altTrackingNumbers, []);
  assert.strictEqual(getPackageById(order)!.orderId, null);
});

test('an email naming both codes does not fold a linked code into its package', () => {
  const { order, courier } = handoverRows();
  linkSameParcel(order, courier, 'PPL1234567890');

  reconcilePackage({
    threadId: 'th-courier',
    receivedAtIso: '2026-11-05T10:00:00.000Z',
    shipment: { isShipping: true, status: 'shipped', trackingNumber: 'PPL1234567890', altTrackingNumbers: ['CNEU0012345678'], merchant: 'PPL' },
  });

  assert.strictEqual(getAllPackages().length, 2);
  assert.strictEqual(getPackageById(order)!.parentId, courier);
});

test('order merges never swallow a linked code, and setting an order on it sets the package\'s', () => {
  const { order, courier } = handoverRows();
  linkSameParcel(order, courier, 'PPL1234567890');
  insertFromCarrier({ trackingNumber: 'CNEU0012345678X', status: 'shipped' }, { merchant: 'Alza', itemSummary: null, orderId: 'ALZ-555001' });

  mergeSameOrderPackages();
  assert.strictEqual(getPackageById(order)!.parentId, courier);

  setPackageOrderId(order, 'ALZ-555001');
  assert.strictEqual(getPackageById(order)!.orderId, null);
  assert.strictEqual(getPackageById(courier)!.orderId, 'ALZ-555001');
});

test('merging a package keeps its linked codes, and deleting it frees them', () => {
  const { order, courier } = handoverRows();
  linkSameParcel(order, courier, 'PPL1234567890');
  // A cold-start row of the same order merges into the package; the linked code follows the survivor
  const restored = insertFromCarrier({ trackingNumber: 'RR998877665CN', status: 'shipped' }, { merchant: 'Alza', itemSummary: null, orderId: 'ALZ-555001' });
  setPackageOrderId(restored, 'ALZ-555001');
  const survivor = getAllPackages().find((p) => !p.parentId)!;
  assert.strictEqual(getPackageById(order)!.parentId, survivor.id);

  deletePackage(survivor.id!);
  assert.strictEqual(getPackageById(order)!.parentId, null);
});
