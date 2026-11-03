import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  initDb,
  closeDb,
  reconcilePackage,
  getAllPackages,
  getPackageById,
  updatePackageFromCarrier,
  deduplicateExistingPackages,
  getDb,
  insertFromCarrier,
} from '../src/db.ts';
import { extractWithRegex } from '../src/extractor.ts';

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
  // 1. Initial package shipped
  const initial = reconcilePackage({
    threadId: 'thread-2',
    messageId: 'msg-10',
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
  updatePackageFromCarrier({
    trackingNumber: '9400100000000000000000',
    status: 'delivered',
  });

  const delivered = getPackageById(initial.id!)!;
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
  assert.strictEqual(outOfOrder.status, 'delivered', 'Must not regress from delivered to ordered');
  assert.strictEqual(outOfOrder.statusRank, 4);
  assert.strictEqual(outOfOrder.itemSummary, 'Headphones', 'Must preserve item summary');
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

test('reconcilePackage merges two previously separate records when tracking and order ID are linked', () => {
  // Record 1: Order confirmation without tracking
  const orderRecord = reconcilePackage({
    threadId: 'uniqlo-order-thread',
    messageId: 'uniqlo-order-msg',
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
    messageId: 'cpost-msg',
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
    messageId: 'dhl-msg',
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
    messageId: 'ali-export-msg',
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
    messageId: 'ali-domestic-msg',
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
    messageId: 'msg-digest-1',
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
    messageId: 'msg-digest-1',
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

test('extractWithRegex extracts full Uniqlo order IDs without truncation or Number keyword', () => {
  const confirmation = extractWithRegex({
    gmailMessageId: 'msg-u1',
    threadId: 'th-u1',
    receivedAtIso: '2026-10-19T23:51:33.000Z',
    subject: 'Thank you for your UNIQLO purchase!',
    sender: 'Uniqlo <noreply-eu@uniqlo.eu>',
    cleanBody: 'Order Number: 0720009032610192351-3649415\nEstimated Delivery Date: 23/10/2026',
  });
  assert.strictEqual(confirmation.orderId, '0720009032610192351-3649415');
  assert.notStrictEqual(confirmation.orderId, 'Number');

  const delivery = extractWithRegex({
    gmailMessageId: 'msg-u2',
    threadId: 'th-u2',
    receivedAtIso: '2026-10-23T14:45:31.000Z',
    subject: 'Your order has been delivered',
    sender: 'UNIQLO <noreply-eu@uniqlo.eu>',
    cleanBody: 'Your order 0720009032610192351-3649415 has been delivered.',
  });
  assert.strictEqual(delivery.orderId, '0720009032610192351-3649415');
  assert.notStrictEqual(delivery.orderId, '072000903261019235', 'Must not truncate at 18 digits');
});

test('deduplicateExistingPackages merges duplicate packages sharing tracking number or prefix order IDs', () => {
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

  // Before deduplication: 3 rows
  assert.strictEqual(getAllPackages().length, 3);

  const res = deduplicateExistingPackages();
  assert.ok(res.merged >= 2, 'Must merge both duplicate rows');

  // After deduplication: exactly 1 coherent package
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
    messageId: 'msg-baseus-1',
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
    messageId: 'msg-dualshock-1',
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
    messageId: 'msg-diamond-1',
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
    messageId: 'msg-mchose-1',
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
    messageId: 'msg-uniqlo-1',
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
    messageId: 'msg-uniqlo-2',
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
    messageId: 'msg-alza-1',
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
    messageId: 'msg-gls-1',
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
    messageId: 'msg-bogus-1',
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

  // Run retroactive deduplication
  deduplicateExistingPackages();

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

test('extractWithRegex rejects non-shipping invoices and billing emails', () => {
  const invoice = extractWithRegex({
    gmailMessageId: 'msg-inv-1',
    threadId: 'th-inv-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    subject: 'Your invoice is here for order 0720009032610192351-3649415',
    sender: 'Uniqlo <noreply-eu@uniqlo.eu>',
    cleanBody: 'Here is your invoice. Delivery address: Main Street 12. Delivery charge: €4.95.',
  });

  assert.strictEqual(invoice.isShipping, false, 'Non-shipping invoice must be marked isShipping=false');

  const faktura = extractWithRegex({
    gmailMessageId: 'msg-fak-1',
    threadId: 'th-fak-1',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    subject: 'Faktura k objednávce 1066044082',
    sender: 'Alza <obchod@alza.cz>',
    cleanBody: 'Zasíláme vám daňový doklad k objednávce 1066044082. Děkujeme za nákup.',
  });

  assert.strictEqual(faktura.isShipping, false, 'Faktura without tracking must be marked isShipping=false');
});

test('extractWithRegex extracts true sender from courier delivery email without confusing with AlzaBox', () => {
  const glsEmail = extractWithRegex({
    gmailMessageId: 'msg-gls-alzabox',
    threadId: 'th-gls-alzabox',
    receivedAtIso: '2026-10-21T10:35:00.000Z',
    subject: 'GLS - Váš balík od GTS Alive s.r.o. je připraven k vyzvednutí',
    sender: 'GLS Czech Republic <noreply@gls-czech.com>',
    cleanBody: 'Váš balík 5043324665 od GTS Alive s.r.o. je připraven k vyzvednutí v AlzaBoxu.',
  });

  assert.strictEqual(glsEmail.isShipping, true);
  assert.strictEqual(glsEmail.trackingNumber, '5043324665');
  assert.strictEqual(glsEmail.carrier, 'GLS');
  assert.strictEqual(glsEmail.merchant, 'GTS Alive s.r.o.');
  assert.notStrictEqual(glsEmail.merchant, 'Alza');
  assert.strictEqual(glsEmail.status, 'shipped');
  assert.strictEqual(glsEmail.lastEventText, 'Připraveno k vyzvednutí v AlzaBoxu');
});

test('reconcilePackage matches tracking numbers case-insensitively', () => {
  const first = reconcilePackage({
    threadId: 'th-case-1',
    messageId: 'msg-case-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'LR296447985NL', merchant: 'AliExpress', status: 'shipped' },
  });
  const second = reconcilePackage({
    threadId: 'th-case-2',
    messageId: 'msg-case-2',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: { isShipping: true, trackingNumber: 'lr296447985nl', itemSummary: 'Baseus charger', status: 'shipped' },
  });
  assert.strictEqual(second.id, first.id);
  assert.strictEqual(getAllPackages().length, 1);
});

test('reconcilePackage joins a truncated long order ID to the full one and keeps the full ID', () => {
  const tracked = reconcilePackage({
    threadId: 'th-uq-ship',
    messageId: 'msg-uq-ship',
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
    messageId: 'msg-uq-done',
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
    messageId: 'msg-shared-1',
    receivedAtIso: '2026-10-21T10:00:00.000Z',
    shipment: { isShipping: true, orderId: 'ORDER-11111', merchant: 'IKEA', status: 'ordered' },
  });
  const b = reconcilePackage({
    threadId: 'th-shared',
    messageId: 'msg-shared-2',
    receivedAtIso: '2026-10-22T10:00:00.000Z',
    shipment: { isShipping: true, orderId: 'ORDER-22222', merchant: 'IKEA', status: 'ordered' },
  });
  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(getAllPackages().length, 2);
});

test('deduplicateExistingPackages never lets an exception outrank delivered', () => {
  const db = getDb();
  db.prepare("INSERT INTO packages (tracking_number, merchant, status) VALUES ('CE111111111DE', 'UNIQLO', 'delivered')").run();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status) VALUES ('UQ-123456', 'ce111111111de', 'UNIQLO', 'exception')").run();

  deduplicateExistingPackages();

  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].status, 'delivered');
  assert.strictEqual(all[0].orderId, 'UQ-123456');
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
      messageId: 'msg-ali',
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
    messageId: 'msg-ali-2',
    receivedAtIso: '2026-11-04T09:00:00.000Z',
    shipment: { isShipping: true, orderId: '3077428918307671', trackingNumber: 'AP00100104267837', merchant: 'AliExpress', status: 'shipped' },
  });
  assert.strictEqual(getAllPackages().length, 1);
  assert.strictEqual(getAllPackages()[0].trackingNumber, 'DR4631417236E');
});

test('npm run dedupe folds existing same-order rows into one package', () => {
  const db = getDb();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'AP00100104267837', 'AliExpress', 'delivered', '2026-10-27T08:00:00Z')").run();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'AP00100104770983', 'AliExpress', 'shipped', '2026-10-29T08:00:00Z')").run();
  db.prepare("INSERT INTO packages (order_id, tracking_number, merchant, status, last_event_time_iso) VALUES ('3077428918307671', 'DR4631417236E', 'AliExpress', 'shipped', '2026-11-03T11:38:00Z')").run();

  assert.strictEqual(deduplicateExistingPackages().merged, 2);
  const [pkg, ...rest] = getAllPackages();
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(pkg.trackingNumber, 'DR4631417236E');
  assert.strictEqual(pkg.status, 'shipped');
});
