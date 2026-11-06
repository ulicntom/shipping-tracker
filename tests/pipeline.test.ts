import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, getAllPackages, getPackageEmails, isEmailProcessed, insertFromCarrier, reconcilePackage, recordPackageEmail, setPackageOrderId } from '../src/db.ts';
import { consolidateShipments, ingestEmails, selectShipments } from '../src/pipeline.ts';
import { emailText } from '../src/gmail.ts';
import type { ExtractedShipment, ParsedEmail } from '../src/types.ts';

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

test('ingestEmails records which emails fed each package', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  const twoOrders: ParsedEmail = { ...upsEmail, gmailMessageId: 'msg-two', threadId: 'th-two', subject: 'Two parcels shipped' };
  mockGemini([
    {
      gmailMessageId: 'msg-two',
      isShipping: true,
      shipments: [
        { orderId: 'A-100200', trackingNumber: '1Z12345E0205271688', merchant: 'eBay', status: 'shipped' },
        { orderId: 'B-300400', trackingNumber: '1Z12345E0205279999', merchant: 'eBay', status: 'shipped' },
      ],
    },
  ]);

  await ingestEmails([twoOrders]);

  const all = getAllPackages();
  assert.strictEqual(all.length, 2);
  const emails = getPackageEmails();
  for (const pkg of all) {
    assert.deepStrictEqual(emails.get(pkg.id!), [
      { gmailMessageId: 'msg-two', threadId: 'th-two', subject: 'Two parcels shipped', sender: upsEmail.sender, receivedAtIso: upsEmail.receivedAtIso },
    ]);
  }
});

test('merged rows hand their emails to the surviving package', () => {
  const shipment = (orderId: string | null, trackingNumber: string) =>
    ({ isShipping: true, status: 'shipped' as const, merchant: 'eBay', orderId, trackingNumber });
  const a = reconcilePackage({ threadId: 'th-a', shipment: shipment('A-100200', '1Z12345E0205271688'), receivedAtIso: '2026-11-01T10:00:00.000Z' });
  const b = reconcilePackage({ threadId: 'th-b', shipment: shipment(null, '1Z12345E0205279999'), receivedAtIso: '2026-11-02T10:00:00.000Z' });
  recordPackageEmail(a.id!, { ...upsEmail, gmailMessageId: 'msg-a', threadId: 'th-a' });
  recordPackageEmail(b.id!, { ...upsEmail, gmailMessageId: 'msg-b', threadId: 'th-b' });

  const merged = setPackageOrderId(b.id!, 'A-100200')!;

  assert.strictEqual(getAllPackages().length, 1);
  assert.deepStrictEqual(getPackageEmails().get(merged.id!)?.map((e) => e.gmailMessageId).sort(), ['msg-a', 'msg-b']);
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

// A plain-text email (with an HTML part) as gmail.ts turns it into extractor text
function plainTextEmail(subject: string, plain: string, html: string): ParsedEmail {
  const part = (mimeType: string, text: string) => ({ mimeType, body: { size: text.length, data: Buffer.from(text).toString('base64url') } });
  return {
    gmailMessageId: 'msg-plain',
    threadId: 'th-plain',
    subject,
    sender: 'shop@example.com',
    receivedAtIso: '2026-11-03T10:00:00.000Z',
    cleanBody: emailText({ mimeType: 'multipart/alternative', parts: [part('text/plain', plain), part('text/html', html)] }),
  };
}
const shipment = (orderId: string, trackingNumber: string): ExtractedShipment =>
  ({ isShipping: true, status: 'shipped', merchant: 'AliExpress', orderId, trackingNumber });

test('a plain-text email keeps the order of its link codes, so an earlier code becomes an alternate', () => {
  // The order ID and the current code are in the text; the earlier code is only in the link
  const email = plainTextEmail(
    'Your order has a new tracking number',
    'Your AliExpress order 3077428918307671 has a new tracking number: DR4631417236E. It will arrive within a few days.',
    '<a href="https://ali.example/track?tradeOrderId=3077428918307671&trackingNumber=AP00100104770983">Track</a>'
  );
  assert.ok(email.cleanBody.endsWith('\n[Extracted Link Data] Order ID: 3077428918307671 Tracking: AP00100104770983'), email.cleanBody);

  const [s] = consolidateShipments(email, [shipment('3077428918307671', 'DR4631417236E')]);
  assert.strictEqual(s.trackingNumber, 'DR4631417236E');
  assert.deepStrictEqual(s.altTrackingNumbers, ['AP00100104770983']);
});

test('a plain-text email with several orders pairs each link code with its own order', () => {
  const link = (order: string, code: string) => `<a href="https://ali.example/track?orderId=${order}&trackNumber=${code}">Track</a>`;
  const email = plainTextEmail(
    'Two of your orders have new tracking numbers',
    'Two of your orders have new tracking numbers. Open the links below to follow each parcel on its way to you.',
    link('A1111111', 'LP00111111111') + link('B2222222', 'LP00222222222')
  );

  const result = consolidateShipments(email, [shipment('A1111111', 'LP00999999991'), shipment('B2222222', 'LP00999999992')]);
  const alts = Object.fromEntries(result.map((s) => [s.orderId, s.altTrackingNumbers]));
  assert.deepStrictEqual(alts, { A1111111: ['LP00111111111'], B2222222: ['LP00222222222'] });
});
