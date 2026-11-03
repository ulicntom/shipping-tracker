import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, getAllPackages, isEmailProcessed, insertFromCarrier } from '../src/db.ts';
import { ingestEmails, selectShipments } from '../src/pipeline.ts';
import type { ParsedEmail } from '../src/types.ts';

const originalFetch = globalThis.fetch;
const originalKey = process.env.GEMINI_API_KEY;

const upsEmail: ParsedEmail = {
  gmailMessageId: 'msg-ups',
  threadId: 'th-ups',
  subject: 'Order Dispatched: 1Z12345E0205271688',
  sender: 'support@ebay.com',
  receivedAtIso: '2026-11-02T10:00:00.000Z',
  cleanBody: 'Shipped with UPS tracking 1Z12345E0205271688',
};

function mockGemini(results: unknown[]): void {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(results) }] } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
}

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  closeDb();
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalKey;
});

test('selectShipments returns nothing when Gemini says not shipping', () => {
  const shipments = selectShipments(upsEmail, { gmailMessageId: 'msg-ups', isShipping: false, shipments: [] });
  assert.deepStrictEqual(shipments, []);
});

test('ingestEmails creates no package when Gemini says the email is not shipping', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  mockGemini([{ gmailMessageId: 'msg-ups', isShipping: false, shipments: [] }]);

  const reconciled = await ingestEmails([upsEmail]);

  assert.strictEqual(reconciled, 0);
  assert.strictEqual(getAllPackages().length, 0);
  assert.ok(isEmailProcessed('msg-ups'));
});

test('without GEMINI_API_KEY emails are left unprocessed for a later sync', async () => {
  delete process.env.GEMINI_API_KEY;
  globalThis.fetch = async () => {
    throw new Error('no network calls expected');
  };
  assert.strictEqual(await ingestEmails([upsEmail]), 0);
  assert.strictEqual(isEmailProcessed('msg-ups'), false);
});

test('an email Gemini cannot answer is retried on later syncs, then skipped after 3 attempts', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  // Gemini answers, but leaves this email out
  mockGemini([]);
  for (let sync = 1; sync <= 2; sync++) {
    await ingestEmails([upsEmail]);
    assert.strictEqual(isEmailProcessed('msg-ups'), false, `still pending after sync ${sync}`);
  }
  await ingestEmails([upsEmail]);
  assert.strictEqual(isEmailProcessed('msg-ups'), true);
  assert.strictEqual(getAllPackages().length, 0);
});

// Shape of the real AliExpress email: current code in the text, an earlier code only in the tracking link
const aliHandoverEmail: ParsedEmail = {
  gmailMessageId: 'msg-ali-export',
  threadId: 'th-ali-export',
  subject: 'Package DR4631417236E: cleared export customs',
  sender: 'AliExpress <transaction@notice.aliexpress.com>',
  receivedAtIso: '2026-10-31T08:40:18.000Z',
  cleanBody:
    'Cleared for export\nHi Tomas,\nYour package DR4631417236E cleared export customs and is released for transport.\nOrder 3077428918307671\n[Extracted Link Data] Order ID: 3077428918307671 Tracking: AP00100104267837',
};

test('a code that only appears in the email links becomes an alternate of the parcel', () => {
  const [shipment, ...rest] = selectShipments(aliHandoverEmail, {
    gmailMessageId: 'msg-ali-export',
    isShipping: true,
    shipments: [{ isShipping: true, status: 'shipped', orderId: '3077428918307671', trackingNumber: 'DR4631417236E', merchant: 'AliExpress' }],
  });
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(shipment.trackingNumber, 'DR4631417236E');
  assert.strictEqual(shipment.orderId, '3077428918307671');
  assert.deepStrictEqual(shipment.altTrackingNumbers, ['AP00100104267837']);
});

test('shipments of one order from one email collapse into one, keeping the code named in the text', () => {
  const shipments = selectShipments(aliHandoverEmail, {
    gmailMessageId: 'msg-ali-export',
    isShipping: true,
    shipments: [
      { isShipping: true, status: 'shipped', orderId: '3077428918307671', trackingNumber: 'AP00100104267837', merchant: 'AliExpress' },
      { isShipping: true, status: 'shipped', orderId: '3077428918307671', trackingNumber: 'DR4631417236E', merchant: 'AliExpress', itemSummary: 'DualShock board' },
    ],
  });
  assert.strictEqual(shipments.length, 1);
  assert.strictEqual(shipments[0].trackingNumber, 'DR4631417236E');
  assert.deepStrictEqual(shipments[0].altTrackingNumbers, ['AP00100104267837']);
  assert.strictEqual(shipments[0].itemSummary, 'DualShock board');
});

test('ingesting the email merges a code restored from 17TRACK without an order (Render cold start)', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  mockGemini([
    {
      gmailMessageId: 'msg-ali-export',
      isShipping: true,
      shipments: [{ orderId: '3077428918307671', trackingNumber: 'DR4631417236E', merchant: 'AliExpress', status: 'shipped' }],
    },
  ]);
  const ev = { status: 'shipped' as const, lastEventTimeIso: '2026-11-03T12:38:00.000Z', updatedAtIso: '2026-11-03T12:38:00.000Z' };
  insertFromCarrier({ trackingNumber: 'AP00100104267837', ...ev }, { merchant: 'AliExpress', itemSummary: 'DualShock board' });
  insertFromCarrier({ trackingNumber: 'DR4631417236E', ...ev }, { merchant: 'AliExpress', itemSummary: 'DualShock board' });

  await ingestEmails([aliHandoverEmail]);

  const all = getAllPackages();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].trackingNumber, 'DR4631417236E', 'the code the email names stays the main one');
  assert.deepStrictEqual(all[0].altTrackingNumbers, ['AP00100104267837']);
  assert.strictEqual(all[0].orderId, '3077428918307671');
});

test('a Gemini timeout is retried', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify([{ gmailMessageId: 'msg-ups', isShipping: false, shipments: [] }]) }] } }],
    });
  };

  const reconciled = await ingestEmails([upsEmail]);

  assert.strictEqual(calls, 2);
  assert.strictEqual(reconciled, 0, "Gemini's answer (not shipping) was used");
  assert.ok(isEmailProcessed('msg-ups'));
});

test('a Gemini outage never gives up on emails, however many syncs it lasts', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  // Non-retryable error: each sync's batch fails at once
  globalThis.fetch = async () => new Response('quota exceeded', { status: 403 });
  for (let sync = 0; sync < 3; sync++) await ingestEmails([upsEmail]);
  assert.strictEqual(isEmailProcessed('msg-ups'), false, 'still pending, retried when Gemini is back');
});
